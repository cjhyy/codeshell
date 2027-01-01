import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  sessionAccessRevoked,
  sessionHistoryResponseBudget,
  sessionHistorySizeError,
  sessionHistoryPageBytes,
  sessionV3,
  sessionPayload,
  type SessionAttachmentParamsV3,
} from "@cjhyy/code-shell-core/session-v2";
import {
  isHostQuickChatId,
  readSessionAttachment,
  sessionHistoryReply,
  fitsSessionOpen,
  openSessionHistory,
  recoverSessionHistory,
  DirectoryError,
  type SessionAttachmentRead,
  type SessionV2Directory,
} from "@cjhyy/code-shell-host/session-v2";
import { createSessionAttachmentHttp } from "../desktop-web/session-attachment.js";
import { readHubSessionToken, type HubAuth } from "../hub/auth-http.js";
import type { HubSession } from "../hub/auth-store.js";
import { HubConfigurationError } from "../hub/configuration.js";
import { readHubSessionState, SessionRequestError } from "../hub/session-management.js";
import { hubJson } from "../hub/uploads.js";
import type { SessionIndex } from "../session-index.js";
import type { HubSessionConnection } from "./hub-session-input.js";
import { hostQueryError } from "./worker-request-policy.js";

const reads = {
  "session-v2/sessions/open": "sessions/open",
  "session-v2/turns/list": "turns/list",
  "session-v2/items/list": "items/list",
  "session-v2/items/read": "items/read",
  "session-v2/sessions/changes": "sessions/changes",
} as const;
type Method = keyof typeof reads;
const allMethods = Object.freeze(Object.keys(reads) as Method[]);
const methods = allMethods.filter((m) => m !== "session-v2/sessions/open");

export function isHubHistoryMethod(method: string): method is Method {
  return Object.hasOwn(reads, method);
}

export interface HubHistoryLogin {
  loginId?: string;
  username: string;
  isAuthorized(): boolean;
}

/** 不能用同名用户的新登录接收原连接或下载的结果。 */
export function historyLogin(
  auth: HubAuth,
  req: IncomingMessage,
  original: HubSession,
  connected: () => boolean,
): HubHistoryLogin {
  return {
    username: original.username,
    loginId: original.id,
    isAuthorized() {
      if (!connected()) return false;
      const current = auth.store.authenticate(readHubSessionToken(req));
      return current?.id === original.id && current.username === original.username;
    },
  };
}

/** An open page was signed in when it connected, and a confirmed sign-out closes
 * it. A login file that cannot be read in between ends none of its views. */
export function connectionLogin(...args: Parameters<typeof historyLogin>): HubHistoryLogin {
  const login = historyLogin(...args);
  const connected = args[3];
  return {
    ...login,
    isAuthorized() {
      try {
        return login.isAuthorized();
      } catch {
        return connected();
      }
    },
  };
}

interface Options {
  directory: SessionV2Directory;
  projectId: string;
  rootId: string;
  workspaceCwd: string;
  sessionsRoot: string;
  current(): boolean;
  getSessionIndex(): Pick<SessionIndex, "readHistory">;
  quickGrant?: ReturnType<typeof import("./hub-quick-chat.js").hubQuickChats>["grant"];
}

export interface HubHistoryRequest {
  method: Method;
  id: string | number;
  params?: Record<string, unknown>;
}

const invalidRequest = () => hostQueryError(null, -32600, "Invalid request");
const attachmentLogin = new AsyncLocalStorage<HubHistoryLogin>();

// A single authorization probe remains strict. A live reader may acquire a
// fresh grant once after a concurrent state commit, pinned to the original
// directory and registration. Never reuse the conflicting read.
export function verifiedHubWorkspace(
  root: string,
  sessionId: string,
  workspaceCwd: string,
  registered: () => string | undefined,
  live: boolean,
) {
  const identity = registered();
  if (!identity) return;
  try {
    const folder = join(root, sessionId);
    const before = live ? lstatSync(folder) : undefined;
    if (before && !before.isDirectory()) return;
    const check = () => {
      const { workspace } = readHubSessionState(root, sessionId);
      if (workspace !== undefined && realpathSync(workspace.root) !== realpathSync(workspaceCwd))
        return;
      if (before) {
        const after = lstatSync(folder);
        if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) return;
      }
      return identity;
    };
    try {
      return check();
    } catch (error) {
      if (
        !live ||
        !(error instanceof SessionRequestError) ||
        error.status !== 409 ||
        registered() !== identity
      )
        return;
      return check();
    }
  } catch {
    return;
  }
}

export function createHubSessionHistory(options: Options) {
  const { directory, projectId, rootId, workspaceCwd, current, getSessionIndex } = options;
  const { hostId } = directory;

  function authorize(
    address: { hostId: string; sessionId: string },
    login: HubHistoryLogin,
    live = false,
    connection?: HubSessionConnection,
  ) {
    const { sessionId } = address;
    const scope = { hostId, projectId, sessionId };
    const registered = () => {
      if (
        !login.isAuthorized() ||
        !current() ||
        address.hostId !== hostId ||
        directory.registeredProject(sessionId) !== projectId
      )
        return;
      // HTTP attachment requests have no live view. Never authorize by child id alone.
      const grant = connection && options.quickGrant?.(connection, login.username, sessionId);
      if (isHostQuickChatId(sessionId) && !grant) return;
      return directory.historyIdentity(scope, [rootId], workspaceCwd, grant) ?? undefined;
    };
    const registration = () =>
      verifiedHubWorkspace(options.sessionsRoot, sessionId, workspaceCwd, registered, live);
    const expectedCoverageIdentity = registration();
    if (!expectedCoverageIdentity) return;
    return {
      context: {
        hostId,
        sessionId,
        expectedCoverageIdentity,
        access: JSON.stringify(["hub", login.username, projectId, rootId]),
      },
      valid: () => registration() === expectedCoverageIdentity,
    };
  }

  async function read(
    { method, id, params }: HubHistoryRequest,
    connection: HubSessionConnection,
    login: HubHistoryLogin,
    deliver?: (line: string) => void,
  ) {
    const budget = sessionHistoryResponseBudget(method, params, id);
    if (!budget.errorFits) {
      const invalid = invalidRequest();
      deliver?.(invalid);
      return invalid;
    }
    const denied = () => hostQueryError(id, sessionAccessRevoked, "会话访问已失效");
    const unavailable = () => hostQueryError(id, -32601, "会话方法不可用");
    const grant = connection.negotiation?.readGrant(method);
    let access: ReturnType<typeof authorize>;
    let checkWaiters: (() => void) | undefined;
    const prepare = async () => {
      if (!connection.version || !grant) return unavailable();
      const parsed = sessionV3[method].params.safeParse(params);
      if (!parsed.success) return hostQueryError(id, -32602, "会话历史读取参数无效");
      access = authorize(parsed.data, login, false, connection);
      if (!access) return denied();
      const context = { ...access.context, historyEnvelopeBytes: budget.envelopeBytes };
      const operation = reads[method];
      const result = async () => {
        if (operation === "sessions/open") {
          const open = connection.directory?.open;
          if (!open) throw new DirectoryError(-32601, "会话方法不可用");
          const { authority, service, decisions } = open;
          return openSessionHistory({
            service,
            decisions,
            subagents: open.subagents,
            authority: authority(),
            context,
            params: parsed.data,
            read: (command) => getSessionIndex().readHistory(command),
          });
        }
        if (operation === "sessions/changes") {
          const answer = await recoverSessionHistory(context, parsed.data, (command) =>
            getSessionIndex().readHistory(command),
          );
          return { answer, assertCurrent: undefined };
        }
        const command = { read: operation, params: parsed.data, context };
        const reply = await getSessionIndex().readHistory(command);
        return { answer: sessionHistoryReply(command, reply), assertCurrent: undefined };
      };
      const { answer: full, assertCurrent } = await result();
      const answer =
        "result" in full
          ? { ...full, result: sessionPayload(connection.version, full.result) }
          : full;
      checkWaiters = assertCurrent;
      // Host 统一校验 v3 结构、翻译空会话及错误。出站再按实际序列化结果兜底。
      if (
        operation === "sessions/open" &&
        "result" in answer &&
        !fitsSessionOpen(params, answer.result, budget.envelopeBytes)
      )
        return hostQueryError(id, -32603, "首屏数据无效");
      const line = JSON.stringify({ jsonrpc: "2.0", id, ...answer });
      if (Buffer.byteLength(line) <= sessionHistoryPageBytes(method, params)) return line;
      return JSON.stringify({ jsonrpc: "2.0", id, error: sessionHistorySizeError });
    };
    const failure = (error: unknown) =>
      error instanceof DirectoryError
        ? hostQueryError(id, error.code, error.message)
        : hostQueryError(id, -32603, "会话历史暂时无法读取");
    let line = await prepare().catch(failure);
    // Check again after serialization, in the same job that writes the socket.
    try {
      if (access) {
        if (
          !connection.version ||
          connection.negotiation?.readGrant(method) !== grant
        )
          line = unavailable();
        else if (!access.valid()) line = denied();
        else checkWaiters?.();
      }
    } catch (error) {
      line = failure(error);
    }
    deliver?.(line);
    return line;
  }

  async function attachment(
    params: SessionAttachmentParamsV3,
    signal: AbortSignal,
    login: HubHistoryLogin,
  ): Promise<SessionAttachmentRead> {
    signal.throwIfAborted();
    const access = authorize(params, login);
    if (!access) return { status: "denied" };
    const located = await getSessionIndex().readHistory({
      read: "attachment",
      params,
      context: access.context,
    });
    signal.throwIfAborted();
    if (!access.valid() || located.status === "denied") return { status: "denied" };
    if (located.status !== "ok") return { status: "unavailable" };
    const result = await readSessionAttachment(
      workspaceCwd,
      params.sessionId,
      located.file,
      signal,
    );
    return access.valid() ? result : { status: "denied" };
  }

  // 每个 Hub 共享下载并发限制，复核登录的回调只属于当前请求。
  const download = createSessionAttachmentHttp(
    async (_id, params, signal) => {
      const login = attachmentLogin.getStore();
      return login ? attachment(params, signal, login) : { status: "denied" };
    },
  );
  async function handleAttachment(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    login: HubHistoryLogin,
  ) {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      await attachmentLogin.run(login, download, req, res, url, sessionId, login.isAuthorized);
    } catch (error) {
      if (!(error instanceof HubConfigurationError)) throw error;
      hubJson(res, error.status, { error: error.message });
    }
  }
  const authorizeLive = (
    address: { hostId: string; sessionId: string },
    login: HubHistoryLogin,
    connection?: HubSessionConnection,
  ) => authorize(address, login, true, connection);
  return { methods, allMethods, authorize: authorizeLive, read, attachment, handleAttachment };
}
