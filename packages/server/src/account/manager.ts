import {
  nativeContextInput,
  readOrPatchNativeContext,
  type NativeContextRequest,
} from "./context.js";
import { readAccountFeatures } from "@cjhyy/code-shell-web/account";
import { createHash, randomBytes } from "node:crypto";
import {
  cloudManagementTicket,
  cloudOrigin,
  cloudId,
  type CloudManagementTicket,
} from "./cloud-contract.js";
import { isRelayOrigin, isRelayToken } from "../remote-relay/protocol.js";
import type {
  CloudAccountCapabilities,
  CloudAccountBrowserLogin,
  CloudAccountOverview,
  CloudAccountGitHubLogin,
  CloudAccountLogin,
  CloudAccountStatus,
  CloudAccountLogoutResult,
  CloudAccountDevicesRequest,
  CloudAccountDevicesResult,
  CloudAccountLinksRequest,
  CloudAccountLinksResult,
  CloudAccountProfileRequest,
} from "./types.js";
import {
  accountDevicesRequest,
  identifyDevice,
  runDevicesRequest,
  type AccountDeviceIdentity,
} from "./device.js";
import { accountLinksRequest, accountLinkView, accountLinkRevocation } from "./links.js";
import { accountProfile, accountProfileRequest } from "./profile.js";
import {
  GrantSaveRetry,
  grantFailure,
  type GrantStorage,
} from "@cjhyy/code-shell-core/internal/storage";
import { savedGrant } from "./saved-grant.js";
import { validCloudAccountGrant, type SavedCloudAccount } from "./store.js";
import {
  CloudAccountHttpError,
  createCloudAccountTransport,
  type CloudAccountTransport,
} from "./http.js";

/** Main-only continuation of the independent Link authorization job. */
export interface PreparedGitHubLink {
  authorizationUrl: string;
  continue(url: string): Promise<"connected" | "cancelled">;
  cancel(): void;
}

function cancelPrepared(prepared?: PreparedGitHubLink) {
  try {
    prepared?.cancel();
  } catch {
    /* Link cleanup cannot undo an account login. */
  }
}

function linkContinuation(value: unknown, authorizationUrl: string): string | undefined {
  if (!value || typeof value !== "object") return;
  const result = value as { state?: unknown; authorizationUrl?: unknown };
  if (result.state !== "ready" || typeof result.authorizationUrl !== "string") return;
  try {
    const expected = new URL(authorizationUrl);
    const url = new URL(result.authorizationUrl);
    if (
      url.origin !== expected.origin ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      url.pathname !== "/oauth/account-link/claim" ||
      [...url.searchParams.keys()].length !== 1 ||
      !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get("ticket") ?? "") ||
      result.authorizationUrl.length > 2048
    )
      return;
    return url.href;
  } catch {
    return;
  }
}

function requireOrigin(origin: unknown): asserts origin is string {
  if (!isRelayOrigin(origin) || origin.length > 2048)
    throw new Error("请输入完整的 HTTPS 云服务地址。");
}
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("云账号操作已取消。"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** Optional cloud identity. Construction/status never initiate network activity. */
export class CloudAccountManager {
  private loaded = false;
  private loadFailed = false;
  private loading?: Promise<void>;
  private grantWrites: Promise<void> = Promise.resolve();
  private disposed = false;
  private closing?: Promise<void>;
  private readonly unsaved = new GrantSaveRetry(
    () => this.saveAgain(),
    (event, detail) => this.log(event, detail),
  );
  private readonly statusListeners = new Set<(status: CloudAccountStatus) => void>();
  private saved?: SavedCloudAccount;
  private state: CloudAccountStatus["state"] = "signed-out";
  private generation = 0;
  private nativeRevision = 0;
  private operation = new AbortController();
  private refresh?: Promise<string>;
  private refreshResponse?: Promise<unknown>;
  private readonly revocationResponses = new WeakSet<Promise<unknown>>();
  private readonly request: CloudAccountTransport;
  private githubConnection?: CloudAccountStatus["githubConnection"];
  private pendingGitHubLink?: PreparedGitHubLink;
  private profileRevision = 0;
  private profileRequestRevision = 0;
  private profileUpdate?: object;
  private activation?: { sessionId: string; pending: Promise<void> };
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private identified?: string;
  constructor(
    private readonly deps: {
      store: GrantStorage<SavedCloudAccount>;
      /** How this installation is listed among the account's devices. */
      device?: AccountDeviceIdentity;
      /** A rotating grant belongs to the account, even if its initiating document closes. */
      saveRefreshedGrant?: GrantStorage<SavedCloudAccount>["save"];
      request?: CloudAccountTransport;
      openExternal: (url: string) => Promise<void>;
      prepareGitHubLink?: (
        signal: AbortSignal,
        authorized: () => boolean,
      ) => Promise<PreparedGitHubLink>;
      changed: (status: CloudAccountStatus) => void;
      /** Diagnostics for a lost sign-in. Never receives a token or the account's name. */
      log?: (event: string, detail: Record<string, unknown>) => void;
      /** Retire captured native leases immediately, including before an asynchronous keyring prompt. */
      authorityChanged?: () => void;
      /** Retire only this account's remote access; never local work or LAN. */
      retireRelay?: (identity: { origin: string; accountId: string }) => Promise<void>;
      /** Explicit desktop login/resume enables account-owned device collaboration. */
      activateRelay?: (
        identity: { origin: string; accountId: string },
        authorized: () => boolean,
      ) => Promise<void>;
      now?: () => number;
      sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    },
  ) {
    this.request = deps.request ?? createCloudAccountTransport();
  }
  private now() {
    return this.deps.now?.() ?? Date.now();
  }
  private log(event: string, detail: Record<string, unknown> = {}) {
    this.deps.log?.(event, detail);
  }
  private load(): Promise<void> | undefined {
    if (this.loaded) return this.loading;
    this.loaded = true;
    this.loadFailed = false;
    const receive = (saved: SavedCloudAccount | undefined) => {
      if (this.disposed) return;
      this.saved = saved;
      this.state = saved ? "signed-in" : "signed-out";
      this.log("loaded", { state: this.state });
    };
    const fail = (error: unknown) => {
      this.loadFailed = true;
      this.state = "storage-error";
      this.log("load_failed", grantFailure(error));
    };
    try {
      const initial = this.deps.store.load();
      if (initial instanceof Promise) {
        this.loading = initial.then(receive, fail).finally(() => {
          this.loading = undefined;
          if (!this.disposed) this.publish(this.state);
        });
        return this.loading;
      }
      receive(initial);
    } catch (error) {
      fail(error);
    }
  }

  /** Merge profile and token changes in persistence order, with authority checked after OS prompts. */
  private writeGrant(
    current: () => void,
    build: () => SavedCloudAccount,
    save: GrantStorage<SavedCloudAccount>["save"] = async (grant, check) => {
      await this.deps.store.save(grant, check);
      this.unsaved.saved();
    },
  ) {
    const pending = this.grantWrites.then(async () => {
      current();
      const next = build();
      await save(next, current);
      current();
      this.saved = next;
      return next;
    });
    this.grantWrites = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
  /** Save a rotated grant; when that fails, use it from memory and write it again later. */
  private readonly keepRefreshedGrant: GrantStorage<SavedCloudAccount>["save"] = (grant, check) =>
    this.unsaved.keep(
      async () =>
        (this.deps.saveRefreshedGrant ?? this.deps.store.save.bind(this.deps.store))(grant, check),
      check,
    );
  private saveAgain() {
    const sessionId = this.saved?.sessionId;
    return this.writeGrant(
      () => {
        if (!sessionId || this.saved?.sessionId !== sessionId)
          throw new Error("云账号操作已取消。");
      },
      () => this.saved!,
      this.keepRefreshedGrant,
    );
  }
  status(): CloudAccountStatus {
    this.load();
    return {
      state: this.state,
      ...(this.saved ? { origin: this.saved.origin, account: { ...this.saved.account } } : {}),
      ...(this.githubConnection ? { githubConnection: { ...this.githubConnection } } : {}),
    };
  }
  /** Cold reads wait for the OS keyring before describing the persisted account. */
  async restoredAuthority() {
    await this.load();
    return this.nativeAuthority();
  }
  /** Private process-to-process projection for native consumers of root account leases. */
  nativeAuthority() {
    const status = this.status();
    return {
      revision: this.nativeRevision,
      generation: this.generation,
      expiresAt: this.saved?.refreshTokenExpiresAt ?? 0,
      ...(this.state === "signed-in" && this.saved && { rootSessionId: this.saved.sessionId }),
      status,
    };
  }
  onStatus(listener: (status: CloudAccountStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }
  /**
   * Cancel this host's work without revoking a saved account session. Rejects
   * while a rotated grant is still unsaved; calling again repeats that write.
   */
  dispose() {
    if (!this.disposed) {
      this.disposed = true;
      this.invalidate({ preserveRefresh: true });
      this.operation.abort();
      this.statusListeners.clear();
    }
    return (this.closing ??= this.savePendingGrant().catch((error) => {
      this.closing = undefined;
      throw error;
    }));
  }
  /**
   * The server may already have spent the old refresh token. Keep custody
   * available until its replacement is committed, while fencing all callers.
   */
  private async savePendingGrant() {
    await this.refresh?.catch(() => {});
    await this.unsaved.flush();
    if (this.unsaved.pending) throw new Error("账号凭据尚未保存，请检查磁盘空间后重试。");
  }
  async overview(
    input: { origin: string; accountId: string },
    authorized: () => boolean = () => true,
    signal?: AbortSignal,
  ): Promise<CloudAccountOverview> {
    const loading = this.load();
    if (loading) await loading;
    const lease = this.captureRootAccount(input.origin, input.accountId, authorized);
    const requestSignal = signal ? AbortSignal.any([lease.signal, signal]) : lease.signal;
    requestSignal.throwIfAborted();
    const token = await this.getCredential(input.origin, input.accountId, requestSignal);
    lease.current();
    const raw = await this.request({
      origin: input.origin,
      path: "/api/v1/account/overview",
      method: "GET",
      token,
      signal: requestSignal,
    });
    lease.current();
    requestSignal.throwIfAborted();
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("云服务返回了无效的账号概况。");
    const value = raw as Record<string, unknown>;
    const account = accountProfile(value, input.accountId);
    return {
      account,
      features: readAccountFeatures(value),
    };
  }
  async context(
    raw: NativeContextRequest,
    authorized: () => boolean = () => true,
    signal?: AbortSignal,
  ) {
    const input = nativeContextInput(raw);
    const loading = this.load();
    if (loading) await loading;
    const { accountOrigin: origin, accountId } = input.subject;
    const lease = this.captureRootAccount(origin, accountId, authorized);
    const root = this.saved!.sessionId;
    if (input.op === "patch" && input.root !== root) throw Error("账号会话已改变。");
    const scope = signal ? AbortSignal.any([lease.signal, signal]) : lease.signal;
    scope.throwIfAborted();
    const token = await this.getCredential(origin, accountId, scope);
    lease.current();
    scope.throwIfAborted();
    const result = await readOrPatchNativeContext(this.request, input, root, token, scope);
    lease.current();
    scope.throwIfAborted();
    return result;
  }
  /** Public service discovery never reads or changes this device's account authority. */
  async capabilities(origin: string, signal?: AbortSignal): Promise<CloudAccountCapabilities> {
    requireOrigin(origin);
    if (this.disposed) throw new Error("云账号服务已关闭。");
    const value = (await this.request({
      origin,
      path: "/api/v1/account/status",
      method: "GET",
      signal,
    })) as Partial<CloudAccountCapabilities> | undefined;
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      typeof value.registrationAllowed !== "boolean" ||
      typeof value.githubEnabled !== "boolean" ||
      (value.browserLoginEnabled !== undefined && typeof value.browserLoginEnabled !== "boolean") ||
      (value.githubLinkEnabled !== undefined && typeof value.githubLinkEnabled !== "boolean") ||
      (value.linkManagementEnabled !== undefined &&
        typeof value.linkManagementEnabled !== "boolean") ||
      (value.profileEnabled !== undefined && typeof value.profileEnabled !== "boolean")
    )
      throw new Error("云服务返回了无效的账号能力信息。");
    return {
      features: readAccountFeatures(value),
      registrationAllowed: value.registrationAllowed,
      githubEnabled: value.githubEnabled,
      ...(value.browserLoginEnabled === undefined
        ? {}
        : { browserLoginEnabled: value.browserLoginEnabled }),
      ...(value.githubLinkEnabled === undefined
        ? {}
        : { githubLinkEnabled: value.githubLinkEnabled }),
      ...(value.linkManagementEnabled === undefined
        ? {}
        : { linkManagementEnabled: value.linkManagementEnabled }),
      ...(value.profileEnabled === undefined ? {} : { profileEnabled: value.profileEnabled }),
      ...(this.relayCapability(value.relay, origin)
        ? { relay: this.relayCapability(value.relay, origin) }
        : {}),
    };
  }
  private relayCapability(value: CloudAccountCapabilities["relay"], origin: string) {
    if (value === undefined) return;
    if (!value || typeof value !== "object" || typeof value.enabled !== "boolean")
      throw new Error("云服务返回了无效的中继能力信息。");
    if (!value.enabled) return { enabled: false as const };
    if (
      value.directoryOrigin !== origin ||
      value.protocolVersion !== 1 ||
      value.accountHandoffVersion !== 1
    )
      throw new Error("此服务的设备协作需要升级，或目录地址不属于当前账号服务。");
    return {
      enabled: true as const,
      directoryOrigin: origin,
      protocolVersion: 1 as const,
      accountHandoffVersion: 1 as const,
    };
  }
  private armExpiry() {
    clearTimeout(this.expiryTimer);
    const saved = this.saved;
    if (!saved) return;
    const delay = Math.min(2_147_483_647, Math.max(1, saved.refreshTokenExpiresAt - this.now()));
    this.expiryTimer = setTimeout(() => {
      if (this.saved?.sessionId !== saved.sessionId) return;
      if (saved.refreshTokenExpiresAt <= this.now()) void this.logout("expired").catch(() => {});
      else this.armExpiry();
    }, delay);
    this.expiryTimer.unref?.();
  }
  private async activate(authorized: () => boolean) {
    const saved = this.saved;
    if (!saved || !this.deps.activateRelay) return;
    if (this.activation?.sessionId === saved.sessionId) return this.activation.pending;
    const generation = this.generation;
    const current = () => {
      try {
        this.current(generation, authorized);
      } catch {
        return false;
      }
      return this.state === "signed-in" && this.saved?.sessionId === saved.sessionId;
    };
    const pending = (async () => {
      try {
        await this.deps.activateRelay!(
          { origin: saved.origin, accountId: saved.account.id },
          current,
        );
      } catch {
        // Device collaboration reports its own unavailable state; account login remains successful.
      }
    })();
    this.activation = { sessionId: saved.sessionId, pending };
    await pending;
    if (this.activation?.pending === pending) this.activation = undefined;
  }
  /** The application explicitly restores saved authority once its main window is ready. */
  async resume(authorized: () => boolean = () => true): Promise<CloudAccountStatus> {
    // Only a failed read is repeated; a sign-out whose file could not be removed stays signed out.
    const rereading = this.loadFailed && this.state === "storage-error" && !this.disposed;
    if (rereading) this.loaded = false;
    const loading = this.load();
    if (loading) await loading;
    else if (rereading && !this.loadFailed) this.publish(this.state);
    await this.unsaved.flush();
    const saved = this.saved;
    if (!saved || this.state !== "signed-in" || !authorized()) return this.status();
    await this.getCredential(saved.origin, saved.account.id);
    if (this.saved?.sessionId !== saved.sessionId || !authorized()) return this.status();
    this.armExpiry();
    this.identify();
    await this.activate(authorized);
    return this.status();
  }
  /** Never delays or fails a sign-in; the next start asks again. */
  private identify() {
    const { saved } = this;
    if (!saved || !this.deps.device || this.identified === saved.sessionId) return;
    this.identified = saved.sessionId;
    void identifyDevice(this.deps.device, this.request, {
      origin: saved.origin,
      accountId: saved.account.id,
      token: saved.accessToken,
      signal: this.operation.signal,
    }).then((done) => {
      if (!done && this.identified === saved.sessionId) this.identified = undefined;
      this.log("device_identified", { done });
    });
  }
  private publish(state: CloudAccountStatus["state"]) {
    this.nativeRevision++;
    this.state = state;
    try {
      this.deps.changed(this.status());
    } catch {
      // A closing renderer cannot keep cloud authority alive.
    }
    for (const listener of this.statusListeners) {
      try {
        listener(this.status());
      } catch {
        /* Observers cannot change authority. */
      }
    }
  }
  private invalidate({ preserveRefresh = false } = {}) {
    this.nativeRevision++;
    this.generation++;
    this.activation = undefined;
    clearTimeout(this.expiryTimer);
    this.operation.abort();
    cancelPrepared(this.pendingGitHubLink);
    this.pendingGitHubLink = undefined;
    if (this.githubConnection?.state === "pending") this.githubConnection = { state: "skipped" };
    this.operation = new AbortController();
    if (!preserveRefresh) {
      this.refresh = undefined;
      this.refreshResponse = undefined;
    }
    this.profileUpdate = undefined;
    this.deps.authorityChanged?.();
  }
  private current(generation: number, authorized: () => boolean) {
    if (
      this.disposed ||
      generation !== this.generation ||
      this.operation.signal.aborted ||
      !authorized()
    )
      throw new Error("云账号操作已取消。");
  }
  private async retire(saved?: SavedCloudAccount) {
    if (saved) await this.deps.retireRelay?.({ origin: saved.origin, accountId: saved.account.id });
  }
  private validGrant(value: unknown, origin: string): asserts value is SavedCloudAccount {
    if (
      !validCloudAccountGrant(value) ||
      value.kind === "device" ||
      (value.audience !== undefined && value.audience !== origin) ||
      value.accessTokenExpiresAt <= this.now() ||
      value.refreshTokenExpiresAt <= this.now()
    )
      throw new Error("云服务返回了无效的账号授权。");
  }
  private async complete(
    value: unknown,
    origin: string,
    generation: number,
    authorized: () => boolean,
  ) {
    this.validGrant(value, origin);
    try {
      this.current(generation, authorized);
    } catch (error) {
      void this.revoke({ ...value, origin });
      throw error;
    }
    const previous = this.saved;
    const next = savedGrant(value, origin);
    try {
      await this.writeGrant(
        () => this.current(generation, authorized),
        () => next,
      );
    } catch (error) {
      void this.revoke(next);
      throw error;
    }
    this.current(generation, authorized);
    this.armExpiry();
    this.log("signed_in", { replaced: !!previous });
    this.publish("signed-in");
    this.identify();
    if (previous && previous.sessionId !== next.sessionId) await this.revoke(previous);
    await this.activate(authorized);
    return this.status();
  }
  private async revoke(
    saved: SavedCloudAccount,
    inFlightRefresh?: Promise<unknown>,
  ): Promise<boolean> {
    // A captured refresh can extend the session beyond the saved grant's expiry.
    if (!inFlightRefresh && saved.refreshTokenExpiresAt <= this.now()) return true;
    try {
      let token = saved.accessToken;
      if (inFlightRefresh || saved.accessTokenExpiresAt <= this.now()) {
        const refreshed = await (inFlightRefresh ??
          this.request({
            origin: saved.origin,
            path: "/api/v1/account/refresh",
            body: { refreshToken: saved.refreshToken },
          }));
        this.validGrant(refreshed, saved.origin);
        if (refreshed.sessionId !== saved.sessionId || refreshed.account.id !== saved.account.id)
          return false;
        token = refreshed.accessToken;
      }
      const value = await this.request({
        origin: saved.origin,
        path: "/api/v1/account/logout",
        token,
        body: {},
      });
      return (
        !!value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        (value as { ok?: unknown }).ok === true
      );
    } catch {
      return false;
    }
  }
  private async prepare(origin: string, authorized: () => boolean) {
    requireOrigin(origin);
    // An unusable keyring must leave the saved session's expiry, relay activation
    // and in-flight refresh untouched: nothing has replaced that session yet.
    const loading = this.load();
    if (loading) await loading;
    const preflight = this.deps.store.preflight();
    if (preflight) await preflight;
    // A read repeated by resume() must settle before its account is replaced.
    if (this.loading) await this.loading;
    if (this.disposed || !authorized()) throw new Error("云账号操作已取消。");
    this.invalidate();
    this.githubConnection = undefined;
    const generation = this.generation;
    const signal = this.operation.signal;
    try {
      this.publish("signing-in");
      await this.retire(this.saved);
      this.current(generation, authorized);
      return { generation, signal };
    } catch (error) {
      if (generation === this.generation) this.publish(this.saved ? "signed-in" : "signed-out");
      throw error;
    }
  }
  async signIn(
    kind: "login" | "register",
    input: CloudAccountLogin,
    authorized: () => boolean = () => true,
  ): Promise<CloudAccountStatus> {
    if (
      !input ||
      typeof input.username !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{2,63}$/i.test(input.username.trim()) ||
      input.username.length > 128 ||
      typeof input.password !== "string" ||
      input.password.length < 12 ||
      input.password.length > 1024 ||
      (input.deviceName !== undefined &&
        (typeof input.deviceName !== "string" || input.deviceName.length > 100))
    )
      throw new Error("请填写账号名称和至少 12 位密码。");
    if (!authorized()) throw new Error("云账号操作已取消。");
    const { generation, signal } = await this.prepare(input.origin, authorized);
    try {
      const grant = await this.request({
        origin: input.origin,
        path: `/api/v1/account/${kind}`,
        body: {
          username: input.username.trim(),
          password: input.password,
          ...(input.deviceName ? { deviceName: input.deviceName } : {}),
        },
        signal,
      });
      return await this.complete(grant, input.origin, generation, authorized);
    } finally {
      if (generation === this.generation && this.state === "signing-in")
        this.publish(this.saved ? "signed-in" : "signed-out");
    }
  }
  /** The website confirms identity; only this Host can redeem and persist its own session. */
  async signInWithBrowser(
    input: CloudAccountBrowserLogin,
    authorized: () => boolean = () => true,
  ): Promise<CloudAccountStatus> {
    if (
      !input ||
      typeof input !== "object" ||
      Object.keys(input).some((key) => key !== "origin" && key !== "deviceName") ||
      (input.deviceName !== undefined &&
        (typeof input.deviceName !== "string" || input.deviceName.length > 100))
    )
      throw new Error("网页登录请求无效。");
    if (!authorized()) throw new Error("云账号操作已取消。");
    const { generation, signal } = await this.prepare(input.origin, authorized);
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    let receipt: string | undefined;
    try {
      const capabilities = await this.capabilities(input.origin, signal);
      this.current(generation, authorized);
      if (capabilities.browserLoginEnabled !== true)
        throw new Error("此账号服务尚未启用网页登录，请更新服务或使用其他登录方式。");
      const flow = (await this.request({
        origin: input.origin,
        path: "/api/v1/account/browser/start",
        body: { codeChallenge, ...(input.deviceName ? { deviceName: input.deviceName } : {}) },
        signal,
      })) as {
        authorizationUrl?: unknown;
        receipt?: unknown;
        expiresAt?: unknown;
        pollIntervalMs?: unknown;
      };
      // Capture a valid receipt before checking navigation so even malformed replies can be cancelled.
      if (isRelayToken(flow?.receipt)) receipt = flow.receipt;
      let url: URL | undefined;
      try {
        if (typeof flow?.authorizationUrl === "string" && flow.authorizationUrl.length <= 2048)
          url = new URL(flow.authorizationUrl);
      } catch {
        /* Invalid service navigation is reported without echoing its contents. */
      }
      if (
        !url ||
        url.origin !== input.origin ||
        url.pathname !== "/desktop-login" ||
        url.username ||
        url.password ||
        url.hash ||
        [...url.searchParams.keys()].length !== 1 ||
        !isRelayToken(url.searchParams.get("request")) ||
        url.searchParams.get("request") === receipt ||
        !receipt ||
        !Number.isSafeInteger(flow.expiresAt) ||
        (flow.expiresAt as number) <= this.now() ||
        (flow.expiresAt as number) > this.now() + 15 * 60_000
      )
        throw new Error("网页登录地址无效，请重新发起登录。");
      this.current(generation, authorized);
      await this.deps.openExternal(url.href);
      const expiresAt = flow.expiresAt as number;
      while (this.now() < expiresAt) {
        this.current(generation, authorized);
        const result = await this.request({
          origin: input.origin,
          path: "/api/v1/account/browser/poll",
          body: { receipt, codeVerifier },
          signal,
        });
        if ((result as { status?: string })?.status !== "pending")
          return await this.complete(result, input.origin, generation, authorized);
        await (this.deps.sleep ?? wait)(
          Math.min(
            10_000,
            Math.max(
              1000,
              typeof flow.pollIntervalMs === "number" && Number.isFinite(flow.pollIntervalMs)
                ? flow.pollIntervalMs
                : 1000,
            ),
          ),
          signal,
        );
      }
      throw new Error("网页登录已超时，请重新发起登录。");
    } finally {
      if (receipt)
        void this.request({
          origin: input.origin,
          path: "/api/v1/account/browser/cancel",
          body: { receipt, codeVerifier },
        }).catch(() => {});
      if (generation === this.generation && this.state === "signing-in")
        this.publish(this.saved ? "signed-in" : "signed-out");
    }
  }
  async linkGitHub(authorized: () => boolean = () => true): Promise<CloudAccountStatus> {
    const loading = this.load();
    if (loading) await loading;
    const saved = this.saved;
    if (!saved || this.state !== "signed-in" || !authorized()) throw new Error("请先登录云账号。");
    const token = await this.getCredential(saved.origin, saved.account.id);
    if (!this.saved || this.saved.sessionId !== saved.sessionId || !authorized())
      throw new Error("云账号操作已取消。");
    return this.github({ origin: saved.origin }, authorized, { saved: this.saved, token });
  }
  /** Every read/revoke is bound to the reviewed identity and the current local account incarnation. */
  async manageLinks(
    raw: CloudAccountLinksRequest,
    authorized: () => boolean = () => true,
  ): Promise<CloudAccountLinksResult> {
    const input = accountLinksRequest(raw);
    const loading = this.load();
    if (loading) await loading;
    const saved = this.saved;
    const generation = this.generation;
    const signal = this.operation.signal;
    const current = () => {
      this.current(generation, authorized);
      const actual = this.saved;
      if (
        !saved ||
        !actual ||
        this.state !== "signed-in" ||
        actual.sessionId !== saved.sessionId ||
        actual.origin !== input.origin ||
        actual.account.id !== input.accountId ||
        actual.kind === "device" ||
        (actual.audience !== undefined && actual.audience !== input.origin)
      )
        throw new Error("请先登录此云服务的账号。");
    };
    current();
    const token = await this.getCredential(input.origin, input.accountId, signal);
    current();
    const value = await this.request({
      origin: input.origin,
      path:
        input.action === "list"
          ? "/api/v1/account/links"
          : `/api/v1/account/links/${input.kind}/${input.id}`,
      method: input.action === "list" ? "GET" : "DELETE",
      token,
      signal,
    });
    current();
    return input.action === "list"
      ? { action: "list", view: accountLinkView(value) }
      : accountLinkRevocation(value, input);
  }
  async manageDevices(
    raw: CloudAccountDevicesRequest,
    authorized: () => boolean = () => true,
  ): Promise<CloudAccountDevicesResult> {
    const input = accountDevicesRequest(raw);
    const loading = this.load();
    if (loading) await loading;
    const lease = this.captureRootAccount(input.origin, input.accountId, authorized);
    const token = await this.getCredential(input.origin, input.accountId, lease.signal);
    lease.current();
    const result = await runDevicesRequest(input, this.request, token, lease.signal);
    lease.current();
    return result;
  }
  async profile(
    raw: CloudAccountProfileRequest,
    authorized: () => boolean = () => true,
  ): Promise<CloudAccountStatus> {
    const input = accountProfileRequest(raw);
    const loading = this.load();
    if (loading) await loading;
    if (this.profileUpdate) throw new Error("账号资料正在保存，请稍后重试。");
    const saved = this.saved;
    const generation = this.generation;
    const signal = this.operation.signal;
    const revision = ++this.profileRequestRevision;
    const current = () => {
      this.current(generation, authorized);
      if (
        !saved ||
        !this.saved ||
        this.state !== "signed-in" ||
        this.saved.sessionId !== saved.sessionId ||
        this.saved.origin !== input.origin ||
        this.saved.account.id !== input.accountId ||
        revision !== this.profileRequestRevision
      )
        throw new Error("云账号操作已取消。");
    };
    current();
    const update = input.action === "update" ? {} : undefined;
    if (update) this.profileUpdate = update;
    try {
      const token = await this.getCredential(input.origin, input.accountId, signal);
      current();
      const value = await this.request({
        origin: input.origin,
        path: "/api/v1/account/profile",
        method: input.action === "read" ? "GET" : "PATCH",
        token,
        signal,
        ...(input.action === "read"
          ? {}
          : {
              body: {
                ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
                ...(input.username === undefined ? {} : { username: input.username }),
              },
            }),
      });
      current();
      const account = accountProfile(value, input.accountId);
      try {
        await this.writeGrant(current, () => ({ ...this.saved!, account }));
      } catch {
        throw new Error("账号资料同步后无法保存到本机，请重试。");
      }
      current();
      this.profileRevision++;
      this.publish("signed-in");
      return this.status();
    } finally {
      if (update && this.profileUpdate === update) this.profileUpdate = undefined;
    }
  }
  signInWithGitHub(input: CloudAccountGitHubLogin, authorized: () => boolean = () => true) {
    return this.github(input, authorized);
  }
  private async github(
    input: CloudAccountGitHubLogin,
    authorized: () => boolean,
    link?: { saved: SavedCloudAccount; token: string },
  ): Promise<CloudAccountStatus> {
    if (!input || !authorized()) throw new Error("云账号操作已取消。");
    if (
      (input.connectGitHub !== undefined && typeof input.connectGitHub !== "boolean") ||
      (input.deviceName !== undefined &&
        (typeof input.deviceName !== "string" || input.deviceName.length > 100))
    )
      throw new Error("GitHub 登录请求无效。");
    requireOrigin(input.origin);
    if (link) this.invalidate();
    const { generation, signal } = link
      ? { generation: this.generation, signal: this.operation.signal }
      : await this.prepare(input.origin, authorized);
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    let receipt: string | undefined;
    let prepared: PreparedGitHubLink | undefined;
    try {
      const status = (await this.request({
        origin: input.origin,
        path: "/api/v1/account/github/status",
        method: "GET",
        signal,
      })) as { enabled?: boolean; linkEnabled?: boolean };
      this.current(generation, authorized);
      if (status?.enabled !== true) throw new Error("此云服务尚未配置 GitHub 登录。");
      if (!link && input.connectGitHub === true && status.linkEnabled === true) {
        try {
          prepared = await this.deps.prepareGitHubLink?.(signal, authorized);
          this.current(generation, authorized);
          if (prepared) {
            const url = new URL(prepared.authorizationUrl);
            if (
              url.protocol !== "https:" ||
              url.username ||
              url.password ||
              url.hash ||
              url.pathname !== "/oauth/authorize" ||
              prepared.authorizationUrl.length > 16384
            )
              throw new Error("GitHub 数据连接地址无效。");
          }
        } catch {
          cancelPrepared(prepared);
          prepared = undefined;
          this.current(generation, authorized);
        }
      }
      const flow = (await this.request({
        origin: input.origin,
        path: "/api/v1/account/github/start",
        body: {
          codeChallenge,
          ...(link ? { mode: "link" } : {}),
          ...(prepared ? { linkAuthorization: prepared.authorizationUrl } : {}),
        },
        ...(link ? { token: link.token } : {}),
        signal,
      })) as {
        authorizationUrl: string;
        receipt: string;
        expiresAt: number;
        pollIntervalMs: number;
      };
      const url = new URL(flow.authorizationUrl);
      const scopes = url.searchParams.get("scope")?.split(" ").filter(Boolean) ?? [];
      if (
        url.origin !== "https://github.com" ||
        url.pathname !== "/login/oauth/authorize" ||
        url.username ||
        url.password ||
        url.hash ||
        scopes.some((scope) => scope !== "read:user" && !(prepared && scope === "repo")) ||
        url.searchParams.get("code_challenge") !== codeChallenge ||
        url.searchParams.get("code_challenge_method") !== "S256" ||
        !isRelayToken(flow.receipt) ||
        !Number.isSafeInteger(flow.expiresAt) ||
        flow.expiresAt <= this.now() ||
        flow.expiresAt > this.now() + 15 * 60_000
      )
        throw new Error("GitHub 登录地址无效。");
      receipt = flow.receipt;
      this.current(generation, authorized);
      await this.deps.openExternal(url.href);
      while (this.now() < flow.expiresAt) {
        this.current(generation, authorized);
        const result = await this.request({
          origin: input.origin,
          path: "/api/v1/account/github/poll",
          body: {
            receipt,
            codeVerifier,
            ...(input.deviceName ? { deviceName: input.deviceName } : {}),
          },
          signal,
        });
        if ((result as { status?: string })?.status !== "pending") {
          if (link) {
            this.current(generation, authorized);
            const linked = result as { linked?: boolean; account?: { id?: string } };
            if (
              linked?.linked !== true ||
              linked.account?.id !== link.saved.account.id ||
              this.saved?.sessionId !== link.saved.sessionId
            )
              throw new Error("GitHub 关联未完成。");
            return this.status();
          }
          await this.complete(result, input.origin, generation, authorized);
          this.current(generation, authorized);
          if (input.connectGitHub === true) {
            const continuation =
              prepared &&
              linkContinuation(
                (result as { githubLink?: unknown }).githubLink,
                prepared.authorizationUrl,
              );
            if (prepared && continuation) {
              this.continueGitHubLink(prepared, continuation, generation, authorized);
              prepared = undefined;
            } else {
              this.githubConnection = { state: "failed" };
              this.publish("signed-in");
            }
          } else if (input.connectGitHub === false) {
            this.githubConnection = { state: "skipped" };
            this.publish("signed-in");
          }
          return this.status();
        }
        await (this.deps.sleep ?? wait)(
          Math.min(10_000, Math.max(1000, flow.pollIntervalMs || 1000)),
          signal,
        );
      }
      throw new Error("GitHub 登录已超时，请重试。");
    } finally {
      cancelPrepared(prepared);
      if (receipt)
        void this.request({
          origin: input.origin,
          path: "/api/v1/account/github/cancel",
          body: { receipt, codeVerifier },
        }).catch(() => {});
      if (generation === this.generation && this.state === "signing-in")
        this.publish(this.saved ? "signed-in" : "signed-out");
    }
  }
  private continueGitHubLink(
    prepared: PreparedGitHubLink,
    url: string,
    generation: number,
    authorized: () => boolean,
  ) {
    const sessionId = this.saved?.sessionId;
    this.pendingGitHubLink = prepared;
    this.githubConnection = { state: "pending" };
    this.publish("signed-in");
    void Promise.resolve()
      .then(() => {
        this.current(generation, authorized);
        return prepared.continue(url);
      })
      .then((result) => {
        this.current(generation, authorized);
        if (this.saved?.sessionId !== sessionId) return;
        this.githubConnection = { state: result === "connected" ? "connected" : "skipped" };
        this.publish("signed-in");
      })
      .catch(() => {
        if (generation === this.generation && this.saved?.sessionId === sessionId) {
          let allowed = false;
          try {
            allowed = authorized();
          } catch {
            /* A closed owner cannot receive continuation status. */
          }
          this.githubConnection = { state: allowed ? "failed" : "skipped" };
          this.publish("signed-in");
        }
      })
      .finally(() => {
        cancelPrepared(prepared);
        if (this.pendingGitHubLink === prepared) this.pendingGitHubLink = undefined;
      });
  }
  cancelSignIn() {
    this.load();
    this.invalidate();
    this.publish(this.saved ? "signed-in" : "signed-out");
  }
  async logout(
    reason: "requested" | "expired" | "rejected" = "requested",
  ): Promise<CloudAccountLogoutResult> {
    const loading = this.load();
    if (loading) await loading;
    const previous = this.saved;
    const inFlightRefresh = this.refreshResponse;
    if (inFlightRefresh) this.revocationResponses.add(inFlightRefresh);
    this.invalidate();
    this.saved = undefined;
    this.unsaved.drop();
    this.loadFailed = false;
    this.githubConnection = undefined;
    let storageError = false;
    try {
      this.deps.store.forget();
      this.publish("signed-out");
    } catch (error) {
      storageError = true;
      this.log("forget_failed", grantFailure(error));
      this.publish("storage-error");
    }
    let retireError: unknown;
    try {
      await this.retire(previous);
    } catch (error) {
      retireError = error;
      this.log("retire_failed", grantFailure(error));
    }
    const confirmed = previous ? await this.revoke(previous, inFlightRefresh) : true;
    this.log("signed_out", { reason, hadSession: !!previous, revoked: confirmed });
    if (retireError) throw retireError;
    if (storageError) throw new Error("无法移除账号登记，请检查文件权限后重试。");
    return { state: "signed-out", revocation: confirmed ? "confirmed" : "unconfirmed" };
  }
  /** Main-only root authority lease; refresh preserves it, logout/relogin invalidates it. */
  captureRootAccount(
    origin: string,
    accountId: string,
    authorized: () => boolean,
  ): {
    signal: AbortSignal;
    current: () => void;
    ticket: (targetOrigin: string, installationId: string) => Promise<CloudManagementTicket>;
  } {
    requireOrigin(origin);
    this.load();
    const saved = this.saved;
    const generation = this.generation;
    const signal = this.operation.signal;
    const current = () => {
      this.current(generation, authorized);
      const actual = this.saved;
      if (
        !saved ||
        !actual ||
        this.state !== "signed-in" ||
        actual.sessionId !== saved.sessionId ||
        actual.origin !== origin ||
        actual.account.id !== accountId ||
        actual.refreshTokenExpiresAt <= this.now() ||
        actual.kind === "device" ||
        (actual.audience !== undefined && actual.audience !== origin)
      )
        throw new Error("请先登录此云服务的账号。");
    };
    current();
    return {
      signal,
      current,
      ticket: async (targetOrigin: string, installationId: string) => {
        cloudOrigin(targetOrigin);
        cloudId(installationId);
        current();
        const token = await this.getCredential(origin, accountId, signal);
        current();
        const value = await this.request({
          origin,
          path: "/api/v1/account/cloud-management/tickets",
          method: "POST",
          token,
          body: { cloudOrigin: targetOrigin, installationId },
          signal,
        });
        current();
        return cloudManagementTicket(
          value,
          { cloudOrigin: targetOrigin, accountOrigin: origin, installationId },
          this.now(),
        );
      },
    };
  }
  /** Returns credentials only to main callers, for one exact service/account. */
  /** Lets the service recognise this device again after a renewal whose answer was lost. */
  private deviceProof(saved: SavedCloudAccount) {
    try {
      const device = this.deps.device?.read(saved.origin, saved.account.id);
      return device ? { device } : {};
    } catch {
      return {};
    }
  }
  async getCredential(origin: string, accountId?: string, signal?: AbortSignal): Promise<string> {
    requireOrigin(origin);
    const loading = this.load();
    if (loading) await loading;
    if (this.disposed) throw new Error("云账号服务已关闭。");
    const saved = this.saved;
    if (
      this.state !== "signed-in" ||
      !saved ||
      saved.origin !== origin ||
      (accountId !== undefined && accountId !== saved.account.id)
    )
      throw new Error("请先登录此云服务的账号。");
    signal?.throwIfAborted();
    if (saved.refreshTokenExpiresAt <= this.now()) {
      await this.logout("expired");
      throw new Error("云账号授权已过期，请重新登录。");
    }
    if (saved.accessTokenExpiresAt > this.now() + 30_000) return saved.accessToken;
    if (!this.refresh) {
      const profileRevision = this.profileRevision;
      // A logout can await this one response to revoke the rotated token without
      // persisting it. Client cancellation fences use, not the bounded request.
      const response = this.request({
        origin,
        path: "/api/v1/account/refresh",
        body: { refreshToken: saved.refreshToken, ...this.deviceProof(saved) },
      });
      this.refreshResponse = response;
      const pending = (async () => {
        try {
          const grant = await response;
          this.validGrant(grant, origin);
          // Logout and account replacement release ownership. Host shutdown
          // keeps this one response solely for committing its rotated grant.
          const current = () => {
            if (
              this.refreshResponse !== response ||
              this.saved?.sessionId !== saved.sessionId ||
              this.saved?.account.id !== saved.account.id
            )
              throw new Error("云账号操作已取消。");
          };
          try {
            current();
          } catch (error) {
            if (!this.revocationResponses.has(response)) void this.revoke({ ...grant, origin });
            throw error;
          }
          if (grant.account.id !== saved.account.id || grant.sessionId !== saved.sessionId)
            throw new Error("云账号授权发生变化，请重新登录。");
          let next: SavedCloudAccount;
          try {
            // A failed write keeps the new grant in memory, so only a replaced
            // or signed-out session throws here.
            next = await this.writeGrant(
              current,
              () => {
                const rotated = savedGrant(grant, origin);
                if (
                  profileRevision !== this.profileRevision &&
                  this.saved?.sessionId === saved.sessionId
                )
                  rotated.account = { ...this.saved.account };
                return rotated;
              },
              this.keepRefreshedGrant,
            );
            current();
          } catch (error) {
            if (!this.revocationResponses.has(response)) void this.revoke({ ...grant, origin });
            throw error;
          }
          this.log("refreshed", { saved: !this.unsaved.pending });
          if (!this.disposed) {
            this.armExpiry();
            this.publish("signed-in");
          }
          return next.accessToken;
        } catch (error) {
          this.log("refresh_failed", grantFailure(error));
          if (
            this.refreshResponse === response &&
            error instanceof CloudAccountHttpError &&
            (error.status === 401 || error.status === 403)
          )
            await this.logout("rejected");
          throw error;
        }
      })();
      this.refresh = pending;
      void pending
        .finally(() => {
          if (this.refresh === pending) this.refresh = undefined;
          if (this.refreshResponse === response) this.refreshResponse = undefined;
        })
        .catch(() => {});
    }
    const token = await this.refresh;
    if (this.disposed) throw new Error("云账号服务已关闭。");
    signal?.throwIfAborted();
    return token;
  }
}

// The IPC boundary uses the same validation as manageDevices.
export { accountDevicesRequest } from "./device.js";
