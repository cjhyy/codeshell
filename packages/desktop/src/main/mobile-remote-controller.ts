import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import type {
  AccountRelayBinding,
  AccountRelayAccessProvider,
} from "@cjhyy/code-shell-server/mobile-remote";
import {
  localMobileGateway,
  type MobileGateway,
  type NativeGatewayResources,
  type MobilePair,
} from "./mobile-gateway.js";
import {
  createDeviceRelayConnector,
  environmentIdentity,
  type DeviceRelayConnector,
} from "@cjhyy/code-shell-server/remote-relay";
import {
  COMPUTER_PASSCODE_MIN_LENGTH,
  type DesktopRelayEnrollment,
  type DesktopRelayState,
  type DesktopRelayStatus,
  type DesktopTrustedPhone,
  type DesktopTrustedPhones,
  type DesktopTrustedPhonesRequest,
} from "../shared/device-relay.js";
import type {
  MobileRemoteGatewayStatus,
  MobileRemoteOpenResult,
} from "./im-gateway-control-server.js";
import {
  enrollRelayComputer,
  enrollAccountRelayComputer,
  validateRelayEnrollment,
} from "./device-relay-enrollment.js";
import {
  validPasscodeVerifier,
  type RelayPasscodeVerifier,
  type RelayRegistration,
} from "./device-relay-store.js";
import {
  GrantSaveRetry,
  grantFailure,
  type GrantStorage,
} from "@cjhyy/code-shell-core/internal/storage";
import type { CloudAccountManager } from "./cloud-account-manager.js";
import {
  CloudAccountHttpError,
  createCloudAccountTransport,
  type CloudAccountTransport,
} from "./cloud-account-http.js";
import { validCloudAccountGrant } from "./cloud-account-store.js";
import { dlog } from "./desktop-logger.js";
import { RemoteAccessChoice } from "./remote-access-choice.js";

/** One owner for all three transports. Stop fences pending starts/enrollment immediately. */
export class MobileRemoteController {
  private queue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private operation = new AbortController();
  private connector?: DeviceRelayConnector;
  private registration?: RelayRegistration;
  private loaded = false;
  private loading?: Promise<void>;
  private grantWrites: Promise<void> = Promise.resolve();
  private readonly unsaved = new GrantSaveRetry(
    () => this.saveAgain(),
    (event, detail) => dlog("main", `mobile.account_relay.${event}`, detail),
  );
  private readonly remoteAccessChoice: RemoteAccessChoice;
  private loadFailed = false;
  private state: DesktopRelayState = "unregistered";
  private disposed = false;
  private deviceRefresh?: Promise<string>;
  private deviceRefreshResponse?: Promise<unknown>;
  private deviceAuthority = 0;
  private autoActivation?: Promise<void>;
  private availabilityMessage?: string;
  private autoRetry?: ReturnType<typeof setTimeout>;
  private accountEnrollment?: { origin: string; accountId: string };
  private passcodeLease?: string;
  private passcodeVersion?: string;
  private configuringPasscode = false;
  private pairingIssued: number[] = [];
  private readonly gateway: MobileGateway;
  constructor(
    private readonly deps: ({ gateway: MobileGateway } | NativeGatewayResources) & {
      store: GrantStorage<RelayRegistration>;
      environmentDir: string;
      confirmDevice?: (name: string, deviceId: string) => Promise<boolean>;
      changed: (status: DesktopRelayStatus) => void;
      account?: Pick<CloudAccountManager, "status" | "capabilities" | "getCredential">;
      accountRequest?: CloudAccountTransport;
      connectorFactory?: typeof createDeviceRelayConnector;
      autoRetryDelayMs?: number;
      listProjects?: () => Promise<Array<{ id: string; name: string; path: string }>>;
      now?: () => number;
    },
  ) {
    this.remoteAccessChoice = new RemoteAccessChoice(deps.environmentDir);
    this.gateway = "gateway" in deps ? deps.gateway : localMobileGateway(deps);
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }
  private load(): Promise<void> | undefined {
    if (this.loading || (this.loaded && !this.loadFailed)) return this.loading;
    this.loaded = true;
    const receive = (registration: RelayRegistration | undefined) => {
      this.registration = registration;
      this.loadFailed = false;
      this.state = registration ? "stopped" : "unregistered";
    };
    const fail = (error: unknown) => {
      this.loadFailed = true;
      this.state = "storage-error";
      dlog("main", "mobile.account_relay.load_failed", grantFailure(error));
    };
    try {
      const initial = this.deps.store.load();
      if (initial instanceof Promise) {
        this.loading = initial.then(receive, fail).finally(() => {
          if (!this.disposed) this.publish(this.state);
          this.loading = undefined;
        });
        return this.loading;
      }
      receive(initial);
    } catch (error) {
      fail(error);
    }
  }

  private writeGrant(
    assertCurrent: () => void,
    build: () => RelayRegistration,
    save: GrantStorage<RelayRegistration>["save"] = async (grant, check) => {
      await this.deps.store.save(grant, check);
      this.unsaved.saved();
    },
  ) {
    const write = this.grantWrites.then(async () => {
      assertCurrent();
      const next = build();
      await save(next, assertCurrent);
      assertCurrent();
      this.registration = next;
      return next;
    });
    this.grantWrites = write.then(
      () => {},
      () => {},
    );
    return write;
  }
  /** Save a rotated credential; when that fails, use it from memory and write it again later. */
  private readonly keepRotatedGrant: GrantStorage<RelayRegistration>["save"] = (grant, check) =>
    this.unsaved.keep(async () => this.deps.store.save(grant, check), check);
  private saveAgain() {
    const authority = this.deviceAuthority;
    const hostId = this.registration?.hostId;
    return this.writeGrant(
      () => {
        if (!hostId || authority !== this.deviceAuthority || this.registration?.hostId !== hostId)
          throw new Error("电脑授权已变更。");
      },
      () => this.registration!,
      this.keepRotatedGrant,
    );
  }
  /** Before quitting: rejects while a rotated credential is still unsaved. */
  async savePendingGrant(): Promise<void> {
    await this.deviceRefresh?.catch(() => {});
    await this.unsaved.flush();
    if (this.unsaved.pending) throw new Error("电脑授权尚未保存，请检查磁盘空间后重试。");
  }

  relayStatus(): DesktopRelayStatus {
    this.load();
    return this.relaySnapshot();
  }
  private relaySnapshot(): DesktopRelayStatus {
    const data = this.registration;
    return {
      state: this.state,
      registered: !!data,
      computerPasscodeEnabled: !!this.passcodeVersion && this.state === "ready",
      ...(this.availabilityMessage ? { message: this.availabilityMessage } : {}),
      ...(data
        ? {
            relayOrigin: data.relayOrigin,
            publicOrigin: data.publicOrigin,
            hostId: data.hostId,
            environmentId: data.environmentId,
            name: data.name,
            ...(data.accountId
              ? {
                  accountId: data.accountId,
                  remoteAccessEnabled: data.remoteAccessEnabled === true,
                  ...(data.remoteAccessEnabled !== true && this.remoteAccessChoice.allowed(data)
                    ? { remoteAccessNeedsConsent: true as const }
                    : {}),
                }
              : {}),
          }
        : {}),
    };
  }
  /** The passcode version phones may use right now, for a gateway in another process. */
  computerPasscodeVersion(): string | undefined {
    return this.state === "ready" ? this.passcodeVersion : undefined;
  }
  private publish(state: DesktopRelayState) {
    this.state = state;
    try {
      this.deps.changed(this.relaySnapshot());
    } catch {
      // Renderer shutdown cannot retain transport or credential authority.
    }
  }
  private invalidate() {
    this.passcodeVersion = undefined;
    this.passcodeLease = undefined;
    this.generation++;
    this.operation.abort();
    this.operation = new AbortController();
    // close() fences before awaiting its owned sockets; Host stop aborts its target too.
    void this.connector?.close().catch(() => {});
  }
  private async closeTransport() {
    const connector = this.connector;
    this.connector = undefined;
    try {
      await connector?.close();
    } finally {
      await this.gateway.close();
    }
    if (this.registration && this.state !== "storage-error") this.publish("stopped");
  }
  enroll(input: DesktopRelayEnrollment, authorized: () => boolean): Promise<DesktopRelayStatus> {
    validateRelayEnrollment(input);
    clearTimeout(this.autoRetry);
    this.deviceAuthority++;
    this.deviceRefresh = undefined;
    this.deviceRefreshResponse = undefined;
    this.invalidate();
    const generation = this.generation;
    const signal = this.operation.signal;
    return this.serial(async () => {
      if (this.disposed || generation !== this.generation || !authorized())
        throw new Error("登记已取消。");
      await this.closeTransport();
      await this.load();
      await this.deps.store.preflight();
      const environmentId = await environmentIdentity(this.deps.environmentDir);
      if (signal.aborted || !authorized()) throw new Error("登记已取消。");
      // Re-enrollment rotates the server credential. Forget the old value before
      // sending; an ambiguous response must never resurrect invalid authority.
      this.deps.store.forget();
      this.registration = undefined;
      this.unsaved.drop();
      this.publish("unregistered");
      let result: RelayRegistration | undefined;
      try {
        if (input.authorization === "account") {
          const account = this.deps.account?.status();
          if (
            account?.state !== "signed-in" ||
            !account.account ||
            account.origin !== input.relayOrigin
          )
            throw new Error("请先登录同一云服务的账号。");
          this.accountEnrollment = { origin: account.origin, accountId: account.account.id };
          const token = await this.deps.account!.getCredential(
            account.origin,
            account.account.id,
            signal,
          );
          result = await enrollAccountRelayComputer(
            input,
            environmentId,
            token,
            account.account.id,
            signal,
            this.deps.accountRequest ?? createCloudAccountTransport(),
          );
        } else result = await enrollRelayComputer(input, environmentId, signal);
        if (signal.aborted || !authorized()) throw new Error("登记已取消。");
        await this.writeGrant(
          () => {
            if (signal.aborted || !authorized()) throw new Error("登记已取消。");
          },
          () => result!,
        );
        this.publish("stopped");
        return this.relayStatus();
      } catch {
        if (result?.accountId) void this.revokeAccountDevice(result);
        throw new Error(
          input.authorization === "account"
            ? "电脑登记未保存，请检查云账号和网络后重新登记；连接已停止。"
            : "登记未保存。请在目录页面生成新票据并重新登记；当前电脑连接已停止。",
        );
      } finally {
        this.accountEnrollment = undefined;
      }
    });
  }
  /** Login/resume binds this computer. Only the separately saved opt-in permits remote access. */
  activateAccountRelay(
    identity: { origin: string; accountId: string },
    authorized: () => boolean,
  ): Promise<void> {
    if (this.autoActivation) {
      const generation = this.generation;
      return this.autoActivation.then(() => {
        if (generation === this.generation && authorized())
          return this.activateAccountRelay(identity, authorized);
      });
    }
    const pending = this.activateAccountRelayOnce(identity, authorized);
    this.autoActivation = pending;
    void pending
      .finally(() => {
        if (this.autoActivation === pending) this.autoActivation = undefined;
      })
      .catch(() => {});
    return pending;
  }
  private async activateAccountRelayOnce(
    identity: { origin: string; accountId: string },
    authorized: () => boolean,
  ) {
    clearTimeout(this.autoRetry);
    const account = this.deps.account;
    const activationGeneration = this.generation;
    const current = () => {
      if (activationGeneration !== this.generation || this.disposed) return false;
      const actual = account?.status();
      return (
        authorized() &&
        actual?.state === "signed-in" &&
        actual.origin === identity.origin &&
        actual.account?.id === identity.accountId
      );
    };
    if (!account || !current()) return;
    // A stop may have closed the listener but still be saving the opt-out.
    await this.queue;
    if (!current()) return;
    let retryNetworkFailure = false;
    await this.load();
    if (!current()) return;
    // Focus/account refresh may run while the connector is retrying. Its Host
    // and short-lived viewer grants remain valid; replacing them here would
    // turn a transient transport failure into a new authorization requirement.
    if (
      this.registration?.relayOrigin === identity.origin &&
      this.registration.accountId === identity.accountId &&
      this.registration.remoteAccessEnabled === true &&
      this.connector &&
      this.gateway.status().mode === "relay" &&
      ["ready", "connecting", "disconnected"].includes(this.state)
    )
      return;
    this.availabilityMessage = undefined;
    try {
      retryNetworkFailure = true;
      const capabilities = await account.capabilities(identity.origin);
      retryNetworkFailure = false;
      if (!current()) return;
      if (!capabilities.relay?.enabled || capabilities.relay.directoryOrigin !== identity.origin) {
        this.availabilityMessage = "当前账号服务尚未提供设备中继，请升级服务；本地工作仍可使用。";
        this.publish("unavailable");
        throw new Error(this.availabilityMessage);
      }
      const environmentId = await environmentIdentity(this.deps.environmentDir);
      if (!current()) return;
      const saved = this.registration;
      if (
        saved &&
        (saved.relayOrigin !== identity.origin || saved.accountId !== identity.accountId)
      ) {
        // Login has already retired the previous account; never silently overwrite legacy authority.
        if (!saved.accountId) throw new Error("本机已有独立中继登记，请先移除后使用账号协作。");
        await this.retireAccountRelay({ origin: saved.relayOrigin, accountId: saved.accountId });
      }
      if (!current()) return;
      if (!this.registration) {
        await this.deps.store.preflight();
        if (!current()) return;
        this.accountEnrollment = identity;
        const generation = this.generation;
        const signal = this.operation.signal;
        retryNetworkFailure = true;
        const credential = await account.getCredential(identity.origin, identity.accountId, signal);
        const result = await enrollAccountRelayComputer(
          {
            relayOrigin: identity.origin,
            authorization: "account",
            name: hostname().slice(0, 80) || "我的电脑",
          },
          environmentId,
          credential,
          identity.accountId,
          signal,
          this.deps.accountRequest ?? createCloudAccountTransport(),
          true,
        );
        retryNetworkFailure = false;
        if (!current() || generation !== this.generation || signal.aborted) {
          void this.revokeAccountDevice(result);
          return;
        }
        try {
          await this.writeGrant(
            () => {
              if (!current() || generation !== this.generation || signal.aborted)
                throw new Error("登记已取消。");
            },
            () => result,
          );
        } catch (error) {
          void this.revokeAccountDevice(result);
          throw error;
        }
        this.publish("stopped");
      }
      if (this.registration?.environmentId !== environmentId)
        throw new Error("本机设备身份与已有登记不匹配。");
      if (!current()) return;
      if (this.registration.remoteAccessEnabled !== true) {
        this.publish("stopped");
        return;
      }
      // Do not replace a running LAN/tunnel server when the user explicitly selected that transport.
      const active = this.gateway.status();
      if (active.running && active.mode !== "relay") {
        this.availabilityMessage =
          "账号已登录；请先停止当前局域网或临时公网连接，再开启账号远程访问。";
        this.publish("unavailable");
        throw new Error(this.availabilityMessage);
      }
      retryNetworkFailure = true;
      await this.start({ mode: "relay" });
    } catch (error) {
      // A missing local grant and a revoked computer require different recovery actions.
      // Neither permits replacing the existing registration on a timer.
      const code = error instanceof CloudAccountHttpError ? error.code : undefined;
      const unauthorized =
        this.state === "unauthorized" ||
        code === "device_credential_required" ||
        (error instanceof CloudAccountHttpError && [401, 403].includes(error.status));
      if (current()) {
        this.availabilityMessage ??=
          code === "device_credential_required"
            ? "这台电脑的旧授权仍然有效，但本机缺少凭据。请在这台电脑上退出登录，重新登录同一账号，再开启远程访问。"
            : code === "computer_revoked"
              ? "这台电脑的授权已被撤销，需要用通行密钥验证身份后重新登记。"
              : "暂时无法连接账号服务，正在自动重试。请检查网络和系统安全存储。";
        this.publish(
          this.loadFailed ? "storage-error" : unauthorized ? "unauthorized" : "unavailable",
        );
      }
      if (
        current() &&
        retryNetworkFailure &&
        (!this.registration || this.registration.accountId === identity.accountId) &&
        !unauthorized &&
        (!(error instanceof CloudAccountHttpError) ||
          error.status === 429 ||
          error.status >= 500) &&
        !this.loadFailed
      ) {
        this.autoRetry = setTimeout(
          () => {
            if (current()) void this.activateAccountRelay(identity, authorized).catch(() => {});
          },
          Math.max(1, this.deps.autoRetryDelayMs ?? 30_000),
        );
        this.autoRetry.unref?.();
      }
      throw error;
    } finally {
      if (this.accountEnrollment === identity) this.accountEnrollment = undefined;
    }
  }
  /** The private source proof binds dispatch rights to this registered computer as well as the root account. */
  async accountRelaySource(identity: { origin: string; accountId: string }, signal: AbortSignal) {
    await this.load();
    const saved = this.registration;
    if (!saved || saved.relayOrigin !== identity.origin || saved.accountId !== identity.accountId)
      throw new Error("正在同步这台电脑的账号，请稍后重试。联网后会自动完成。");
    const sourceDeviceCredential = await this.accountDeviceCredential(signal);
    signal.throwIfAborted();
    if (this.registration?.hostId !== saved.hostId) throw new Error("本机设备授权已更换。");
    return { sourceHostId: saved.hostId, sourceDeviceCredential };
  }
  async configureComputerPasscode(passcode: string | null, document?: AbortSignal) {
    const leaseId = this.passcodeLease,
      registration = this.registration;
    if (this.configuringPasscode || this.state !== "ready" || !registration?.accountId || !leaseId)
      throw new Error("请先开启并连接这台电脑的账号远程访问。");
    if (
      passcode !== null &&
      (typeof passcode !== "string" ||
        passcode.length < COMPUTER_PASSCODE_MIN_LENGTH ||
        passcode.length > 128)
    )
      throw new Error(`电脑访问口令需要 ${COMPUTER_PASSCODE_MIN_LENGTH} 至 128 个字符。`);
    const signal = document
      ? AbortSignal.any([this.operation.signal, document])
      : this.operation.signal;
    this.configuringPasscode = true;
    try {
      signal.throwIfAborted();
      // Retire the old restart choice before changing the relay. A failed write
      // leaves the original choice visible and the operation can be retried.
      if (registration.computerPasscode)
        await this.savePasscodeVerifier(undefined, registration.hostId);
      this.passcodeVersion = undefined;
      signal.throwIfAborted();
      if (this.passcodeLease !== leaseId) throw new Error("电脑已重新连接，请重试。");
      const version = randomBytes(16).toString("hex"),
        salt = randomBytes(16).toString("hex");
      const hash =
        passcode === null
          ? null
          : await new Promise<Buffer>((resolve, reject) =>
              scrypt(
                passcode,
                salt,
                32,
                { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
                (error, digest) => (error ? reject(error) : resolve(digest)),
              ),
            );
      const token = await this.accountDeviceCredential(signal);
      signal.throwIfAborted();
      if (this.passcodeLease !== leaseId) throw new Error("电脑已重新连接，请重试。");
      const result = await (this.deps.accountRequest ?? createCloudAccountTransport())({
        origin: registration.relayOrigin,
        path: "/api/v1/remote-hosts/computer-passcode",
        token,
        body: hash
          ? {
              leaseId,
              enabled: true,
              resumeOnReconnect: true,
              version,
              salt,
              hash: hash.toString("hex"),
            }
          : { leaseId, enabled: false },
        signal,
      });
      signal.throwIfAborted();
      if (this.passcodeLease !== leaseId || (result as { ok?: boolean })?.ok !== true)
        throw new Error("电脑口令尚未生效，请重试。");
      this.passcodeVersion = hash ? version : undefined;
      // Keep only the verifier the relay already holds, so a restarted app can
      // re-register it and phones that remember the passcode keep working.
      if (hash)
        await this.savePasscodeVerifier(
          { version, salt, hash: hash.toString("hex") },
          registration.hostId,
        );
      return this.passcodeVersion ?? null;
    } finally {
      this.configuringPasscode = false;
      this.publish(this.state);
    }
  }
  /**
   * Phones the relay keeps trusted through this computer's passcode, read and
   * revoked with the computer's own device credential. A relay without the
   * endpoint reports `supported: false` instead of an error.
   */
  async trustedPhones(
    request: DesktopTrustedPhonesRequest = {},
    document?: AbortSignal,
  ): Promise<DesktopTrustedPhones> {
    await this.load();
    const registration = this.registration;
    if (!registration?.accountId) throw new Error("请先开启这台电脑的账号远程访问。");
    const signal = document
      ? AbortSignal.any([this.operation.signal, document])
      : this.operation.signal;
    const send = async (method: "GET" | "POST", body?: { revoke: string }) => {
      const token = await this.accountDeviceCredential(signal);
      signal.throwIfAborted();
      if (this.registration?.hostId !== registration.hostId)
        throw new Error("本机设备授权已更换。");
      return (this.deps.accountRequest ?? createCloudAccountTransport())({
        origin: registration.relayOrigin,
        path: "/api/v1/remote-hosts/trusted-phones",
        method,
        token,
        ...(body ? { body } : {}),
        signal,
      });
    };
    const list = async () => trustedPhoneList(await send("GET"));
    try {
      const targets = request.revokeAll
        ? (await list()).map((phone) => phone.id)
        : request.revoke
          ? [request.revoke]
          : [];
      for (const id of targets) await send("POST", { revoke: id });
      return { supported: true, phones: await list() };
    } catch (error) {
      if (trustedPhonesUnsupported(error)) return { supported: false };
      throw error;
    }
  }
  private async savePasscodeVerifier(
    verifier: RelayPasscodeVerifier | undefined,
    hostId: string,
  ): Promise<void> {
    try {
      await this.writeGrant(
        () => {
          if (this.registration?.hostId !== hostId) throw new Error("设备授权已更换。");
        },
        () => {
          const next: RelayRegistration = { ...this.registration! };
          if (verifier) next.computerPasscode = verifier;
          else delete next.computerPasscode;
          return next;
        },
      );
    } catch {
      dlog("main", "mobile.account_relay.passcode_save_failed", {});
      throw new Error(
        verifier
          ? "新口令已生效，但未能保存。请检查磁盘和系统安全存储，重启前重新设置。"
          : "未能保存口令变更，原口令仍可能有效。请检查磁盘和系统安全存储后重试。",
      );
    }
  }
  private async checkRestoredPasscode(leaseId: string, version: string, signal: AbortSignal) {
    const registration = this.registration;
    if (!registration?.accountId) return;
    const request = this.deps.accountRequest ?? createCloudAccountTransport();
    const current = () =>
      !signal.aborted && this.passcodeLease === leaseId && this.passcodeVersion === version;
    try {
      const token = await this.accountDeviceCredential(signal);
      const result = await request({
        origin: registration.relayOrigin,
        path: "/api/v1/remote-hosts/computer-passcode/status",
        token,
        body: { leaseId, version },
        signal,
      });
      if (!current() || (result as { enabled?: boolean })?.enabled !== false) return;
      // A relay restart or app restart lost the relay's copy: re-register the
      // saved verifier so phones that remember the passcode are not asked again.
      const saved = this.registration?.computerPasscode;
      let restored = false;
      if (saved?.version === version && validPasscodeVerifier(saved)) {
        try {
          const configured = await request({
            origin: registration.relayOrigin,
            path: "/api/v1/remote-hosts/computer-passcode",
            token: await this.accountDeviceCredential(signal),
            body: { leaseId, enabled: true, resumeOnReconnect: true, ...saved },
            signal,
          });
          restored = (configured as { ok?: boolean })?.ok === true;
        } catch (error) {
          // A transient failure keeps the saved choice for the next reconnect.
          if (!(error instanceof CloudAccountHttpError) || error.status >= 500) return;
        }
      }
      dlog("main", "mobile.account_relay.passcode_restored", { restored });
      if (current() && !restored) {
        this.passcodeVersion = undefined;
        this.publish(this.state);
      }
    } catch {
      /* A transient directory failure does not change the owner's choice. */
    }
  }
  private accountAccess(): AccountRelayAccessProvider | undefined {
    const registration = this.registration;
    if (!registration?.accountId) return;
    return {
      hostId: registration.hostId,
      environmentId: registration.environmentId,
      accountId: registration.accountId,
      accountOrigin: registration.relayOrigin,
      listProjects: this.deps.listProjects ?? (async () => []),
      redeemPairing: async (pairingChallenge, proof) => {
        const signal = this.operation.signal,
          leaseId = this.passcodeLease;
        if (
          !leaseId ||
          this.state !== "ready" ||
          ![pairingChallenge, proof].every(
            (v) => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v),
          )
        )
          throw Error("配对已过期");
        const token = await this.accountDeviceCredential(signal);
        const value = (await (this.deps.accountRequest ?? createCloudAccountTransport())({
          origin: registration.relayOrigin,
          path: "/api/v1/gateway/pairings/redeem",
          token,
          body: { pairingChallenge, proof, leaseId },
          signal,
        })) as Record<string, unknown>;
        signal.throwIfAborted();
        if (
          this.passcodeLease !== leaseId ||
          value?.leaseId !== leaseId ||
          value.hostId !== registration.hostId ||
          value.environmentId !== registration.environmentId ||
          value.accountId !== registration.accountId ||
          typeof value.authorizationId !== "string"
        )
          throw Error("配对目标已更换");
        return value.authorizationId;
      },
      acceptsComputerPasscode: (version) =>
        version === this.passcodeVersion && this.state === "ready",
      redeem: async (handoff) => {
        try {
          const signal = this.operation.signal;
          const credential = await this.accountDeviceCredential(signal);
          const value = await (this.deps.accountRequest ?? createCloudAccountTransport())({
            origin: registration.relayOrigin,
            path: "/api/v1/remote-hosts/handoffs/redeem",
            token: credential,
            body: {
              handoff,
              hostId: registration.hostId,
              environmentId: registration.environmentId,
            },
            signal,
          });
          signal.throwIfAborted();
          if (this.registration?.hostId !== registration.hostId)
            throw new Error("设备授权已更换。");
          const binding =
            value && typeof value === "object"
              ? (value as Partial<AccountRelayBinding>)
              : undefined;
          // Only timing and a target-match boolean; never persist handoffs,
          // credentials, binding identifiers, response bodies, or error text.
          dlog("main", "mobile.account_relay.redeem_received", {
            ...(Number.isSafeInteger(binding?.expiresAt)
              ? { expiresInMs: binding!.expiresAt! - Date.now() }
              : {}),
            targetMatches:
              binding?.hostId === registration.hostId &&
              binding?.environmentId === registration.environmentId &&
              binding?.accountId === registration.accountId,
          });
          if (
            binding?.authorizationKind === "computer-passcode" &&
            (!this.passcodeVersion ||
              this.passcodeVersion !== binding.passcodeVersion ||
              this.passcodeLease !== binding.leaseId)
          )
            throw new Error("电脑口令授权已结束。");
          return value as AccountRelayBinding;
        } catch (error) {
          dlog("main", "mobile.account_relay.redeem_failed", {
            ...(error instanceof CloudAccountHttpError &&
            Number.isInteger(error.status) &&
            error.status >= 100 &&
            error.status <= 599
              ? { status: error.status }
              : {}),
          });
          throw error;
        }
      },
    };
  }
  forget(): Promise<void> {
    // A cold process still owns a persisted device grant. Unreadable storage
    // leaves no credential to revoke, but must not prevent deleting local state.
    const loading = this.load();
    const refresh = this.deviceRefreshResponse;
    clearTimeout(this.autoRetry);
    this.deviceAuthority++;
    this.deviceRefresh = undefined;
    this.deviceRefreshResponse = undefined;
    this.invalidate();
    return this.serial(async () => {
      if (loading) await loading;
      const previous = this.registration;
      await this.closeTransport();
      if (previous?.accountId) this.rememberRemoteAccess(previous, false);
      this.registration = undefined;
      this.unsaved.drop();
      this.loaded = true;
      this.loadFailed = false;
      try {
        this.deps.store.forget();
        this.publish("unregistered");
      } catch {
        this.publish("storage-error");
        throw new Error("无法移除本机登记，请检查文件权限后重试。");
      } finally {
        if (previous?.accountId) void this.revokeAccountDevice(previous, refresh);
      }
    });
  }
  start(
    opts?: { mode?: "lan" | "tunnel" | "relay" },
    document?: AbortSignal,
  ): Promise<MobileRemoteOpenResult> {
    const mode = opts?.mode ?? "lan";
    if (!["lan", "tunnel", "relay"].includes(mode))
      return Promise.reject(new Error("无效的远程连接方式。"));
    const generation = this.generation;
    const signal = document
      ? AbortSignal.any([document, this.operation.signal])
      : this.operation.signal;
    return this.serial(async () => {
      if (this.disposed || signal.aborted || generation !== this.generation)
        throw new Error("远程启动已取消。");
      await this.load();
      signal.throwIfAborted();
      await this.saveRemoteAccessPreference(mode === "relay", signal);
      signal.throwIfAborted();
      const existing = this.status();
      if (existing.running && existing.mode === mode && existing.url) {
        return { url: existing.url, ...(await this.pairingUrl()), mode };
      }
      await this.closeTransport();
      if (signal.aborted) throw new Error("远程启动已取消。");
      try {
        if (mode === "relay" && !this.registration)
          throw new Error("正在同步这台电脑的账号，请稍后重试。联网后会自动完成。");
        await this.gateway.start(
          mode,
          mode === "relay" ? this.accountAccess() : undefined,
          signal,
          this.registration?.publicOrigin,
        );
        signal.throwIfAborted();
        if (mode === "relay") {
          await this.ensureRelayContinuity(signal);
          await this.connectRelay(generation, signal);
        }
        // Relay readiness is published by its connector. LAN and tunnel starts
        // must announce the running gateway too, or settings views in other
        // windows keep showing it closed until they remount.
        if (mode !== "relay") this.publish(this.state);
        return { url: this.status().url!, ...(await this.pairingUrl()), mode };
      } catch (error) {
        await this.closeTransport();
        throw error;
      }
    });
  }
  private connectRelay(generation: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      const abort = () => finish(new Error("远程启动已取消。"));
      const timer = setTimeout(
        () => finish(new Error("目录暂时不可用，请检查连接后重试。")),
        15_000,
      );
      signal.addEventListener("abort", abort, { once: true });
      const { relayContinuity, computerPasscode, ...registration } = this.registration!;
      // A saved verifier means the owner's passcode choice survives app restarts.
      if (registration.accountId && validPasscodeVerifier(computerPasscode))
        this.passcodeVersion ??= computerPasscode.version;
      this.connector = (this.deps.connectorFactory ?? createDeviceRelayConnector)({
        ...registration,
        ...(registration.accountId
          ? {
              ...(process.env.CODESHELL_GATEWAY_V1 === "1" && {
                gateway: {
                  accountId: registration.accountId,
                  environmentId: registration.environmentId,
                  directory: this.deps.environmentDir,
                  confirm: async (name: string, id: string, passcode?: string) => {
                    if (signal.aborted || this.state !== "ready") return false;
                    if (passcode === undefined)
                      return !!(await this.deps.confirmDevice?.(name, id)) && !signal.aborted;
                    const saved = this.registration?.computerPasscode;
                    if (!validPasscodeVerifier(saved) || this.passcodeVersion !== saved.version)
                      return false;
                    const digest = await new Promise<Buffer>((resolve, reject) =>
                      scrypt(
                        passcode,
                        saved.salt,
                        32,
                        { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
                        (error, value) => (error ? reject(error) : resolve(value)),
                      ),
                    );
                    return (
                      !signal.aborted &&
                      this.passcodeVersion === saved.version &&
                      timingSafeEqual(digest, Buffer.from(saved.hash, "hex"))
                    );
                  },
                },
              }),
              getCredential: (credentialSignal: AbortSignal, rejected?: string) =>
                this.accountDeviceCredential(credentialSignal, rejected),
              ...(relayContinuity ? { continuity: relayContinuity } : {}),
            }
          : {}),
        ...(this.registration?.accountId ? { issuePairing: () => this.issueAccountPairing() } : {}),
        localHost: this.gateway.relayTarget(),
        onState: (state, leaseId, refusal) => {
          if (generation !== this.generation || state === "closed") return;
          if (state === "ready") this.availabilityMessage = undefined;
          if (state === "unauthorized") this.passcodeVersion = undefined;
          this.passcodeLease = state === "ready" ? leaseId : undefined;
          this.publish(state);
          if (state === "ready") {
            finish();
            if (leaseId && this.passcodeVersion)
              void this.checkRestoredPasscode(leaseId, this.passcodeVersion, signal);
          }
          if (state === "unauthorized") {
            const keep = refusal === "unconfirmed" && !!this.registration?.accountId;
            dlog("main", "mobile.account_relay.unauthorized", { keptRegistration: keep });
            if (keep) {
              this.availabilityMessage = "中继拒绝连接，已保留本机登记。请检查账号访问权限后重试。";
            } else {
              this.registration = undefined;
              this.unsaved.drop();
              try {
                this.deps.store.forget();
              } catch {
                this.publish("storage-error");
              }
            }
            this.publish(this.state === "storage-error" ? "storage-error" : "unauthorized");
            finish(new Error(this.availabilityMessage ?? "电脑登记已被撤销或替换，请重新登记。"));
            // Running connections have already resolved start: retire their Host
            // without queuing behind that earlier start promise. The owner did
            // not turn remote access off, so their choice is not cleared.
            void this.stop(true).then(
              () => this.publish("unauthorized"),
              () => this.publish("unauthorized"),
            );
          }
        },
      });
      this.connector.start();
    });
  }
  /** Account logout must not stop an unrelated LAN/tunnel Host or local tasks. */
  retireAccountRelay(identity: { origin: string; accountId: string }): Promise<void> {
    const loading = this.load();
    if (loading) return loading.then(() => this.retireLoadedAccountRelay(identity));
    return this.retireLoadedAccountRelay(identity);
  }
  private retireLoadedAccountRelay(identity: { origin: string; accountId: string }): Promise<void> {
    const matches =
      this.registration?.relayOrigin === identity.origin &&
      this.registration?.accountId === identity.accountId;
    const enrolling =
      this.accountEnrollment?.origin === identity.origin &&
      this.accountEnrollment?.accountId === identity.accountId;
    if (!matches && !enrolling) return Promise.resolve();
    clearTimeout(this.autoRetry);
    this.deviceAuthority++;
    this.deviceRefresh = undefined;
    this.deviceRefreshResponse = undefined;
    if (enrolling || this.gateway.status().mode === "relay") this.invalidate();
    this.gateway.withdraw();
    return this.serial(async () => {
      if (this.gateway.status().mode === "relay") await this.closeTransport();
      if (
        this.registration?.relayOrigin !== identity.origin ||
        this.registration?.accountId !== identity.accountId
      )
        return;
      this.registration = undefined;
      this.unsaved.drop();
      dlog("main", "mobile.account_relay.retired", {});
      try {
        this.deps.store.forget();
        this.publish("unregistered");
      } catch {
        this.publish("storage-error");
        throw new Error("无法移除账号的电脑授权，请检查文件权限。");
      }
    });
  }
  private async accountDeviceCredential(
    signal: AbortSignal,
    rejected?: string,
    retryExpired = true,
  ): Promise<string> {
    const registration = this.registration;
    const account = this.deps.account?.status();
    if (
      !registration?.accountId ||
      account?.state !== "signed-in" ||
      account.origin !== registration.relayOrigin ||
      account.account?.id !== registration.accountId
    )
      throw new Error("本机账号已变更。");
    signal.throwIfAborted();
    const now = this.deps.now ?? Date.now;
    if (registration.credential !== rejected && registration.credentialExpiresAt! > now() + 30_000)
      return registration.credential;
    if (!this.deviceRefresh) {
      const authority = this.deviceAuthority;
      // A transport stop fences use but keeps a committed rotation recoverable.
      // Forget, account logout and re-enrollment retire this authority separately.
      const response = (this.deps.accountRequest ?? createCloudAccountTransport())({
        origin: registration.relayOrigin,
        path: "/api/v1/account/refresh",
        body: { refreshToken: registration.refreshToken },
      });
      this.deviceRefreshResponse = response;
      const pending = (async () => {
        const result = await response;
        if (
          !validCloudAccountGrant(result) ||
          result.kind !== "device" ||
          result.account.id !== registration.accountId ||
          result.hostId !== registration.hostId ||
          (result.audience !== undefined && result.audience !== registration.relayOrigin)
        )
          throw new Error("云服务返回了无效的电脑授权。");
        const current = () => {
          const account = this.deps.account?.status();
          if (
            authority !== this.deviceAuthority ||
            this.registration?.credential !== registration.credential ||
            account?.state !== "signed-in" ||
            account.origin !== registration.relayOrigin ||
            account.account?.id !== registration.accountId
          )
            throw new Error("电脑授权刷新已取消。");
        };
        const rotated = {
          credential: result.accessToken,
          refreshToken: result.refreshToken,
          credentialExpiresAt: result.accessTokenExpiresAt,
        };
        let next: RelayRegistration;
        try {
          // A failed write keeps the new credential in memory, so only a
          // replaced or retired registration throws here.
          next = await this.writeGrant(
            current,
            () => ({ ...this.registration!, ...rotated }),
            this.keepRotatedGrant,
          );
        } catch (error) {
          void this.revokeAccountDevice({ ...registration, ...rotated });
          throw error;
        }
        return next.credential;
      })();
      this.deviceRefresh = pending;
      void pending
        .finally(() => {
          if (this.deviceRefresh === pending) this.deviceRefresh = undefined;
          if (this.deviceRefreshResponse === response) this.deviceRefreshResponse = undefined;
        })
        .then(
          () => dlog("main", "mobile.account_relay.refreshed", { saved: !this.unsaved.pending }),
          (error) => dlog("main", "mobile.account_relay.refresh_failed", grantFailure(error)),
        );
    }
    const credential = await this.deviceRefresh;
    signal.throwIfAborted();
    // The server may already have rotated the refresh token when sleep interrupts
    // the response or keychain write. Persist that rotation before rechecking time.
    const saved = this.registration;
    if (!saved || saved.credential !== credential || saved.hostId !== registration.hostId)
      throw new Error("本机设备授权已更换。");
    if (saved.credentialExpiresAt! <= now() + 30_000) {
      if (!retryExpired) throw new Error("电脑授权有效期不足，请稍后重试。");
      return this.accountDeviceCredential(signal, undefined, false);
    }
    return credential;
  }
  private async revokeAccountDevice(registration: RelayRegistration, refresh?: Promise<unknown>) {
    if (!registration.accountId) return;
    const request = this.deps.accountRequest ?? createCloudAccountTransport();
    try {
      let credential = registration.credential;
      if (refresh || registration.credentialExpiresAt! <= Date.now()) {
        const grant = await (refresh ??
          request({
            origin: registration.relayOrigin,
            path: "/api/v1/account/refresh",
            body: { refreshToken: registration.refreshToken },
          }));
        if (
          !validCloudAccountGrant(grant) ||
          grant.kind !== "device" ||
          grant.account.id !== registration.accountId ||
          grant.hostId !== registration.hostId
        )
          return;
        credential = grant.accessToken;
      }
      await request({
        origin: registration.relayOrigin,
        path: "/api/v1/account/logout",
        token: credential,
        body: {},
      });
    } catch {
      /* Local authority is already retired; server revocation/expiry remains authoritative. */
    }
  }
  /**
   * Pairing requested by the account relay for a phone its owner signed in on.
   * The phone still passes the computer passcode; this only replaces the QR scan.
   */
  private issueAccountPairing() {
    const registration = this.registration;
    const account = this.deps.account?.status();
    if (
      !registration?.accountId ||
      account?.state !== "signed-in" ||
      account.origin !== registration.relayOrigin ||
      account.account?.id !== registration.accountId ||
      this.state !== "ready"
    )
      throw new Error("account pairing unavailable");
    const now = this.deps.now?.() ?? Date.now();
    this.pairingIssued = this.pairingIssued.filter((at) => now - at < ACCOUNT_PAIRING_WINDOW_MS);
    if (this.pairingIssued.length >= ACCOUNT_PAIRING_LIMIT)
      throw new Error("account pairing rate limited");
    this.pairingIssued.push(now);
    const pairing = this.gateway.pair();
    const result = (p: MobilePair) => ({ token: p.token, expiresAt: p.expiresAt });
    return pairing instanceof Promise ? pairing.then(result) : result(pairing);
  }
  private async saveRemoteAccessPreference(enabled: boolean, signal: AbortSignal) {
    const saved = this.registration;
    if (!saved?.accountId) return;
    if (!enabled) this.rememberRemoteAccess(saved, false);
    if (saved.remoteAccessEnabled !== enabled) await this.writeRemoteAccess(saved, enabled, signal);
    if (enabled) this.rememberRemoteAccess(saved, true);
  }
  private rememberRemoteAccess(account: RelayRegistration, allowed: boolean) {
    try {
      this.remoteAccessChoice.set(account, allowed);
    } catch (error) {
      // Only the reminder after a lost registration depends on this file.
      dlog("main", "mobile.account_relay.choice_save_failed", grantFailure(error));
    }
  }
  private async writeRemoteAccess(saved: RelayRegistration, enabled: boolean, signal: AbortSignal) {
    const authority = this.deviceAuthority;
    await this.writeGrant(
      () => {
        signal.throwIfAborted();
        if (authority !== this.deviceAuthority || this.registration?.hostId !== saved.hostId)
          throw new Error("电脑授权已变更。");
      },
      () => {
        if (enabled) return { ...this.registration!, remoteAccessEnabled: true };
        // Turning remote access off retires the continuity and the passcode choice:
        // every phone verified through them has to verify again.
        const next: RelayRegistration = { ...this.registration!, remoteAccessEnabled: false };
        delete next.relayContinuity;
        delete next.computerPasscode;
        return next;
      },
    );
    this.publish(this.state);
  }
  /** One continuity proof per account registration, kept until remote access is turned off. */
  private async ensureRelayContinuity(signal: AbortSignal) {
    const saved = this.registration;
    if (!saved?.accountId || saved.relayContinuity) return;
    const authority = this.deviceAuthority;
    try {
      await this.writeGrant(
        () => {
          signal.throwIfAborted();
          if (authority !== this.deviceAuthority || this.registration?.hostId !== saved.hostId)
            throw new Error("电脑授权已变更。");
        },
        () => ({
          ...this.registration!,
          relayContinuity:
            this.registration!.relayContinuity ?? randomBytes(32).toString("base64url"),
        }),
      );
    } catch {
      signal.throwIfAborted();
      // Unsaved continuity still works for this run; phones verify again after a restart.
    }
  }
  stop(preserveAccountPreference = false): Promise<void> {
    clearTimeout(this.autoRetry);
    this.invalidate();
    return this.serial(async () => {
      try {
        const loading = this.load();
        if (loading) await loading;
        if (preserveAccountPreference) return;
        try {
          // Shutdown cancels transport activity, but must not undo a queued opt-out.
          await this.saveRemoteAccessPreference(false, new AbortController().signal);
        } catch (error) {
          const saved = this.registration;
          this.registration = undefined;
          this.unsaved.drop();
          try {
            this.deps.store.forget();
          } finally {
            this.publish("storage-error");
            if (saved) await this.revokeAccountDevice(saved, this.deviceRefreshResponse);
          }
          throw error;
        }
      } finally {
        await this.closeTransport();
        this.publish(this.registration ? "stopped" : this.state);
      }
    });
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop(true);
    await this.savePendingGrant();
  }
  pairingUrl() {
    if (!this.status().url) throw new Error("远程连接尚未就绪。");
    const pairing = this.gateway.pair();
    const result = (p: MobilePair) => ({ pairingUrl: p.url, expiresAt: p.expiresAt });
    return pairing instanceof Promise ? pairing.then(result) : result(pairing);
  }
  status(): MobileRemoteGatewayStatus {
    const status = this.gateway.status();
    return status.mode === "relay"
      ? { ...status, url: this.state === "ready" ? this.registration?.publicOrigin : undefined }
      : status;
  }
}

const ACCOUNT_PAIRING_LIMIT = 6;
const ACCOUNT_PAIRING_WINDOW_MS = 60_000;

/**
 * A relay that predates the endpoint answers 404, or (because it treats the
 * unknown path as an account-management request) rejects the computer's device
 * credential with `account_login_required`.
 */
function trustedPhonesUnsupported(error: unknown): boolean {
  return (
    error instanceof CloudAccountHttpError &&
    (error.status === 404 ||
      error.status === 405 ||
      (error.status === 401 && error.code === "account_login_required"))
  );
}

function trustedPhoneList(value: unknown): DesktopTrustedPhone[] {
  const phones = (value as { phones?: unknown } | null)?.phones;
  if (!Array.isArray(phones)) throw new Error("中继返回的受信手机列表无效。");
  const result: DesktopTrustedPhone[] = [];
  for (const entry of phones.slice(0, 64)) {
    if (!entry || typeof entry !== "object") continue;
    const { id, name, client, lastUsedAt } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !id || id.length > 256) continue;
    result.push({
      id,
      ...(typeof name === "string" && name ? { name: name.slice(0, 128) } : {}),
      ...(typeof client === "string" && client ? { client: client.slice(0, 64) } : {}),
      ...(typeof lastUsedAt === "number" && Number.isFinite(lastUsedAt) ? { lastUsedAt } : {}),
    });
  }
  return result;
}
