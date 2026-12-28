import { runDesktopCredentialOperation } from "./credential-file-client.js";
import { linkConnectionMetadata } from "@cjhyy/code-shell-link";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens as SdkOAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  CredentialStore,
  authorize,
  createHardenedOAuthFetch,
  logger,
  mergeOAuthTokenResponse,
  parseOAuthCredentialSecret,
  shouldRefreshOAuthCredential,
  type Credential,
  type MaskedCredential,
  type OAuthCredentialSecret,
  type OAuthTokenResponse,
  type OAuthTokens,
} from "@cjhyy/code-shell-core";
import { MCP_OAUTH_PROFILES, type McpOAuthProfile } from "./mcp-oauth-profiles.js";
import { assertMcpOAuthCredentialBinding } from "@cjhyy/code-shell-core/internal";

export type McpOAuthLoginInput =
  | { source: "catalog"; profileId: string; credentialId?: string }
  | {
      source: "mcp";
      serverName: string;
      serverUrl: string;
      credentialId?: string;
      clientId?: string;
      authorizationEndpoint?: string;
      tokenEndpoint?: string;
      scopes?: string[];
    };

export interface McpOAuthActionResult {
  credential: MaskedCredential;
  warning?: "remote_revoke_failed";
}

type OAuthErrorCode = NonNullable<Credential["meta"]>["lastRefreshErrorCode"];

export type McpOAuthServiceErrorCode =
  | "invalid_request"
  | "access_denied"
  | "timeout"
  | "network_error"
  | "server_error"
  | "protocol_error";

type OAuthFailureStage =
  | "validation"
  | "authorization"
  | "discovery_registration"
  | "authorization_callback"
  | "token_exchange"
  | "credential_verification";

export type McpOAuthVerificationStage =
  | "credential_binding"
  | "mcp_initialize"
  | "tool_discovery"
  | "account_verification"
  | "capability_verification";

export type McpOAuthVerificationReason =
  | "binding_mismatch"
  | "cancelled"
  | "network_error"
  | "http_error"
  | "protocol_error"
  | "tool_unavailable"
  | "invalid_pagination"
  | "response_too_large"
  | "account_tool_error"
  | "account_identity_unavailable"
  | "no_read_capabilities";

/** Only Host-generated, fixed diagnostic fields survive provider error normalization. */
export class McpOAuthVerificationError extends Error {
  constructor(
    readonly verificationStage: McpOAuthVerificationStage,
    readonly reason: McpOAuthVerificationReason,
    readonly status?: number,
  ) {
    super("MCP connection verification failed");
  }
}

interface McpOAuthServiceOptions {
  store?: CredentialStore;
  fetch?: typeof fetch;
  openExternal: (url: string) => Promise<void> | void;
  authorizeFn?: typeof authorize;
  profiles?: Readonly<Record<string, McpOAuthProfile>>;
  now?: () => number;
  onCredentialsChanged?: () => void;
  revocationTimeoutMs?: number;
  logWarning?: (event: string, fields: Record<string, unknown>) => void;
}

interface LoginSpec {
  credentialId: string;
  label: string;
  provider?: string;
  serverName?: string;
  serverUrl: string;
  clientId?: string;
  clientSecret?: string;
  clientRegistration?: OAuthCredentialSecret["clientRegistration"];
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  revocationEndpoint?: string;
  scopes?: string[];
  registrationClientName?: string;
}

/** Host connection adapters may validate and atomically adopt a candidate themselves. */
export interface HostMcpOAuthLoginOptions {
  signal?: AbortSignal;
  callbackTimeoutMs?: number;
  onAuthorizationUrl?: (url: string, expiresAt: string) => Promise<void> | void;
  validateCredential?: (credential: Credential, signal?: AbortSignal) => Promise<Credential>;
}

class NormalizedOAuthError extends Error {
  constructor(
    message: string,
    readonly code: OAuthErrorCode,
  ) {
    super(message);
  }
}

class StaleOAuthOperationError extends Error {}

class OAuthStageError extends Error {
  constructor(
    readonly stage: OAuthFailureStage,
    readonly internalCause: unknown,
  ) {
    super("OAuth stage failed");
  }
}

export class McpOAuthServiceError extends Error {
  readonly name = "McpOAuthServiceError";

  constructor(
    readonly code: McpOAuthServiceErrorCode,
    message: string,
    readonly stage: OAuthFailureStage,
    readonly status?: number,
    readonly verificationStage?: McpOAuthVerificationStage,
    readonly reason?: McpOAuthVerificationReason,
  ) {
    super(`MCP_OAUTH_${code.toUpperCase()}: ${message}`);
  }
}

function safeCredentialId(value: string): string {
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new Error("OAuth credential id contains unsupported characters");
  }
  return id;
}

function generatedCredentialId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100);
  return safeCredentialId(`${slug || "mcp"}-oauth`);
}

export function validateOAuthEndpoint(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  const local =
    url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error(`${label} must use HTTPS (HTTP is allowed only for localhost)`);
  }
  if (url.username || url.password) throw new Error(`${label} must not include URL credentials`);
  return url;
}

/** Match the SDK's binding key, including its single trailing-slash tolerance. */
function sameOAuthIssuer(left: string, right: string): boolean {
  const a = validateOAuthEndpoint(left, "OAuth issuer").href;
  const b = validateOAuthEndpoint(right, "OAuth issuer").href;
  return (
    a === b ||
    (a.endsWith("/") && a.slice(0, -1) === b) ||
    (b.endsWith("/") && b.slice(0, -1) === a)
  );
}

function normalizedErrorCode(err: unknown): OAuthErrorCode {
  if (err instanceof NormalizedOAuthError) return err.code;
  const message = err instanceof Error ? err.message : String(err);
  if (/invalid_grant/i.test(message)) return "invalid_grant";
  if (/fetch|network|ECONN|ENOTFOUND|timed out/i.test(message)) return "network";
  if (/\(5\d\d\)|server/i.test(message)) return "server_error";
  return "invalid_response";
}

function internalErrorMessage(error: unknown): string {
  if (error instanceof OAuthStageError) return internalErrorMessage(error.internalCause);
  return error instanceof Error ? error.message : String(error);
}

function internalStatus(error: unknown): number | undefined {
  if (error instanceof OAuthStageError) return internalStatus(error.internalCause);
  if (error && typeof error === "object") {
    const direct = (error as { status?: unknown }).status;
    if (typeof direct === "number" && direct >= 400 && direct <= 599) return direct;
    const responseStatus = (error as { response?: { status?: unknown } }).response?.status;
    if (typeof responseStatus === "number" && responseStatus >= 400 && responseStatus <= 599) {
      return responseStatus;
    }
  }
  const match = internalErrorMessage(error).match(/(?:^|\D)([45]\d{2})(?:\D|$)/);
  return match ? Number(match[1]) : undefined;
}

function publicOAuthError(error: unknown, fallbackStage: OAuthFailureStage): McpOAuthServiceError {
  if (error instanceof McpOAuthServiceError) return error;
  if (error instanceof McpOAuthVerificationError) {
    const code =
      error.reason === "network_error"
        ? "network_error"
        : error.status !== undefined && error.status >= 500
          ? "server_error"
          : "protocol_error";
    return new McpOAuthServiceError(
      code,
      "MCP connection verification failed",
      "credential_verification",
      error.status,
      error.verificationStage,
      error.reason,
    );
  }
  const stage = error instanceof OAuthStageError ? error.stage : fallbackStage;
  const message = internalErrorMessage(error);
  const status = internalStatus(error);
  let code: McpOAuthServiceErrorCode;
  let publicMessage: string;
  if (/access_denied|access denied/i.test(message)) {
    code = "access_denied";
    publicMessage = "OAuth authorization was denied";
  } else if (/timed out|timeout|aborted/i.test(message)) {
    code = "timeout";
    publicMessage = "OAuth authorization timed out";
  } else if (/fetch|network|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message)) {
    code = "network_error";
    publicMessage = "OAuth network request failed";
  } else if (status !== undefined && status >= 500) {
    code = "server_error";
    publicMessage = "OAuth failed";
  } else if (stage === "validation") {
    code = "invalid_request";
    publicMessage = "OAuth configuration is invalid";
  } else {
    code = "protocol_error";
    publicMessage = "OAuth failed";
  }
  return new McpOAuthServiceError(code, publicMessage, stage, status);
}

async function responseError(response: Response, action: string): Promise<NormalizedOAuthError> {
  let code: OAuthErrorCode = response.status >= 500 ? "server_error" : "invalid_response";
  try {
    const data = (await response.json()) as { error?: unknown };
    if (data.error === "invalid_grant") code = "invalid_grant";
  } catch {
    // Never surface the raw response body: it can contain tokens/provider details.
  }
  return new NormalizedOAuthError(`OAuth ${action} failed (${response.status})`, code);
}

async function startLoopbackCallback(expectedState: string): Promise<{
  redirectUrl: string;
  code: Promise<string>;
  close(): void;
}> {
  let settle!: (code: string) => void;
  let reject!: (err: Error) => void;
  const code = new Promise<string>((resolve, rejectPromise) => {
    settle = resolve;
    reject = rejectPromise;
  });
  let done = false;
  let closing = false;
  const closeServer = () => {
    if (closing || !server.listening) return;
    closing = true;
    server.close();
  };
  const server = createServer((req, res) => {
    const url = URL.parse(req.url ?? "/", "http://127.0.0.1");
    if (!url) {
      req.resume();
      res.writeHead(400).end("Invalid request target");
      return;
    }
    if (url.pathname !== "/callback") {
      res.writeHead(404).end("Not found");
      return;
    }
    if (done) {
      res.writeHead(410, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>OAuth callback already consumed</h1><p>You can close this window.</p>");
      return;
    }
    const finish = (err?: Error, authorizationCode?: string) => {
      if (done) return;
      done = true;
      closeServer();
      if (err) reject(err);
      else settle(authorizationCode!);
    };
    if (url.searchParams.get("state") !== expectedState) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>Invalid OAuth callback</h1><p>You can close this window.</p>");
      finish(new Error("Invalid OAuth callback: state mismatch"));
      return;
    }
    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>Authorization was not completed</h1><p>You can close this window.</p>");
      finish(new Error(oauthError === "access_denied" ? "OAuth access denied" : "OAuth failed"));
      return;
    }
    const authorizationCode = url.searchParams.get("code");
    if (!authorizationCode) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>Invalid OAuth callback</h1><p>You can close this window.</p>");
      finish(new Error("Invalid OAuth callback: missing code"));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      "<h1>Authorization received / 已收到授权</h1><p>Return to CodeShell to see the verification result. 请返回 CodeShell 查看核验结果。</p>",
    );
    finish(undefined, authorizationCode);
  });
  await new Promise<void>((resolve, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("OAuth callback listener failed to bind");
  }
  return {
    redirectUrl: `http://127.0.0.1:${address.port}/callback`,
    code,
    close: closeServer,
  };
}

export class McpOAuthService {
  private async credentialOperation<T>(
    write: boolean,
    work: (store: CredentialStore) => T,
    assertCurrent?: () => void,
  ): Promise<T> {
    if (this.options.store) {
      assertCurrent?.();
      return work(this.options.store);
    }
    return runDesktopCredentialOperation(
      undefined,
      ["user"],
      write ? "user" : undefined,
      work,
      assertCurrent,
    );
  }
  private readonly fetchFn: typeof fetch;
  private readonly authorizeFn: typeof authorize;
  private readonly profiles: Readonly<Record<string, McpOAuthProfile>>;
  private readonly now: () => number;
  private readonly revocationTimeoutMs: number;
  private readonly logWarning: (event: string, fields: Record<string, unknown>) => void;
  private readonly refreshes = new Map<
    string,
    Promise<{ accessToken: string; expiresAt?: string }>
  >();
  private readonly logins = new Map<string, Promise<unknown>>();
  private readonly generations = new Map<string, number>();
  private readonly loggingOut = new Set<string>();
  private readonly logouts = new Map<string, Promise<{ removed: true; remoteRevoked: boolean }>>();

  constructor(private readonly options: McpOAuthServiceOptions) {
    this.fetchFn = createHardenedOAuthFetch(options.fetch ?? fetch);
    this.authorizeFn = options.authorizeFn ?? authorize;
    this.profiles = options.profiles ?? MCP_OAUTH_PROFILES;
    this.now = options.now ?? Date.now;
    this.revocationTimeoutMs = Math.max(1, Math.min(30_000, options.revocationTimeoutMs ?? 5_000));
    this.logWarning = options.logWarning ?? ((event, fields) => logger.warn(event, fields));
  }

  async login(input: McpOAuthLoginInput): Promise<McpOAuthActionResult> {
    return this.runLogin(input, {}, async (spec, result, generation) => ({
      credential: await this.saveLogin(spec, result.secret, result.meta, generation),
    }));
  }

  /** Returns a Host-only candidate; the Link owner performs its reviewed CAS commit. */
  async authorizeCredential(
    input: McpOAuthLoginInput,
    options: HostMcpOAuthLoginOptions,
  ): Promise<Credential> {
    return this.runLogin(input, options, async (spec, result, generation) => {
      const minted = this.loginCredential(spec, result.secret, result.meta);
      try {
        options.signal?.throwIfAborted();
        const candidate = options.validateCredential
          ? await options.validateCredential(minted, options.signal)
          : minted;
        options.signal?.throwIfAborted();
        if (!this.isCurrentGeneration(spec.credentialId, generation))
          throw new StaleOAuthOperationError();
        return candidate;
      } catch (error) {
        await this.revokeDetachedCredential(minted).catch(() => false);
        throw error;
      }
    });
  }

  private async runLogin<T>(
    input: McpOAuthLoginInput,
    options: HostMcpOAuthLoginOptions,
    complete: (
      spec: LoginSpec,
      result: { secret: OAuthCredentialSecret; meta: Partial<NonNullable<Credential["meta"]>> },
      generation: number,
    ) => T | Promise<T>,
  ): Promise<T> {
    let stage: OAuthFailureStage = "validation";
    try {
      options.signal?.throwIfAborted();
      const requested = this.loginSpec(input);
      validateOAuthEndpoint(requested.serverUrl, "MCP server URL");
      if (this.logins.has(requested.credentialId))
        throw new Error(
          `OAuth credential "${requested.credentialId}" login is already in progress`,
        );
      if (this.loggingOut.has(requested.credentialId))
        throw this.unavailable(requested.credentialId);
      const generation = this.generationOf(requested.credentialId) + 1;
      this.generations.set(requested.credentialId, generation);
      this.refreshes.delete(requested.credentialId);
      const operation = (async (): Promise<T> => {
        const spec = await this.credentialOperation(false, (store) => {
          this.assertLoginCredentialOwnership(requested, store);
          return this.withStoredLoginMetadata(requested, store);
        });
        if (!this.isCurrentGeneration(spec.credentialId, generation))
          throw new StaleOAuthOperationError();
        options.signal?.throwIfAborted();
        if (spec.authorizationEndpoint)
          validateOAuthEndpoint(spec.authorizationEndpoint, "authorization endpoint");
        if (spec.tokenEndpoint) validateOAuthEndpoint(spec.tokenEndpoint, "token endpoint");
        if (spec.revocationEndpoint)
          validateOAuthEndpoint(spec.revocationEndpoint, "revocation endpoint");
        const hasExplicitEndpoint = Boolean(spec.authorizationEndpoint || spec.tokenEndpoint);
        if (
          hasExplicitEndpoint &&
          !(spec.clientId && spec.authorizationEndpoint && spec.tokenEndpoint)
        ) {
          throw new Error(
            "Explicit OAuth metadata requires clientId, authorizationEndpoint and tokenEndpoint",
          );
        }

        const explicit =
          Boolean(spec.clientId && spec.authorizationEndpoint && spec.tokenEndpoint) &&
          (input.source !== "catalog" || Boolean(requested.authorizationEndpoint));
        stage = explicit ? "authorization" : "discovery_registration";
        const result = explicit
          ? await this.explicitLogin(spec, options)
          : await this.discoveryLogin(spec, options);
        stage = "credential_verification";
        return complete(spec, result, generation);
      })();
      const pending = operation.finally(() => {
        if (this.logins.get(requested.credentialId) === pending) {
          this.logins.delete(requested.credentialId);
        }
      });
      this.logins.set(requested.credentialId, pending);
      return await pending;
    } catch (error) {
      const normalized = publicOAuthError(error, stage);
      this.logWarning("mcp.oauth.failed", {
        stage: normalized.stage,
        code: normalized.code,
        ...(normalized.status === undefined ? {} : { status: normalized.status }),
        ...(normalized.verificationStage
          ? { verificationStage: normalized.verificationStage }
          : {}),
        ...(normalized.reason ? { reason: normalized.reason } : {}),
      });
      throw normalized;
    }
  }

  async refresh(credentialId: string): Promise<McpOAuthActionResult> {
    const id = safeCredentialId(credentialId);
    const serverUrl = (await this.oauthCredential(id)).meta?.mcpServerUrl;
    if (!serverUrl) throw this.unavailable(id);
    await this.resolveAccessToken(id, { serverUrl, forceRefresh: true });
    return { credential: await this.masked(credentialId) };
  }

  async resolveAccessToken(
    credentialId: string,
    opts: { serverUrl: string; forceRefresh?: boolean },
  ): Promise<{ accessToken: string; expiresAt?: string }> {
    const id = safeCredentialId(credentialId);
    if (this.loggingOut.has(id)) throw this.unavailable(id);
    const login = this.logins.get(id);
    if (login) {
      await login;
      return this.resolveAccessToken(id, opts);
    }
    const generation = this.generationOf(id);
    const cred = await this.oauthCredential(id);
    if (!this.isCurrentGeneration(id, generation)) throw this.unavailable(id);
    const secret = parseOAuthCredentialSecret(cred.secret!);
    assertMcpOAuthCredentialBinding(cred, opts.serverUrl, secret);
    if (
      linkConnectionMetadata(cred.meta).linkExecutionBackend === "mcp" &&
      cred.meta?.linkOAuthState === "reconnect"
    )
      throw new NormalizedOAuthError(`OAuth credential "${id}" requires login`, "invalid_grant");
    const decision = shouldRefreshOAuthCredential(secret, { now: this.now });
    if (!opts.forceRefresh && decision === "no") {
      return { accessToken: secret.accessToken, expiresAt: secret.expiresAt };
    }
    if (!secret.refreshToken || !secret.tokenEndpoint || !secret.clientId) {
      throw new NormalizedOAuthError(`OAuth credential "${id}" requires login`, "invalid_grant");
    }

    const inflight = this.refreshes.get(id);
    const operation =
      inflight ?? this.performRefresh(id, Boolean(opts.forceRefresh), generation, opts.serverUrl);
    const pending = inflight
      ? operation
      : operation.finally(() => {
          if (this.refreshes.get(id) === pending) this.refreshes.delete(id);
        });
    if (!inflight) this.refreshes.set(id, pending);
    try {
      const result = await pending;
      const current = await this.oauthCredential(id);
      if (!this.isCurrentGeneration(id, generation)) throw this.unavailable(id);
      assertMcpOAuthCredentialBinding(
        current,
        opts.serverUrl,
        parseOAuthCredentialSecret(current.secret!),
      );
      return result;
    } catch (err) {
      if (!this.isCurrentGeneration(id, generation)) throw this.unavailable(id);
      const current = await this.oauthCredential(id);
      if (!this.isCurrentGeneration(id, generation)) throw this.unavailable(id);
      assertMcpOAuthCredentialBinding(
        current,
        opts.serverUrl,
        parseOAuthCredentialSecret(current.secret!),
      );
      if (current.secret !== cred.secret) throw this.unavailable(id);
      const trulyExpired = secret.expiresAt ? Date.parse(secret.expiresAt) <= this.now() : false;
      if (!opts.forceRefresh && !trulyExpired && normalizedErrorCode(err) !== "invalid_grant") {
        return { accessToken: secret.accessToken, expiresAt: secret.expiresAt };
      }
      throw err;
    }
  }

  logout(credentialId: string): Promise<{ removed: true; remoteRevoked: boolean }> {
    const id = safeCredentialId(credentialId);
    const inflightLogout = this.logouts.get(id);
    if (inflightLogout) return inflightLogout;
    this.loggingOut.add(id);
    this.generations.set(id, this.generationOf(id) + 1);
    const pending = this.oauthCredential(id)
      .then((cred) => this.performLogout(id, cred))
      .finally(() => {
        this.loggingOut.delete(id);
        this.logouts.delete(id);
      });
    this.logouts.set(id, pending);
    return pending;
  }

  /** Best-effort provider cleanup after a Host has already removed local authority. */
  async revokeDetachedCredential(credential: Credential): Promise<boolean> {
    if (
      credential.type !== "oauth" ||
      !credential.secret ||
      linkConnectionMetadata(credential.meta).linkExecutionBackend === "remote"
    )
      throw new Error("OAuth credential is unavailable");
    const secret = parseOAuthCredentialSecret(credential.secret);
    const detachedTokens = new Set([secret.accessToken, secret.refreshToken].filter(Boolean));
    for (const saved of await this.credentialOperation(false, (store) => store.list("full"))) {
      if (saved.type !== "oauth" || !saved.secret) continue;
      let active: OAuthCredentialSecret;
      try {
        active = parseOAuthCredentialSecret(saved.secret);
      } catch {
        continue;
      }
      // Providers can reuse tokens for a fresh connection ID. Token matching is
      // only a cleanup veto; it never supplies authority for another connection.
      if (
        detachedTokens.has(active.accessToken) ||
        (active.refreshToken && detachedTokens.has(active.refreshToken))
      )
        return false;
    }
    if (!secret.revocationEndpoint) return false;
    validateOAuthEndpoint(secret.revocationEndpoint, "revocation endpoint");
    const token = secret.refreshToken ?? secret.accessToken;
    const params = new URLSearchParams({ token });
    params.set("token_type_hint", secret.refreshToken ? "refresh_token" : "access_token");
    if (secret.clientId) params.set("client_id", secret.clientId);
    if (secret.clientSecret) params.set("client_secret", secret.clientSecret);
    const response = await this.fetchRevocation(secret.revocationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
    return response.ok;
  }

  private async performLogout(
    id: string,
    originalCredential: Credential,
  ): Promise<{ removed: true; remoteRevoked: boolean }> {
    let remoteRevoked: boolean;
    let removed: boolean;
    try {
      const inflightRefresh = this.refreshes.get(id);
      if (inflightRefresh) await inflightRefresh.catch(() => undefined);
      const current = await this.credentialOperation(false, (store) => store.resolve(id, "full"));
      if (current && (current.type !== "oauth" || current.secret !== originalCredential.secret))
        throw this.unavailable(id);
      const credential = originalCredential;
      const secret = parseOAuthCredentialSecret(credential.secret!);
      remoteRevoked = !secret.revocationEndpoint;
      if (secret.revocationEndpoint) {
        try {
          validateOAuthEndpoint(secret.revocationEndpoint, "revocation endpoint");
          const token = secret.refreshToken ?? secret.accessToken;
          const params = new URLSearchParams({ token });
          params.set("token_type_hint", secret.refreshToken ? "refresh_token" : "access_token");
          if (secret.clientId) params.set("client_id", secret.clientId);
          if (secret.clientSecret) params.set("client_secret", secret.clientSecret);
          const response = await this.fetchRevocation(secret.revocationEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: params.toString(),
          });
          remoteRevoked = response.ok;
        } catch {
          remoteRevoked = false;
        }
      }
    } finally {
      removed = await this.credentialOperation(true, (store) =>
        store.compareAndSwap("user", id, originalCredential, null),
      );
      if (removed) this.changed();
    }
    if (!removed) throw this.unavailable(id);
    return { removed: true, remoteRevoked };
  }

  private loginSpec(input: McpOAuthLoginInput): LoginSpec {
    if (input.source === "catalog") {
      const profile = this.profiles[input.profileId];
      if (!profile) throw new Error(`OAuth profile "${input.profileId}" is not supported`);
      return {
        credentialId: safeCredentialId(input.credentialId ?? `${profile.provider}-oauth`),
        label: `${profile.label} OAuth`,
        provider: profile.provider,
        serverUrl: profile.serverUrl,
        clientId: profile.clientId,
        authorizationEndpoint: profile.authorizationEndpoint,
        tokenEndpoint: profile.tokenEndpoint,
        revocationEndpoint: profile.revocationEndpoint,
        scopes: profile.scopes,
        registrationClientName: profile.registrationClientName,
      };
    }
    const serverName = input.serverName.trim();
    if (!serverName) throw new Error("MCP OAuth login requires a server name");
    const scopes = input.scopes?.map((scope) => scope.trim()).filter(Boolean);
    return {
      credentialId: safeCredentialId(input.credentialId ?? generatedCredentialId(serverName)),
      label: `${serverName} OAuth`,
      serverName,
      serverUrl: input.serverUrl.trim(),
      clientId: input.clientId?.trim() || undefined,
      authorizationEndpoint: input.authorizationEndpoint?.trim() || undefined,
      tokenEndpoint: input.tokenEndpoint?.trim() || undefined,
      scopes: scopes?.length ? scopes : undefined,
    };
  }

  private withStoredLoginMetadata(spec: LoginSpec, store: CredentialStore): LoginSpec {
    const prior = store.resolve(spec.credentialId, "full");
    if (
      !prior ||
      prior.type !== "oauth" ||
      !prior.secret ||
      prior.meta?.mcpServerUrl !== spec.serverUrl
    ) {
      return spec;
    }
    let secret: OAuthCredentialSecret;
    try {
      secret = parseOAuthCredentialSecret(prior.secret);
    } catch {
      return spec;
    }
    // A catalog profile that changed its registered name needs a fresh DCR.
    // Historical records without that name cannot identify the old client.
    if (
      spec.registrationClientName &&
      !spec.clientId &&
      secret.clientRegistration?.clientName !== spec.registrationClientName
    ) return spec;
    const storedClientId = secret.clientRegistration?.clientId ?? secret.clientId;
    const clientId = spec.clientId ?? storedClientId ?? prior.meta.clientId;
    const sameRegistration = Boolean(clientId && storedClientId && clientId === storedClientId);
    const clientSecret = secret.clientSecret ?? secret.clientRegistration?.clientSecret;
    if (sameRegistration && clientSecret) {
      for (const [requested, stored] of [
        [spec.authorizationEndpoint, prior.meta.authUrl],
        [spec.tokenEndpoint, secret.tokenEndpoint ?? prior.meta.tokenEndpoint],
      ]) {
        if (requested && (!stored || new URL(requested).href !== new URL(stored).href)) {
          throw new McpOAuthServiceError(
            "invalid_request",
            "Saved OAuth registration is bound to other endpoints; use a new credential",
            "validation",
          );
        }
      }
    }
    return {
      ...spec,
      clientId,
      clientSecret: sameRegistration ? clientSecret : undefined,
      clientRegistration: sameRegistration ? secret.clientRegistration : undefined,
      // Older issuer fields may be an unvalidated metadata echo. This fallback
      // only stamps the public client_id below; stored secrets never enter SDK discovery.
      issuer: sameRegistration
        ? (secret.clientRegistration?.issuer ?? secret.issuer ?? prior.meta.issuer)
        : undefined,
      authorizationEndpoint: spec.authorizationEndpoint ?? prior.meta.authUrl,
      tokenEndpoint: spec.tokenEndpoint ?? secret.tokenEndpoint ?? prior.meta.tokenEndpoint,
      revocationEndpoint:
        spec.revocationEndpoint ?? secret.revocationEndpoint ?? prior.meta.revocationEndpoint,
      scopes: spec.scopes?.length ? spec.scopes : (secret.scopes ?? prior.meta.scopes ?? undefined),
    };
  }

  private assertLoginCredentialOwnership(spec: LoginSpec, store: CredentialStore): void {
    const prior = store.resolve(spec.credentialId, "full");
    if (!prior) return;
    const priorProvider = prior.meta?.oauthProvider;
    const sameProvider = priorProvider === spec.provider;
    let sameServer: boolean;
    try {
      const priorServer = prior.meta?.mcpServerUrl;
      sameServer =
        typeof priorServer === "string" &&
        new URL(priorServer).href === new URL(spec.serverUrl).href;
    } catch {
      sameServer = false;
    }
    if (prior.type !== "oauth" || !sameProvider || !sameServer) {
      throw new Error(
        `OAuth credential "${spec.credentialId}" belongs to another provider or MCP server`,
      );
    }
  }

  private async explicitLogin(
    spec: LoginSpec,
    options: HostMcpOAuthLoginOptions = {},
  ): Promise<{
    secret: OAuthCredentialSecret;
    meta: Partial<NonNullable<Credential["meta"]>>;
  }> {
    let tokens: OAuthTokens;
    try {
      tokens = await this.authorizeFn(
        {
          clientId: spec.clientId!,
          clientSecret: spec.clientSecret,
          authorizationEndpoint: spec.authorizationEndpoint!,
          tokenEndpoint: spec.tokenEndpoint!,
          scopes: spec.scopes,
          resource: spec.serverUrl,
        },
        {
          openExternal: options.onAuthorizationUrl
            ? (url) =>
                options.onAuthorizationUrl!(
                  url,
                  new Date(this.now() + (options.callbackTimeoutMs ?? 120_000)).toISOString(),
                )
            : this.options.openExternal,
          fetch: this.fetchFn,
          signal: options.signal,
          timeoutMs: options.callbackTimeoutMs,
        },
      );
    } catch (error) {
      throw new OAuthStageError("authorization", error);
    }
    const issuer = spec.issuer ?? new URL(spec.tokenEndpoint!).origin;
    return {
      secret: this.secretFromTokens(tokens, {
        clientId: spec.clientId,
        clientSecret: spec.clientSecret,
        clientRegistration: spec.clientRegistration,
        issuer,
        tokenEndpoint: spec.tokenEndpoint,
        revocationEndpoint: spec.revocationEndpoint,
        resource: spec.serverUrl,
        scopes: spec.scopes,
      }),
      meta: {
        issuer,
        authUrl: spec.authorizationEndpoint,
        tokenEndpoint: spec.tokenEndpoint,
        revocationEndpoint: spec.revocationEndpoint,
        clientId: spec.clientId,
        scopes: spec.scopes,
        resource: spec.serverUrl,
      },
    };
  }

  private async discoveryLogin(
    spec: LoginSpec,
    options: HostMcpOAuthLoginOptions = {},
  ): Promise<{
    secret: OAuthCredentialSecret;
    meta: Partial<NonNullable<Credential["meta"]>>;
  }> {
    if ((spec.clientSecret || spec.clientRegistration?.clientSecret) && !spec.issuer) {
      // Legacy custom refresh remains pinned to its saved endpoint. Only the
      // SDK discovery boundary must reject an unbound stored registration.
      throw new McpOAuthServiceError(
        "invalid_request",
        "Saved OAuth registration has no issuer; use a new credential",
        "discovery_registration",
      );
    }
    options.signal?.throwIfAborted();
    const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
    options.signal?.throwIfAborted();
    const timeoutMs = Math.max(1, Math.min(10 * 60_000, options.callbackTimeoutMs ?? 120_000));
    const state = randomBytes(16).toString("hex");
    const callback = await startLoopbackCallback(state);
    let tokens: SdkOAuthTokens | undefined;
    let verifier = "";
    let clientInformation: OAuthClientInformationMixed | undefined = spec.clientId
      ? { client_id: spec.clientId, issuer: spec.issuer }
      : undefined;
    let registeredClientName = spec.clientRegistration?.clientName;
    let discovery: OAuthDiscoveryState | undefined;
    const clientMetadata: OAuthClientMetadata = {
      client_name: spec.registrationClientName ?? "CodeShell",
      redirect_uris: [callback.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: spec.scopes?.join(" "),
    };
    const provider: OAuthClientProvider = {
      redirectUrl: callback.redirectUrl,
      clientMetadata,
      state: () => state,
      clientInformation: () => clientInformation,
      saveClientInformation: (info) => {
        clientInformation = info;
        registeredClientName = clientMetadata.client_name;
      },
      tokens: () => tokens,
      saveTokens: (next) => {
        tokens = next;
      },
      redirectToAuthorization: async (url) => {
        validateOAuthEndpoint(url.toString(), "authorization endpoint");
        options.signal?.throwIfAborted();
        if (options.onAuthorizationUrl)
          await options.onAuthorizationUrl(
            url.toString(),
            new Date(this.now() + timeoutMs).toISOString(),
          );
        else await this.options.openExternal(url.toString());
      },
      saveCodeVerifier: (next) => {
        verifier = next;
      },
      codeVerifier: () => verifier,
      saveDiscoveryState: (next) => {
        discovery = next;
      },
      discoveryState: () => discovery,
    };
    const safeFetch = (async (url: string | URL, init?: RequestInit) => {
      validateOAuthEndpoint(url.toString(), "OAuth discovery endpoint");
      options.signal?.throwIfAborted();
      return this.fetchFn(url, {
        ...init,
        ...(options.signal
          ? {
              signal: init?.signal
                ? AbortSignal.any([init.signal, options.signal])
                : options.signal,
            }
          : {}),
      });
    }) as typeof fetch;
    let callbackTimeout: ReturnType<typeof setTimeout> | undefined;
    let stage: OAuthFailureStage = "discovery_registration";
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(options.signal?.reason ?? new Error("OAuth authorization aborted"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
    });
    // Discovery can fail before the callback race starts; its abort stays handled.
    void aborted.catch(() => {});
    try {
      const first = await auth(provider, {
        serverUrl: spec.serverUrl,
        scope: spec.scopes?.join(" "),
        fetchFn: safeFetch as never,
      });
      if (first !== "REDIRECT") throw new Error("OAuth discovery did not start authorization");
      stage = "authorization_callback";
      const authorizationCode = await Promise.race([
        callback.code,
        aborted,
        new Promise<never>((_resolve, reject) => {
          callbackTimeout = setTimeout(
            () => reject(new Error("OAuth authorization timed out")),
            timeoutMs,
          );
        }),
      ]);
      stage = "token_exchange";
      await auth(provider, {
        serverUrl: spec.serverUrl,
        scope: spec.scopes?.join(" "),
        authorizationCode,
        fetchFn: safeFetch as never,
      });
    } catch (error) {
      throw new OAuthStageError(stage, error);
    } finally {
      if (callbackTimeout) clearTimeout(callbackTimeout);
      if (onAbort) options.signal?.removeEventListener("abort", onAbort);
      callback.close();
    }
    if (!tokens) throw new Error("OAuth token exchange returned no tokens");
    const metadata = discovery?.authorizationServerMetadata;
    const registered = clientInformation as Record<string, unknown> | undefined;
    // SDK 1.31 binds to the URL discovery actually used, not metadata.issuer
    // (the SDK does not validate that document's self-declared issuer).
    const issuer = discovery?.authorizationServerUrl;
    if (
      !issuer ||
      !tokens.issuer ||
      typeof registered?.issuer !== "string" ||
      !sameOAuthIssuer(tokens.issuer, issuer) ||
      !sameOAuthIssuer(registered.issuer, issuer)
    ) {
      throw new Error("OAuth credentials are not bound to the discovered authorization server");
    }
    const clientId =
      typeof registered?.client_id === "string" ? registered.client_id : spec.clientId;
    if (!clientId) throw new Error("OAuth client registration returned no client id");
    const clientSecret =
      typeof registered?.client_secret === "string" ? registered.client_secret : undefined;
    const response: OAuthTokenResponse = {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_in: tokens.expires_in,
      token_type: tokens.token_type,
      scope: tokens.scope,
    };
    const secret = mergeOAuthTokenResponse(undefined, response, { now: this.now() });
    secret.clientId = clientId;
    secret.clientSecret = clientSecret;
    secret.clientRegistration = {
      clientId,
      clientName: registeredClientName,
      clientSecret,
      issuer: registered.issuer,
      clientIdIssuedAt:
        typeof registered?.client_id_issued_at === "number"
          ? registered.client_id_issued_at
          : undefined,
      clientSecretExpiresAt:
        typeof registered?.client_secret_expires_at === "number"
          ? registered.client_secret_expires_at
          : undefined,
    };
    secret.issuer = tokens.issuer;
    secret.resource = discovery?.resourceMetadata?.resource ?? spec.serverUrl;
    secret.tokenEndpoint = metadata?.token_endpoint;
    secret.revocationEndpoint = (
      metadata as (typeof metadata & { revocation_endpoint?: string }) | undefined
    )?.revocation_endpoint;
    secret.scopes = spec.scopes;
    if (!secret.tokenEndpoint) throw new Error("OAuth discovery returned no token endpoint");
    return {
      secret,
      meta: {
        issuer: secret.issuer,
        resource: secret.resource,
        authUrl: metadata?.authorization_endpoint,
        tokenEndpoint: secret.tokenEndpoint,
        revocationEndpoint: secret.revocationEndpoint,
        clientId,
        scopes: spec.scopes,
      },
    };
  }

  private secretFromTokens(
    tokens: OAuthTokens,
    retained: Partial<OAuthCredentialSecret>,
  ): OAuthCredentialSecret {
    return {
      version: 1,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt ? new Date(tokens.expiresAt).toISOString() : undefined,
      tokenType: tokens.tokenType,
      scope: tokens.scope,
      ...retained,
    };
  }

  private async saveLogin(
    spec: LoginSpec,
    secret: OAuthCredentialSecret,
    discoveredMeta: Partial<NonNullable<Credential["meta"]>>,
    generation: number,
  ): Promise<MaskedCredential> {
    if (!this.isCurrentGeneration(spec.credentialId, generation)) {
      throw new StaleOAuthOperationError();
    }
    const check = () => {
      if (!this.isCurrentGeneration(spec.credentialId, generation))
        throw new StaleOAuthOperationError();
    };
    await this.credentialOperation(
      true,
      (store) => {
        this.assertLoginCredentialOwnership(spec, store);
        store.save("user", this.loginCredential(spec, secret, discoveredMeta));
      },
      check,
    );
    this.changed();
    return this.masked(spec.credentialId);
  }

  private loginCredential(
    spec: LoginSpec,
    secret: OAuthCredentialSecret,
    discoveredMeta: Partial<NonNullable<Credential["meta"]>>,
  ): Credential {
    return {
      id: spec.credentialId,
      type: "oauth",
      label: spec.label,
      secret: JSON.stringify(secret),
      meta: {
        ...discoveredMeta,
        oauthProvider: spec.provider,
        mcpServerName: spec.serverName,
        mcpServerUrl: spec.serverUrl,
      },
    };
  }

  private async performRefresh(
    id: string,
    force: boolean,
    generation: number,
    serverUrl: string,
  ): Promise<{ accessToken: string; expiresAt?: string }> {
    const cred = await this.oauthCredential(id);
    if (!this.isCurrentGeneration(id, generation)) throw this.unavailable(id);
    const secret = parseOAuthCredentialSecret(cred.secret!);
    assertMcpOAuthCredentialBinding(cred, serverUrl, secret);
    if (!force && shouldRefreshOAuthCredential(secret, { now: this.now }) === "no") {
      return { accessToken: secret.accessToken, expiresAt: secret.expiresAt };
    }
    if (!secret.refreshToken || !secret.tokenEndpoint || !secret.clientId) {
      throw new NormalizedOAuthError(`OAuth credential "${id}" requires login`, "invalid_grant");
    }
    try {
      validateOAuthEndpoint(secret.tokenEndpoint, "token endpoint");
      const params = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: secret.refreshToken,
        client_id: secret.clientId,
      });
      if (secret.clientSecret) params.set("client_secret", secret.clientSecret);
      if (secret.scope) params.set("scope", secret.scope);
      if (secret.resource) params.set("resource", secret.resource);
      const response = await this.fetchFn(secret.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      if (!response.ok) throw await responseError(response, "refresh");
      const next = mergeOAuthTokenResponse(secret, (await response.json()) as OAuthTokenResponse, {
        now: this.now(),
      });
      const latest = await this.credentialForGeneration(id, generation);
      assertMcpOAuthCredentialBinding(
        latest,
        serverUrl,
        parseOAuthCredentialSecret(latest.secret!),
      );
      if (latest.secret !== cred.secret) throw new StaleOAuthOperationError();
      if (
        !(await this.credentialOperation(
          true,
          (store) =>
            store.compareAndSwap("user", id, latest, {
              ...latest,
              secret: JSON.stringify(next),
              meta: {
                ...latest.meta,
                lastRefreshAt: new Date(this.now()).toISOString(),
                lastRefreshFailedAt: undefined,
                lastRefreshErrorCode: undefined,
              },
            }),
          () => {
            if (!this.isCurrentGeneration(id, generation)) throw new StaleOAuthOperationError();
          },
        ))
      )
        throw new StaleOAuthOperationError();
      this.changed();
      return { accessToken: next.accessToken, expiresAt: next.expiresAt };
    } catch (err) {
      if (err instanceof StaleOAuthOperationError || !this.isCurrentGeneration(id, generation)) {
        throw this.unavailable(id);
      }
      const code = normalizedErrorCode(err);
      const latest = await this.credentialForGeneration(id, generation);
      assertMcpOAuthCredentialBinding(
        latest,
        serverUrl,
        parseOAuthCredentialSecret(latest.secret!),
      );
      if (latest.secret !== cred.secret) throw this.unavailable(id);
      if (
        !(await this.credentialOperation(
          true,
          (store) =>
            store.compareAndSwap("user", id, latest, {
              ...latest,
              meta: {
                ...latest.meta,
                lastRefreshFailedAt: new Date(this.now()).toISOString(),
                lastRefreshErrorCode: code,
                ...(code === "invalid_grant" &&
                latest.meta?.linkProvider === "figma" &&
                linkConnectionMetadata(latest.meta).linkExecutionBackend === "mcp" &&
                linkConnectionMetadata(latest.meta).linkAuthSource === "mcp-oauth"
                  ? { linkOAuthState: "reconnect" as const }
                  : {}),
              },
            }),
          () => {
            if (!this.isCurrentGeneration(id, generation)) throw new StaleOAuthOperationError();
          },
        ))
      )
        throw this.unavailable(id);
      this.changed();
      throw new NormalizedOAuthError(
        code === "invalid_grant"
          ? `OAuth credential "${id}" requires login`
          : "OAuth refresh failed",
        code,
      );
    }
  }

  private async oauthCredential(id: string): Promise<Credential> {
    const cred = await this.credentialOperation(false, (store) => store.resolve(id, "full"));
    if (
      !cred ||
      cred.type !== "oauth" ||
      linkConnectionMetadata(cred.meta).linkExecutionBackend === "remote" ||
      !cred.secret
    ) {
      throw new Error(`OAuth credential "${id}" is unavailable`);
    }
    return cred;
  }

  private generationOf(id: string): number {
    return this.generations.get(id) ?? 0;
  }

  private async fetchRevocation(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.fetchFn(url, { ...init, signal: controller.signal }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("OAuth revocation timed out"));
          }, this.revocationTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }

  private isCurrentGeneration(id: string, generation: number): boolean {
    return !this.loggingOut.has(id) && this.generationOf(id) === generation;
  }

  private async credentialForGeneration(id: string, generation: number): Promise<Credential> {
    const credential = await this.credentialOperation(false, (store) => store.resolve(id, "full"));
    if (!this.isCurrentGeneration(id, generation)) throw new StaleOAuthOperationError();
    if (
      !credential ||
      credential.type !== "oauth" ||
      linkConnectionMetadata(credential.meta).linkExecutionBackend === "remote" ||
      !credential.secret
    ) {
      throw new StaleOAuthOperationError();
    }
    return credential;
  }

  private unavailable(id: string): Error {
    return new Error(`OAuth credential "${id}" is unavailable`);
  }

  private async masked(id: string): Promise<MaskedCredential> {
    const credential = await this.credentialOperation(false, (store) =>
      store.listMasked("full").find((item) => item.id === id),
    );
    if (!credential) throw new Error(`OAuth credential "${id}" is unavailable`);
    return credential;
  }

  private changed(): void {
    this.options.onCredentialsChanged?.();
  }
}
