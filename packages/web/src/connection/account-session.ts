import {
  AccountWebClient,
  AccountWebError,
  accountError,
  parseAccountSession,
  type AccountWebSession,
} from "./account-api.js";

/** The system keychain. A rejected read is "unknown", never "signed out". */
export interface AccountVault {
  read(key: string): Promise<string | null>;
  write(key: string, value: string | null): Promise<void>;
}
export interface PhoneDevice {
  kind: "phone";
  name: string;
  model?: string;
  appVersion?: string;
}
export type AccountEnd = "requested" | "expired" | "device_revoked";
export type AccountState =
  | { kind: "loading" }
  | { kind: "signedOut"; reason?: AccountEnd | "storage" }
  | { kind: "signedIn"; online: boolean; restoring?: true; session: AccountWebSession };

type Credential = { id: string; secret: string };
interface Saved {
  accountId: string;
  username: string;
  displayName: string;
  role: "member" | "admin";
  sessionId: string;
  refreshToken: string;
  refreshTokenExpiresAt: number;
  /** A pre-device service exchanged the root grant for its own HttpOnly cookies. */
  cookieSession?: boolean;
  /** The service knows this sign-in belongs to this phone. */
  identified?: boolean;
  /** The user asked to sign out and the answer has not been seen. */
  leaving?: boolean;
}
const GRANT = "account.session";
const WEB = "/api/v1/account/web";
const deviceKey = (accountId: string) => "account.device." + accountId;
const RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000];
const definite = (error: unknown): error is AccountWebError =>
  error instanceof AccountWebError && error.status === 401;

/**
 * The one owner of this phone's account sign-in. Screens read `state`; nothing
 * else keeps a client, a token or a sign-in flag. Only the user or a definite
 * 401 from the service ends it: a lost network, a 5xx or a failed keychain
 * write keeps it and tries again.
 */
export class AccountSession {
  state: AccountState = { kind: "loading" };
  readonly client: AccountWebClient;
  private saved?: Saved;
  private device?: Credential;
  private access?: { token: string; expiresAt: number };
  private renewing?: Promise<string>;
  private checking?: Promise<void>;
  private firstDirectory?: {
    sessionId: string;
    accountId: string;
    until: number;
    result: Promise<{ value: unknown } | { error: unknown; duringJoin: boolean }>;
  };
  private unsaved = false;
  private attempts = 0;
  private namings = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Set<() => void>();
  constructor(
    private readonly deps: {
      vault: AccountVault;
      /** Exact account origin, no cookies, no redirects. */
      fetch: typeof fetch;
      describe: () => PhoneDevice;
      /** Only available on native builds that still use the original account relay. */
      legacyCookieLock?: <T>(operation: () => Promise<T>) => Promise<T>;
      /** Drop drafts, caches and computer passcodes of an account that left this phone. */
      cleanup: (accountId: string, reason: AccountEnd, deviceId?: string) => Promise<void>;
      /** This sign-in was just tied to this phone. */
      identified?: () => void;
      now?: () => number;
    },
  ) {
    this.client = new AccountWebClient(
      this.fetch,
      deps.legacyCookieLock ?? ((operation) => operation()),
    );
    this.client.onSessionLost = () => {
      if (this.usingCookies) void this.check();
    };
  }
  private now() {
    return this.deps.now?.() ?? Date.now();
  }
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  readonly snapshot = () => this.state;
  private publish(state: AccountState) {
    this.state = state;
    this.client.setSession(
      state.kind === "signedIn" ? state.session : { authenticated: false, cloudTarget: null },
    );
    for (const listener of [...this.listeners]) listener();
  }
  /** What is known without the network, enough for the computer list and drafts. */
  private remembered(saved: Saved): AccountWebSession {
    return {
      authenticated: true,
      cloudTarget: null,
      account: {
        id: saved.accountId,
        username: saved.username,
        displayName: saved.displayName,
        role: saved.role,
      },
      session: { id: saved.sessionId, expiresAt: saved.refreshTokenExpiresAt },
    };
  }
  async start() {
    let raw: string | null;
    try {
      raw = await this.deps.vault.read(GRANT);
      this.saved = raw === null ? undefined : (JSON.parse(raw) as Saved);
      const device = this.saved && (await this.deps.vault.read(deviceKey(this.saved.accountId)));
      this.device = device ? (JSON.parse(device) as Credential) : undefined;
    } catch {
      // The saved sign-in stays where it is; opening the app again reads it again.
      this.saved = undefined;
      this.publish({ kind: "signedOut", reason: "storage" });
      return;
    }
    if (!this.saved) return this.publish({ kind: "signedOut" });
    this.publish({
      kind: "signedIn",
      online: false,
      restoring: true,
      session: this.remembered(this.saved),
    });
    await this.check();
  }
  /** The account the service just confirmed; undefined once it is signed out. */
  async confirmedAccountId(): Promise<string | undefined> {
    await this.check();
    const { state } = this;
    if (state.kind !== "signedIn") return undefined;
    // Status 0 is "try again", like any other unreachable service.
    if (!state.online) throw new AccountWebError("无法连接账号服务，请检查网络后重试。");
    return state.session.account!.id;
  }
  /** Confirm the sign-in with the service: at start, on foreground and when a relay ends. */
  check(): Promise<void> {
    if (!this.saved) return Promise.resolve();
    return (this.checking ??= this.confirm().finally(() => {
      this.checking = undefined;
    }));
  }
  get usingCookies() {
    return !!this.saved?.cookieSession;
  }

  private async readSession(
    saved: Saved,
    joining?: Promise<void>,
  ): Promise<AccountWebSession | undefined> {
    if (saved.cookieSession) {
      if (!this.deps.legacyCookieLock) {
        await this.end("expired");
        return;
      }
      try {
        const result = await this.client.restoreSession();
        if (this.saved?.sessionId !== saved.sessionId) return;
        if (
          result.authenticated &&
          result.account?.id === saved.accountId &&
          result.session?.id === saved.sessionId
        )
          return result;
      } catch (error) {
        if (!definite(error)) throw error;
      }
      if (this.saved?.sessionId === saved.sessionId) await this.end("expired");
      return;
    }
    // A fresh bearer can read its own profile while the phone registers. Even a
    // failed GET waits for registration before publishing or trying legacy cookies.
    const response = await this.fetch(WEB + "/session", {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    }).finally(() => joining);
    const value = await response.json();
    if (response.ok) return parseAccountSession(value);
    // Pre-device servers reject every bearer on this read-only endpoint.
    // Never retry writes, downgrade an identified device, or switch on network errors.
    const lock = this.deps.legacyCookieLock;
    const current = this.saved;
    if (
      !lock ||
      response.status !== 400 ||
      value?.error !== "ambiguous_browser_credentials" ||
      !current ||
      current.sessionId !== saved.sessionId ||
      current.identified ||
      current.leaving ||
      !this.access
    )
      throw accountError(value, response.status, "/session");
    const cookies = new AccountWebClient(this.deps.fetch, lock);
    const live = () => this.saved === current && !current.leaving;
    const session = await cookies.exchangeGrant(
      {
        ...current,
        account: { id: current.accountId },
        accessToken: this.access.token,
        accessTokenExpiresAt: this.access.expiresAt,
      },
      live,
      { recoverNativeSession: true },
    );
    if (!live()) return;
    if (session.account?.id !== saved.accountId || session.session?.id !== saved.sessionId)
      throw new AccountWebError("登录会话已变更，请重新登录。");
    this.access = undefined;
    this.saved = { ...current, cookieSession: true, refreshToken: "" };
    await this.persist();
    return session;
  }

  private async confirm(joining?: Promise<void> | (() => Promise<void>)) {
    clearTimeout(this.timer);
    const saved = this.saved!;
    try {
      if (this.unsaved) await this.persist();
      const session = await this.readSession(
        saved,
        typeof joining === "function" ? undefined : joining,
      );
      if (!session) return;
      if (this.saved !== saved && this.saved?.sessionId !== saved.sessionId) return;
      if (
        !session.authenticated ||
        session.session?.id !== saved.sessionId ||
        session.account?.id !== saved.accountId
      )
        throw new AccountWebError("账号服务返回了无效的会话，请刷新后重试。");
      if (!this.usingCookies && typeof joining === "function") {
        await joining();
        if (this.saved?.sessionId !== saved.sessionId) return;
      }
      const { id: _id, ...profile } = session.account!;
      if (
        profile.username !== saved.username ||
        profile.displayName !== saved.displayName ||
        profile.role !== saved.role ||
        this.saved!.leaving
      ) {
        // Still signed in, so an earlier sign-out never arrived.
        this.saved = { ...this.saved!, ...profile, leaving: undefined };
        await this.persist();
      }
      this.attempts = 0;
      this.publish({ kind: "signedIn", online: true, session });
      if (this.usingCookies || (this.saved!.identified && this.device)) return;
      if (await this.identify()) this.namings = 0;
      else if (this.saved?.sessionId === saved.sessionId) this.checkAgain(this.namings++);
    } catch {
      // A definite end already published signedOut. Anything else is retried.
      if (this.saved?.sessionId !== saved.sessionId) return;
      if (this.state.kind === "signedIn" && (this.state.online || this.state.restoring))
        this.publish({ kind: "signedIn", online: false, session: this.state.session });
      else if (typeof joining === "function" && this.state.kind !== "signedIn")
        this.publish({ kind: "signedIn", online: false, session: this.remembered(saved) });
      this.checkAgain(this.attempts++);
    }
  }
  private checkAgain(attempt: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.check(),
      RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!,
    );
  }
  /** Consume the first read once, on the device that finished this login. */
  takeFirstDirectory() {
    const read = this.firstDirectory;
    const identity = this.gatewayIdentity();
    if (!read || !identity || this.state.kind !== "signedIn" || !this.state.online) return;
    this.firstDirectory = undefined;
    if (
      this.now() >= read.until ||
      read.sessionId !== identity.sessionId ||
      read.accountId !== identity.accountId
    )
      return;
    return read.result.then((result) => {
      if ("value" in result) return result.value;
      // Only retry a speculative request that failed before the phone joined.
      // A slow directory timeout should surface immediately, not wait twice.
      if (!result.duringJoin) throw result.error;
    });
  }
  /** Take a completed login. Only publish it once the device join has settled. */
  async adopt(raw: unknown, options?: { preloadComputers: boolean }) {
    const grant = raw as {
      accessToken: string;
      refreshToken: string;
      accessTokenExpiresAt: number;
      refreshTokenExpiresAt: number;
      sessionId: string;
      account: { id: string; username: string; displayName?: string };
    };
    if (!validGrant(grant)) throw new AccountWebError("登录授权结果无效，请重新发起。");
    const next: Saved = {
      accountId: grant.account.id,
      username: grant.account.username,
      displayName: grant.account.displayName ?? grant.account.username,
      role: "member",
      sessionId: grant.sessionId,
      refreshToken: grant.refreshToken,
      refreshTokenExpiresAt: grant.refreshTokenExpiresAt,
    };
    // Independent keychain keys. Foreground checks must not see a new grant
    // without its matching device while these reads and writes are pending.
    let known: string | null;
    try {
      [known] = await Promise.all([
        this.deps.vault.read(deviceKey(next.accountId)).catch(() => null),
        this.deps.vault.write(GRANT, JSON.stringify(next)),
      ]);
    } catch {
      await this.client.revokeTransient(grant);
      throw new AccountWebError("手机无法保存登录信息，请解锁后重试。");
    }
    this.saved = next;
    this.unsaved = false;
    this.access = { token: grant.accessToken, expiresAt: grant.accessTokenExpiresAt };
    this.device = known ? (JSON.parse(known) as Credential) : undefined;
    this.firstDirectory = undefined;
    const join = () => {
      const joining = this.identify().then((identified) => {
        if (this.saved?.sessionId !== next.sessionId) return;
        if (!identified) this.firstDirectory = undefined;
        this.publish({ kind: "signedIn", online: identified, session: this.remembered(next) });
      });
      if (options?.preloadComputers) {
        // Bind this read to the saved grant. No CSRF token, account UI, or Host
        // connection is made available by this speculative GET.
        this.client.setSession(this.remembered(next));
        this.firstDirectory = {
          sessionId: next.sessionId,
          accountId: next.accountId,
          until: this.now() + 15_000,
          result: this.client.request("/remote-hosts").then(
            (value) => ({ value }),
            (error: unknown) => ({ error, duringJoin: !this.saved?.identified }),
          ),
        };
      }
      return joining;
    };
    // On the original native relay a new phone has no evidence that /web accepts
    // bearers. Use the required profile read first. Older servers reject both
    // speculative calls, each of which may need its own TLS connection.
    const checkFirst = this.deps.legacyCookieLock && !this.device;
    const checking = this.confirm(checkFirst ? join : join());
    this.checking = checking;
    try {
      await checking;
    } finally {
      if (this.checking === checking) this.checking = undefined;
    }
  }
  /** Best effort, repeated until it lands: without it the sign-in works and is listed as an older app's. */
  private async identify(): Promise<boolean> {
    const { accountId, sessionId } = this.saved!;
    try {
      const response = await this.fetch(WEB + "/device", {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...this.device, ...this.deps.describe() }),
      });
      if (!response.ok) return false;
      const { device, secret } = (await response.json()) as {
        device: { id: string };
        secret?: string;
      };
      if (this.saved?.sessionId !== sessionId) return false;
      if (secret) {
        this.device = { id: device.id, secret };
        await this.deps.vault.write(deviceKey(accountId), JSON.stringify(this.device));
      }
      if (this.saved?.sessionId !== sessionId) return false;
      this.saved = { ...this.saved, identified: true };
      await this.persist();
      this.deps.identified?.();
      return true;
    } catch {
      // The next check asks again; the service then issues a new secret.
      return false;
    }
  }
  /**
   * For AccountWebClient and direct callers. Only website and push routes carry
   * the bearer. A request refused before it ran is repeated once with a new token.
   */
  readonly fetch: typeof fetch = async (input, init) => {
    if (typeof input !== "string" || !input.startsWith("/api/v1/account/"))
      throw new AccountWebError("账号请求地址无效。");
    if (!input.startsWith(WEB + "/") && !input.startsWith("/api/v1/account/push/"))
      return this.deps.fetch(input, { ...init, credentials: "omit" });
    if (this.usingCookies) {
      if (!input.startsWith(WEB + "/") || !this.deps.legacyCookieLock)
        throw new AccountWebError("当前账号服务不支持此操作。");
      const headers = new Headers(init?.headers);
      headers.delete("Authorization");
      return this.deps.fetch(input, { ...init, headers, credentials: "include" });
    }
    const send = (token: string) => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", "Bearer " + token);
      return this.deps.fetch(input, { ...init, headers, credentials: "omit" });
    };
    try {
      const token = await this.token();
      const response = await send(token);
      if (response.status !== 401) return response;
      const text = await response.text();
      if ((JSON.parse(text) as { error?: string }).error !== "authentication_required")
        return new Response(text, { status: 401, headers: { "Content-Type": "application/json" } });
      if (this.access?.token === token) this.access = undefined;
      return await send(await this.token());
    } catch (error) {
      if (!definite(error)) throw error;
      return Response.json({ error: error.code ?? "authentication_required" }, { status: 401 });
    }
  };
  // Bind long-lived transport ownership to the root and verified device, not a rotating bearer.
  gatewayIdentity() {
    if (
      !this.saved?.identified ||
      this.saved.leaving ||
      !this.device ||
      this.state.kind !== "signedIn"
    )
      return;
    return {
      accountId: this.saved.accountId,
      sessionId: this.saved.sessionId,
      deviceId: this.device.id,
    };
  }
  async gatewayBearer(sessionId: string) {
    if (this.gatewayIdentity()?.sessionId !== sessionId) throw new AccountWebError("请重新登录。");
    const token = await this.token();
    if (this.gatewayIdentity()?.sessionId !== sessionId) throw new AccountWebError("登录已更换。");
    return token;
  }
  async gatewayEnded(sessionId: string, reason: string) {
    if (this.gatewayIdentity()?.sessionId !== sessionId) return;
    if (reason === "device_revoked") await this.end(reason);
    else if (reason === "login_expired") await this.check();
  }
  private async token(): Promise<string> {
    if (this.access && this.access.expiresAt > this.now() + 30_000) return this.access.token;
    if (!this.saved) throw new AccountWebError("请先登录账号。", 401, "authentication_required");
    return (this.renewing ??= this.renew(this.saved).finally(() => {
      this.renewing = undefined;
    }));
  }
  private async renew(saved: Saved): Promise<string> {
    const response = await this.deps.fetch("/api/v1/account/refresh", {
      method: "POST",
      credentials: "omit",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: saved.refreshToken, device: this.device }),
    });
    const value = await response.json();
    if (this.saved?.sessionId !== saved.sessionId) {
      // Signed out meanwhile: the new grant must not outlive that decision.
      if (response.ok) void this.client.revokeTransient(value);
      throw new AccountWebError("账号状态已改变。", 401, "authentication_required");
    }
    if (!response.ok) {
      const error = accountError(value, response.status, "/refresh");
      if (definite(error))
        await this.end(error.code === "device_revoked" ? "device_revoked" : "expired");
      throw error;
    }
    if (!validGrant(value) || value.sessionId !== saved.sessionId)
      throw new AccountWebError("账号服务返回了无效的会话，请刷新后重试。");
    this.saved = {
      ...this.saved,
      refreshToken: value.refreshToken,
      refreshTokenExpiresAt: value.refreshTokenExpiresAt,
    };
    // Written before use. If the keychain refuses, this run goes on from memory
    // and the next check writes again.
    await this.persist();
    this.access = { token: value.accessToken, expiresAt: value.accessTokenExpiresAt };
    return value.accessToken;
  }
  private async persist() {
    try {
      await this.deps.vault.write(GRANT, JSON.stringify(this.saved));
      this.unsaved = false;
    } catch {
      this.unsaved = true;
    }
  }
  /** The user signs out. Unconfirmed by the service means still signed in, as before. */
  async signOut() {
    const saved = this.saved;
    if (!saved) return;
    // Remembered first: if the answer is lost, or the sign-in had already ended
    // elsewhere, this phone is still cleared the way the user asked.
    this.saved = { ...saved, leaving: true };
    await this.persist();
    if (saved.cookieSession) {
      await this.client.logoutSession();
      if (this.saved?.sessionId === saved.sessionId) await this.end("requested");
      return;
    }
    try {
      const response = await this.deps.fetch("/api/v1/account/logout", {
        method: "POST",
        credentials: "omit",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + (await this.token()),
        },
        body: "{}",
      });
      if (!response.ok && response.status !== 401)
        throw new AccountWebError("服务端尚未确认退出，请重试。", response.status);
    } catch (error) {
      if (!definite(error)) throw error;
    }
    if (this.saved?.sessionId === saved.sessionId) await this.end("requested");
  }
  private async end(cause: AccountEnd) {
    const saved = this.saved!;
    const deviceId = this.device?.id;
    const reason = cause === "expired" && saved.leaving ? "requested" : cause;
    clearTimeout(this.timer);
    this.saved = undefined;
    this.firstDirectory = undefined;
    this.access = undefined;
    this.device = undefined;
    this.unsaved = false;
    await this.deps.vault.write(GRANT, null).catch(() => {});
    // An expired sign-in keeps its text and its identity for the same device.
    if (reason === "device_revoked")
      await this.deps.vault.write(deviceKey(saved.accountId), null).catch(() => {});
    if (reason !== "expired")
      await this.deps.cleanup(saved.accountId, reason, deviceId).catch(() => {});
    this.publish({ kind: "signedOut", reason });
  }
}

const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function validGrant(value: any): boolean {
  return (
    OPAQUE.test(value?.accessToken ?? "") &&
    OPAQUE.test(value?.refreshToken ?? "") &&
    UUID.test(value?.sessionId ?? "") &&
    UUID.test(value?.account?.id ?? "") &&
    typeof value.account.username === "string" &&
    Number.isSafeInteger(value.accessTokenExpiresAt) &&
    Number.isSafeInteger(value.refreshTokenExpiresAt)
  );
}
