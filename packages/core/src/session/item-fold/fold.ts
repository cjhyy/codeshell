/**
 * The one place stream events become turns and typed items.
 *
 * `foldEvent(state, { event, ordinal })` returns the index operations for one
 * event and advances `state`. It reads no clock, random source or file, so the
 * same events give the same operations whether they are folded live, in
 * batches from the journal, or again after the index was deleted. `state` is
 * plain JSON (`serializeFoldState` / `parseFoldState`) and bounded.
 */
import type { SessionItemOf } from "../../protocol/session-v3-items.js";
import type { ToolResult } from "../../types.js";
import { trackReply, terminalSegment, segmentId } from "./segments.js";
import { updateChanges } from "./changes.js";
import { utf8Length, utf8Prefix } from "./utf8.js";
import { boundedArguments, boundedText } from "./apply.js";
import { snapshotStats, FoldContext, remember, statNames, type FoldTarget } from "./context.js";
import type { FoldEvent, FoldInput, TurnUsage } from "./events.js";
import { foldStateLimits, sessionItemLimits, type SessionItemType } from "./limits.js";
import { fallbackPresentation, redactEventForJournal } from "./presentation.js";
import type { FoldOp, FoldState, FoldTurn, ItemPatch, OpenTool, TurnPatch } from "./types.js";
import { closeScope, foldWorkEvent, settleAgent, targetFor } from "./fold-work.js";

type Of<T extends FoldEvent["type"]> = Extract<FoldEvent, { type: T }>;

/** Live-only or session-level events: never an item, never the start of a turn. */
const IGNORED: ReadonlySet<FoldEvent["type"]> = new Set([
  "output_checkpoint",
  "usage_update",
  "agent_heartbeat",
  "session_title",
  "runtime_thread_status",
  "runtime_background_tasks",
  "runtime_background_terminals",
  "tool_execution_settled",
]);

const INTERRUPTED = new Set(["aborted_streaming", "aborted_tools"]);
const FAILED = new Set([
  "model_error",
  "prompt_too_long",
  "image_error",
  "replay_incomplete",
  "unverified_write",
  "batch_incomplete",
]);
const TRIGGERS = {
  user: "user",
  host_message: "hostMessage",
  background_wake: "backgroundWake",
} as const;
const QUESTION_OUTCOMES = {
  answered: "answered",
  timed_out: "timedOut",
  skipped: "skipped",
  cancelled: "cancelled",
} as const;
const ASYNC_ANSWER_PREFIX = "ask-user-";

export function createFoldState(sessionId: string): FoldState {
  return {
    version: 1,
    sessionId,
    turns: {},
    frame: { ordinal: -1, next: 0 },
    retiredTurns: [],
    agents: {},
    agentOrder: [],
    works: {},
    workOrder: [],
    questions: {},
    approvals: {},
  };
}

export function serializeFoldState(state: FoldState): string {
  return JSON.stringify(state);
}

/** Refuses a state written by another fold version or for another Session. */
export function parseFoldState(serialized: string, sessionId?: string): FoldState {
  const state = JSON.parse(serialized) as FoldState;
  if (
    state?.version !== 1 ||
    typeof state.sessionId !== "string" ||
    (sessionId !== undefined && state.sessionId !== sessionId) ||
    !state.turns ||
    !Number.isSafeInteger(state.frame?.ordinal) ||
    !Number.isSafeInteger(state.frame.next) ||
    state.frame.next < 0 ||
    !Array.isArray(state.retiredTurns) ||
    !state.agents ||
    !state.works ||
    !state.questions ||
    !state.approvals
  )
    throw new Error("Unusable item-fold state");
  return state;
}

/** Mutates `state`. Persist it together with the returned operations. */
export function foldEvent(state: FoldState, input: FoldInput): FoldOp[] {
  const event = redactEventForJournal(input.event);
  if (IGNORED.has(event.type)) return [];
  const c = new FoldContext(state, event, input.ordinal);
  const agent = "agentId" in event && event.agentId ? state.agents[event.agentId] : undefined;
  if (agent?.suppressed) {
    if (event.type === "agent_end" || event.type === "background_agent_completed")
      agent.done = true;
    return c.finish();
  }
  if (!foldWorkEvent(c, event)) foldStreamEvent(c, event);
  return c.finish();
}

export function foldEvents(state: FoldState, inputs: Iterable<FoldInput>): FoldOp[] {
  const ops: FoldOp[] = [];
  for (const input of inputs) ops.push(...foldEvent(state, input));
  return ops;
}

function foldStreamEvent(c: FoldContext, event: FoldEvent): void {
  switch (event.type) {
    case "session_started":
      return sessionStarted(c, event);
    case "session_user_message":
    case "steer_injected":
      return userMessage(c, event);
    case "stream_request_start": {
      const target = targetFor(c, event);
      if (c.external && event.messageId) {
        const seen = (target.scope.requestsSeen ??= []);
        if (seen.includes(event.messageId)) return;
        remember(seen, event.messageId, foldStateLimits.replayedIds);
      }
      c.closeSegments(target.turnId, target.scope);
      target.scope.request = {
        ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
        items: [],
      };
      return;
    }
    case "text_delta":
      return textDelta(c, targetFor(c, event), "agentMessage", event.text);
    case "thinking_delta":
      return textDelta(c, targetFor(c, event), "reasoning", event.text);
    case "assistant_message":
      return assistantMessage(c, event);
    case "tool_use_start":
      return toolStart(c, event);
    case "tool_use_args_delta": {
      const target = targetFor(c, event);
      const tool = target.scope.tools[event.toolCallId];
      if (tool && !tool.hidden && !tool.settled && !tool.workId)
        c.ops.push({
          op: "patchItem",
          turnId: target.turnId,
          itemId: tool.itemId,
          updatedOrdinal: c.ordinal,
          clear: tool.type === "commandExecution" ? ["command", "cwd"] : [],
          fields: argumentFields(tool.type, event.args),
        });
      return;
    }
    case "tool_result":
      return toolResult(c, event);
    case "tool_summary": {
      const target = targetFor(c, event);
      const tools = (event.toolCallIds ?? []).map((id) => target.scope.tools[id]);
      if (
        tools.some(
          (tool) => !tool?.settled || tool.hidden || tool.withheld || tool.type === "question",
        )
      )
        return;
      for (const tool of tools)
        c.patch(target.turnId, tool!.itemId, { summary: utf8Prefix(event.summary, 2048) });
      return;
    }
    case "tombstone":
      return tombstone(c, event);
    case "turn_complete":
      return turnComplete(c, event);
    case "turn_diff":
      return turnDiff(c, event);
    case "task_update": {
      const target = targetFor(c, event);
      const itemId = `${target.parent?.agentId ?? target.turnId}:todoList`;
      const tasks = event.tasks.slice(0, sessionItemLimits.todoItems).map((task) => ({
        id: task.id,
        subject: task.subject,
        ...(task.activeForm !== undefined ? { activeForm: task.activeForm } : {}),
        status: task.status,
      }));
      const truncated = event.tasks.length > tasks.length ? { tasksTruncated: true as const } : {};
      if (target.scope.todo) return c.patch(target.turnId, itemId, { tasks, ...truncated });
      target.scope.todo = true;
      return c.add(target.turnId, target.parent, itemId, "completed", {
        type: "todoList",
        tasks,
        ...truncated,
      });
    }
    case "error": {
      const target = targetFor(c, event);
      if (target.turn && !target.parent) target.turn.lastError = boundedText(event.error, 4096);
      return c.add(target.turnId, target.parent, c.derivedId(target, "notice"), "completed", {
        type: "notice",
        level: "error",
        notice: "error",
        text: boundedText(event.error),
      });
    }
    case "memory_recalled": {
      const target = targetFor(c, event);
      return c.add(target.turnId, target.parent, c.derivedId(target, "notice"), "completed", {
        type: "notice",
        level: "info",
        notice: "memoryRecalled",
        text: boundedText(event.name),
      });
    }
    case "context_compact":
    case "context_transfer": {
      const target = targetFor(c, event);
      c.closeSegments(target.turnId, target.scope);
      return c.add(
        target.turnId,
        target.parent,
        c.derivedId(target, "contextCompaction"),
        "completed",
        event.type === "context_compact"
          ? {
              type: "contextCompaction",
              boundary: "compact",
              strategy: event.strategy,
              before: count(event.before),
              after: count(event.after),
            }
          : {
              type: "contextCompaction",
              boundary: "transfer",
              transferSummary: boundedText(event.summary),
              sourceSessionId: event.sourceSessionId,
              sourceEventCount: count(event.sourceEventCount),
            },
      );
    }
    case "goal_set":
    case "goal_updated":
    case "goal_cleared":
    case "goal_progress":
      return goal(c, event);
    default:
      return;
  }
}

const count = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function sessionStarted(c: FoldContext, event: Of<"session_started">): void {
  const turn = c.turnFor(event.runId);
  if (turn.hasStart) return;
  turn.hasStart = true;
  const fields: TurnPatch = {
    ...(count(event.startedAt) !== undefined ? { startedAt: count(event.startedAt) } : {}),
    ...(event.trigger ? { trigger: TRIGGERS[event.trigger] } : {}),
    ...(event.trigger === "background_wake" && event.backgroundWorkIds?.length
      ? { wakeWorkIds: event.backgroundWorkIds.slice(0, statNames) }
      : {}),
  };
  if (Object.keys(fields).length) c.patchTurn(turn.turnId, fields);
}

function userText(event: Of<"session_user_message"> | Of<"steer_injected">): string {
  if (event.text) return event.text;
  const shown = event.transcriptMessage;
  if (!shown) return "";
  if (typeof shown.displayText === "string") return shown.displayText;
  if (typeof shown.content === "string") return shown.content;
  return shown.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function userMessage(
  c: FoldContext,
  event: Of<"session_user_message"> | Of<"steer_injected">,
): void {
  // A sub-agent's own prompts are part of its card, not messages of this Session.
  if ("agentId" in event && (event as { agentId?: string }).agentId) return;
  const typed = event.type === "session_user_message" ? event : undefined;
  if (typed?.injected || (typed?.authority && typed.authority !== "user")) return;
  // Server display echoes precede run admission. Only the admitted event owns
  // a new client id. Journal inputs, steers and Goal answers can be runless.
  if (
    typed &&
    !typed.runId &&
    typed.clientMessageId &&
    !typed.sessionId &&
    !typed.withinRun &&
    !typed.transcriptMessage &&
    !typed.historyAttachments &&
    !typed.asyncAnswer &&
    !typed.itemSource &&
    !typed.outputCursor &&
    !typed.authority
  )
    return;
  const turn = c.turnFor(event.runId);
  const target: FoldTarget = { turnId: turn.turnId, turn, scope: turn.scope };
  const text = userText(event);
  const files = event.historyAttachments?.files ?? [];
  const steer = event.type === "steer_injected";
  const clientMessageId = event.clientMessageId;
  const itemId =
    clientMessageId ??
    c.externalId ??
    (event.type === "steer_injected" ? event.id : undefined) ??
    (!steer && !typed?.withinRun && !turn.userIds.length
      ? turn.turnId
      : c.derivedId(target, "userMessage"));
  if (turn.userIds.includes(itemId)) return;
  remember(turn.userIds, itemId, foldStateLimits.userItemsPerTurn);
  c.closeSegments(turn.turnId, turn.scope);
  const requestId = clientMessageId?.startsWith(ASYNC_ANSWER_PREFIX)
    ? clientMessageId.slice(ASYNC_ANSWER_PREFIX.length)
    : event.asyncAnswer?.requestId;
  const question = requestId === undefined ? undefined : c.state.questions[requestId];
  c.add(turn.turnId, undefined, itemId, "completed", {
    type: "userMessage",
    text: boundedText(text),
    ...(files.length
      ? {
          attachments: files
            .slice(0, sessionItemLimits.attachmentsPerMessage)
            .map(({ attachmentId, name, mime, size, width, height }) => ({
              attachmentId,
              name,
              mime,
              size,
              ...(width && height ? { width, height } : {}),
            })),
        }
      : {}),
    ...(event.historyAttachments?.unavailable ? { attachmentsUnavailable: true as const } : {}),
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(steer ? { steer: true as const } : {}),
    ...(typed?.withinRun ? { withinRun: true as const } : {}),
    ...(question ? { answers: question.itemId } : {}),
    ...(typed?.authority ? { authority: typed.authority } : {}),
  });
  if (question) {
    delete c.state.questions[requestId!];
    c.patch(question.turnId, question.itemId, {
      status: "completed",
      outcome: "answered",
      answeredBy: itemId,
      ...(event.asyncAnswer && event.asyncAnswer.requestId === requestId
        ? { answer: boundedText(event.asyncAnswer.answer) }
        : {}),
      ...(c.at !== undefined ? { completedAt: c.at } : {}),
    });
  }
  if (!steer && !typed?.withinRun && turn.firstUserItemId === undefined) {
    turn.firstUserItemId = itemId;
    if (clientMessageId !== undefined) turn.clientMessageId = clientMessageId;
    c.patchTurn(turn.turnId, { firstUserItemId: itemId });
  }
}

function textDelta(
  c: FoldContext,
  target: FoldTarget,
  type: "agentMessage" | "reasoning",
  delta: string,
): void {
  if (!delta) return;
  const key = type === "agentMessage" ? "text" : "reasoning";
  const { scope, turnId } = target;
  const external = segmentId(c, target, c.externalId, type);
  // A replayed, finished item must not cut whatever is open after it.
  if (external !== undefined && scope[key]?.itemId !== external && c.replayed(turnId, external))
    return;
  // Answer text means the reasoning before it has finished.
  if (type === "agentMessage") c.closeText(turnId, scope, "reasoning");
  if (scope[key] && external !== undefined && scope[key]!.itemId !== external)
    c.closeText(turnId, scope, key);
  let open = scope[key];
  if (!open) {
    const itemId = external ?? c.derivedId(target, type);
    // Output for a turn that already ended is shown there, already finished.
    const late = target.parent ? target.parent.agent.done : target.turn?.closed === true;
    open = scope[key] = { itemId, length: 0, channel: c.channel, ...(late ? { done: true } : {}) };
    c.add(turnId, target.parent, itemId, late ? "completed" : "inProgress", {
      type,
      text: { text: "" },
    });
    scope.request?.items.push({ itemId, type });
  } else if (open.channel !== c.channel) {
    // A takeover replays from offset zero. Preserve any already published
    // suffix until the new stream catches up, even across arbitrary chunks.
    open.channel = c.channel;
    if (external !== undefined) open.length = 0;
  }
  c.ops.push({
    op: "appendItem",
    turnId,
    itemId: open.itemId,
    updatedOrdinal: c.ordinal,
    field: "text",
    offset: open.length,
    delta,
  });
  if (type === "agentMessage") trackReply(scope, open.itemId, delta, open.length);
  open.length += delta.length;
}

function assistantMessage(c: FoldContext, event: Of<"assistant_message">): void {
  const target = targetFor(c, event);
  const stable = c.externalId ?? (c.external ? event.messageId : undefined);
  const content = event.message.content;
  if (typeof content === "string")
    return settleMessage(c, target, event, stable, content || undefined);
  const blocks = content.flatMap((b, index) =>
    b.type === "text" && b.text ? [{ index, text: b.text }] : [],
  );
  if (stable && content.length > 1 && event.itemSource?.blockIndex === undefined) {
    for (const block of blocks)
      settleMessage(c, target, event, `${stable}:block:${block.index}`, block.text);
    return;
  }
  // An aggregate containing tool blocks cannot be flattened into one string.
  // Only the trailing text belongs to the segment after the last tool.
  const boundary = content.map((b) => b.type).lastIndexOf("tool_use");
  if (boundary >= 0) {
    const trailing = blocks.filter((b) => b.index > boundary);
    if (!trailing.length) return c.closeSegments(target.turnId, target.scope);
    return settleMessage(c, target, event, stable, trailing.map((b) => b.text).join(""));
  }
  settleMessage(c, target, event, stable, blocks.map((b) => b.text).join("") || undefined);
}

function settleMessage(
  c: FoldContext,
  target: FoldTarget,
  event: Of<"assistant_message">,
  stable: string | undefined,
  final: string | undefined,
): void {
  const { scope, turnId } = target;
  const id = segmentId(c, target, stable, "agentMessage");
  if (id !== undefined && c.replayed(turnId, id)) return;
  const request = scope.request;
  const own =
    request && (event.messageId === undefined || request.messageId === event.messageId)
      ? request.items.filter((item) => item.type === "agentMessage")
      : [];
  // A full provider message can span tools. It cannot replace any single
  // streamed segment in that case, or reopen a pre-tool segment as final.
  if (id === undefined && (own.length > 1 || (own.length && !scope.replyId))) {
    c.closeText(turnId, scope, "text");
    return;
  }
  c.closeText(turnId, scope, "reasoning");
  const streamed =
    scope.text && (id === undefined || scope.text.itemId === id) ? scope.text : undefined;
  if (streamed) {
    c.closeText(turnId, scope, "text");
    if (final !== undefined) {
      trackReply(scope, streamed.itemId, final);
      c.patch(turnId, streamed.itemId, { text: boundedText(final) });
    }
    return;
  }
  c.closeText(turnId, scope, "text");
  if (final === undefined) return;
  if (own.length === 1 && id === undefined && scope.replyId === own[0]!.itemId) {
    trackReply(scope, scope.replyId, final);
    return c.patch(turnId, scope.replyId, { text: boundedText(final) });
  }
  const itemId = id ?? c.derivedId(target, "agentMessage");
  c.add(turnId, target.parent, itemId, "completed", {
    type: "agentMessage",
    text: boundedText(final),
  });
  trackReply(scope, itemId, final);
  request?.items.push({ itemId, type: "agentMessage" });
  if (id !== undefined) c.seen(turnId, id);
}

function argumentFields(type: SessionItemType, args: Record<string, unknown>): ItemPatch {
  return {
    args: boundedArguments(args),
    // A declared command tool names its command in a fixed argument.
    ...(type === "commandExecution" && typeof args.command === "string"
      ? { command: boundedText(args.command) }
      : {}),
    ...(type === "commandExecution" && typeof args.cwd === "string"
      ? { cwd: args.cwd.slice(0, 4096) }
      : {}),
  };
}

function toolStart(c: FoldContext, event: Of<"tool_use_start">): void {
  const target = targetFor(c, event);
  const { scope, turnId } = target;
  const { toolCall } = event;
  const itemId = c.childId(target, toolCall.id);
  // A replayed call must not cut the text that is still open after it.
  if (c.replayed(turnId, itemId)) return;
  const known = scope.tools[toolCall.id];
  if (known?.provisional && known.workId) {
    const work = c.state.works[known.workId];
    if (!work || work.done) return;
    c.remove(turnId, target.parent, [known]);
    delete scope.tools[toolCall.id];
    work.itemId = itemId;
  } else if (known) return;
  if (toolCall.uiVisibility === "hidden") {
    scope.tools[toolCall.id] = { itemId, type: "toolCall", hidden: true, suppressed: true };
    return;
  }
  c.closeSegments(turnId, scope);
  const presentation =
    known?.type ??
    toolCall.presentation ??
    fallbackPresentation(toolCall.toolName, toolCall.serverName);
  if (presentation === "subAgent" || presentation === "todoList") {
    scope.tools[toolCall.id] = { itemId, type: presentation, hidden: true };
    return;
  }
  scope.tools[toolCall.id] = {
    itemId,
    type: presentation,
    ...(known?.workId ? { workId: known.workId } : {}),
  };
  scope.request?.items.push({ itemId, type: presentation });
  const tool = { toolCallId: toolCall.id, toolName: toolCall.toolName.slice(0, 256) };
  if (presentation === "question")
    return c.add(turnId, target.parent, itemId, "inProgress", {
      type: "question",
      ...tool,
      args: boundedArguments(toolCall.args),
    });
  c.add(turnId, target.parent, itemId, "inProgress", {
    type: presentation,
    ...tool,
    ...argumentFields(presentation, toolCall.args),
    ...(known?.workId ? { workId: known.workId, background: true } : {}),
    ...(presentation === "fileChange" ? { scope: "tool" as const } : {}),
    ...(presentation === "mcpToolCall" && toolCall.serverName !== undefined
      ? { server: toolCall.serverName.slice(0, 256) }
      : {}),
  } as Parameters<FoldContext["add"]>[4]);
}

/** Never reads the body of a withheld or sensitive result, whatever the event still holds. */
function resultFields(
  result: ToolResult,
): Pick<SessionItemOf<"toolCall">, "result" | "error" | "isError" | "withheld" | "sandbox"> {
  const withheld = result.withheld === true || result.sensitive === true;
  const shown =
    result.displayResult ?? result.transcriptResult ?? (withheld ? undefined : result.result);
  const error = withheld ? undefined : result.error;
  return {
    ...(shown !== undefined ? { result: boundedText(shown) } : {}),
    ...(error !== undefined ? { error: boundedText(error) } : {}),
    ...(result.isError || error !== undefined ? { isError: true } : {}),
    ...(withheld ? { withheld: true as const } : {}),
    ...(result.sandbox ? { sandbox: result.sandbox } : {}),
  };
}

function toolResult(c: FoldContext, event: Of<"tool_result">): void {
  const target = targetFor(c, event);
  const { scope, turnId } = target;
  const { result } = event;
  const itemId = c.childId(target, result.id);
  if (c.replayed(turnId, itemId)) return;
  let tool: OpenTool | undefined = scope.tools[result.id];
  if (tool?.settled || tool?.workId || tool?.suppressed) return;
  if (result.uiVisibility === "hidden") {
    if (tool && !tool.hidden) c.remove(turnId, target.parent, [tool]);
    scope.tools[result.id] = {
      itemId,
      type: "toolCall",
      hidden: true,
      suppressed: true,
      settled: true,
    };
    return;
  }
  if (tool) tool.settled = true;
  const fields = resultFields(result);
  const failed = fields.isError === true;
  const ended = c.at !== undefined ? { completedAt: c.at } : {};
  if (tool?.hidden || (!tool && isHidden(result))) {
    // A spawn that failed before any agent or work existed still has to show.
    if ((tool?.type ?? result.presentation) === "subAgent" && failed && !tool?.bound) {
      scope.tools[result.id] = { itemId, type: "toolCall", settled: true };
      c.add(turnId, target.parent, itemId, "failed", {
        type: "toolCall",
        toolCallId: result.id,
        toolName: result.toolName.slice(0, 256),
        ...fields,
      });
    }
    return;
  }
  if (!tool) {
    // A result whose start was never seen: one finished item.
    const type = result.presentation ?? fallbackPresentation(result.toolName);
    tool = scope.tools[result.id] = { itemId, type, settled: true };
    c.add(turnId, target.parent, itemId, "inProgress", {
      type,
      toolCallId: result.id,
      toolName: result.toolName.slice(0, 256),
      ...(type === "fileChange" ? { scope: "tool" as const } : {}),
    } as Parameters<FoldContext["add"]>[4]);
  }
  if (result.withheld) tool.withheld = true;
  if (c.external) c.seen(turnId, itemId);
  if (tool.type === "question") {
    const outcome = result.question;
    if (outcome?.status === "asked") {
      c.state.questions[outcome.requestId] = { turnId, itemId };
      return c.patch(turnId, itemId, {
        status: "waiting",
        requestId: outcome.requestId,
        asynchronous: true,
      });
    }
    return c.patch(turnId, itemId, {
      status: failed && !outcome ? "failed" : "completed",
      ...(outcome ? { outcome: QUESTION_OUTCOMES[outcome.status] } : {}),
      ...(outcome?.status === "answered" ? { answer: boundedText(outcome.answer) } : {}),
      ...ended,
    });
  }
  c.patch(turnId, itemId, {
    ...fields,
    status: tool.declined ? "declined" : failed ? "failed" : "completed",
    ...ended,
  });
}

const isHidden = (result: ToolResult) =>
  result.presentation === "subAgent" || result.presentation === "todoList";

function tombstone(c: FoldContext, event: Of<"tombstone">): void {
  const target = targetFor(c, event);
  const { scope, turnId } = target;
  if (scope.request?.messageId === event.messageId) {
    const revoked = scope.request.items.filter(
      (item) => item.type === "agentMessage" || item.type === "reasoning",
    );
    scope.request.items = scope.request.items.filter((item) => !revoked.includes(item));
    for (const key of ["text", "reasoning"] as const)
      if (revoked.some((item) => item.itemId === scope[key]?.itemId)) delete scope[key];
    if (revoked.some((item) => item.itemId === scope.lastReply?.itemId)) delete scope.lastReply;
    if (revoked.some((item) => item.itemId === scope.replyId)) delete scope.replyId;
    return c.remove(turnId, target.parent, revoked);
  }
  const tool = scope.tools[event.messageId];
  if (!tool || tool.settled || tool.workId) return;
  delete scope.tools[event.messageId];
  if (scope.request)
    scope.request.items = scope.request.items.filter((item) => item.itemId !== tool.itemId);
  if (!tool.hidden) c.remove(turnId, target.parent, [tool]);
}

function usage(value: TurnUsage | undefined): TurnUsage | undefined {
  if (!value) return undefined;
  const kept = Object.fromEntries(
    (
      [
        "promptTokens",
        "completionTokens",
        "cacheReadTokens",
        "cacheCreationTokens",
        "totalTokens",
      ] as const
    ).flatMap((key) => (count(value[key]) !== undefined ? [[key, value[key]]] : [])),
  );
  return Object.keys(kept).length ? kept : undefined;
}

function turnComplete(c: FoldContext, event: Of<"turn_complete">): void {
  const target = targetFor(c, event);
  // A sub-agent's own run ending closes its text; `agent_end` settles the agent.
  if (target.parent)
    return closeScope(c, target.turnId, target.scope, count(event.completedAt) ?? c.at);
  const turn = target.turn;
  if (!turn || turn.closed) return;
  const { turnId } = turn;
  const status = INTERRUPTED.has(event.reason)
    ? "interrupted"
    : FAILED.has(event.reason)
      ? "failed"
      : "completed";
  const ended = count(event.completedAt) ?? c.at;
  const endedAt = ended !== undefined ? { completedAt: ended } : {};
  const replyId = terminalSegment(turn.scope, event.text);
  closeScope(c, turnId, turn.scope, ended);
  // Foreground sub-agents end with their turn; backgrounded ones keep running.
  for (const agent of Object.values(c.state.agents)) {
    if (agent.turnId !== turnId || agent.done || agent.background) continue;
    if (agent.suppressed) {
      agent.done = true;
      continue;
    }
    if (agent.parentAgentId && c.state.agents[agent.parentAgentId]?.background) continue;
    settleAgent(c, agent, {
      status: status === "completed" ? "completed" : "failed",
      ...endedAt,
    });
  }
  let finalAgentItemId: string | undefined;
  if (event.text) {
    finalAgentItemId = replyId;
    if (finalAgentItemId !== undefined)
      c.patch(turnId, finalAgentItemId, { text: boundedText(event.text), final: true });
    else {
      finalAgentItemId = c.derivedId(target, "agentMessage");
      c.add(turnId, undefined, finalAgentItemId, "completed", {
        type: "agentMessage",
        text: boundedText(event.text),
        final: true,
      });
    }
  }
  turn.closed = true;
  const fields: TurnPatch = {
    status,
    reason: event.reason,
    endOrdinal: c.ordinal,
    ...(event.completionKind ? { completionKind: event.completionKind } : {}),
    ...(status === "failed" && turn.lastError !== undefined ? { error: turn.lastError } : {}),
    ...(count(event.startedAt) !== undefined ? { startedAt: count(event.startedAt) } : {}),
    ...endedAt,
    ...(count(event.durationMs) !== undefined ? { durationMs: count(event.durationMs) } : {}),
    ...(finalAgentItemId !== undefined ? { finalAgentItemId } : {}),
    ...(usage(event.usage) ? { usage: usage(event.usage) } : {}),
    stats: snapshotStats(turn.stats),
  };
  delete turn.lastError;
  c.ops.push({ op: "endTurn", turnId, updatedOrdinal: c.ordinal, fields });
}

function turnDiff(c: FoldContext, event: Of<"turn_diff">): void {
  const { state } = c;
  // The snapshot names the turn that owns the changes; trust it when it is known.
  const owner: FoldTurn | undefined = event.agentId ? undefined : state.turns[event.turnId];
  const target: FoldTarget = owner
    ? { turnId: owner.turnId, turn: owner, scope: owner.scope }
    : targetFor(c, event);
  let budget: number = sessionItemLimits.itemDiffBudget;
  const files = event.files.slice(0, sessionItemLimits.filesPerChange).map((file) => {
    const diff = boundedText(file.diff);
    const bytes = utf8Length(diff.text);
    const fits = bytes <= budget;
    if (fits) budget -= bytes;
    return {
      path: file.path.slice(0, 4096),
      status: file.status,
      ...(fits ? { diff } : { diffDeferred: true as const }),
      added: count(file.added) ?? 0,
      removed: count(file.removed) ?? 0,
    };
  });
  const itemId = `${target.parent?.agentId ?? target.turnId}:fileChange:turn`;
  c.add(
    target.turnId,
    target.parent,
    itemId,
    "completed",
    {
      type: "fileChange",
      scope: "turn",
      files,
      ...(event.files.length > files.length ? { filesTruncated: true as const } : {}),
      cwd: event.cwd.slice(0, 4096),
      complete: event.complete,
      ...(event.omissions.length ? { omitted: event.omissions.length } : {}),
    },
    // The turn's summary is not one of its operations.
    false,
  );
  if (target.parent || !target.turn) return;
  const unique = new Map(event.files.map((file) => [file.path, file]));
  const changed = Array.from(unique.values());
  target.turn.diffFiles = {
    cwd: event.cwd,
    paths: changed.map((file) => file.path.slice(0, 4096)),
    added: changed.reduce((sum, file) => sum + (count(file.added) ?? 0), 0),
    removed: changed.reduce((sum, file) => sum + (count(file.removed) ?? 0), 0),
  };
  updateChanges(c, target.turn);
}

function goal(
  c: FoldContext,
  event: Of<"goal_set"> | Of<"goal_updated"> | Of<"goal_cleared"> | Of<"goal_progress">,
): void {
  const target = targetFor(c, event);
  const common = {
    type: "goal" as const,
    ...(event.goalId !== undefined ? { goalId: event.goalId } : {}),
    ...(count(event.revision) !== undefined ? { revision: count(event.revision) } : {}),
  };
  const body =
    event.type === "goal_progress"
      ? {
          ...common,
          event: "progress" as const,
          progress: event.status,
          round: count(event.round) ?? 0,
          ...(event.gaps !== undefined ? { gaps: boundedText(event.gaps) } : {}),
          ...(count(event.turnsRemaining) !== undefined
            ? { turnsRemaining: event.turnsRemaining }
            : {}),
          ...(count(event.stopBlocksRemaining) !== undefined
            ? { stopBlocksRemaining: event.stopBlocksRemaining }
            : {}),
          ...(event.nearest ? { nearest: event.nearest } : {}),
          ...(event.waitingForUser !== undefined
            ? { waitingForUser: boundedText(event.waitingForUser) }
            : {}),
          ...(event.waitingForUserDetail
            ? { waitingForUserDetail: event.waitingForUserDetail }
            : {}),
          ...(event.openQuestion !== undefined
            ? { openQuestion: boundedText(event.openQuestion) }
            : {}),
          ...(event.openQuestionDetail ? { openQuestionDetail: event.openQuestionDetail } : {}),
          ...(event.pauseReason ? { pauseReason: event.pauseReason } : {}),
          ...(event.waiting
            ? {
                waitingOnBackground: {
                  sinceMs: count(event.waiting.sinceMs) ?? 0,
                  ...(event.waiting.tasks
                    ? { tasks: event.waiting.tasks.slice(0, statNames) }
                    : {}),
                },
              }
            : {}),
          ...(event.progress ? { accounting: event.progress } : {}),
        }
      : event.type === "goal_cleared"
        ? { ...common, event: "cleared" as const }
        : {
            ...common,
            event: event.type === "goal_set" ? ("set" as const) : ("updated" as const),
            objective: boundedText(event.objective),
            ...(event.type === "goal_set" ? { replaced: event.replaced } : {}),
            ...(event.paused !== undefined ? { paused: event.paused } : {}),
          };
  c.add(target.turnId, target.parent, c.derivedId(target, "goal"), "completed", body);
}
