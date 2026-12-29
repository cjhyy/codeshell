import { createHash, hkdfSync, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { TrustedDeviceStore } from "./trusted-device-store.js";

export const ACCOUNT_RELAY_COOKIE = "__Host-cs_host_access";
const MAX_LOCAL_GRANT_MS = 10 * 60_000;
const DIRECTORY_CLOCK_SKEW_MS = 30_000;

export function hasAccountRelayCookie(request: IncomingMessage): boolean {
  return (request.headers.cookie ?? "")
    .split(";")
    .some((part) => part.trim().startsWith(`${ACCOUNT_RELAY_COOKIE}=`));
}

function requestToken(request: IncomingMessage): string | undefined {
  const cookies = (request.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${ACCOUNT_RELAY_COOKIE}=`));
  const cookie =
    cookies.length === 1 ? cookies[0]!.slice(ACCOUNT_RELAY_COOKIE.length + 1) : undefined;
  const header = request.headers["x-codeshell-host-access"];
  if (cookies.length > 1 || (header !== undefined && cookie !== undefined && header !== cookie))
    return;
  const token = header ?? cookie;
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
}

export interface AccountRelayBinding {
  authorizationKind: "passkey-remote" | "computer-passcode" | "gateway-approved";
  passcodeVersion?: string;
  sourceKind: "browser" | "device";
  clientKind?: "native-app";
  sourceHostId?: string;
  authorizationId: string;
  gatewayDevice?: string;
  accountId: string;
  rootSessionId: string;
  hostId: string;
  environmentId: string;
  leaseId: string;
  expiresAt: number;
}

export interface AccountRelayProject {
  id: string;
  name: string;
  path: string;
}

/** Main owns device credentials and redeems only against its configured directory. */
export interface AccountRelayAccessProvider {
  hostId: string;
  environmentId: string;
  accountId?: string;
  accountOrigin?: string;
  redeem: (handoff: string) => Promise<AccountRelayBinding>;
  redeemPairing?: (pairingChallenge: string, proof: string) => Promise<string>;
  gatewayActive?: (grant: string) => boolean;
  listProjects: () => Promise<AccountRelayProject[]>;
  acceptsComputerPasscode?: (version: string) => boolean;
}

interface AccountPrincipal {
  provider: AccountRelayAccessProvider;
  key: string;
  deviceId: string;
  secretHash: string;
  expiresAt: number;
  tokens: Set<string>;
  passcodeVersion?: string;
}

interface AccountAccess {
  gatewaySocket?: boolean;
  principal: AccountPrincipal;
  clientKind?: "native-app";
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface CapturedAccountRelayAccess {
  clientKind?: "native-app";
  deviceId: string;
  isAuthorized: () => boolean;
  gatewayIdentity?: object;
  /** Only the private connector's already authenticated socket may follow grant renewal. */
  gatewaySocket?: boolean;
  /** Existing owner-scoped capabilities follow fresh grants for the same UV authority. */
  isCapabilityAuthorized: () => boolean;
}

/** The phone behind a valid handoff was deleted here, or that cannot be checked right now. */
class AccountAuthorizationRefused extends Error {
  constructor(
    readonly removed: boolean,
    options?: ErrorOptions,
  ) {
    super(
      removed ? "This device was removed on the computer" : "Removed devices cannot be checked",
      options,
    );
  }
}

/** What a phone hears when its handoff is not accepted. */
export function relayHandoffRefusal(error: unknown) {
  if (!(error instanceof AccountAuthorizationRefused))
    return { status: 401, body: { error: "Account relay handoff expired or invalid" } };
  // Not a 401: phones of older versions answer that by signing in again on their own.
  const { message, removed } = error;
  return {
    status: 503,
    body: { error: message, ...(removed ? { authorizationRemoved: true } : {}) },
  };
}

/** Independent entrance gate; an account credential is never a Host credential. */
export class AccountRelayAccessGate {
  private provider?: AccountRelayAccessProvider;
  private readonly grants = new Map<string, AccountAccess>();
  private readonly principals = new Map<string, AccountPrincipal>();
  private readonly consumed = new Map<string, number>();
  private readonly pending = new Set<string>();
  private generation = 0;

  constructor(
    private readonly devices: TrustedDeviceStore,
    private readonly onRevoke: (deviceId: string) => void,
    /** The same authorization came back after its grant ran out. */
    private readonly onRestore: (deviceId: string) => void = () => {},
  ) {}

  /**
   * One authorization keeps one device identity, also when a grant ran out
   * while the phone was away or the computer restarted: to the person it is the
   * same phone and the same sign-in. The credentials are still issued anew, and
   * only for a freshly redeemed handoff. An identity ended by a sign-out or a
   * revocation is skipped for good. The key holds identifiers only,
   * never a passcode or anything derived from one.
   */
  private deviceId(key: string): string {
    for (let turn = 0; ; turn++) {
      const id = Buffer.from(
        hkdfSync("sha256", key, "", `codeshell account device ${turn}`, 32),
      ).toString("base64url");
      if (!this.devices.hasEndedEphemeralDevice(id)) return id;
    }
  }

  setProvider(provider?: AccountRelayAccessProvider): void {
    this.clear();
    this.provider = provider;
  }

  get available(): boolean {
    return !!this.provider;
  }

  get accountEntryUrl(): string | undefined {
    try {
      const origin = this.provider?.accountOrigin;
      if (origin && new URL(origin).origin === origin && origin.startsWith("https://"))
        return `${origin}/app`;
    } catch {
      /* An invalid provider address must never become browser navigation. */
    }
    return;
  }

  clear(): void {
    this.generation++;
    for (const principal of this.principals.values()) this.retirePrincipal(principal);
    this.consumed.clear();
    this.pending.clear();
  }

  revokeDevice(deviceId: string): boolean {
    let revoked = false;
    for (const principal of this.principals.values())
      if (principal.deviceId === deviceId) {
        this.devices.endEphemeralDevice(deviceId);
        this.retirePrincipal(principal);
        revoked = true;
      }
    return revoked;
  }

  private retire(token: string): void {
    const grant = this.grants.get(token);
    if (!grant) return;
    this.grants.delete(token);
    clearTimeout(grant.timer);
    grant.principal.tokens.delete(token);
    if (
      ![...grant.principal.tokens].some(
        (key) => (this.grants.get(key)?.expiresAt ?? 0) > Date.now(),
      )
    )
      this.retirePrincipal(grant.principal);
  }

  private retirePrincipal(principal: AccountPrincipal): void {
    if (this.principals.get(principal.key) !== principal) return;
    this.principals.delete(principal.key);
    for (const token of principal.tokens) {
      const grant = this.grants.get(token);
      if (grant) clearTimeout(grant.timer);
      this.grants.delete(token);
    }
    principal.tokens.clear();
    this.devices.removeEphemeralDevice(principal.deviceId);
    this.onRevoke(principal.deviceId);
  }

  private principalCurrent(principal: AccountPrincipal): boolean {
    return (
      this.provider === principal.provider &&
      (!principal.passcodeVersion ||
        principal.provider.acceptsComputerPasscode?.(principal.passcodeVersion) === true) &&
      this.principals.get(principal.key) === principal &&
      principal.expiresAt > Date.now() &&
      this.devices.isEphemeralDevice(principal.deviceId)
    );
  }

  async exchange(handoff: string, clientKind?: "native-app") {
    const provider = this.provider;
    const generation = this.generation;
    const digest = createHash("sha256").update(handoff).digest("hex");
    for (const [key, expiresAt] of this.consumed)
      if (expiresAt <= Date.now()) this.consumed.delete(key);
    if (
      !provider ||
      this.grants.size + this.pending.size >= 128 ||
      this.pending.has(digest) ||
      this.consumed.has(digest)
    )
      throw new Error("Account relay handoff is unavailable");
    this.pending.add(digest);
    try {
      const binding = await provider.redeem(handoff);
      const now = Date.now();
      if (
        this.provider !== provider ||
        this.generation !== generation ||
        !binding ||
        typeof binding !== "object" ||
        binding.clientKind !== clientKind ||
        (binding.gatewayDevice !== undefined &&
          (clientKind !== "native-app" ||
            typeof binding.gatewayDevice !== "string" ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(binding.gatewayDevice))) ||
        (binding.authorizationKind !== "passkey-remote" &&
          !(
            binding.authorizationKind === "gateway-approved" &&
            binding.gatewayDevice &&
            binding.sourceKind === "browser"
          ) &&
          !(
            binding.authorizationKind === "computer-passcode" &&
            binding.sourceKind === "browser" &&
            typeof binding.passcodeVersion === "string" &&
            /^[0-9a-f]{32}$/.test(binding.passcodeVersion) &&
            provider.acceptsComputerPasscode?.(binding.passcodeVersion) === true
          )) ||
        !["browser", "device"].includes(binding.sourceKind) ||
        (binding.sourceKind === "device" &&
          (typeof binding.sourceHostId !== "string" ||
            !binding.sourceHostId ||
            binding.sourceHostId.length > 512 ||
            binding.sourceHostId.includes("\0"))) ||
        ![
          binding.authorizationId,
          binding.accountId,
          binding.rootSessionId,
          binding.hostId,
          binding.environmentId,
          binding.leaseId,
        ].every(
          (value) =>
            typeof value === "string" &&
            value.length > 0 &&
            value.length <= 512 &&
            !value.includes("\0"),
        ) ||
        binding.hostId !== provider.hostId ||
        binding.environmentId !== provider.environmentId ||
        (provider.accountId !== undefined && binding.accountId !== provider.accountId) ||
        !Number.isSafeInteger(binding.expiresAt) ||
        binding.expiresAt <= now ||
        binding.expiresAt > now + MAX_LOCAL_GRANT_MS + DIRECTORY_CLOCK_SKEW_MS
      )
        throw new Error("Account relay handoff target is invalid");
      // A slightly ahead directory clock must not reject a fresh handoff, but
      // local authority still lasts at most ten minutes from this redemption.
      const expiresAt = Math.min(binding.expiresAt, now + MAX_LOCAL_GRANT_MS);
      // Keep the replay fence through the original directory expiry, including
      // the small interval after the capped local grant has expired.
      this.consumed.set(digest, binding.expiresAt);
      this.assertNotRemoved(binding.authorizationId);
      // A fresh directory redemption may continue one logical UV authority.
      // Lease IDs intentionally rotate; all other authority identity fields must match.
      const key =
        binding.gatewayDevice && binding.sourceKind === "browser"
          ? JSON.stringify([
              "gateway",
              provider.accountOrigin,
              binding.accountId,
              binding.gatewayDevice,
              binding.hostId,
              binding.environmentId,
              binding.authorizationId,
            ])
          : JSON.stringify([
              binding.authorizationId,
              binding.accountId,
              binding.rootSessionId,
              binding.hostId,
              binding.environmentId,
              binding.sourceKind,
              binding.sourceHostId ?? null,
              binding.clientKind ?? null,
              binding.authorizationKind,
              binding.passcodeVersion ?? null,
              ...(binding.gatewayDevice ? ["gateway", binding.gatewayDevice] : []),
            ]);
      let principal = this.principals.get(key);
      if (
        principal &&
        (!this.principalCurrent(principal) ||
          !this.devices.renewEphemeralDevice(principal.deviceId, principal.secretHash, expiresAt))
      ) {
        this.retirePrincipal(principal);
        principal = undefined;
      }
      if (!principal) {
        const secretHash = randomBytes(32).toString("base64url");
        const device = this.devices.addEphemeralDevice({
          id:
            (binding.gatewayDevice && binding.sourceKind === "browser" ? "gw." : "") +
            this.deviceId(key),
          name: "Account device session",
          secretHash,
          expiresAt,
          authorizationId: binding.authorizationId,
        });
        principal = {
          provider,
          key,
          deviceId: device.id,
          secretHash,
          expiresAt,
          tokens: new Set(),
          passcodeVersion:
            binding.authorizationKind === "computer-passcode" ? binding.passcodeVersion : undefined,
        };
        this.principals.set(key, principal);
        this.onRestore(device.id);
      } else {
        principal.expiresAt = Math.max(principal.expiresAt, expiresAt);
      }
      const hostAccessToken = randomBytes(32).toString("base64url");
      const timer = setTimeout(() => this.retire(hostAccessToken), expiresAt - now);
      timer.unref();
      principal.tokens.add(hostAccessToken);
      this.grants.set(hostAccessToken, {
        gatewaySocket: clientKind === "native-app" && typeof binding.gatewayDevice === "string",
        principal,
        clientKind,
        expiresAt,
        timer,
      });
      return {
        hostAccessToken,
        ...(binding.gatewayDevice && {
          gatewayDevice: binding.gatewayDevice,
          authorizationId: binding.authorizationId,
          authorizationKind:
            binding.sourceKind === "device" ? "gateway-dispatch" : binding.authorizationKind,
        }),
        deviceId: principal.deviceId,
        secretHash: principal.secretHash,
        expiresAt,
        hostId: binding.hostId,
        environmentId: binding.environmentId,
      };
    } finally {
      // A retired generation cannot release a newer redemption of the same handoff.
      if (this.generation === generation) this.pending.delete(digest);
    }
  }

  private assertNotRemoved(authorizationId: string): void {
    let removed: boolean;
    try {
      removed = this.devices.isAuthorizationRemoved(authorizationId);
    } catch (error) {
      throw new AccountAuthorizationRefused(false, { cause: error });
    }
    if (removed) throw new AccountAuthorizationRefused(true);
  }

  capture(
    request: IncomingMessage,
    clientKind?: "native-app",
  ): CapturedAccountRelayAccess | undefined {
    if (
      clientKind &&
      (request.headers.cookie !== undefined ||
        request.headers["x-codeshell-host-access"] === undefined)
    )
      return;
    const token = requestToken(request);
    if (!token) return;
    const grant = this.grants.get(token);
    if (!grant || grant.clientKind !== clientKind) return;
    const isAuthorized = () =>
      this.principalCurrent(grant.principal) &&
      this.grants.get(token) === grant &&
      grant.expiresAt > Date.now();
    if (!isAuthorized()) {
      if (!this.principalCurrent(grant.principal)) this.retirePrincipal(grant.principal);
      else this.retire(token);
      return;
    }
    return {
      ...(grant.clientKind ? { clientKind: grant.clientKind } : {}),
      deviceId: grant.principal.deviceId,
      ...(grant.gatewaySocket && { gatewaySocket: true, gatewayIdentity: grant.principal }),
      isAuthorized,
      isCapabilityAuthorized: () => this.principalCurrent(grant.principal),
    };
  }

  /** A browser restores only this short-lived identity, never a durable pairing. */
  browserCredential(request: IncomingMessage) {
    if (!hasAccountRelayCookie(request)) return;
    const access = this.capture(request);
    const token = requestToken(request);
    const grant = token && this.grants.get(token);
    if (!access || !grant || !access.isAuthorized()) return;
    return {
      ...(grant.clientKind ? { clientKind: grant.clientKind } : {}),
      deviceId: grant.principal.deviceId,
      secretHash: grant.principal.secretHash,
      expiresAt: grant.expiresAt,
      hostId: grant.principal.provider.hostId,
      environmentId: grant.principal.provider.environmentId,
      accountEntryUrl: this.accountEntryUrl,
    };
  }

  releaseGateway(identity: object) {
    for (const principal of this.principals.values())
      if (principal === identity) this.retirePrincipal(principal);
  }

  revokeRequest(request: IncomingMessage, clientKind?: "native-app"): void {
    const token = requestToken(request);
    if (token && this.capture(request, clientKind)) {
      const { principal } = this.grants.get(token)!;
      this.devices.endEphemeralDevice(principal.deviceId);
      this.retirePrincipal(principal);
    }
  }

  async projects(access: CapturedAccountRelayAccess) {
    const provider = this.provider;
    if (!provider || !access.isAuthorized()) throw new Error("Account relay access expired");
    const projects = await provider.listProjects();
    if (this.provider !== provider || !access.isAuthorized())
      throw new Error("Account relay access expired");
    return { hostId: provider.hostId, environmentId: provider.environmentId, projects };
  }
}

export async function readRelayHandoff(request: IncomingMessage): Promise<string> {
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json")
    throw new Error("Invalid relay handoff");
  const declared = Number(request.headers["content-length"] ?? 0);
  if (!Number.isFinite(declared) || declared > 8192) throw new Error("Invalid relay handoff");
  const chunks: Buffer[] = [];
  let bytes = 0;
  const timeout = setTimeout(() => request.destroy(), 10_000);
  timeout.unref();
  try {
    for await (const chunk of request) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 8192) throw new Error("Invalid relay handoff");
      chunks.push(Buffer.from(chunk));
    }
    const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).length !== 1 ||
      !("handoff" in input) ||
      typeof input.handoff !== "string" ||
      !/^[A-Za-z0-9_-]{32,4096}$/.test(input.handoff)
    )
      throw new Error("Invalid relay handoff");
    return input.handoff;
  } finally {
    clearTimeout(timeout);
  }
}
