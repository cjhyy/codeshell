import { timedRequestSignal } from "./request-signal.js";
import {
  parseAccountContext,
  parsePreferenceModule,
  PREFERENCE_PATH,
  readAccountContextJson,
  validContextRevision,
  type AccountContextSubject,
  type PreferenceModule,
  type PreferencePatch,
} from "../account/context.js";
import { withAccountCookieLock } from "./account-cookie-lock.js";
import { parseAccountFeatures, type AccountFeatureMap } from "../account/features.js";
export const ACCOUNT_WEB_PREFIX = "/api/v1/account/web";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const PASSKEY_BUSINESS_UNAUTHORIZED = new Set([
  "passkey_bootstrap_required",
  "passkey_ceremony_expired",
  "passkey_verification_failed",
  "passkey_required",
]);

export interface WebsiteProfile {
  id: string;
  username: string;
  displayName: string;
}
export interface WebsiteAccount extends WebsiteProfile {
  role: "member" | "admin";
}
export interface CloudWebsiteTarget {
  cloudOrigin: string;
  accountOrigin: string;
  installationId: string;
}
export interface AccountWebSession {
  authenticated: boolean;
  csrfToken?: string;
  refreshRequired?: boolean;
  account?: WebsiteAccount;
  session?: { id: string; expiresAt: number };
  overview?: AccountOverview;
  cloudTarget: CloudWebsiteTarget | null;
}
export interface AccountOverview {
  account: WebsiteAccount;
  security: { hasPassword: boolean; githubLinked: boolean };
  capabilities: { sessions: boolean; passwordChange: boolean; admin: boolean; links: boolean };
  stats: { activeSessions: number; loginMethods: number };
  features: AccountFeatureMap;
}

const messages: Record<string, string> = {
  invalid_credentials: "用户名或密码不正确。",
  invalid_username: "用户名须为 3–64 位字母、数字、点、下划线或连字符。",
  username_unavailable: "这个用户名已被使用，请换一个。",
  invalid_display_name: "昵称须为 1–64 个字符，且不能包含控制字符。",
  invalid_password: "密码须为 12–1024 个字符。",
  incorrect_password: "当前密码不正确，请重新输入。",
  password_changed: "密码已在其他页面修改，请使用最新密码重试。",
  password_not_configured: "此账号尚未设置密码，请继续使用 GitHub 登录。",
  invitation_required: "创建新账号需要有效邀请码。请前往注册页，并输入管理员发给你的邀请码。",
  invitation_limit: "有效邀请码已达上限，请先撤销不再使用的码。",
  registration_disabled: "当前服务未开放注册，请使用已有账号登录。",
  authentication_required: "登录已过期，请重新登录。",
  invalid_session: "登录已过期，请重新登录。",
  invalid_web_session: "登录已过期，请重新登录。",
  csrf_required: "页面验证已过期，请刷新后重试。",
  invalid_csrf: "页面验证已过期，请刷新后重试。",
  github_login_failed: "GitHub 登录未完成，请重新发起登录。",
  github_login_denied: "GitHub 授权未完成，请重新发起。",
  invalid_github_receipt: "GitHub 授权请求已失效，请重新发起。",
  provider_already_linked: "这个 GitHub 身份已关联到其他账号，或当前账号已有不同的 GitHub 身份。",
  account_login_required: "登录已失效，请重新登录后关联 GitHub。",
  invalid_admin_request: "筛选条件无效，请检查搜索内容后重试。",
  administrator_required: "当前账号没有管理员权限。",
  protected_administrator: "不能停用当前账号或其他管理员。",
  too_many_attempts: "操作过于频繁，请稍后再试。",
  too_many_account_sessions: "登录会话已达上限，请先退出其他设备。",
  account_not_found: "账号已不存在，请刷新列表。",
  session_not_found: "此登录会话已结束，请刷新列表。",
  link_management_disabled: "当前服务尚未开放数据连接管理。",
  link_management_unavailable: "数据连接服务暂时不可用，请稍后重试。",
  cloud_management_disabled: "当前服务尚未配置云端工作区。",
  passkey_not_configured: "请先在账号安全中添加 Passkey，再确认此操作。",
  passkey_bootstrap_required: "首次添加 Passkey 需要重新验证账号密码或已关联的 GitHub 身份。",
  passkey_required: "请用 Passkey 重新确认此操作。",
  passkey_ceremony_expired: "Passkey 验证已过期，请重新发起。",
  passkey_verification_failed: "Passkey 验证未通过，请重试。",
  passkey_credentials_changed: "Passkey 列表已发生变化，请刷新后重试。",
  passkey_already_configured: "账号已有 Passkey，请用现有 Passkey 确认添加。",
  last_passkey_required: "请先添加另一把 Passkey，再移除最后一把。",
  passkey_bootstrap_identity_mismatch: "请使用当前账号已关联的 GitHub 身份完成验证。",
  passkey_not_found: "此 Passkey 已不存在，请刷新列表。",
  device_revoked: "这台设备已被踢下线，请重新登录。",
  device_not_found: "这台设备已经退出，请刷新列表。",
  passkey_request_limit: "Passkey 请求过于频繁，请稍后重试。",
  remote_access_expired:
    "此连接请求已失效，或不属于当前账号。请返回 CodeShell 重新连接，也可打开电脑列表。",
  remote_access_completed: "此连接请求已处理，请返回 CodeShell 查看结果，或从电脑列表重新连接。",
  invalid_remote_access_request: "远程连接链接无效，请返回 CodeShell 重新连接。",
  remote_access_denied: "此次远程连接已取消，请重新发起连接。",
  remote_access_limit: "远程连接请求过于频繁，请稍后重新连接。",
  chat_not_found: "这段对话已删除或不存在。",
  chat_model_changed: "模型配置已在其他页面更改，请刷新后再试。",
  chat_model_required: "请检查模型服务、模型名称和 API Key。",
  chat_model_auth_failed: "模型服务拒绝了当前密钥，请在模型设置中检查。",
  chat_model_error: "模型暂时未能回复，你的输入已保留。",
  invalid_chat_tool: "模型请求了当前任务不支持的工具，可调整任务后重试。",
  chat_sandbox_busy: "代码沙箱正在处理其他任务，请稍后重试。",
  chat_sandbox_unavailable: "这次代码执行未完成，请重试。",
  chat_busy: "另一个对话正在发送，请稍后重试。",
  chat_changed: "对话已在其他页面更新，请重新打开后再发送。",
  chat_limit: "已达到对话容量，请新建对话或清理旧对话。",
  invalid_chat_message: "消息为空或超出长度限制，请缩短后再发送。",
  invalid_chat_attachment: "附件格式或大小不受支持，请调整后再发送。",
  chat_model_attachment_unsupported: "当前模型不支持图片，请更换模型或移除图片。",
  chat_attachment_quota: "附件存储已达上限，请清理旧对话后再发送。",
  chat_cancelled: "已停止回复，你的输入已保留。",
  computer_passcode_incorrect: "电脑口令不正确，请重新输入。",
  computer_passcode_wait: "口令验证次数过多或正在验证，请稍后重试。",
  computer_passcode_off: "这台电脑还没有开启口令。请在电脑「设置 → 账号」开启电脑口令后重试。",
  invalid_computer_passcode: "请输入 6 至 128 个字符的电脑口令。",
  relay_unavailable: "电脑连接服务暂时不可用，请稍后重试。",
};

/** Reads `event:`/`data:` frames until `complete` or `error`. A stream that ends early is a failure. */
async function readAccountEvents(
  response: Response,
  onEvent: (event: string, data: unknown) => void,
): Promise<{ event: "complete" | "error"; data: unknown }> {
  const reader = response.body?.getReader();
  if (!reader) throw new AccountWebError("回复已中断，你的输入已保留。");
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let end: number;
      while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, "");
        let event = "message";
        const data: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        if (!data.length) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.join("\n"));
        } catch {
          throw new AccountWebError("账号服务返回了无效的回复。");
        }
        if (event === "complete" || event === "error") return { event, data: parsed };
        onEvent(event, parsed);
      }
      if (done) throw new AccountWebError("回复已中断，你的输入已保留。");
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export class AccountWebError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function accountError(value: unknown, status: number, path: string): AccountWebError {
  const body = value as { error?: unknown; reason?: unknown } | undefined;
  const code = typeof body?.error === "string" ? body.error : undefined;
  if (path === "/passkeys/bootstrap/password" && code === "invalid_credentials")
    return new AccountWebError("当前账号密码不正确，请重新输入。", status, code);
  if (path.startsWith("/passkeys/") && code === "invalid_session")
    return new AccountWebError("本次验证已失效，请重新发起 Passkey 验证。", status, code);
  if (path === "/github/poll" && code === "github_login_failed") {
    if (body?.reason === "provider_timeout")
      return new AccountWebError("服务器连接 GitHub 超时，请重新发起授权。", status, code);
    if (body?.reason === "provider_unavailable")
      return new AccountWebError("服务器暂时无法访问 GitHub，请稍后重新发起授权。", status, code);
  }
  return new AccountWebError(
    code && Object.hasOwn(messages, code) ? messages[code]! : "操作未完成，请稍后重试。",
    status,
    code,
  );
}

export function canonicalWebsiteOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.origin === value &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}
export function validWebsiteProfile(value: unknown): value is WebsiteProfile {
  const account = value as WebsiteProfile | undefined;
  return (
    !!account &&
    UUID.test(account.id) &&
    typeof account.username === "string" &&
    /^[a-z0-9][a-z0-9._-]{2,63}$/i.test(account.username) &&
    typeof account.displayName === "string" &&
    [...account.displayName].length >= 1 &&
    [...account.displayName].length <= 64 &&
    !/[\p{Cc}\p{Cs}]/u.test(account.displayName)
  );
}
export function validWebsiteAccount(value: unknown): value is WebsiteAccount {
  return validWebsiteProfile(value) && ["member", "admin"].includes((value as WebsiteAccount).role);
}
export function validCloudTarget(value: unknown): value is CloudWebsiteTarget {
  const target = value as CloudWebsiteTarget | undefined;
  return (
    !!target &&
    canonicalWebsiteOrigin(target.cloudOrigin) &&
    canonicalWebsiteOrigin(target.accountOrigin) &&
    UUID.test(target.installationId)
  );
}
export function parseAccountSession(value: unknown): AccountWebSession {
  const raw = value as any;
  const result =
    raw &&
    ({ ...raw, cloudTarget: raw.cloudTarget?.enabled === false ? null : raw.cloudTarget } as
      | AccountWebSession
      | undefined);
  if (
    !result ||
    raw.accessToken !== undefined ||
    raw.refreshToken !== undefined ||
    typeof result.authenticated !== "boolean" ||
    ((result.authenticated || result.refreshRequired) && !OPAQUE.test(result.csrfToken ?? "")) ||
    (!result.authenticated && typeof result.refreshRequired !== "boolean") ||
    (result.cloudTarget !== null && !validCloudTarget(result.cloudTarget)) ||
    (result.authenticated &&
      (!validWebsiteAccount(result.account) ||
        !result.session ||
        !UUID.test(result.session.id) ||
        !Number.isSafeInteger(result.session.expiresAt) ||
        result.session.expiresAt <= Date.now())) ||
    (!result.authenticated && (result.account !== undefined || result.session !== undefined))
  )
    throw new AccountWebError("账号服务返回了无效的会话，请刷新后重试。");
  const overview = result.authenticated
    ? parseAccountOverview(result.overview, result.account!.id)
    : undefined;
  if (overview && overview.account.role !== result.account!.role)
    throw new AccountWebError("账号服务返回了不一致的权限，请刷新后重试。");
  return {
    authenticated: result.authenticated,
    ...(typeof result.csrfToken === "string" ? { csrfToken: result.csrfToken } : {}),
    ...(typeof result.refreshRequired === "boolean"
      ? { refreshRequired: result.refreshRequired }
      : {}),
    cloudTarget: result.cloudTarget
      ? {
          cloudOrigin: result.cloudTarget.cloudOrigin,
          accountOrigin: result.cloudTarget.accountOrigin,
          installationId: result.cloudTarget.installationId,
        }
      : null,
    ...(overview
      ? {
          account: {
            id: result.account!.id,
            username: result.account!.username,
            displayName: result.account!.displayName,
            role: result.account!.role,
          },
          overview,
          session: { id: result.session!.id, expiresAt: result.session!.expiresAt },
        }
      : {}),
  };
}
export function parseAccountOverview(value: unknown, accountId: string): AccountOverview {
  const result = value as AccountOverview | undefined;
  if (
    !result ||
    !validWebsiteAccount(result.account) ||
    result.account.id !== accountId ||
    typeof result.security?.hasPassword !== "boolean" ||
    typeof result.security?.githubLinked !== "boolean" ||
    ![
      result.capabilities?.sessions,
      result.capabilities?.passwordChange,
      result.capabilities?.admin,
      result.capabilities?.links,
    ].every((item) => typeof item === "boolean") ||
    result.capabilities.admin !== (result.account.role === "admin") ||
    ![result.stats?.activeSessions, result.stats?.loginMethods].every(
      (item) => Number.isSafeInteger(item) && item >= 0,
    )
  )
    throw new AccountWebError("账号服务返回了无效的资料，请刷新后重试。");
  return {
    account: {
      id: result.account.id,
      username: result.account.username,
      displayName: result.account.displayName,
      role: result.account.role,
    },
    security: {
      hasPassword: result.security.hasPassword,
      githubLinked: result.security.githubLinked,
    },
    capabilities: {
      sessions: result.capabilities.sessions,
      passwordChange: result.capabilities.passwordChange,
      admin: result.capabilities.admin,
      links: result.capabilities.links,
    },
    stats: { activeSessions: result.stats.activeSessions, loginMethods: result.stats.loginMethods },
    features: parseAccountFeatures(result.features),
  };
}

/** Cookie authority stays in its fixed Account path; no root grant reaches React or storage. */
export class AccountWebClient {
  private epoch = 0;
  private csrfToken = "";
  private requests = new Set<AbortController>();
  private rootId?: string;
  private accountId?: string;
  onSessionLost?: () => void;
  constructor(
    private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly lockCookies: typeof withAccountCookieLock = withAccountCookieLock,
  ) {}
  setCsrf(value: string): void {
    this.csrfToken = value;
  }
  setSession(value: AccountWebSession): void {
    if (this.rootId !== value.session?.id || this.accountId !== value.account?.id)
      this.invalidate();
    this.csrfToken = value.csrfToken ?? "";
    this.rootId = value.session?.id;
    this.accountId = value.account?.id;
  }

  /** A root grant exists only in the current native login operation, then is rotated into HttpOnly cookies. */
  async nativeRequest<T>(
    path: string,
    body?: unknown,
    beforeFence?: (value: T) => void,
  ): Promise<T> {
    if (!/^\/(?:login|register|github\/(?:start|poll|cancel))$/.test(path))
      throw new AccountWebError("登录请求地址无效。");
    const epoch = this.epoch;
    const timeout = AbortSignal.timeout(path === "/github/poll" ? 20000 : 10000);
    try {
      const response = await this.fetcher("/api/v1/account" + path, {
        method: "POST",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: timeout,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const value = await response.json();
      beforeFence?.(value);
      if (epoch !== this.epoch) {
        if (value?.accessToken) void this.revokeTransient(value);
        throw new AccountWebError("账号状态已改变。");
      }
      if (!response.ok) throw accountError(value, response.status, path);
      return value;
    } catch (cause) {
      if (cause instanceof AccountWebError) throw cause;
      throw new AccountWebError(
        path === "/github/poll" && (timeout.aborted || (cause as Error)?.name === "TimeoutError")
          ? "等待 GitHub 登录验证超时，请重新发起授权。"
          : "无法连接账号服务，请检查网络后重试。",
      );
    }
  }
  async revokeTransient(value: any): Promise<void> {
    if (!OPAQUE.test(value?.accessToken ?? "")) return;
    await this.fetcher("/api/v1/account/logout", {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + value.accessToken },
      body: "{}",
    }).catch(() => {});
  }
  async exchangeGrant(
    value: any,
    live: () => boolean,
    options?: { recoverNativeSession: true },
  ): Promise<AccountWebSession> {
    const expectedRoot = this.rootId;
    if (
      !OPAQUE.test(value?.accessToken ?? "") ||
      !OPAQUE.test(value?.refreshToken ?? "") ||
      !UUID.test(value?.account?.id ?? "") ||
      !UUID.test(value?.sessionId ?? "") ||
      !Number.isSafeInteger(value?.accessTokenExpiresAt) ||
      value.accessTokenExpiresAt <= Date.now()
    )
      throw new AccountWebError("登录授权结果无效，请重新发起。");
    return this.lockCookies(async () => {
      if (!live()) {
        await this.revokeTransient(value);
        throw new AccountWebError("账号状态已改变。");
      }
      let current: AccountWebSession;
      try {
        current = parseAccountSession(await this.request("/session"));
      } catch (cause) {
        if (
          options?.recoverNativeSession ||
          !(cause instanceof AccountWebError && cause.status === 401 && expectedRoot === undefined)
        )
          throw cause;
        current = { authenticated: false, refreshRequired: false, cloudTarget: null };
      }
      if (
        current.refreshRequired ||
        (options?.recoverNativeSession &&
          current.authenticated &&
          current.session!.expiresAt <= Date.now() + 5000)
      )
        current = parseAccountSession(
          await this.cookieRequest("/refresh", "POST", {}, current.csrfToken),
        );
      // A lost native exchange response may already have installed this login.
      // Keep the check and the exchange under one lock and never replace a different root.
      if (options?.recoverNativeSession && current.authenticated) {
        if (
          !live() ||
          current.session?.id !== value.sessionId ||
          current.account?.id !== value.account.id
        )
          throw new AccountWebError("登录会话已变更，请重新登录。");
        return current;
      }
      if ((current.authenticated ? current.session?.id : undefined) !== expectedRoot) {
        await this.revokeTransient(value);
        throw new AccountWebError("其他页面已切换账号，请刷新后重新发起登录。");
      }
      if (!live()) {
        await this.revokeTransient(value);
        throw new AccountWebError("账号状态已改变。");
      }
      const response = await this.fetcher(ACCOUNT_WEB_PREFIX + "/session", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + value.accessToken,
        },
        body: JSON.stringify({ refreshToken: value.refreshToken }),
      });
      const body = await response.json();
      if (!response.ok) throw accountError(body, response.status, "/session");
      const result = parseAccountSession(body);
      if (
        !result.authenticated ||
        result.account?.id !== value.account.id ||
        result.session?.id !== value.sessionId
      )
        throw new AccountWebError("账号登录结果不一致，请重新登录。");
      if (!live()) {
        this.setSession(result);
        await this.cookieRequest("/logout", "POST", {});
        this.setSession({
          authenticated: false,
          refreshRequired: false,
          cloudTarget: result.cloudTarget,
        });
        throw new AccountWebError("账号状态已改变。");
      }
      this.setSession(result);
      return result;
    });
  }
  async restoreSession(renewWindowMs = 5000): Promise<AccountWebSession> {
    return this.lockCookies(async () => {
      let next = parseAccountSession(await this.request("/session"));
      if (
        next.refreshRequired ||
        (next.authenticated && next.session!.expiresAt <= Date.now() + renewWindowMs)
      ) {
        next = parseAccountSession(
          await this.cookieRequest("/refresh", "POST", {}, next.csrfToken),
        );
      }
      return next;
    });
  }
  async logoutSession(): Promise<AccountWebSession> {
    const expectedRoot = this.rootId;
    return this.lockCookies(async () => {
      let next = parseAccountSession(await this.request("/session"));
      if (next.refreshRequired) {
        if (next.csrfToken !== this.csrfToken)
          throw new AccountWebError("其他页面已切换账号，请刷新后确认。");
        next = parseAccountSession(
          await this.cookieRequest("/refresh", "POST", {}, next.csrfToken),
        );
      }
      if (next.authenticated && next.session?.id !== expectedRoot)
        throw new AccountWebError("其他页面已切换账号，请刷新后确认。");
      this.setSession(next);
      if (next.authenticated) {
        const result = await this.cookieRequest<{ ok: boolean }>("/logout", "POST", {});
        if (result.ok !== true) throw new AccountWebError("服务端尚未确认退出，请重试。");
      }
      return { authenticated: false, refreshRequired: false, cloudTarget: next.cloudTarget };
    });
  }
  private async cookieRequest<T>(
    path: string,
    method: string,
    body?: unknown,
    csrfToken = this.csrfToken,
  ): Promise<T> {
    const response = await this.fetcher(ACCOUNT_WEB_PREFIX + path, {
      method,
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        "X-CodeShell-CSRF": csrfToken,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok) throw accountError(value, response.status, path);
    if (value?.accessToken !== undefined || value?.refreshToken !== undefined)
      throw new AccountWebError("账号服务返回了不支持的授权结果。");
    return value;
  }
  invalidate(): void {
    this.epoch++;
    for (const controller of this.requests) controller.abort();
    this.requests.clear();
  }
  async readContext(subject: AccountContextSubject, signal?: AbortSignal) {
    if (!this.rootId || subject.accountId !== this.accountId)
      throw new AccountWebError("账号状态已改变。");
    const raw = await this.performRequest<unknown>(
      "/context",
      "GET",
      undefined,
      signal,
      undefined,
      0,
      {},
    );
    return parseAccountContext(raw, subject);
  }

  async patchPreferences(
    subject: AccountContextSubject,
    root: string,
    revision: string,
    mutationId: string,
    patch: PreferencePatch,
    signal?: AbortSignal,
  ): Promise<{ conflict: boolean; module: PreferenceModule }> {
    if (
      !validContextRevision(revision) ||
      root !== this.rootId ||
      subject.accountId !== this.accountId
    )
      throw new AccountWebError("账号状态已改变。");
    const input = {
      expectedAccountId: subject.accountId,
      expectedRootSessionId: root,
      mutationId,
      patch,
    };
    const reply = await this.performRequest<{ module?: unknown; error?: string }>(
      PREFERENCE_PATH,
      "PATCH",
      input,
      signal,
      undefined,
      0,
      { revision },
    );
    const module = parsePreferenceModule(reply?.module);
    if (!module || module.status === "unavailable")
      throw new AccountWebError("账号返回的偏好无效。");
    return { conflict: reply.error === "context_revision_mismatch", module };
  }

  request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal,
    beforeFence?: (value: T) => void,
    attempt = 0,
  ): Promise<T> {
    return this.performRequest(path, method, body, signal, beforeFence, attempt);
  }

  /** POST with `Accept: text/event-stream`. Errors before the stream starts keep the JSON path. */
  stream<T>(
    path: string,
    body: unknown,
    onEvent: (event: string, data: unknown) => void,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.performRequest(path, "POST", body, signal, undefined, 0, undefined, onEvent);
  }

  private async performRequest<T>(
    path: string,
    method: string,
    body: unknown,
    signal: AbortSignal | undefined,
    beforeFence: ((value: T) => void) | undefined,
    attempt: number,
    context?: { revision?: string },
    onEvent?: (event: string, data: unknown) => void,
  ): Promise<T> {
    if (
      path.length > 4096 ||
      (!(context && path === PREFERENCE_PATH) &&
        !/^\/[A-Za-z0-9/_-]+(?:\?[A-Za-z0-9%+.*~=&_-]*)?$/.test(path)) ||
      path.startsWith("//") ||
      /%(?![0-9a-f]{2})/i.test(path)
    )
      throw new AccountWebError("账号请求地址无效。");
    if (method !== "GET" && !this.csrfToken)
      throw new AccountWebError("页面验证尚未完成，请刷新后重试。");
    if (method === "DELETE" && /^\/sessions\/[0-9a-f-]{36}$/.test(path)) {
      const expectedRoot = this.rootId;
      return this.lockCookies(async () => {
        const next = parseAccountSession(await this.request("/session"));
        if (!next.authenticated || next.session?.id !== expectedRoot)
          throw new AccountWebError("账号状态已改变，请刷新后重试。");
        this.setSession(next);
        return this.cookieRequest<T>(path, method);
      });
    }
    const epoch = this.epoch;
    const requestRoot = this.rootId;
    const controller = new AbortController();
    this.requests.add(controller);
    // A cloud model turn can take up to 45 seconds on the account server.
    const chatTurn = method === "POST" && /^\/chat\/(?:dialogs|tasks)\/[0-9a-f-]{36}$/.test(path);
    const request = timedRequestSignal(
      chatTurn ? 60000 : path === "/github/poll" ? 20000 : 10000,
      controller.signal,
      ...(signal ? [signal] : []),
    );
    try {
      const response = await this.fetcher(ACCOUNT_WEB_PREFIX + path, {
        method,
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: request.signal,
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(onEvent ? { Accept: "text/event-stream" } : {}),
          ...(this.csrfToken ? { "X-CodeShell-CSRF": this.csrfToken } : {}),
          ...(context?.revision ? { "If-Match": `"${context.revision}"` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (
        onEvent &&
        response.ok &&
        response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")
      ) {
        const complete = await readAccountEvents(response, (event, data) => {
          if (epoch !== this.epoch || signal?.aborted)
            throw new AccountWebError("账号状态已改变。");
          onEvent(event, data);
        });
        if (epoch !== this.epoch || signal?.aborted) throw new AccountWebError("账号状态已改变。");
        if (complete.event === "error") {
          const failure = complete.data as { status?: unknown } | undefined;
          throw accountError(
            complete.data,
            typeof failure?.status === "number" ? failure.status : 503,
            path,
          );
        }
        return complete.data as T;
      }
      // A denied session check or Cloud ticket can have an empty or proxy-generated
      // body. Keep the HTTP denial distinct from a temporary connection failure.
      const denied =
        (path === "/cloud-tickets" || path === "/session") &&
        (response.status === 401 || response.status === 403);
      const value = context
        ? await readAccountContextJson(response)
        : denied
          ? await response.json().catch(() => undefined)
          : await response.json();
      beforeFence?.(value);
      if (epoch !== this.epoch || signal?.aborted) throw new AccountWebError("账号状态已改变。");
      if (value?.accessToken !== undefined || value?.refreshToken !== undefined)
        throw new AccountWebError("账号服务返回了不支持的授权结果。");
      if (
        context?.revision &&
        response.status === 412 &&
        value?.error === "context_revision_mismatch"
      )
        return value as T;
      if (!response.ok) {
        const passkeyRequest = path === "/passkeys" || path.startsWith("/passkeys/");
        const passkeyBusinessFailure =
          PASSKEY_BUSINESS_UNAUTHORIZED.has(value?.error) ||
          (path === "/passkeys/bootstrap/password" && value?.error === "invalid_credentials");
        // Only authentication_required is rejected before a Passkey ceremony is consumed.
        // invalid_session can instead mean the access credential expired during verification:
        // reconcile the root, but never replay that one-use response.
        const reconcileOnly = passkeyRequest && value?.error === "invalid_session";
        // A native source/target lease can expire while this browser account remains valid.
        // Never retry that one-use request or sign out the independent browser session.
        const remoteAccessBusinessFailure =
          /^\/remote-access\/(?:request(?:\?|$)|approve$|deny$)/.test(path) &&
          value?.error === "remote_access_expired";
        const wrongComputerPasscode =
          /^\/remote-hosts\/[a-f0-9-]{36}\/passcode-access$/.test(path) &&
          value?.error === "computer_passcode_incorrect";
        const businessFailure =
          passkeyBusinessFailure || remoteAccessBusinessFailure || wrongComputerPasscode;
        let sessionLost = response.status === 401 && !businessFailure;
        let retry = false;
        if (
          response.status === 401 &&
          !businessFailure &&
          (!passkeyRequest || value?.error === "authentication_required" || reconcileOnly) &&
          (attempt === 0 || reconcileOnly) &&
          path !== "/session" &&
          path !== "/refresh" &&
          !path.startsWith("/github/") &&
          !["/browser/approve", "/browser/deny"].includes(path)
        ) {
          const expectedRoot = requestRoot;
          try {
            const refreshed = await this.restoreSession();
            if (
              refreshed.authenticated &&
              refreshed.session?.id === expectedRoot &&
              epoch === this.epoch &&
              this.rootId === requestRoot
            ) {
              this.setSession(refreshed);
              retry = !reconcileOnly;
              sessionLost = false;
            }
          } catch (cause) {
            /* An expired root cannot be restored or retried as another account. */
            if (reconcileOnly && !(cause instanceof AccountWebError && cause.status === 401))
              sessionLost = false;
          }
        }
        if (retry)
          return this.performRequest<T>(
            path,
            method,
            body,
            signal,
            beforeFence,
            1,
            context,
            onEvent,
          );
        if (epoch !== this.epoch || requestRoot !== this.rootId)
          throw new AccountWebError("账号状态已改变。");
        if (
          sessionLost &&
          path !== "/session" &&
          path !== "/refresh" &&
          !path.startsWith("/github/")
        )
          this.onSessionLost?.();
        throw accountError(value, response.status, path);
      }
      return value as T;
    } catch (error) {
      if (error instanceof AccountWebError) throw error;
      if (epoch !== this.epoch || signal?.aborted || controller.signal.aborted)
        throw new AccountWebError("账号状态已改变。");
      throw new AccountWebError(
        path === "/github/poll" &&
          (request.signal.aborted || (error as Error)?.name === "TimeoutError")
          ? "等待 GitHub 登录验证超时，请重新发起授权。"
          : "无法连接账号服务，请检查网络后重试。",
      );
    } finally {
      request.dispose();
      this.requests.delete(controller);
    }
  }
}
