import { phoneText } from "./phone-messages";
import type { WebsiteComputer } from "@codeshell/account-ui/website-devices";
import type { HostTarget } from "./host-target";
import type { AccountRelayBootstrapCredential } from "@codeshell/web/lib/accountRelayBootstrap";

// Only the exact object passed from the successful exchange to installHostPlatform
// can use its result. Never put a credential on a navigation target or in storage.
const firstConnections = new WeakMap<
  HostTarget,
  {
    credential: AccountRelayBootstrapCredential;
    origin: string;
    environmentId: string;
    until: number;
  }
>();

export function takeRelayCredential(target: HostTarget) {
  const initial = firstConnections.get(target);
  firstConnections.delete(target);
  if (
    initial &&
    initial.origin === target.origin &&
    initial.environmentId === target.relay?.environmentId &&
    Date.now() < initial.until &&
    shortLived(initial.credential.expiresAt)
  )
    return initial.credential;
}

function shortLived(expiry: unknown): boolean {
  const now = Date.now();
  return (
    typeof expiry === "number" &&
    Number.isSafeInteger(expiry) &&
    expiry > now &&
    expiry <= now + 630_000
  );
}

/** A relay claim failed; `status` is the HTTP status, absent for an invalid answer. */
export class RelayClaimError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** This phone was deleted on the computer. */
    readonly removed = false,
  ) {
    super(message);
  }
}

/** Claim the selected computer using only host-only HttpOnly cookies. */
export async function claimNativeRelay(
  host: WebsiteComputer,
  claimUrl: string,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<HostTarget> {
  const ticket = new URL(claimUrl);
  if (
    ticket.protocol !== "https:" ||
    ticket.href !== host.publicOrigin + "/__relay/claim" + ticket.hash ||
    !opaque(ticket.hash.slice(1))
  )
    throw new RelayClaimError(phoneText("invalidComputerAccessLink"));
  const post = relayPost(host, request, signal);
  const claim = await post("/__relay/claim", { ticket: ticket.hash.slice(1), delivery: "cookie" });
  return exchange(host, claim, post);
}

/**
 * Continue the authorization whose cookies this phone still holds, as a
 * running connection does. `undefined` when it is refused or not a grant for
 * this computer: the caller then claims it anew. Anything that may pass, such
 * as a computer that is restarting, fails instead: a new claim is a new identity.
 */
export async function resumeNativeRelay(
  host: WebsiteComputer,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<HostTarget | undefined> {
  const post = relayPost(host, request, signal);
  try {
    return await exchange(host, await post("/__relay/session/resume", {}), post);
  } catch (error) {
    signal.throwIfAborted();
    // An answer that is no grant, or a definite refusal.
    if (error instanceof SyntaxError) return undefined;
    if (error instanceof RelayClaimError) {
      const { status } = error;
      if (status === undefined || (status < 500 && status !== 408 && status !== 429))
        return undefined;
      if (status !== 408) throw error;
    }
    // Each fetch names an unreachable network differently; status 0 means the same everywhere.
    throw new RelayClaimError(phoneText("computerOpenFailed"), 0);
  }
}

const opaque = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

function relayPost(host: WebsiteComputer, request: typeof fetch, signal: AbortSignal) {
  return async (path: string, body: object) => {
    const response = await request(path, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      signal,
      headers: { "Content-Type": "application/json", Origin: host.publicOrigin },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const refusal = await response.json().catch(() => undefined);
      const removed = refusal?.authorizationRemoved === true;
      throw new RelayClaimError(
        phoneText(removed ? "phoneRemoved" : "computerAccessExpired"),
        response.status,
        removed,
      );
    }
    const value = await response.json();
    signal.throwIfAborted();
    return value;
  };
}

async function exchange(
  host: WebsiteComputer,
  claim: { handoff?: unknown; expiresAt?: unknown } | null,
  post: ReturnType<typeof relayPost>,
): Promise<HostTarget> {
  if (!opaque(claim?.handoff) || !shortLived(claim.expiresAt))
    throw new RelayClaimError(phoneText("invalidComputerGrant"));
  const grant = await post("/api/v1/relay/session", { handoff: claim.handoff });
  if (
    grant?.hostId !== host.hostId ||
    grant?.environmentId !== host.environmentId ||
    !opaque(grant.secretHash) ||
    typeof grant.deviceId !== "string" ||
    !grant.deviceId ||
    grant.deviceId.length > 512 ||
    !shortLived(grant.expiresAt)
  )
    throw new RelayClaimError(phoneText("wrongComputerGrant"));
  const target = {
    origin: host.publicOrigin,
    relay: { name: host.name, environmentId: host.environmentId },
  };
  const { deviceId, secretHash, expiresAt } = grant;
  firstConnections.set(target, {
    origin: host.publicOrigin,
    environmentId: host.environmentId,
    until: Math.min(Date.now() + 15_000, expiresAt - 30_000),
    credential: { deviceId, secretHash, expiresAt },
  });
  return target;
}
