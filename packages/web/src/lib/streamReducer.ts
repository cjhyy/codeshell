import { settleBrowserDownload } from "./browser-activity.js";
/**
 * Mobile chat reducer: folds the worker→renderer JSON-RPC stream (the SAME
 * lines the desktop renderer receives, mirrored via RemoteHostManager.
 * broadcastRaw) into a flat list of view items. It also consumes `session.
 * history` replay, which emits the identical `agent/streamEvent` envelopes, so
 * one reducer serves both live and replay (design §4).
 *
 * Event names mirror core's StreamEvent union (packages/core/src/types.ts):
 *   stream_request_start | text_delta | thinking_delta | tool_use_start |
 *   tool_use_args_delta | tool_result | tool_summary | assistant_message |
 *   turn_complete | goal_progress | task_update | agent_start | agent_end |
 *   error | session_title …
 *
 * Subagent events carry an optional `agentId` and are tagged onto items here.
 * Views that can open a child's own transcript use reduceScopedStream instead,
 * which (like Desktop's parent feed) folds a child's prose and tool calls into
 * its `subagent` row. task_update stays isolated by agentId (fbe6f68) so a
 * subagent never clobbers the main list.
 */

/** Child stream events that Desktop folds into the agent card. */
const CHILD_FEED_EVENTS = new Set([
  "stream_request_start",
  "text_delta",
  "thinking_delta",
  "tool_use_start",
  "tool_use_args_delta",
  "tool_result",
  "tool_summary",
  "assistant_message",
  "turn_complete",
  "error",
  "session_user_message",
  "steer_injected",
]);
/** Child result text kept on the parent row (the child view has the rest). */
const CHILD_TEXT_LIMIT = 2_000;

/** Fold one child stream event into its subagent row; unknown children are dropped. */
function scopeChildEvent(s: ChatState, event: Record<string, unknown>): ChatState {
  const agentId = event.agentId as string;
  const index = s.items.findIndex((item) => item.kind === "subagent" && item.agentId === agentId);
  const row = s.items[index];
  if (!row || row.kind !== "subagent") return s;
  let next = row;
  if (event.type === "tool_use_start") next = { ...row, toolCount: (row.toolCount ?? 0) + 1 };
  else if (event.type === "text_delta" && typeof event.text === "string")
    next = { ...row, text: ((row.text ?? "") + event.text).slice(-CHILD_TEXT_LIMIT) };
  else if (event.type === "error")
    next = { ...row, error: String(event.error ?? "子代理出错").slice(0, CHILD_TEXT_LIMIT) };
  if (next === row) return s;
  const items = s.items.slice();
  items[index] = next;
  return { ...s, items };
}

import { readBrowserTakeover } from "./browser-takeover.js";
import type { BrowserTakeoverReceipt, MobileHistoryAttachment } from "@cjhyy/code-shell-core";
import { projectOutputUserEvent } from "./userMessageDisplay.js";

/** Strip <system-reminder>…</system-reminder> blocks from tool output before
 *  rendering — they're context for the model, not status for the user. */
function stripSystemReminders(s: string): string {
  const open = "<system-reminder>";
  const close = "</system-reminder>";
  let out = "";
  let from = 0;
  for (;;) {
    const start = s.indexOf(open, from);
    if (start < 0) break;
    const end = s.indexOf(close, start + open.length);
    if (end < 0) break;
    out += s.slice(from, start);
    from = end + close.length;
    while (from < s.length && /\s/.test(s[from]!)) from += 1;
  }
  return out + s.slice(from);
}

export type RunState = "idle" | "running" | "waiting" | "completed" | "error";

export type UserAttachmentSummary = MobileHistoryAttachment;
/** One displayed conversation row reduced from live stream events (rooms, Mimi, the CLI feed). */
export type ChatItem =
  | {
      kind: "user";
      id: string;
      text: string;
      attachments?: UserAttachmentSummary[];
      clientMessageId?: string;
      textDetailRef?: string;
    }
  | {
      kind: "assistant";
      id: string;
      messageId?: string;
      text: string;
      reasoning: string;
      done: boolean;
      agentId?: string;
      textDetailRef?: string;
      reasoningDetailRef?: string;
    }
  | {
      kind: "tool";
      browserTakeover?: BrowserTakeoverReceipt;
      id: string;
      name: string;
      args?: Record<string, unknown>;
      result?: string;
      error?: boolean;
      summary?: string;
      done: boolean;
      agentId?: string;
      detailRef?: string;
      /** Room tool results: where the stored body is, with sizes and file line counts. */
      roomDetail?: {
        status: "full" | "inline" | "withheld" | "summary_only";
        id?: string;
        text?: { bytes: number; originalBytes: number };
        files?: Array<{
          path: string;
          kind: "add" | "delete" | "update";
          movePath?: string;
          added: number;
          removed: number;
          diffFormat?: "content" | "unified";
          diff?: { bytes: number; originalBytes: number };
        }>;
        omittedFiles?: number;
      };
      sourceRunId?: string;
      executionOutcome?: "completed" | "failed" | "denied" | "skipped" | "cancelled";
      /** Only an explicit same-run/turn/source identity permits display grouping. */
      activityGroupKey?: string;
    }
  | {
      kind: "subagent";
      id: string;
      /** The child agent; for native sessions this is the child Session id. */
      agentId: string;
      label: string;
      status: string;
      /** Child tool calls seen in the parent stream (the child's own feed holds them). */
      toolCount?: number;
      /** Child result text (flushed at agent_end), or its error. */
      text?: string;
      error?: string;
    }
  | { kind: "system"; id: string; text: string }
  | { kind: "system_error"; id: string; text: string; detail?: string };

export interface ChatState {
  items: ChatItem[];
  run: RunState;
  /** Latest goal-progress status line, if any (display-only). */
  goal?: string;
  /** Identity of the active goal banner; absent for legacy events. */
  goalId?: string;
  /** Whether the active goal is paused. */
  goalPaused?: boolean;
  /** Monotonic Goal edit generation used to fence late events. */
  goalRevision?: number;
  sessionId?: string;
  /** Per-session title pushed via session_title. */
  title?: string;
  /** Internal: id of the assistant item currently accumulating text/thinking
   *  deltas, keyed by agentId ("" = the main agent). Keying by agent keeps a
   *  concurrently-streaming subagent's text out of the main bubble (and vice
   *  versa) — mirrors the renderer's per-agent message routing. */
  liveByAgent: Record<string, string>;
  /** Internal: monotonic counter for fresh ids (replaces Date.now/random,
   *  which would make replay non-deterministic). */
  seq: number;
  /** Internal: tool_result events that arrived BEFORE their tool_use_start
   *  (WebSocket reordering / buffering). Keyed by tool id; applied when the
   *  matching tool_use_start lands so the result isn't silently lost. */
  orphanResults?: Record<
    string,
    {
      result: string;
      error: boolean;
      roomDetail?: Extract<ChatItem, { kind: "tool" }>["roomDetail"];
    }
  >;
}

export function initialChatState(): ChatState {
  return { items: [], run: "idle", seq: 0, liveByAgent: {} };
}

type LiveAssistant = Extract<ChatItem, { kind: "assistant" }>;

/** Index of the assistant item accumulating deltas for `key`, or -1. The live
 *  item is almost always the last one, so scan from the end: a streamed token
 *  then costs O(1) lookup instead of a full-list search. */
function liveAssistantIndex(s: ChatState, key: string): number {
  const liveId = s.liveByAgent[key];
  if (liveId === undefined) return -1;
  for (let i = s.items.length - 1; i >= 0; i--) {
    const item = s.items[i]!;
    if (item.id === liveId && item.kind === "assistant") return i;
  }
  return -1;
}

/** The agentId bucket key for an event ("" = main agent). */
function agentKey(event: Record<string, unknown>): string {
  return (event.agentId as string | undefined) ?? "";
}

function staleGoalEvent(
  state: ChatState,
  event: Record<string, unknown>,
  allowLegacyIdentityUpgrade = false,
): boolean {
  const goalId = event.goalId as string | undefined;
  if (state.goalId !== goalId) {
    if (!(allowLegacyIdentityUpgrade && state.goalId === undefined && goalId !== undefined)) {
      return true;
    }
  }
  const revision = event.revision as number | undefined;
  return (
    state.goalRevision !== undefined && (revision === undefined || revision < state.goalRevision)
  );
}

/**
 * Map a core TerminalReason (types.ts) to a phone run-state. Only genuine
 * failures (prompt_too_long / model_error / image_error) are "error"; budget/
 * turn/hook limits are EXPECTED stops and must not flash a red error on the
 * StatusBar. Aborts (user-initiated) drop back to idle. Unknown future reasons
 * default to "completed" rather than "error" — a stop we don't recognize is
 * still a stop, and mislabeling it a failure is the worse default.
 */
export function runStateForReason(reason: string): RunState {
  switch (reason) {
    case "aborted_streaming":
    case "aborted_tools":
      return "idle";
    case "prompt_too_long":
    case "model_error":
    case "image_error":
    case "replay_incomplete":
    case "batch_incomplete":
    case "unverified_write":
      return "error";
    // "completed", "max_turns", "goal_budget_exhausted", "stop_hook_prevented",
    // "hook_stopped", and any future/unknown terminal reason: a normal stop.
    default:
      return "completed";
  }
}

/** User-facing observations from an external thread. No action or wake is implied. */
export function runtimeObservationText(event: Record<string, unknown>): string | undefined {
  if (event.type === "runtime_background_tasks") {
    if (!Array.isArray(event.tasks) || typeof event.waiting !== "boolean") return;
    if (!event.waiting) return;
    const agents = event.tasks.filter((task) => task?.kind === "subagent").length;
    const shells = event.tasks.filter((task) => task?.kind === "shell").length;
    const details = [agents && `${agents} 个子代理`, shells && `${shells} 个后台命令`]
      .filter(Boolean)
      .join("、");
    return details ? `外部运行时正在等待后台任务（${details}）。` : "外部运行时正在等待后台任务。";
  }
  if (event.type === "runtime_thread_status") {
    const runtime =
      typeof event.runtimeLabel === "string" ? `${event.runtimeLabel} ` : "外部运行时";
    switch (event.status) {
      case "waiting_approval":
        return `${runtime}正在等你审批。`;
      case "waiting_input":
        return `${runtime}正在等你输入。`;
      case "system_error":
        return `${runtime}报告了线程错误。`;
      case "active":
        return `${runtime}已继续运行。`;
      default:
        return;
    }
  }
  if (event.type !== "runtime_background_terminals" || !Array.isArray(event.terminals)) return;
  const labels = event.terminals.slice(0, 16).flatMap((item: unknown) => {
    if (
      !item ||
      typeof item !== "object" ||
      !("processId" in item) ||
      typeof item.processId !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,128}$/.test(item.processId)
    )
      return [];
    return [
      "pid" in item &&
      typeof item.pid === "number" &&
      Number.isSafeInteger(item.pid) &&
      item.pid > 0
        ? `${item.processId}（PID ${item.pid}）`
        : item.processId,
    ];
  });
  return labels.length
    ? `后台终端：${labels.join("、")}${event.hasMore === true ? " 等" : ""}`
    : undefined;
}

/** Unwrap an incoming line into the inner StreamEvent, or null if it isn't an
 *  agent/streamEvent envelope. Accepts both the JSON-RPC notification shape
 *  ({method, params:{event, sessionId}}) and a bare event (replay convenience). */
function asStreamEvent(
  raw: unknown,
): { event: Record<string, unknown>; sessionId?: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.method === "agent/streamEvent" && obj.params && typeof obj.params === "object") {
    const params = obj.params as Record<string, unknown>;
    if (params.event && typeof params.event === "object") {
      return {
        event: params.event as Record<string, unknown>,
        sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
      };
    }
  }
  // Bare event (history replay may hand us {type, …} directly).
  if (typeof obj.type === "string") return { event: obj };
  return null;
}

function toolIdentity(event: Record<string, unknown>, id: string) {
  const agentId = typeof event.agentId === "string" ? event.agentId : undefined;
  const runId = typeof event.runId === "string" ? event.runId : undefined;
  return {
    key: runId || agentId ? JSON.stringify([runId, agentId, id]) : id,
    matches: (item: ChatItem): item is Extract<ChatItem, { kind: "tool" }> =>
      item.kind === "tool" &&
      item.id === id &&
      item.agentId === agentId &&
      item.sourceRunId === runId,
  };
}

export function reduceStream(state: ChatState, raw: unknown): ChatState {
  const unwrapped = asStreamEvent(raw);
  if (!unwrapped) return state;
  const { sessionId } = unwrapped;
  const event = projectOutputUserEvent(unwrapped.event);
  const type = event.type as string;
  let s = state;
  if (sessionId && sessionId !== s.sessionId) {
    s = { ...s, sessionId };
  }

  const freshId = (prefix: string): [string, ChatState] => {
    const next = s.seq + 1;
    return [`${prefix}-${next}`, { ...s, seq: next }];
  };

  switch (type) {
    case "stream_request_start": {
      // Open a fresh assistant message (for THIS agent) to accumulate text into.
      const key = agentKey(event);
      const [id, s2] = freshId("a");
      const item: ChatItem = {
        kind: "assistant",
        id,
        text: "",
        reasoning: "",
        done: false,
        agentId: event.agentId as string | undefined,
        ...(typeof event.messageId === "string" ? { messageId: event.messageId } : {}),
      };
      return {
        ...s2,
        items: [...s2.items, item],
        liveByAgent: { ...s2.liveByAgent, [key]: id },
        run: event.agentId ? s.run : "running",
      };
    }

    case "text_delta": {
      const text = (event.text as string) ?? "";
      const key = agentKey(event);
      const liveIndex = liveAssistantIndex(s, key);
      const live = liveIndex < 0 ? undefined : (s.items[liveIndex] as LiveAssistant);
      if (live && !live.done) {
        const items = s.items.slice();
        items[liveIndex] = { ...live, text: live.text + text };
        return { ...s, run: event.agentId ? s.run : "running", items };
      }
      // No open assistant for this agent (e.g. text before stream_request_start)
      // → open one scoped to this agent.
      const [id, s2] = freshId("a");
      const item: ChatItem = {
        kind: "assistant",
        id,
        text,
        reasoning: "",
        done: false,
        agentId: event.agentId as string | undefined,
        ...(live?.messageId ? { messageId: live.messageId } : {}),
      };
      return {
        ...s2,
        items: [...s2.items, item],
        liveByAgent: { ...s2.liveByAgent, [key]: id },
        run: event.agentId ? s.run : "running",
      };
    }

    case "thinking_delta": {
      const text = (event.text as string) ?? "";
      const key = agentKey(event);
      const liveIndex = liveAssistantIndex(s, key);
      const live = liveIndex < 0 ? undefined : (s.items[liveIndex] as LiveAssistant);
      if (live && !live.done) {
        const items = s.items.slice();
        items[liveIndex] = { ...live, reasoning: live.reasoning + text };
        return { ...s, run: event.agentId ? s.run : "running", items };
      }
      const [id, s2] = freshId("a");
      const item: ChatItem = {
        kind: "assistant",
        id,
        text: "",
        reasoning: text,
        done: false,
        agentId: event.agentId as string | undefined,
        ...(live?.messageId ? { messageId: live.messageId } : {}),
      };
      return {
        ...s2,
        items: [...s2.items, item],
        liveByAgent: { ...s2.liveByAgent, [key]: id },
        run: event.agentId ? s.run : "running",
      };
    }

    case "tool_use_start": {
      const call = event.toolCall as
        | { id: string; toolName: string; args?: Record<string, unknown>; summary?: string }
        | undefined;
      if (!call) return s;
      const owner = toolIdentity(event, call.id);
      if (s.items.some(owner.matches)) return s;
      // A tool_result may have arrived BEFORE this start (out-of-order); apply
      // the buffered orphan now so the card isn't stuck open with no result.
      const orphan = s.orphanResults?.[owner.key];
      const item: ChatItem = {
        kind: "tool",
        id: call.id,
        name: call.toolName,
        args: call.args,
        // Room tool messages carry a human summary instead of structured args.
        summary: call.summary,
        done: orphan ? true : false,
        result: orphan?.result,
        ...((call.toolName === "browser_act" || call.toolName === "browser_observe") &&
        orphan?.result?.startsWith("Browser handoff: ")
          ? { browserTakeover: readBrowserTakeover(orphan.result) }
          : {}),
        error: orphan?.error,
        ...(orphan?.roomDetail && { roomDetail: orphan.roomDetail }),
        agentId: event.agentId as string | undefined,
        ...(typeof event.runId === "string" ? { sourceRunId: event.runId } : {}),
      };
      let orphanResults = s.orphanResults;
      if (orphan) {
        const { [owner.key]: _used, ...restOrphans } = s.orphanResults!;
        orphanResults = Object.keys(restOrphans).length > 0 ? restOrphans : undefined;
      }
      // External providers may emit a whole turn under one request start.
      // Seal only this agent's prose at the tool boundary, retaining its
      // request anchor so later text opens below the tool and tombstones can
      // still revoke every segment belonging to that provider message.
      const liveId = s.liveByAgent[agentKey(event)];
      const items = s.items.map((item) =>
        item.kind === "assistant" && item.id === liveId && !item.done
          ? { ...item, done: true }
          : item,
      );
      return {
        ...s,
        run: event.agentId ? s.run : "running",
        items: [...items, item],
        orphanResults,
      };
    }

    case "tool_use_args_delta": {
      // Tool args stream incrementally (large Edit/Write/Bash payloads). Merge
      // each delta into the matching tool item, mirroring the desktop renderer's
      // argsLive accumulation (renderer/types.ts) — otherwise the tool card and
      // the approval summary derived from these args would show only the partial
      // snapshot tool_use_start carried.
      const callId = event.toolCallId as string | undefined;
      const delta = event.args as Record<string, unknown> | undefined;
      if (!callId || !delta) return s;
      const owner = toolIdentity(event, callId);
      return {
        ...s,
        items: s.items.map((i) =>
          owner.matches(i) ? { ...i, args: { ...(i.args ?? {}), ...delta } } : i,
        ),
      };
    }

    case "tool_execution_settled": {
      const { toolCallId, outcome } = event;
      if (
        typeof toolCallId !== "string" ||
        (outcome !== "completed" &&
          outcome !== "failed" &&
          outcome !== "denied" &&
          outcome !== "skipped" &&
          outcome !== "cancelled")
      )
        return s;
      const owner = toolIdentity(event, toolCallId);
      const index = s.items.findIndex((item) => owner.matches(item) && !item.done);
      const item = s.items[index];
      if (item?.kind !== "tool") return s;
      const items = s.items.slice();
      items[index] = {
        ...item,
        done: true,
        error: outcome !== "completed",
        executionOutcome: outcome,
      };
      return { ...s, items };
    }

    case "tool_result": {
      const result = event.result as
        | {
            id: string;
            result?: string;
            error?: string;
            isError?: boolean;
            roomDetail?: Extract<ChatItem, { kind: "tool" }>["roomDetail"];
          }
        | undefined;
      if (!result) return s;
      const owner = toolIdentity(event, result.id);
      const agentId = typeof event.agentId === "string" ? event.agentId : undefined;
      let target = s.items.find(owner.matches);
      if (!target && typeof event.runId === "string") {
        // A projected legacy page may have an open card without a run stamp.
        const candidates = s.items.filter(
          (item) => item.kind === "tool" && item.id === result.id && item.agentId === agentId,
        );
        const legacy = candidates.length === 1 ? candidates[0] : undefined;
        if (legacy?.kind === "tool" && !legacy.done && !legacy.sourceRunId) target = legacy;
      }
      if (!target) {
        // tool_result arrived before its tool_use_start (out-of-order) — buffer it
        // so tool_use_start can apply it, instead of silently dropping (which would
        // leave the card stuck done:false with no result).
        return {
          ...s,
          orphanResults: {
            ...(s.orphanResults ?? {}),
            [owner.key]: {
              result: stripSystemReminders(result.result ?? result.error ?? ""),
              error: Boolean(result.isError || result.error),
              ...(result.roomDetail && { roomDetail: result.roomDetail }),
            },
          },
        };
      }
      const tool = target;
      return {
        ...s,
        items: s.items.map((i) =>
          i === tool
            ? {
                ...tool,
                ...((tool.name === "browser_act" || tool.name === "browser_observe") &&
                result.result?.startsWith("Browser handoff: ")
                  ? { browserTakeover: readBrowserTakeover(result.result) }
                  : {}),
                done: true,
                result: stripSystemReminders(result.result ?? result.error ?? ""),
                error: Boolean(result.isError || result.error),
                ...(result.roomDetail && { roomDetail: result.roomDetail }),
              }
            : i,
        ),
      };
    }

    case "room_tool_result": {
      // Room transcripts emit a coarse tool_result with no id linking it to its
      // start; seal the most recent open tool item with the summary + error.
      const summary = (event.summary as string) ?? "";
      const resultText = stripSystemReminders(summary);
      const isError = Boolean(event.isError);
      let idx = -1;
      for (let i = s.items.length - 1; i >= 0; i--) {
        if (
          s.items[i].kind === "tool" &&
          !(s.items[i] as Extract<ChatItem, { kind: "tool" }>).done
        ) {
          idx = i;
          break;
        }
      }
      if (idx === -1) return s;
      const items = s.items.slice();
      const tool = items[idx] as Extract<ChatItem, { kind: "tool" }>;
      items[idx] = {
        ...tool,
        done: true,
        result: resultText,
        summary: resultText || tool.summary,
        error: isError,
      };
      return { ...s, items };
    }

    case "tool_summary": {
      const summary = (event.summary as string) ?? "";
      const ids = Array.isArray(event.toolCallIds)
        ? event.toolCallIds.filter((id): id is string => typeof id === "string")
        : [];
      const hasTargetIds = ids.length > 0;
      const targetToolId = hasTargetIds ? ids[ids.length - 1] : undefined;
      const agentId = event.agentId as string | undefined;

      if (targetToolId) {
        let found = false;
        const items = s.items.map((i) => {
          if (i.kind !== "tool" || i.id !== targetToolId || i.agentId !== agentId) return i;
          found = true;
          return { ...i, summary };
        });
        return found ? { ...s, items } : s;
      }

      if (agentId) {
        let idx = -1;
        for (let i = s.items.length - 1; i >= 0; i--) {
          const item = s.items[i];
          if (item.kind === "tool" && item.agentId === agentId) {
            idx = i;
            break;
          }
        }
        if (idx === -1) return s;
        const items = s.items.slice();
        items[idx] = { ...(items[idx] as Extract<ChatItem, { kind: "tool" }>), summary };
        return { ...s, items };
      }

      // Legacy worker/snapshot compatibility: old tool_summary events carried
      // no ids, so keep attaching them to the most recent top-level tool.
      let idx = -1;
      for (let i = s.items.length - 1; i >= 0; i--) {
        const item = s.items[i];
        if (item.kind === "tool" && item.agentId === undefined) {
          idx = i;
          break;
        }
      }
      if (idx === -1) return s;
      const items = s.items.slice();
      items[idx] = { ...(items[idx] as Extract<ChatItem, { kind: "tool" }>), summary };
      return { ...s, items };
    }

    case "tombstone": {
      if (typeof event.messageId !== "string") return s;
      const removed = new Set(
        s.items
          .filter(
            (item) =>
              (item.kind === "assistant" && item.messageId === event.messageId) ||
              (item.kind === "tool" && item.id === event.messageId),
          )
          .map((item) => item.id),
      );
      if (!removed.size) return s;
      return {
        ...s,
        items: s.items.filter((item) => !removed.has(item.id)),
        liveByAgent: Object.fromEntries(
          Object.entries(s.liveByAgent).filter(([, id]) => !removed.has(id)),
        ),
      };
    }

    case "assistant_message": {
      // Final assistant message for the request — seal THIS agent's live bubble
      // AND mark its open assistant items done. Without the latter, a finalized
      // message keeps rendering the streaming cursor (▋) until turn_complete
      // arrives; if turn_complete is delayed/dropped (network drop, buffering) it
      // never clears. Mirror turn_complete's item seal (desktop types.ts does the
      // same). run-state is left to turn_complete.
      const key = agentKey(event);
      if (!(key in s.liveByAgent)) return s;
      const { [key]: _gone, ...rest } = s.liveByAgent;
      const items = s.items.map((i) =>
        i.kind === "assistant" && !i.done && (i.agentId ?? "") === key ? { ...i, done: true } : i,
      );
      return { ...s, liveByAgent: rest, items };
    }

    case "room_status":
    case "runtime_thread_status":
    case "runtime_background_tasks":
    case "runtime_background_terminals": {
      if (event.agentId) return s;
      const text = type === "room_status" ? event.text : runtimeObservationText(event);
      if (typeof text !== "string" || !text.trim()) return s;
      const [id, next] = freshId("runtime");
      const run =
        event.type === "runtime_thread_status" &&
        (event.status === "waiting_approval" || event.status === "waiting_input")
          ? "waiting"
          : event.type === "runtime_thread_status" && event.status === "active"
            ? "running"
            : s.run;
      return { ...next, run, items: [...s.items, { kind: "system", id, text }] };
    }

    case "turn_complete": {
      const reason = (event.reason as string) ?? "completed";
      const key = agentKey(event);
      // Seal this agent's live bubble and mark its open assistant items done.
      const { [key]: _gone, ...rest } = s.liveByAgent;
      const items = s.items.map((i) =>
        i.kind === "assistant" && !i.done && (i.agentId ?? "") === key ? { ...i, done: true } : i,
      );
      // A SUBAGENT's turn_complete (agentId present) must NOT flip the global run
      // state — the parent turn is still running (mirrors renderer App.tsx).
      if (event.agentId) {
        return { ...s, liveByAgent: rest, items };
      }
      const outcome = event.outcome as { modelStop?: unknown } | undefined;
      const stop = reason === "completed" && outcome?.modelStop;
      if (stop === "refused" || stop === "filtered") {
        const text = stop === "refused" ? "模型拒绝了这次请求。" : "模型提供方过滤了这次回复。";
        const [fallbackId, next] = freshId("model-stop");
        const id = typeof event.runId === "string" ? `model-stop-${event.runId}` : fallbackId;
        if (!items.some((item) => item.id === id)) items.push({ kind: "system", id, text });
        return { ...next, liveByAgent: rest, items, run: "idle" };
      }
      return { ...s, liveByAgent: rest, items, run: runStateForReason(reason) };
    }

    case "goal_set": {
      // Persistent goal established/replaced. Show the objective directly.
      const objective = (event.objective as string | undefined) ?? "";
      const paused = Boolean(event.paused);
      if (s.goal && s.goalId === (event.goalId as string | undefined) && staleGoalEvent(s, event)) {
        return s;
      }
      return {
        ...s,
        goal: objective ? `◎ ${objective}${paused ? " (已暂停)" : ""}` : "◎ 目标",
        goalId: event.goalId as string | undefined,
        goalPaused: paused,
        goalRevision: event.revision as number | undefined,
      };
    }

    case "goal_updated": {
      if (s.goal && staleGoalEvent(s, event, true)) return s;
      const goalId = event.goalId as string | undefined;
      const objective = (event.objective as string | undefined) ?? "";
      const paused = Boolean(event.paused);
      return {
        ...s,
        goal: objective ? `◎ ${objective}${paused ? " (已暂停)" : ""}` : s.goal,
        goalId: goalId ?? s.goalId,
        goalPaused: paused,
        goalRevision: (event.revision as number | undefined) ?? s.goalRevision,
      };
    }

    case "goal_cleared": {
      if (s.goal && staleGoalEvent(s, event)) return s;
      return {
        ...s,
        goal: undefined,
        goalId: undefined,
        goalPaused: undefined,
        goalRevision: undefined,
      };
    }

    case "goal_progress": {
      if (s.goal && staleGoalEvent(s, event)) return s;
      const status = (event.status as string) ?? "";
      // Goal achieved / gave up → drop the banner.
      if (status === "met" || status === "exhausted") {
        return {
          ...s,
          goal: undefined,
          goalId: undefined,
          goalPaused: undefined,
          goalRevision: undefined,
        };
      }
      const round = event.round as number | undefined;
      const label = round ? `目标 · 第 ${round} 轮 (${status})` : `目标 (${status})`;
      return {
        ...s,
        goal: label,
        goalRevision: (event.revision as number | undefined) ?? s.goalRevision,
      };
    }

    case "task_update": {
      // Only SUBAGENT task lists render as a compact status row, keyed by
      // agentId (fbe6f68). The MAIN agent's own TodoWrite emits task_update with
      // NO agentId (core task.ts) — like the desktop renderer (renderer/types.ts
      // drops agentId-less task_updates from the subagent path), we must NOT turn
      // the user's own todo list into a spurious "sub-main" child-agent row.
      const agentId = event.agentId as string | undefined;
      if (!agentId) return s;
      const tasks = (event.tasks as { status: string }[] | undefined) ?? [];
      const done = tasks.filter((t) => t.status === "completed").length;
      const label = `任务 ${done}/${tasks.length}`;
      const existing = s.items.findIndex((i) => i.kind === "subagent" && i.agentId === agentId);
      const sub: ChatItem = {
        kind: "subagent",
        id: `sub-${agentId}`,
        agentId,
        label,
        // Empty list ⇒ not started, not "completed" (Array.every is vacuously
        // true on []). Only call it completed when there is at least one task and
        // all are done.
        status: tasks.length > 0 && done === tasks.length ? "completed" : "running",
      };
      if (existing >= 0) {
        const items = s.items.slice();
        items[existing] = sub;
        return { ...s, items };
      }
      return { ...s, items: [...s.items, sub] };
    }

    case "agent_start": {
      const agentId = event.agentId as string;
      if (!agentId) return s;
      const sub: ChatItem = {
        kind: "subagent",
        id: `sub-${agentId}`,
        agentId,
        label: (event.name as string) || (event.description as string) || "子代理",
        status: event.status === "recorded" ? "recorded" : "running",
      };
      if (s.items.some((i) => i.kind === "subagent" && i.agentId === agentId)) return s;
      return { ...s, items: [...s.items, sub] };
    }

    case "agent_end": {
      const agentId = event.agentId as string;
      const text = typeof event.text === "string" ? event.text.slice(-CHILD_TEXT_LIMIT) : undefined;
      return {
        ...s,
        items: s.items.map((i) =>
          i.kind === "subagent" && i.agentId === agentId
            ? {
                ...i,
                status: event.error ? "error" : "completed",
                ...(text ? { text } : {}),
                ...(event.error ? { error: String(event.error).slice(0, CHILD_TEXT_LIMIT) } : {}),
              }
            : i,
        ),
      };
    }

    case "background_agent_completed": {
      const agentId = typeof event.agentId === "string" ? event.agentId : "";
      const failed = event.status === "failed";
      const status = failed ? "error" : event.status === "cancelled" ? "cancelled" : "completed";
      const name = typeof event.name === "string" ? event.name : "后台任务";
      const preview = failed
        ? (event.error ?? event.description)
        : (event.finalText ?? event.description);
      const text = `${name} · ${status}${typeof preview === "string" && preview.trim() ? `: ${preview.trim().slice(0, 240)}` : ""}`;
      const [id, next] = freshId("bg-done");
      return {
        ...next,
        // A late background result cannot finish the concurrently active turn.
        items: [
          ...s.items.map((item): ChatItem => {
            if (
              item.kind === "tool" &&
              item.browserTakeover &&
              agentId === "browser-handoff-" + item.browserTakeover.id
            )
              return {
                ...item,
                browserTakeover: {
                  ...item.browserTakeover,
                  state: status === "completed" ? "returned" : "cancelled",
                },
              };
            if (
              item.kind === "tool" &&
              item.name === "browser_act" &&
              typeof agentId === "string"
            ) {
              const final = settleBrowserDownload(
                item.result,
                agentId,
                event.finalText ?? event.description,
              );
              if (final) return { ...item, result: final, summary: final };
            }
            return item.kind === "subagent" && item.agentId === agentId
              ? { ...item, status }
              : item;
          }),
          { kind: "system", id, text },
        ],
      };
    }

    case "error": {
      const [id, s2] = freshId("err");
      const detail =
        typeof event.roomDiagnostic === "string" && event.roomDiagnostic.length <= 512
          ? event.roomDiagnostic
          : undefined;
      const message: Extract<ChatItem, { kind: "system_error" }> = {
        kind: "system_error",
        id,
        text: (event.error as string) || "运行出错",
        ...(detail ? { detail } : {}),
      };
      if (event.agentId) {
        const key = agentKey(event);
        const { [key]: _gone, ...rest } = s2.liveByAgent;
        return {
          ...s2,
          liveByAgent: rest,
          items: [
            ...s2.items.map((item) =>
              item.kind === "assistant" && !item.done && item.agentId === key
                ? { ...item, done: true }
                : item,
            ),
            message,
          ],
        };
      }
      return {
        ...s2,
        run: "error",
        liveByAgent: {},
        items: [...s2.items, message],
      };
    }

    case "session_title": {
      return { ...s, title: event.title as string | undefined };
    }

    case "session_user_message":
    case "steer_injected":
    case "user_message": {
      if (event.agentId) return s;
      if (
        event.injected === true ||
        event.authority === "agent" ||
        event.authority === "system" ||
        event.authority === "policy"
      )
        return s;
      // History replay surfaces past user turns as a synthetic event so the
      // same reducer rebuilds the full conversation (the live path uses
      // appendUserMessage instead, since the phone echoes locally).
      const clientMessageId =
        typeof event.clientMessageId === "string" ? event.clientMessageId : undefined;
      const attachments = Array.isArray(event.attachments)
        ? event.attachments
            .map((item) => item as Partial<UserAttachmentSummary>)
            .filter(
              (item): item is UserAttachmentSummary =>
                !!item &&
                typeof item.name === "string" &&
                typeof item.size === "number" &&
                Number.isFinite(item.size) &&
                item.size >= 0,
            )
            .map((item) => ({
              name: item.name,
              size: item.size,
              ...(Number.isSafeInteger(event.roomSeq) &&
                typeof item.attachmentId === "string" &&
                /^att_[0-9a-f]{16}_[0-9a-f-]{36}$/.test(item.attachmentId) &&
                Number.isSafeInteger(item.offset) && {
                  roomSeq: event.roomSeq as number,
                  offset: item.offset,
                  attachmentId: item.attachmentId,
                  preview: item.preview,
                  width: item.width,
                  height: item.height,
                }),
              ...(typeof item.mime === "string" ? { mime: item.mime } : {}),
              ...(typeof item.path === "string" ? { path: item.path } : {}),
            }))
        : undefined;
      if (
        clientMessageId &&
        s.items.some((item) => item.kind === "user" && item.clientMessageId === clientMessageId)
      ) {
        // The local echo has original filenames but no authenticated workspace
        // paths yet. Reconcile the host's staged attachment metadata in place.
        if (!attachments?.length) return s;
        return {
          ...s,
          items: s.items.map((item) =>
            item.kind === "user" && item.clientMessageId === clientMessageId
              ? {
                  ...item,
                  attachments: attachments.map((attachment, index) => {
                    const previous = item.attachments?.[index];
                    return previous?.name === attachment.name
                      ? { ...previous, ...attachment }
                      : attachment;
                  }),
                }
              : item,
          ),
        };
      }
      const [id, s2] = freshId("u");
      return {
        ...s2,
        items: [
          ...s2.items,
          {
            kind: "user",
            id,
            text: (event.text as string) ?? "",
            ...(attachments?.length ? { attachments } : {}),
            ...(clientMessageId ? { clientMessageId } : {}),
          },
        ],
      };
    }

    case "assistant_text": {
      // A WHOLE assistant text message (not a token delta). Used by CC-room
      // replay/live, where each `type:"text"` room message is a complete,
      // self-contained chunk that claude emitted between tool calls. Each one
      // becomes its OWN finished bubble (done:true) and is NOT registered in
      // liveByAgent — so a later text message opens a fresh bubble instead of
      // being appended to this one. That restores the "说一句 → 干活 → 再说一
      // 句" progression (the糊成一坨 / "卡住最后才出" complaint came from
      // text_delta folding every chunk into one open bubble). Streaming token
      // deltas still go through text_delta.
      const [id, s2] = freshId("a");
      return {
        ...s2,
        run: "running",
        items: [
          ...s2.items,
          {
            kind: "assistant",
            id,
            text: (event.text as string) ?? "",
            reasoning: "",
            done: true,
            agentId: event.agentId as string | undefined,
          },
        ],
      };
    }

    default:
      // Unknown / not-displayed events (session_started, usage_update,
      // context_compact, tombstone, …) are no-ops.
      return s;
  }
}

/** Append a local user echo (the phone shows its own message immediately). */
export function appendUserMessage(
  state: ChatState,
  text: string,
  attachments?: UserAttachmentSummary[],
  clientMessageId?: string,
): ChatState {
  const id = `u-${state.seq + 1}`;
  return {
    ...state,
    seq: state.seq + 1,
    items: [
      ...state.items,
      {
        kind: "user",
        id,
        text,
        ...(attachments?.length ? { attachments } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
      },
    ],
  };
}

/**
 * reduceStream with Desktop's parent-feed scoping: a child's prose and tool
 * calls fold into its `subagent` row (tool count, result text) instead of
 * becoming parent items. For views that can open the child's own transcript.
 */
export function reduceScopedStream(state: ChatState, raw: unknown): ChatState {
  const unwrapped = asStreamEvent(raw);
  const event = unwrapped?.event as Record<string, unknown> | undefined;
  if (
    event &&
    typeof event.agentId === "string" &&
    event.agentId &&
    CHILD_FEED_EVENTS.has(event.type as string)
  )
    return scopeChildEvent(state, event);
  return reduceStream(state, raw);
}
