/**
 * 常驻凭证:token / link / cookie。
 * - token/link 第一期已有;cookie 第二期改为「具名 cookie 凭证」进库
 *   (用户主动按域拓取存,支持同域多账号),见 credential-use-gate 设计稿。
 */
export type CredentialType = "token" | "link" | "cookie" | "oauth";

/**
 * Only established single-value credentials may be copied into a process
 * environment. OAuth records and cookie jars are structured multi-secret
 * values and must remain behind the credential resolver boundary.
 */
export function credentialAllowsEnvExposure(type: CredentialType): boolean {
  return type === "token" || type === "link";
}

/** An unreadable encrypted value is preserved on disk, but is not a usable secret. */
export function isCredentialSecretAvailable(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.length > 0 && !secret.startsWith("enc:");
}

/** Build a renderer-safe hint without deriving bytes from structured JSON. */
export function credentialSecretHint(
  type: CredentialType,
  secret: string | undefined,
): string | undefined {
  if (!secret) return undefined;
  if (type === "oauth" || type === "cookie") return "****";
  return secret.length > 4 ? `****${secret.slice(-4)}` : "****";
}

export interface OAuthCredentialSecret {
  /** Schema version for the JSON stored in Credential.secret. */
  version?: 1;
  /** Current access token. MCP HTTP auth sends this as Authorization: Bearer. */
  accessToken: string;
  /** Optional refresh token. Stored encrypted with the credential secret. */
  refreshToken?: string;
  /** ISO-8601 expiry time for accessToken. Missing means "unknown", not expired. */
  expiresAt?: string;
  /** Optional ISO-8601 expiry time for a rotating refresh token. */
  refreshTokenExpiresAt?: string;
  /** Upstream token type, usually Bearer. Stored for round-trip/debugging. */
  tokenType?: string;
  /** Space-delimited OAuth scope string returned by many token endpoints. */
  scope?: string;
  /** Structured scopes used by first-party UI/catalog metadata. */
  scopes?: string[];
  /** Token endpoint to use when a future refresh flow is wired. */
  tokenEndpoint?: string;
  /** OAuth client id associated with this token. */
  clientId?: string;
  /** Optional confidential client secret, if the integration requires it. */
  clientSecret?: string;
  /** OAuth issuer discovered for the MCP protected resource. */
  issuer?: string;
  /** RFC 8707 resource indicator used for authorization/token requests. */
  resource?: string;
  /** Optional endpoint used to revoke the refresh/access token on logout. */
  revocationEndpoint?: string;
  /** Dynamic registration result, retained with the encrypted secret. */
  clientRegistration?: {
    clientId: string;
    /** Local client name supplied during dynamic registration, absent on older credentials. */
    clientName?: string;
    clientSecret?: string;
    /** Authorization server stamped by the SDK on this registration. */
    issuer?: string;
    clientIdIssuedAt?: number;
    clientSecretExpiresAt?: number;
  };
}

export interface OAuthTokenResponse {
  access_token: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
  scope?: unknown;
}

export interface OAuthCredentialPublicStatus {
  state: "valid" | "expired" | "missing" | "invalid";
  expiresAt?: string;
  expiresInMs?: number;
  hasRefreshToken?: boolean;
  /** Refresh material is configured and its known lifetime has not ended. */
  canRefresh?: boolean;
  tokenEndpoint?: string;
  clientId?: string;
  scope?: string;
  scopes?: string[];
  error?: string;
}

export interface Credential {
  /**
   * 引用键,kebab-case,全局/项目两层内唯一。
   * - token/link 如 "my-figma-token"。
   * - cookie 为 `${platform}__${slug(label)}`,如 "xiaohongshu__accountA"
   *   (同一域可有多条不同账号,故 id 不等于域名)。
   */
  id: string;
  type: CredentialType;
  /** 展示名。 */
  label: string;
  /**
   * 密文(UI 只显示掩码):
   * - token: token 值;
   * - link: client id/secret 等的 JSON 字符串;
   * - oauth: OAuthCredentialSecret JSON 字符串(access/refresh/expiry/client info);
   * - cookie: 序列化的 cookie jar(JSON.stringify 的 ElectronCookieLike[])。
   */
  secret?: string;
  /** 可选:静态暴露为该 shell env 变量名(进 readShellEnv)。 */
  exposeAsEnv?: string;
  /**
   * 逐条「AI 可自动取用」开关:为 true 时该凭证免过审批门(等价于对它单独开了
   * 全局 credentialUse.autoApprove)。默认 false / 缺省 = 走全局开关 + 审批门。
   * 管的是「AI 取 cookie 文件走 HTTP 请求」(UseCredential)。
   */
  autoUseByAI?: boolean;
  /**
   * 逐条「AI 可自动注入浏览器」开关(仅 cookie):为 true 时 AI 调「注入浏览器」工具
   * (把该 cookie 灌进内置浏览器以登录态打开页面)免审批。默认 false = 弹审批。
   * 与 autoUseByAI 分开 —— 注入浏览器改的是浏览器登录态,比只读取用风险更高。
   */
  autoInjectByAI?: boolean;
  /**
   * link: 业务方 app 注册地址;cookie: 拓取所用平台与主域 + 抓取范围 + 切换策略。
   * - scope="all" 表示该 jar 是整分区全量抓的(切换时整包导回);缺省/"domain" = 仅该域。
   * - switchMode 决定「切换」时怎么写回浏览器:"merge"(默认)只覆盖同名 cookie、保留
   *   分区里其他站(不踢掉别的登录态);"clear" 先清空整分区再注入(干净换号,需显式选)。
   */
  meta?: {
    /** Versioned Link connection metadata; private retirement entries use their own schema. */
    recordSchemaVersion?: 2;
    /** Routing and authorization strategy derive from this reviewed recipe. */
    linkRecipeId?: import("@cjhyy/code-shell-link").LinkRecipeId;
    appUrl?: string;
    platform?: string;
    domain?: string;
    scope?: "domain" | "all";
    switchMode?: "clear" | "merge";
    /** Opt in to writing browser-side cookie rotations back to this saved credential. */
    autoRefreshFromBrowser?: boolean;
    /** Link provider id for credentials owned by a local/server app connection. */
    linkProvider?: string;
    /** Offline legacy cleanup fence. Never authorizes a reconnect or an execution. */
    linkCleanupDisabled?: boolean;
    /** Provider-specific connection method, e.g. fine-grained-pat or github-app. */
    linkConnectionMethod?: string;
    /** Where the selected Link executes; runtime must not silently select another account. */
    linkExecutionRuntime?: "local" | "server";
    /** How a local Link credential was obtained without exposing its secret to the renderer. */
    linkAuthSource?: "manual-token" | "github-cli" | "cli-session" | "browser-oauth" | "mcp-oauth";
    /** Fixed execution adapter. CLI bindings never resolve or copy a provider token. */
    linkExecutionBackend?: "http-token" | "cli" | "remote" | "mcp";
    /** Remote Link authority; downstream tokens remain in the Host credential store. */
    linkRemoteIssuer?: string;
    linkRemoteConnectionId?: string;
    linkRemoteGrantId?: string;
    linkRemoteState?: "connected" | "refreshing" | "reconnect";
    /** Durable device OAuth rotation marker; an incomplete rotation is never replayed. */
    linkOAuthState?: "connected" | "refreshing" | "reconnect";
    /** False for provider-owned Link secrets that must only flow through LinkAction. */
    agentExposable?: boolean;
    /** Stable upstream account/user id returned by the provider validation endpoint. */
    linkAccountId?: string;
    /** Human-readable upstream account label shown in the Link page. */
    linkAccountLabel?: string;
    /** Safe resource labels returned during validation for a compact Link card preview. */
    linkResourceLabels?: string[];
    /** Reviewed provider-owned groups selected in the downstream Link consent. */
    linkResourceGroups?: Array<{ id: string; items: Array<{ id: string; label: string }> }>;
    /** Provider Action ids enabled for this connection. */
    linkCapabilityIds?: string[];
    /** ISO timestamp of the last successful live provider validation. */
    linkLastVerifiedAt?: string;
    /** OAuth provider/integration id, e.g. "figma". */
    oauthProvider?: string;
    /** MCP server identity associated with an advanced OAuth login. */
    mcpServerName?: string;
    mcpServerUrl?: string;
    issuer?: string;
    resource?: string;
    /** OAuth authorization endpoint, used by UI/login launchers. */
    authUrl?: string;
    /** OAuth token endpoint, duplicated from secret for non-secret UI display. */
    tokenEndpoint?: string;
    /** OAuth client id, duplicated from secret for non-secret UI display. */
    clientId?: string;
    /** OAuth scopes requested for this credential. */
    scopes?: string[];
    revocationEndpoint?: string;
    /** Last successful refresh time. */
    lastRefreshAt?: string;
    /** Normalized refresh diagnostics; never contains endpoint response bodies. */
    lastRefreshFailedAt?: string;
    lastRefreshErrorCode?: "invalid_grant" | "network" | "server_error" | "invalid_response";
  };
}

export interface CredentialStoreFile {
  version: 1;
  credentials: Credential[];
}
