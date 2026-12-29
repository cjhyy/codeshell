import {
  createSessionAttachmentHttp,
  sessionAttachmentPath,
  type SessionAttachmentLoaderV3,
  type SessionAttachmentThumbnail,
} from "./session-attachment.js";
import { describeEnvironment, environmentIdentity } from "../environment-identity.js";
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import { join } from "node:path";
import { createModelTraceHttp } from "../model-trace-http.js";
import type { ModelTraceListQuery } from "@cjhyy/code-shell-core/internal";
import {
  createHubConfiguration,
  GLOBAL_CONFIGURATION,
  type HubConfigurationOptions,
  HubConfigurationError,
} from "../hub/configuration.js";
import { createHubFiles, HTML_PREVIEW_ASSETS } from "../hub/files.js";
import { createHubMcpConfiguration } from "../hub/mcp-configuration.js";
import { createHubSessions, type HubSessionRemoval } from "../hub/session-management.js";
import { createHubSkills } from "../hub/skills-management.js";
import type { TrustedDeviceStore } from "../mobile-remote/trusted-device-store.js";
import type { TrustedDevicePublic } from "../mobile-remote/types.js";
import { createSessionHttpResponses } from "../session-http-responses.js";
import {
  isOpaquePanelEntry,
  isPanelRoute,
  isPhonePanelEntryPage,
  isPhonePanelRelayRoute,
  PANEL_ENTRY_API,
  PHONE_PANEL_ENTRY_HEADER,
  PHONE_PANEL_OPENED_HEADER,
  PHONE_PANEL_RELAY_TTL,
} from "./phone-panel-relay.js";

const COOKIE = "cs_desktop_session";
const SESSION_TTL = 30 * 60_000;
const MAX_SESSIONS = 512;
const MAX_WORKSPACES = 32;
const PANEL_TICKET_TTL = 30_000;
const MAX_PANEL_TICKETS = 128;
export interface DesktopWebRequestContext {
  deviceId: string;
  sessionId: string;
  cwd: string;
  /** Recheck both the paired device and Desktop's authoritative workspace registry. */
  isAuthorized: () => Promise<boolean>;
  /** Owner-scoped capabilities may follow renewed execution grants for one account authority. */
  isCapabilityAuthorized?: () => Promise<boolean>;
}

export interface DesktopWebApiOptions {
  mimi?: HubConfigurationOptions["mimi"];
  usage?: {
    listProviders(): unknown;
    query(id: string): Promise<unknown>;
    history(range: "24h" | "7d" | "30d" | "all", cancelled: () => boolean): Promise<unknown>;
  };
  devices: TrustedDeviceStore;
  sessionAttachmentV3?: SessionAttachmentLoaderV3;
  sessionAttachmentThumbnail?: SessionAttachmentThumbnail;
  /** Desktop's existing title store directory: codeShellHome()/desktop. */
  dataDir: string;
  sessionRootDir: string;
  /** Input is untrusted. Return only a workspace already known to Desktop. */
  resolveWorkspace: (
    input: string | undefined,
    deviceId: string,
  ) => string | undefined | Promise<string | undefined>;
  /** Related diagnostic scopes are resolved by Desktop's project authority, per device. */
  resolveModelTraceScopes?: (
    cwd: string,
    deviceId: string,
  ) => ModelTraceListQuery["workspaceScopes"] | Promise<ModelTraceListQuery["workspaceScopes"]>;
  /**
   * The existing Desktop AgentBridge owns this run/configuration admission lock.
   * Reject active runs with status 409, hold the lock through write + hot reload,
   * and notify the existing renderer/remote clients after a successful reload.
   */
  withConfigurationMutation: <T>(cwd: string, write: () => Promise<T>) => Promise<T>;
  isRunning: (sessionId: string) => boolean;
  removeSession?: HubSessionRemoval;
  onSessionsChanged?: (cwd: string, sessionId: string) => void;
  /** Release owner-scoped resources contributed by handleExtra (for example Link probes). */
  onSessionRevoked?: (sessionId: string) => void;
  onClose?: () => void | Promise<void>;
  /** The account computer list, while this computer is registered to an account. */
  accountComputers?: () => string | undefined;
  /** Authenticated same-origin composition point, for example the shared Link API. */
  handleExtra?: (
    request: IncomingMessage,
    response: ServerResponse,
    context: DesktopWebRequestContext,
  ) => boolean | Promise<boolean>;
  now?: () => number;
  sessionTtlMs?: number;
}

export interface DesktopWebHttpApi {
  /** Account relay may admit a Panel page without giving its WebView the native credential. */
  captureRelayPanel?: (
    request: IncomingMessage,
    response: ServerResponse,
    baseUrl: string,
  ) => { deviceId: string; isAuthorized: () => boolean } | undefined;
  /**
   * Optional independent authorization for GET/HEAD Panel assets and rendered
   * .html file previews. A handler may
   * serve only an existing short-lived capability after revalidating its owner
   * and project grant. Return false without writing when no capability matches;
   * the caller must then apply its ordinary access gate. Never accepts API calls.
   */
  handleCapabilityAsset?: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
  handle: (
    request: IncomingMessage,
    response: ServerResponse,
    context: {
      baseUrl: string;
      /** Recheck the entrance authorization captured after its access gate succeeded. */
      isAccessAuthorized?: () => boolean;
      /** Does not authenticate requests or extend their captured access tokens. */
      isCapabilityAuthorized?: () => boolean;
      /** Account handoffs may authenticate only their own short-lived device. */
      accessDeviceId?: string;
      nativeAccountRelay?: boolean;
      /** Opaque in-process identity from a captured gateway grant. Never taken from an HTTP header. */
      gatewayIdentity?: object;
    },
  ) => Promise<boolean>;
  /** Reopen after RemoteHostManager.stop(), without reviving previous cookies. */
  start: () => void;
  close: () => Promise<void>;
  revokeDevice: (deviceId: string) => void;
}

interface BrowserSession {
  id: string;
  deviceId: string;
  expiresAt: number;
  panelWorkspace?: string;
  relayAccess?: () => boolean;
}

interface RequestIdentity {
  token: string;
  session: BrowserSession;
  input: string | undefined;
  cwd: string;
  global: boolean;
  generation: number;
  isAccessAuthorized?: () => boolean;
  isCapabilityAuthorized?: () => boolean;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function workspaceInput(request: IncomingMessage, url: URL): string | undefined {
  const raw = request.headers["x-codeshell-workspace"];
  let header: string | undefined;
  try {
    if (Array.isArray(raw)) throw new Error();
    header = raw === undefined ? undefined : decodeURIComponent(raw);
  } catch {
    throw new HubConfigurationError(400, "工作区请求头无效。");
  }
  const queries = url.searchParams.getAll("workspace");
  if (queries.length > 1 || (header !== undefined && queries.length && header !== queries[0]))
    throw new HubConfigurationError(400, "请求中的工作区不一致。");
  // URLSearchParams has already decoded the query; literal percent signs in paths survive.
  const input = header ?? queries[0];
  if (input !== undefined && (!input || input.length > 4096 || input.includes("\0")))
    throw new HubConfigurationError(400, "工作区路径无效。");
  return input;
}

function sameOrigin(request: IncomingMessage, baseUrl: string): URL {
  const expected = new URL(baseUrl);
  if (!["http:", "https:"].includes(expected.protocol))
    throw new HubConfigurationError(503, "桌面远程地址尚未就绪。");
  // The manager supplies its bound/public URL. Never derive trust from Host or forwarded headers.
  if (request.headers.host?.toLowerCase() !== expected.host.toLowerCase())
    throw new HubConfigurationError(403, "请使用桌面显示的远程访问地址。");
  const origin = request.headers.origin;
  const readOnly = request.method === "GET" || request.method === "HEAD";
  if (
    (origin !== undefined && origin !== expected.origin) ||
    (!readOnly && origin === undefined) ||
    request.headers["sec-fetch-site"] === "cross-site"
  )
    throw new HubConfigurationError(403, "请求必须来自同一个桌面远程页面。");
  return expected;
}

function cookieToken(request: IncomingMessage): string | undefined {
  const tokens = (request.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${COOKIE}=`))
    .map((part) => part.slice(COOKIE.length + 1));
  return tokens.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(tokens[0]!) ? tokens[0] : undefined;
}

async function readJsonObject(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json")
    throw new HubConfigurationError(415, "请求必须使用 JSON 格式。");
  const declared = Number(request.headers["content-length"] ?? 0);
  if (!Number.isFinite(declared) || declared > 16 * 1024)
    throw new HubConfigurationError(413, "设备认证内容过大。");
  const chunks: Buffer[] = [];
  let bytes = 0;
  const timeout = setTimeout(() => request.destroy(), 10_000);
  timeout.unref();
  try {
    for await (const chunk of request) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 16 * 1024) throw new HubConfigurationError(413, "设备认证内容过大。");
      chunks.push(Buffer.from(chunk));
    }
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new HubConfigurationError(400, "设备认证格式无效。");
    }
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new HubConfigurationError(400, "设备认证格式无效。");
    return input;
  } finally {
    clearTimeout(timeout);
  }
}

async function credentials(
  request: IncomingMessage,
): Promise<{ deviceId: string; secretHash: string }> {
  const input = await readJsonObject(request);
  if (
    Object.keys(input).some((key) => !["deviceId", "secretHash"].includes(key)) ||
    typeof input.deviceId !== "string" ||
    !input.deviceId ||
    input.deviceId.length > 512 ||
    typeof input.secretHash !== "string" ||
    !input.secretHash ||
    input.secretHash.length > 4096
  )
    throw new HubConfigurationError(400, "设备认证格式无效。");
  return { deviceId: input.deviceId, secretHash: input.secretHash };
}

/** HTTP facade over existing Desktop storage and worker callbacks; never starts a worker. */
export function createDesktopWebApi(options: DesktopWebApiOptions): DesktopWebHttpApi {
  const now = options.now ?? Date.now;
  const ttl = options.sessionTtlMs ?? SESSION_TTL;
  if (!Number.isSafeInteger(ttl) || ttl < 1000 || ttl > 24 * 60 * 60_000)
    throw new Error("Desktop HTTP session lifetime must be between one second and one day");
  const sessions = new Map<string, BrowserSession>();
  const panelTickets = new Map<
    string,
    { deviceId: string; workspace: string; expiresAt: number; relayAccess?: () => boolean }
  >();
  const gatewaySessions = new WeakMap<object, string>();
  const responses = createSessionHttpResponses();
  const sessionAttachment = createSessionAttachmentHttp(
    options.sessionAttachmentV3,
    options.sessionAttachmentThumbnail,
  );
  const identities = new WeakMap<IncomingMessage, RequestIdentity>();
  const workspaces = new Map<string, ReturnType<typeof createServices>>();
  let generation = 0;
  let closed = false;

  function cancelSession(session: BrowserSession): void {
    responses.cancelOwner(session.id);
    for (const services of workspaces.values()) {
      services.configuration.cancelOwner(session.id);
      services.mcp.cancelOwner(session.id);
    }
    // Optional extensions cannot prevent the primary transports from being revoked.
    try {
      options.onSessionRevoked?.(session.id);
    } catch {
      // Their host-wide onClose callback remains a second cleanup opportunity.
    }
  }

  function dropSession(token: string): void {
    const session = sessions.get(token);
    if (session) cancelSession(session);
    sessions.delete(token);
  }

  function principal(
    token: string | undefined,
  ): { session: BrowserSession; device: TrustedDevicePublic } | undefined {
    if (closed || !token) return;
    const session = sessions.get(token);
    if (!session) return;
    if (session.expiresAt <= now() || session.relayAccess?.() === false) {
      dropSession(token);
      return;
    }
    // A signed-in cookie never bypasses a later revocation/removal from the on-disk device store.
    const device = options.devices
      .listDevices()
      .find((row) => row.id === session.deviceId && !row.revokedAt);
    if (!device) {
      dropSession(token);
      return;
    }
    return { session, device };
  }

  async function authorized(request: IncomingMessage, capability = false): Promise<boolean> {
    const identity = identities.get(request);
    if (!identity || closed || identity.generation !== generation) return false;
    const access = capability
      ? (identity.isCapabilityAuthorized ?? identity.isAccessAuthorized)
      : identity.isAccessAuthorized;
    try {
      if (access?.() === false) return false;
      if (principal(identity.token)?.session !== identity.session) return false;
      if (identity.global)
        return !options.devices.isEphemeralDevice(identity.session.deviceId) || access?.() === true;
      const resolved = await options.resolveWorkspace(identity.input, identity.session.deviceId);
      // The resolver can yield while a device is revoked or the host is stopped.
      return (
        resolved === identity.cwd &&
        !closed &&
        identity.generation === generation &&
        access?.() !== false &&
        principal(identity.token)?.session === identity.session
      );
    } catch {
      return false;
    }
  }

  async function owner(request: IncomingMessage): Promise<string | undefined> {
    return (await authorized(request)) ? identities.get(request)?.session.id : undefined;
  }

  function configurationOptions(cwd: string) {
    return {
      cwd,
      traceStorageDir: join(options.sessionRootDir, ".model-traces"),
      traceSource: "desktop-web",
      isAuthorized: authorized,
      ownerId: owner,
      withMutation: async <T>(write: () => Promise<T>): Promise<T> => {
        try {
          return await options.withConfigurationMutation(cwd, write);
        } catch (error) {
          if (error instanceof HubConfigurationError) throw error;
          const status = (error as { status?: unknown })?.status;
          if (status === 409 || status === 503)
            throw new HubConfigurationError(
              status,
              status === 409
                ? "桌面正在运行任务，请等待任务结束后再保存。"
                : "桌面配置尚未重新载入，请稍后重试。",
            );
          throw error;
        }
      },
    };
  }

  let globalConfiguration: ReturnType<typeof createHubConfiguration> | undefined;

  function createServices(cwd: string) {
    const shared = configurationOptions(cwd);
    const configuration = createHubConfiguration(shared);
    const skills = createHubSkills({
      ...shared,
      dataDir: options.dataDir,
      owner: async (req) => (await owner(req)) ?? null,
    });
    const mcp = createHubMcpConfiguration(shared);
    const files = createHubFiles(shared);
    const history = createHubSessions({
      ...shared,
      sessionRootDir: options.sessionRootDir,
      dataDir: options.dataDir,
      isRunning: options.isRunning,
      remove: options.removeSession,
      onChanged: (id) => options.onSessionsChanged?.(cwd, id),
    });
    const traces = createModelTraceHttp({
      storageDir: join(options.sessionRootDir, ".model-traces"),
      workspacePath: cwd,
      isAuthorized: authorized,
      resolveWorkspaceScopes: async (request) => {
        const identity = identities.get(request);
        if (!identity || !(await authorized(request))) return undefined;
        return options.resolveModelTraceScopes?.(cwd, identity.session.deviceId);
      },
    });
    return {
      configuration,
      mcp,
      files,
      active: 0,
      async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
        for (const service of [configuration, skills, mcp, files, history, traces])
          if (await service.handle(request, response)) return true;
        return false;
      },
      async close() {
        configuration.close();
        await Promise.allSettled([skills.close(), mcp.close(), files.close()]);
      },
    };
  }

  /** Serve only an existing preview capability; false when none matches. */
  async function handleFilePreview(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    if (closed || !["GET", "HEAD", "OPTIONS"].includes(request.method ?? "")) return false;
    const entry = [...workspaces.values()].find((services) => services.files.ownsPreview(request));
    if (!entry) return false;
    entry.active++;
    try {
      return await entry.files.servePreview(request, response);
    } finally {
      entry.active--;
    }
  }

  function servicesFor(cwd: string) {
    let services = workspaces.get(cwd);
    if (services) workspaces.delete(cwd);
    else {
      if (workspaces.size >= MAX_WORKSPACES) {
        const idle = [...workspaces].find(([, entry]) => entry.active === 0);
        if (!idle) throw new HubConfigurationError(429, "同时打开的工作区过多，请稍后重试。");
        workspaces.delete(idle[0]);
        void idle[1].close();
      }
      services = createServices(cwd);
    }
    workspaces.set(cwd, services);
    return services;
  }

  function status(session?: BrowserSession, device?: TrustedDevicePublic) {
    return {
      host: "desktop",
      initialized: true,
      authenticated: !!session,
      ...(session && device
        ? { session: { id: session.id, username: device.name, deviceName: device.name } }
        : {}),
    };
  }

  function setCookie(
    response: ServerResponse,
    token: string,
    secure: boolean,
    lifetime = ttl,
  ): void {
    response.setHeader(
      "set-cookie",
      `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? Math.floor(lifetime / 1000) : 0}${secure ? "; Secure" : ""}`,
    );
  }

  function createSession(deviceId: string, panelWorkspace?: string, relayAccess?: () => boolean) {
    const lifetime = relayAccess ? Math.min(ttl, PHONE_PANEL_RELAY_TTL) : ttl;
    for (const [key, session] of sessions) if (session.expiresAt <= now()) dropSession(key);
    const own = [...sessions].filter(
      ([, session]) =>
        session.deviceId === deviceId &&
        Boolean(session.panelWorkspace) === Boolean(panelWorkspace),
    );
    const limit = panelWorkspace ? 2 : 8;
    while (own.length >= limit) dropSession(own.shift()![0]);
    while (sessions.size >= MAX_SESSIONS) dropSession(sessions.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    const session: BrowserSession = {
      id: randomUUID(),
      deviceId,
      expiresAt: now() + lifetime,
      relayAccess,
      ...(panelWorkspace ? { panelWorkspace } : {}),
    };
    sessions.set(token, session);
    return { token, session, lifetime };
  }

  return {
    start() {
      closed = false;
    },
    revokeDevice(deviceId) {
      for (const [ticket, grant] of panelTickets)
        if (grant.deviceId === deviceId) panelTickets.delete(ticket);
      for (const [token, session] of sessions)
        if (session.deviceId === deviceId) dropSession(token);
    },
    async close() {
      if (closed) return;
      closed = true;
      globalConfiguration?.close();
      globalConfiguration = undefined;
      generation++;
      panelTickets.clear();
      for (const session of sessions.values()) cancelSession(session);
      sessions.clear();
      const entries = [...workspaces.values()];
      workspaces.clear();
      await Promise.allSettled([...entries.map((entry) => entry.close()), options.onClose?.()]);
    },
    captureRelayPanel(request, response, baseUrl) {
      if (closed || !isPhonePanelRelayRoute(request)) return;
      try {
        if (sameOrigin(request, baseUrl).protocol !== "https:") return;
      } catch {
        return;
      }
      const ticket = request.headers[PHONE_PANEL_ENTRY_HEADER];
      let token = cookieToken(request);
      if (ticket !== undefined) {
        if (!isPhonePanelEntryPage(request) || !isOpaquePanelEntry(ticket)) return;
        const grant = panelTickets.get(ticket);
        if (
          !grant?.relayAccess ||
          grant.expiresAt <= now() ||
          !grant.relayAccess() ||
          !options.devices.isEphemeralDevice(grant.deviceId)
        )
          return;
        panelTickets.delete(ticket);
        const opened = createSession(grant.deviceId, grant.workspace, grant.relayAccess);
        token = opened.token;
        setCookie(response, token, true, opened.lifetime);
        response.setHeader(PHONE_PANEL_OPENED_HEADER, "1");
      }
      const scoped = principal(token)?.session;
      if (!scoped?.relayAccess || !scoped.panelWorkspace) return;
      return {
        deviceId: scoped.deviceId,
        isAuthorized: () => principal(token)?.session === scoped,
      };
    },
    handleCapabilityAsset: handleFilePreview,
    async handle(request, response, context) {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (!url.pathname.startsWith("/api/v1/")) return false;
      // A rendered .html preview runs as an opaque origin: no cookie, Origin:null.
      // Its random capability is matched before the cookie and origin checks.
      if (url.pathname.startsWith(HTML_PREVIEW_ASSETS)) {
        if (!(await handleFilePreview(request, response)))
          json(response, 404, { error: "页面预览已失效，请重新打开。" });
        return true;
      }
      try {
        if (closed) throw new HubConfigurationError(503, "桌面远程服务已停止。");
        if (context.isAccessAuthorized?.() === false)
          throw new HubConfigurationError(401, "访问口令已更新，请重新连接桌面。");
        const requestGeneration = generation;
        const origin = sameOrigin(request, context.baseUrl);
        const secure = origin.protocol === "https:";
        // Native relay links carry their lease without cookies. A desktop session
        // token is accepted in a header only after that native lease was checked.
        const nativeSession = request.headers["x-codeshell-desktop-session"];
        let token = context.nativeAccountRelay
          ? typeof nativeSession === "string"
            ? nativeSession
            : undefined
          : cookieToken(request);
        const gateway = context.gatewayIdentity;
        if (gateway) {
          const id = context.accessDeviceId;
          if (
            !id ||
            !context.nativeAccountRelay ||
            context.isAccessAuthorized?.() !== true ||
            !options.devices.isEphemeralDevice(id) ||
            !context.isCapabilityAuthorized
          )
            throw new HubConfigurationError(401, "设备连接已失效。");
          token = gatewaySessions.get(gateway);
          if (!principal(token)) {
            token = createSession(id, undefined, context.isCapabilityAuthorized).token;
            gatewaySessions.set(gateway, token);
          }
        }
        if (request.method === "POST" && url.pathname === PANEL_ENTRY_API) {
          const input = gateway ? undefined : await credentials(request);
          if (gateway && Object.keys(await readJsonObject(request)).length)
            throw new HubConfigurationError(400, "面板请求格式无效。");
          const device = input
            ? options.devices.authenticate(input.deviceId, input.secretHash)
            : principal(token)?.device;
          if (
            !options.handleExtra ||
            !device ||
            (context.accessDeviceId && context.accessDeviceId !== device.id) ||
            (options.devices.isEphemeralDevice(device.id) && context.accessDeviceId !== device.id)
          )
            throw new HubConfigurationError(401, "设备未配对或已被撤销，请在桌面重新配对。");
          const workspace = await options.resolveWorkspace(workspaceInput(request, url), device.id);
          if (
            closed ||
            generation !== requestGeneration ||
            context.isAccessAuthorized?.() === false ||
            !options.devices.listDevices().some((row) => row.id === device.id && !row.revokedAt)
          )
            throw new HubConfigurationError(401, "设备连接已失效，请重新连接桌面。");
          if (!workspace || !isAbsolute(workspace))
            throw new HubConfigurationError(403, "只能访问桌面已知的项目或会话工作区。");
          for (const [ticket, grant] of panelTickets)
            if (grant.expiresAt <= now()) panelTickets.delete(ticket);
          if (panelTickets.size >= MAX_PANEL_TICKETS)
            throw new HubConfigurationError(429, "同时打开的面板过多，请稍后重试。");
          const ticket = randomBytes(32).toString("base64url");
          const relayAccess = context.nativeAccountRelay ? context.isAccessAuthorized : undefined;
          panelTickets.set(ticket, {
            deviceId: device.id,
            workspace,
            expiresAt: now() + PANEL_TICKET_TTL,
            relayAccess,
          });
          // The outer relay records the same one-use ticket and strips this private header.
          if (relayAccess) response.setHeader(PHONE_PANEL_ENTRY_HEADER, ticket);
          json(response, 200, { ticket });
          return true;
        }
        if (request.method === "POST" && url.pathname === PANEL_ENTRY_API + "/consume") {
          const { ticket } = await readJsonObject(request);
          if (!isOpaquePanelEntry(ticket))
            throw new HubConfigurationError(401, "面板入口已失效，请重新打开。");
          const grant = panelTickets.get(ticket);
          if (
            !grant ||
            grant.relayAccess !== undefined ||
            grant.expiresAt <= now() ||
            closed ||
            generation !== requestGeneration ||
            context.isAccessAuthorized?.() === false ||
            (context.accessDeviceId && context.accessDeviceId !== grant.deviceId) ||
            (options.devices.isEphemeralDevice(grant.deviceId) &&
              context.accessDeviceId !== grant.deviceId) ||
            !options.devices
              .listDevices()
              .some((row) => row.id === grant.deviceId && !row.revokedAt)
          )
            throw new HubConfigurationError(401, "面板入口已失效，请重新打开。");
          panelTickets.delete(ticket);
          const entry = createSession(grant.deviceId, grant.workspace);
          setCookie(response, entry.token, secure);
          json(response, 200, { workspace: grant.workspace });
          return true;
        }
        if (request.method === "POST" && url.pathname === "/api/v1/desktop/session") {
          const input = await credentials(request);
          if (closed || requestGeneration !== generation)
            throw new HubConfigurationError(503, "桌面远程服务已停止。");
          if (context.isAccessAuthorized?.() === false)
            throw new HubConfigurationError(401, "访问口令已更新，请重新连接桌面。");
          const device = options.devices.authenticate(input.deviceId, input.secretHash);
          if (
            !device ||
            (context.accessDeviceId && context.accessDeviceId !== device.id) ||
            (options.devices.isEphemeralDevice(device.id) && context.accessDeviceId !== device.id)
          )
            throw new HubConfigurationError(401, "设备未配对或已被撤销，请在桌面重新配对。");
          const existing = principal(token);
          if (
            token &&
            existing?.session.deviceId === device.id &&
            !existing.session.panelWorkspace
          ) {
            // Tabs share a cookie and WebSocket reconnects exchange it again.
            // Keep owner-scoped probes and Link authorizations alive across that handshake.
            existing.session.expiresAt = now() + ttl;
            if (!context.nativeAccountRelay) setCookie(response, token, secure);
            json(response, 200, {
              ...status(existing.session, device),
              ...(context.nativeAccountRelay ? { desktopSession: token } : {}),
            });
            return true;
          }
          // Re-exchange replaces only this browser's cookie. Other tabs/devices remain signed in.
          if (token) dropSession(token);
          const entry = createSession(device.id);
          if (!context.nativeAccountRelay) setCookie(response, entry.token, secure);
          const { session } = entry;
          json(response, 200, {
            ...status(session, device),
            ...(context.nativeAccountRelay ? { desktopSession: entry.token } : {}),
          });
          return true;
        }
        const candidate = principal(token);
        const current =
          (context.accessDeviceId && candidate?.device.id !== context.accessDeviceId) ||
          (candidate &&
            options.devices.isEphemeralDevice(candidate.device.id) &&
            context.accessDeviceId !== candidate.device.id)
            ? undefined
            : candidate;
        if (
          request.method === "GET" &&
          ["/api/v1/auth/status", "/api/v1/auth"].includes(url.pathname)
        ) {
          json(response, 200, status(current?.session, current?.device));
          return true;
        }
        if (request.method === "POST" && url.pathname === "/api/v1/auth/logout") {
          if (token && current) dropSession(token);
          setCookie(response, "", secure);
          json(response, 200, { ok: true });
          return true;
        }
        if (!current || !token)
          throw new HubConfigurationError(401, "设备连接已失效，请重新连接桌面。");
        responses.track(current.session.id, response);
        const panelWorkspace = current.session.panelWorkspace;
        if (panelWorkspace && !isPanelRoute(request.method, url.pathname))
          throw new HubConfigurationError(403, "此设备会话仅用于面板。");
        if (url.pathname === "/api/v1/environment" && request.method === "GET") {
          const id = await environmentIdentity(options.dataDir);
          if (
            closed ||
            generation !== requestGeneration ||
            context.isAccessAuthorized?.() === false ||
            principal(token)?.session !== current.session
          )
            throw new HubConfigurationError(401, "设备连接已失效，请重新连接桌面。");
          json(response, 200, describeEnvironment(id, "desktop", options.accountComputers?.()));
          return true;
        }
        if (url.pathname === sessionAttachmentPath) {
          await sessionAttachment(
            request,
            response,
            url,
            current.device.id,
            () =>
              !closed &&
              generation === requestGeneration &&
              context.isAccessAuthorized?.() !== false &&
              principal(token)?.session === current.session,
          );
          return true;
        }
        const requestedWorkspace = workspaceInput(request, url);
        if (
          panelWorkspace &&
          requestedWorkspace !== undefined &&
          requestedWorkspace !== panelWorkspace
        )
          throw new HubConfigurationError(403, "此面板会话仅用于其原始工作区。");
        const input = panelWorkspace ?? requestedWorkspace;
        const usage = url.pathname.startsWith("/api/v1/usage/");
        const global =
          usage ||
          url.pathname === GLOBAL_CONFIGURATION ||
          url.pathname.startsWith(GLOBAL_CONFIGURATION + "/");
        // Ephemeral phones also need the matching live Host-access lease on every check.
        if (
          global &&
          (panelWorkspace ||
            (options.devices.isEphemeralDevice(current.device.id) &&
              (context.accessDeviceId !== current.device.id ||
                context.isAccessAuthorized?.() !== true)))
        ) {
          throw new HubConfigurationError(403, "此连接无权访问电脑全局资源。");
        }
        const cwd = global ? "" : await options.resolveWorkspace(input, current.device.id);
        if (
          closed ||
          generation !== requestGeneration ||
          context.isAccessAuthorized?.() === false ||
          principal(token)?.session !== current.session
        )
          throw new HubConfigurationError(401, "设备连接已失效，请重新连接桌面。");
        if (
          cwd === undefined ||
          (!global && (!cwd || !isAbsolute(cwd))) ||
          (panelWorkspace && cwd !== panelWorkspace)
        )
          throw new HubConfigurationError(403, "只能访问桌面已知的项目或会话工作区。");
        identities.set(request, {
          token,
          session: current.session,
          input,
          cwd,
          global,
          generation,
          isAccessAuthorized: context.isAccessAuthorized,
          isCapabilityAuthorized: context.isCapabilityAuthorized,
        });
        if (usage) {
          const service = options.usage;
          if (!service) throw new HubConfigurationError(404, "桌面用量服务不可用。");
          const revoked = () =>
            response.destroyed ||
            closed ||
            generation !== requestGeneration ||
            context.isAccessAuthorized?.() === false ||
            principal(token)?.session !== current.session;
          let result: unknown;
          if (request.method === "GET" && url.pathname === "/api/v1/usage/providers") {
            result = service.listProviders();
          } else if (request.method === "GET" && url.pathname === "/api/v1/usage/history") {
            const range = url.searchParams.get("range") ?? "30d";
            if (range !== "24h" && range !== "7d" && range !== "30d" && range !== "all")
              throw new HubConfigurationError(400, "用量时间范围无效。");
            result = await service.history(range, revoked);
          } else {
            const match = /^\/api\/v1\/usage\/providers\/(cli:[a-z0-9-]+)$/.exec(url.pathname);
            if (!match || request.method !== "POST")
              throw new HubConfigurationError(404, "用量接口不存在。");
            result = await service.query(match[1]!);
          }
          if (revoked()) throw new HubConfigurationError(401, "设备连接已失效，请重新连接桌面。");
          json(response, 200, result);
          return true;
        }
        if (global) {
          globalConfiguration ??= createHubConfiguration({
            ...configurationOptions(""),
            userScope: true,
            mimi: options.mimi,
          });
          return await globalConfiguration.handle(request, response);
        }
        const services = servicesFor(cwd);
        services.active++;
        try {
          if (!panelWorkspace && (await services.handle(request, response))) return true;
          if (
            await options.handleExtra?.(request, response, {
              deviceId: current.device.id,
              sessionId: current.session.id,
              cwd,
              isAuthorized: () => authorized(request),
              isCapabilityAuthorized: () => authorized(request, true),
            })
          )
            return true;
          json(response, 404, { error: "这个接口不适用于桌面远程模式。" });
        } finally {
          services.active--;
        }
      } catch (error) {
        json(response, error instanceof HubConfigurationError ? error.status : 500, {
          error:
            error instanceof HubConfigurationError
              ? error.message
              : "桌面远程请求失败，请稍后重试。",
        });
      }
      return true;
    },
  };
}
