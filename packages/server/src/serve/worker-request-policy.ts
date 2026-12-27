import { resolve } from "node:path";
import type { SessionManager } from "@cjhyy/code-shell-core";
import { readHubSessionState } from "../hub/session-management.js";

/** A missing session can be created; malformed or unsafe existing storage must fail closed. */
export function readOptionalHubSessionState(sessionManager: SessionManager, sessionId: string) {
  try {
    return readHubSessionState(sessionManager.getStorageDir(), sessionId);
  } catch (error) {
    if ((error as { status?: number }).status === 404 && !sessionManager.exists(sessionId)) {
      return undefined;
    }
    throw error;
  }
}

const SERVE_ALLOWED_WORKER_METHODS = new Set([
  "agent/run",
  "agent/approve",
  "agent/approvalKeepWaiting",
  "agent/cancel",
]);

/**
 * The no-account Web host deliberately exposes only the methods used by its
 * bundled SPA. Passcode possession grants control of this workspace, not raw
 * access to the worker's full local protocol surface.
 */
export function authorizeServeRequest(
  message: {
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  },
  sessionManager: SessionManager,
  workspaceCwd: string,
  isRunning: (sessionId: string) => boolean = () => false,
  compact = false,
  archiveState?: (id: string) => { registered: boolean; archivedAt?: number },
): string | undefined {
  if (
    compact &&
    Object.keys(message.params ?? {}).some((key) => key !== "type" && key !== "sessionId")
  ) {
    return hostQueryError(message.id ?? null, -32602, "compact takes only a sessionId");
  }
  if (!compact && (!message.method || !SERVE_ALLOWED_WORKER_METHODS.has(message.method))) {
    return hostQueryError(message.id ?? null, -32601, "Method is not available in Web serve mode");
  }

  if (
    message.method === "agent/run" &&
    (Object.hasOwn(message.params ?? {}, "sandboxMode") ||
      Object.hasOwn(message.params ?? {}, "hostApprovalPolicy") ||
      Object.hasOwn(message.params ?? {}, "allowBackgroundShells") ||
      Object.hasOwn(message.params ?? {}, "workspaceContext") ||
      Object.hasOwn(message.params ?? {}, "sessionInputToken") ||
      Object.hasOwn(message.params ?? {}, "captureSessionV2Creation"))
  ) {
    return hostQueryError(message.id ?? null, -32602, "Execution policy is selected by the host");
  }

  const rawSessionId = message.params?.sessionId;
  const sessionId =
    typeof rawSessionId === "string" && rawSessionId.length > 0 ? rawSessionId : null;
  if (message.method === "agent/run" && sessionId === null) return undefined;
  if (!sessionId) {
    return hostQueryError(message.id ?? null, -32602, "sessionId is required");
  }

  // A tracked run was already authorized for this host's forced workspace.
  // Stop must work even before Core publishes its first persistent state file.
  if (message.method === "agent/cancel" && isRunning(sessionId)) return undefined;

  try {
    const session = readOptionalHubSessionState(sessionManager, sessionId);
    if (session && resolve(session.cwd) === workspaceCwd) {
      const archive = compact && archiveState?.(sessionId);
      if (
        compact &&
        (archive && archive.registered ? archive.archivedAt : session.archivedAt) !== undefined
      )
        return hostQueryError(message.id ?? null, -32009, "Session is archived");
      return undefined;
    }
    if (!session && !sessionManager.exists(sessionId) && message.method === "agent/run")
      return undefined;
  } catch {
    // Invalid ids and unreadable existing records must not become new sessions.
  }
  return hostQueryError(message.id ?? null, -32001, "Session not found in this workspace");
}

export function hostQueryError(id: string | number | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

/** Refuses one browser frame while its login cannot be checked, under the id it
 * came with and as not sent, so the page keeps its text and can offer it again. */
export function loginUnverifiedReply(frame: string | { id?: unknown }): string {
  let id: unknown;
  try {
    id = typeof frame === "string" ? JSON.parse(frame)?.id : frame.id;
  } catch {
    // An unreadable frame has no id to answer.
  }
  return JSON.stringify({
    jsonrpc: "2.0",
    id: typeof id === "string" || typeof id === "number" ? id : null,
    error: {
      code: -32000,
      message: "服务器暂时无法核验登录，请稍后重试。",
      data: { delivery: "not_sent" },
    },
  });
}
