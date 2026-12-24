import { isDesktopSessionId } from "./disk-session-query.js";
import type { RpcMessage } from "@cjhyy/code-shell-core";

export const runtimePathFlag = "--codeshell-wait-for-runtime-path";

// The dedicated desktop port uses Core's JSON-RPC envelopes. The parent pipe
// also carries lifecycle messages which the renderer port must never accept.
export type { RpcMessage };
export type RpcRequest = Extract<RpcMessage, { method: string; id: string | number }>;
export type RpcResponse = Exclude<RpcMessage, { method: string }>;
export type RpcNotification = Exclude<Extract<RpcMessage, { method: string }>, RpcRequest>;

export const DesktopHostIpc = {
  connect: "desktop-host:connect",
  port: "desktop-host:port",
  status: "desktop-host:status",
} as const;

export const DesktopHostErrors = {
  requestLimit: -32001,
  revoked: -32010,
  reconnecting: -32011,
} as const;
/**
 * Carried in `error.data.reason` of a `revoked` (-32010) reply: which check
 * withdrew or refused the request. For diagnosis only. The code alone decides
 * what a client does, so an unknown reason needs no handling.
 */
export type DesktopHostRevocation =
  /** A newer document of the same window took over its port. */
  | "document_replaced"
  /** Main withdrew the document (navigation, reload, window closed). */
  | "document_revoked"
  /** The document's port closed, or a message could not be delivered on it. */
  | "port_closed"
  | "port_failed"
  /** The document broke the port protocol (foreign ports, a reused request id). */
  | "protocol_violation"
  /** The Session changed owner, view or deletion state while the request ran. */
  | "session_changed"
  /** The Session's external runtime left its window while the request ran. */
  | "external_released"
  /** Refused up front: this window is not the Session's owner. */
  | "other_owner"
  | "session_unowned"
  | "session_deleting"
  /** Refused by a project, workspace, registration or protocol check. */
  | "access_denied"
  /** Not a withdrawal: the command failed without a code of its own. */
  | "command_failed";
export const DESKTOP_HOST_REQUEST_LIMIT_MESSAGE = "Too many pending Desktop Host requests";
/**
 * Carried in `error.data.delivery` of a failed `agent/*` command (not session v2
 * input, which has receipts). `not_sent`: no
 * effect can have started. `unknown`: the command may already have taken
 * effect, so check the session before trying again; never resend blindly.
 */
export type DesktopHostDelivery = "not_sent" | "unknown";

export interface DesktopHostIdentity {
  webContentsId: number;
  frameToken: string;
  frameGeneration: number;
  windowKind: "workbench";
}

export type DesktopHostControl =
  | { type: "runtime-path"; path: string }
  | {type:"mimi-dispatch-port"}
  | { type: "external-runtime-control-port" }
  | {type:"mimi-tasks-port"}
  | { type: "output-recovery-fence"; sessionId: string; token: string; held: boolean }
  | { type: "external-runtime-port"; id: string; sessionId: string; mainRoot: string }
  | { type: "mobile-session-live"; deviceId: string; viewerId: string; hostId: string }
  | { type: "remote-services-port" }
  | { type: "im-gateway-port" }
  | { type: "health-check"; id: number }
  | { type: "shutdown" }
  | { type: "remote-terminal-port" }
  | { type: "window-closed"; webContentsId: number }
  | { type: "automation-port"; searchPath: string }
  | { type: "worker-port"; execPath: string; entryPath: string }
  | { type: "session-index-changed"; ids: string[] }
  | { type: "bind" | "revoke"; identity: DesktopHostIdentity }
  | { type: "stream-view"; sessionId: string; enabled: boolean }
  | { type: "owner"; sessionId: string; webContentsId: number | null; externalRelease?: true }
  | { type: "deleting"; sessionId: string; deleting: boolean };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function rpcId(value: unknown): value is number | string {
  return Number.isSafeInteger(value) || (typeof value === "string" && value.length > 0);
}

export function isRpcRequest(value: unknown): value is RpcRequest {
  return (
    record(value) &&
    value.jsonrpc === "2.0" &&
    rpcId(value.id) &&
    typeof value.method === "string" &&
    value.method.length > 0 &&
    (!Object.hasOwn(value, "params") || record(value.params)) &&
    hasOnly(value, ["jsonrpc", "id", "method", "params"])
  );
}

export function isRpcResponse(value: unknown): value is RpcResponse {
  if (!record(value) || value.jsonrpc !== "2.0" || !rpcId(value.id)) return false;
  if (Object.hasOwn(value, "result")) return hasOnly(value, ["jsonrpc", "id", "result"]);
  return (
    hasOnly(value, ["jsonrpc", "id", "error"]) &&
    record(value.error) &&
    Number.isSafeInteger(value.error.code) &&
    typeof value.error.message === "string"
  );
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isDesktopHostIdentity(value: unknown): value is DesktopHostIdentity {
  return (
    record(value) &&
    value.windowKind === "workbench" &&
    positiveId(value.webContentsId) &&
    positiveId(value.frameGeneration) &&
    typeof value.frameToken === "string" &&
    value.frameToken.length > 0 &&
    hasOnly(value, ["webContentsId", "frameGeneration", "frameToken", "windowKind"])
  );
}

export function isDesktopHostControl(value: unknown): value is DesktopHostControl {
  if (!record(value)) return false;
  if (value.type === "mobile-session-live")
    return (
      hasOnly(value, ["type", "hostId", "deviceId", "viewerId"]) &&
      [value.hostId, value.deviceId, value.viewerId].every(
        (v) => typeof v === "string" && v.length > 0 && v.length <= 512,
      )
    );
  if (value.type === "health-check")
    return hasOnly(value, ["type", "id"]) && positiveId(value.id);
  if (value.type === "external-runtime-control-port" || value.type === "mimi-dispatch-port" || value.type === "mimi-tasks-port" || value.type === "remote-services-port" || value.type === "im-gateway-port")
    return hasOnly(value, ["type"]);
  if (value.type === "output-recovery-fence")
    return hasOnly(value, ["type", "sessionId", "token", "held"]) && isDesktopSessionId(value.sessionId) &&
      typeof value.held === "boolean" && typeof value.token === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.token);
  if (value.type === "external-runtime-port")
    return hasOnly(value, ["type", "id", "sessionId", "mainRoot"]) && isDesktopSessionId(value.sessionId) &&
      typeof value.mainRoot === "string" && value.mainRoot.length > 0 && value.mainRoot.length <= 32768 &&
      !value.mainRoot.includes("\0") && typeof value.id === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.id);
  if (value.type === "automation-port")
    return Object.keys(value).length === 2 && typeof value.searchPath === "string";
  if (value.type === "worker-port")
    return (
      hasOnly(value, ["type", "execPath", "entryPath"]) &&
      typeof value.execPath === "string" &&
      typeof value.entryPath === "string"
    );
  if (value.type === "runtime-path")
    return hasOnly(value, ["type", "path"]) && typeof value.path === "string" && !value.path.includes("\0");
  if (value.type === "window-closed")
    return hasOnly(value, ["type", "webContentsId"]) && positiveId(value.webContentsId);
  if (value.type === "shutdown" || value.type === "remote-terminal-port") return hasOnly(value, ["type"]);
  if (value.type === "session-index-changed") {
    return (
      hasOnly(value, ["type", "ids"]) &&
      Array.isArray(value.ids) &&
      value.ids.length <= 256 &&
      value.ids.every(isDesktopSessionId)
    );
  }
  if (value.type === "bind" || value.type === "revoke") {
    return hasOnly(value, ["type", "identity"]) && isDesktopHostIdentity(value.identity);
  }
  if (typeof value.sessionId !== "string" || !value.sessionId) return false;
  if (value.type === "stream-view")
    return typeof value.enabled === "boolean" && hasOnly(value, ["type", "sessionId", "enabled"]);
  if (value.type === "owner") {
    return (
      hasOnly(value, ["type", "sessionId", "webContentsId", "externalRelease"]) &&
      (value.externalRelease === undefined ||
        (value.externalRelease === true && value.webContentsId === null)) &&
      (value.webContentsId === null || positiveId(value.webContentsId))
    );
  }
  return (
    value.type === "deleting" &&
    typeof value.deleting === "boolean" &&
    hasOnly(value, ["type", "sessionId", "deleting"])
  );
}
