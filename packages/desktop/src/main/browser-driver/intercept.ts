import { parseWorkerLine, type ParsedWorkerLine } from "../worker-line.js";
/**
 * Pure helpers for intercepting __browser_action__ requests on the worker→main
 * line stream and building the reply line. Kept pure (no Electron) so the
 * agent-bridge glue is a thin call and the parsing is unit-tested.
 *
 * Flow: the worker's AgentServer emits an `agent/approvalRequest` notification
 * whose request.toolName is "__browser_action__" (see protocol/server.ts
 * makeBrowserBridge). Main intercepts it (does NOT forward to renderer), drives
 * the webview, then writes back an `agent/approve` line resolving that
 * requestId with the JSON result string.
 */

import { Methods, type NativePluginPanelInvocation } from "@cjhyy/code-shell-core";
import { isNativePluginPanelInvocation } from "../../shared/agent-panels.js";
import type { BrowserActionRequest } from "./automation-host.js";

/** Trusted worker envelope, separate from model-provided browser arguments. */
export interface ChildBrowserHost {
  sourceSessionId: string;
  bindingId: string;
  release?: boolean;
  activate?: boolean;
}

export interface ParsedBrowserAction {
  connectionId?: string;
  generation?: number;
  childHost?: ChildBrowserHost;
  invalidChildHost?: boolean;
  sessionId?: string;
  requestId: string;
  request: BrowserActionRequest;
}

/**
 * If `line` is a __browser_action__ approval request, return its
 * {sessionId, requestId, request}; otherwise null (the caller forwards the line
 * normally). Tolerates malformed JSON.
 */
export function parseBrowserActionLine(
  line: string,
  parsedLine: ParsedWorkerLine = parseWorkerLine(line),
): ParsedBrowserAction | null {
  const msg = parsedLine.message as any;
  if (!msg || msg.method !== Methods.ApprovalRequest) return null;
  const p = msg.params;
  if (!p || typeof p.requestId !== "string") return null;
  const r = p.request;
  if (!r || r.toolName !== "__browser_action__" || !r.args) return null;
  const a = r.args as Record<string, unknown>;
  if (typeof a.action !== "string") return null;
  const childHostValid =
    p.childHost &&
    typeof p.childHost.sourceSessionId === "string" &&
    /^[A-Za-z0-9_.-]{1,128}$/.test(p.childHost.sourceSessionId) &&
    typeof p.childHost.bindingId === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(p.childHost.bindingId);
  return {
    ...(typeof p.connectionId === "string" ? { connectionId: p.connectionId } : {}),
    ...(typeof p.generation === "number" ? { generation: p.generation } : {}),
    sessionId: typeof p.sessionId === "string" ? p.sessionId : undefined,
    requestId: p.requestId,
    ...(childHostValid
      ? {
          childHost: {
            sourceSessionId: p.childHost.sourceSessionId,
            bindingId: p.childHost.bindingId,
            release: p.childHost.release === true,
            activate: p.childHost.activate === true,
          },
        }
      : p.childHost !== undefined
        ? { invalidChildHost: true }
        : {}),
    request: {
      action: a.action as BrowserActionRequest["action"],
      ...(typeof a.activityId === "string" && a.activityId.length <= 256
        ? { activityId: a.activityId }
        : {}),
      ...(typeof a.takeoverId === "string" ? { takeoverId: a.takeoverId } : {}),
      ...(typeof a.reason === "string"
        ? { reason: a.reason as BrowserActionRequest["reason"] }
        : {}),
      ...(a.cancelTakeover === true ? { cancelTakeover: true } : {}),
      ...(typeof a.downloadId === "string" ? { downloadId: a.downloadId } : {}),
      ...(a.cancelDownload === true ? { cancelDownload: true } : {}),
      ref: a.ref as string | undefined,
      text: a.text as string | undefined,
      url: a.url as string | undefined,
      dir: a.dir as "up" | "down" | undefined,
      amount: a.amount as number | undefined,
      timeoutMs: a.timeoutMs as number | undefined,
      // These four were dropped here, so selectOption(value) / pressKey(key) /
      // fetchImages(refs) / switchTab(tabId) silently no-op'd even though
      // automation-host's handler consumes them. Forward with light type guards.
      value: typeof a.value === "string" ? a.value : undefined,
      ...(typeof a.accept === "boolean" ? { accept: a.accept } : {}),
      key: typeof a.key === "string" ? a.key : undefined,
      refs: Array.isArray(a.refs)
        ? (a.refs.filter((x) => typeof x === "string") as string[])
        : undefined,
      tabId: typeof a.tabId === "string" ? a.tabId : undefined,
      show: a.show === "panel" || a.show === "hidden" ? a.show : undefined,
      cursor: typeof a.cursor === "string" ? a.cursor : undefined,
      maxChars: typeof a.maxChars === "number" ? a.maxChars : undefined,
      inspect:
        a.inspect && typeof a.inspect === "object" && !Array.isArray(a.inspect)
          ? (a.inspect as BrowserActionRequest["inspect"])
          : undefined,
    },
  };
}

/**
 * Build the `agent/approve` reply line that resolves a browser action's
 * requestId with its JSON result string (wrapped in the ApprovalResult shape
 * the server's pendingApprovals handler expects: {approved:true, answer}).
 */
export function buildBrowserActionReply(parsed: ParsedBrowserAction, resultJson: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: replyId(),
    method: "agent/approve",
    params: {
      ...(parsed.connectionId ? { connectionId: parsed.connectionId } : {}),
      ...(parsed.generation !== undefined ? { generation: parsed.generation } : {}),
      sessionId: parsed.sessionId,
      requestId: parsed.requestId,
      decision: { approved: true, answer: resultJson },
    },
  });
}

// Monotonic-ish id for the reply RPC. The worker only matches on requestId
// inside params, so this id just needs to be present/unique-enough.
let n = 0;
function replyId(): number {
  n = (n + 1) % 1_000_000;
  return 900_000_000 + n;
}

// ── __credential_action__ (InjectCredential tool) ─────────────────────────
// Same worker→main approval-request channel as browser actions, but the action
// is "injectCookie" (restore a cookie credential's jar into the built-in
// browser). Kept here next to the browser-action parser so the agent-bridge
// glue stays a thin call and parsing is unit-tested.

export interface ParsedCredentialAction {
  connectionId?: string;
  generation?: number;
  sessionId?: string;
  requestId: string;
  /** Currently only "injectCookie". */
  action: string;
  credentialId: string;
  credentialScope: "full" | "project";
  expectedApprovalIdentity?: string;
}

/**
 * If `line` is a __credential_action__ approval request, return its parsed
 * shape; otherwise null. Tolerates malformed JSON.
 */
export function parseCredentialActionLine(
  line: string,
  parsedLine: ParsedWorkerLine = parseWorkerLine(line),
): ParsedCredentialAction | null {
  const msg = parsedLine.message as any;
  if (!msg || msg.method !== Methods.ApprovalRequest) return null;
  const p = msg.params;
  if (!p || typeof p.requestId !== "string") return null;
  const r = p.request;
  if (!r || r.toolName !== "__credential_action__" || !r.args) return null;
  const a = r.args as Record<string, unknown>;
  if (typeof a.action !== "string" || typeof a.credentialId !== "string") return null;
  return {
    ...(typeof p.connectionId === "string" ? { connectionId: p.connectionId } : {}),
    ...(typeof p.generation === "number" ? { generation: p.generation } : {}),
    sessionId: typeof p.sessionId === "string" ? p.sessionId : undefined,
    requestId: p.requestId,
    action: a.action,
    credentialId: a.credentialId,
    credentialScope: a.credentialScope === "project" ? "project" : "full",
    ...(typeof a.expectedApprovalIdentity === "string"
      ? { expectedApprovalIdentity: a.expectedApprovalIdentity }
      : {}),
  };
}

/** Build the `agent/approve` reply that resolves a credential action's
 *  requestId with its JSON result string (same ApprovalResult shape). */
export function buildCredentialActionReply(
  parsed: ParsedCredentialAction,
  resultJson: string,
): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: replyId(),
    method: "agent/approve",
    params: {
      ...(parsed.connectionId ? { connectionId: parsed.connectionId } : {}),
      ...(parsed.generation !== undefined ? { generation: parsed.generation } : {}),
      sessionId: parsed.sessionId,
      requestId: parsed.requestId,
      decision: { approved: true, answer: resultJson },
    },
  });
}

// ── __workspace_action__ (SwitchSessionWorkspace tool) ─────────────────────
// Same worker→main approval-request channel. Main performs the switch through
// session-workspace-service so the model path matches the UI path.

export interface ParsedWorkspaceAction {
  sessionId?: string;
  requestId: string;
  /** "switch" or the read-only "resolve_session_run" host action. */
  action: string;
  target: string;
}

export function parseWorkspaceActionLine(
  line: string,
  parsedLine: ParsedWorkerLine = parseWorkerLine(line),
): ParsedWorkspaceAction | null {
  const msg = parsedLine.message as any;
  if (!msg || msg.method !== Methods.ApprovalRequest) return null;
  const p = msg.params;
  if (!p || typeof p.requestId !== "string") return null;
  const r = p.request;
  if (!r || r.toolName !== "__workspace_action__" || !r.args) return null;
  const a = r.args as Record<string, unknown>;
  if (typeof a.action !== "string" || typeof a.target !== "string") return null;
  return {
    sessionId: typeof p.sessionId === "string" ? p.sessionId : undefined,
    requestId: p.requestId,
    action: a.action,
    target: a.target,
  };
}

export function buildWorkspaceActionReply(
  parsed: ParsedWorkspaceAction,
  resultJson: string,
): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: replyId(),
    method: "agent/approve",
    params: {
      sessionId: parsed.sessionId,
      requestId: parsed.requestId,
      decision: { approved: true, answer: resultJson },
    },
  });
}

// ── __host_action__ (generic extension-module → host request) ──────────────
// Emitted by ProtocolObserverHost.requestHostAction (core protocol/server.ts).
// Main dispatches by `action` to a handler registered on AgentBridge and
// answers with the JSON result (`{ ok:false, error }` on failure).

/** Routing fields every `__host_action__` reply must echo back. */
export interface HostActionEnvelope {
  connectionId?: string;
  generation?: number;
  sessionId?: string;
  requestId: string;
}

export interface ParsedHostAction extends HostActionEnvelope {
  action: string;
  args: Record<string, unknown>;
}

/**
 * The reply envelope of any `__host_action__` approval request, even one whose
 * args are malformed, so main can still answer (and consume) it. Null for
 * every other line, or when there is no requestId to answer.
 */
export function parseHostActionEnvelope(
  line: string,
  parsedLine: ParsedWorkerLine = parseWorkerLine(line),
): HostActionEnvelope | null {
  const msg = parsedLine.message as any;
  if (!msg || msg.method !== Methods.ApprovalRequest) return null;
  const p = msg.params;
  if (!p || typeof p.requestId !== "string") return null;
  if (!p.request || p.request.toolName !== "__host_action__") return null;
  return {
    ...(typeof p.connectionId === "string" ? { connectionId: p.connectionId } : {}),
    ...(typeof p.generation === "number" ? { generation: p.generation } : {}),
    sessionId: typeof p.sessionId === "string" ? p.sessionId : undefined,
    requestId: p.requestId,
  };
}

export function parseHostActionLine(
  line: string,
  parsedLine: ParsedWorkerLine = parseWorkerLine(line),
): ParsedHostAction | null {
  const envelope = parseHostActionEnvelope(line, parsedLine);
  if (!envelope) return null;
  const a = (parsedLine.message as any).params.request.args;
  if (!a || typeof a !== "object" || typeof a.action !== "string") return null;
  if (!a.args || typeof a.args !== "object" || Array.isArray(a.args)) return null;
  return { ...envelope, action: a.action, args: a.args as Record<string, unknown> };
}

export function buildHostActionReply(parsed: HostActionEnvelope, resultJson: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: replyId(),
    method: "agent/approve",
    params: {
      ...(parsed.connectionId ? { connectionId: parsed.connectionId } : {}),
      ...(parsed.generation !== undefined ? { generation: parsed.generation } : {}),
      sessionId: parsed.sessionId,
      requestId: parsed.requestId,
      decision: { approved: true, answer: resultJson },
    },
  });
}

// ── __panel_action__ (Panel tool) ──────────────────────────────────────────

export interface ParsedPanelAction {
  sessionId?: string;
  requestId: string;
  action: "list" | "open" | "tools" | "invoke";
  panelId?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  nativePlugin?: NativePluginPanelInvocation;
}

export function parsePanelActionLine(
  line: string,
  parsedLine: ParsedWorkerLine = parseWorkerLine(line),
): ParsedPanelAction | null {
  const msg = parsedLine.message as any;
  if (!msg || msg.method !== Methods.ApprovalRequest) return null;
  const params = msg.params;
  if (!params || typeof params.requestId !== "string") return null;
  const request = params.request;
  if (!request || request.toolName !== "__panel_action__" || !request.args) return null;
  const args = request.args as Record<string, unknown>;
  if (
    args.action !== "list" &&
    args.action !== "open" &&
    args.action !== "tools" &&
    args.action !== "invoke"
  ) {
    return null;
  }
  if (args.action !== "list" && typeof args.panelId !== "string") return null;
  if (args.action === "invoke" && typeof args.toolName !== "string") return null;
  const nativePlugin = args.nativePlugin;
  if (
    nativePlugin !== undefined &&
    (args.action !== "invoke" || !isNativePluginPanelInvocation(nativePlugin))
  )
    return null;
  if (
    args.action === "invoke" &&
    (args.arguments === null || typeof args.arguments !== "object" || Array.isArray(args.arguments))
  ) {
    return null;
  }
  return {
    sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
    requestId: params.requestId,
    action: args.action,
    panelId: typeof args.panelId === "string" ? args.panelId : undefined,
    ...(typeof args.toolName === "string" ? { toolName: args.toolName } : {}),
    ...(isNativePluginPanelInvocation(nativePlugin) ? { nativePlugin } : {}),
    ...(args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
      ? { arguments: args.arguments as Record<string, unknown> }
      : {}),
  };
}

export function buildPanelActionReply(parsed: ParsedPanelAction, resultJson: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: replyId(),
    method: "agent/approve",
    params: {
      sessionId: parsed.sessionId,
      requestId: parsed.requestId,
      decision: { approved: true, answer: resultJson },
    },
  });
}
