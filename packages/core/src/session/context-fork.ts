import { selectForkRanges } from "./session-fork.js";
import { randomUUID } from "node:crypto";
import type { SessionState, StreamEvent, TranscriptEvent } from "../types.js";
import { SessionError } from "../exceptions.js";
import { isContextMessageEvent, isDisplayOnlyMessageEvent } from "./context-messages.js";
import { unadmittedRunInputIds } from "./run-input-admission.js";
import { foldEvent, parseFoldState, type FoldEvent, type FoldOp } from "./item-fold/index.js";
import {
  SessionOutputJournal,
  readPublishedOutputStream,
  restoreOutputHistoryArchive,
} from "./output-journal.js";
import { outputUserMessage } from "./output-user-message.js";
import { bindSessionCreation } from "./creation.js";
import type { SessionManager } from "./session-manager.js";

export type TurnSelection = { turnIds: string[]; incarnation: string; watermark: number };
export type SelectionForkOptions = {
  targetSessionId?: string;
  includeToolHistory?: boolean;
} & TurnSelection;

export function verifySummarySource(root: string, sessionId: string, incarnation: string) {
  const read = readPublishedOutputStream(root, sessionId, { maxBytes: 1 }, () => {});
  if (read.status !== "ok" || read.incarnation !== incarnation)
    throw new SessionError("Summary source has changed");
}
export type SummaryForkOptions = {
  targetSessionId?: string;
  fromEventId: string;
  toEventId: string;
  summary: string;
  sourceEventCount: number;
  estimatedTokens: number;
  incarnation?: string;
};
function invalid(): never {
  throw new SessionError("Invalid selection: cannot verify selected turns");
}
export function validTurnSelection(
  p: Record<string, unknown>,
): p is Record<string, unknown> & TurnSelection {
  return (
    Array.isArray(p.turnIds) &&
    p.turnIds.length > 0 &&
    p.turnIds.length <= 1024 &&
    p.turnIds.every((id) => typeof id === "string" && id.trim() && id.length <= 512) &&
    new Set(p.turnIds).size === p.turnIds.length &&
    typeof p.incarnation === "string" &&
    !!p.incarnation &&
    p.incarnation.length <= 256 &&
    Number.isSafeInteger(p.watermark) &&
    Number(p.watermark) > 0
  );
}
function taskStart(event: TranscriptEvent) {
  const data = event.data;
  return (
    event.type === "message" &&
    data.role === "user" &&
    !data.injected &&
    !data.steerId &&
    data.source !== "goal-control" &&
    (!data.authority || data.authority === "user") &&
    !isContextMessageEvent(event) &&
    !isDisplayOnlyMessageEvent(event)
  );
}
type ToolFrame = Extract<StreamEvent, { type: "tool_use_start" | "tool_result" }>;
type Tools = Map<string, ToolFrame[]>;

// Use exactly the same verified stream, archived operations and fold as the index.
// Only admitted first inputs and closed turns can establish a selection boundary.
export function resolveTurnSelection(
  root: string,
  sessionId: string,
  events: readonly TranscriptEvent[],
  selection: SelectionForkOptions,
  provider: string,
) {
  if (!validTurnSelection(selection)) invalid();
  const includeTools = selection.includeToolHistory !== false;
  const wanted = new Set(selection.turnIds);
  const inputs = new Map<string, string | undefined>();
  const closed = new Set<string>();
  const tools: Tools = new Map();
  function observe(ops: readonly FoldOp[]) {
    for (const op of ops) {
      if (op.op === "endTurn") closed.add(op.turnId);
      if (op.op !== "upsertItem") continue;
      const item = op.item;
      if (
        item.type === "userMessage" &&
        !item.parentItemId &&
        !item.withinRun &&
        !item.steer &&
        !inputs.has(item.turnId)
      )
        inputs.set(item.turnId, item.clientMessageId);
    }
  }
  const archive = restoreOutputHistoryArchive(root, sessionId, (b) => observe(b.ops));
  if (archive.status !== "ok") invalid();
  const state = parseFoldState(archive.foldState, sessionId);
  const read = readPublishedOutputStream(
    root,
    sessionId,
    { after: { incarnation: selection.incarnation, position: archive.floor } },
    (entry) => {
      const event = entry.event;
      if (event.type === "session_user_message" && event.sessionId && event.sessionId !== sessionId)
        invalid();
      observe(foldEvent(state, { event: event as FoldEvent, ordinal: entry.through.sequence }));
      if (
        includeTools &&
        (event.type === "tool_use_start" || event.type === "tool_result") &&
        !event.agentId
      ) {
        const runId = event.runId ?? entry.runId;
        if (runId && wanted.has(runId)) {
          const frames = tools.get(runId) ?? [];
          frames.push(event);
          tools.set(runId, frames);
        }
      }
    },
  );
  if (
    read.status !== "ok" ||
    !read.complete ||
    read.incarnation !== selection.incarnation ||
    read.next.sequence !== selection.watermark
  )
    invalid();
  const pending = unadmittedRunInputIds(events);
  const tasks: number[] = [];
  const byClient = new Map<string, number | null>();
  for (const [index, event] of events.entries()) {
    if (!taskStart(event) || pending.has(event.id)) continue;
    const id = event.data.clientMessageId;
    if (typeof id === "string") byClient.set(id, byClient.has(id) ? null : tasks.length);
    tasks.push(index);
  }
  const ranges: { fromEventId: string; toEventId: string }[] = [];
  const selectedTools: Tools = new Map();
  let previous = -1,
    priorTask = -1,
    position = 0;
  const ordered = [...inputs.keys()];
  const counts = new Map<string, number>();
  for (const id of inputs.values()) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const turnId of selection.turnIds) {
    const client = inputs.get(turnId);
    if (!client || counts.get(client) !== 1 || !closed.has(turnId)) invalid();
    const task = byClient.get(client);
    const index = ordered.indexOf(turnId, position);
    if (task == null || task <= priorTask || index < 0) invalid();
    const start = tasks[task]!;
    let end = (tasks[task + 1] ?? events.length) - 1;
    while (end > start && (pending.has(events[end]!.id) || events[end]!.type === "session_meta"))
      end--;
    const toEventId = events[end]!.id;
    const adjacent = previous >= 0 && task === priorTask + 1;
    if (previous >= 0 && (index === previous + 1) !== adjacent) {
      // A failed write (a full disk) leaves an input whose turn was never
      // published. It is left out like any unselected turn; every other
      // disagreement means the two records do not describe the same turns.
      const lost = tasks.slice(priorTask + 1, task).map((at) => events[at]!.data.clientMessageId);
      if (index !== previous + 1 || lost.some((id) => typeof id !== "string" || counts.has(id)))
        invalid();
    }
    if (adjacent) ranges[ranges.length - 1]!.toEventId = toEventId;
    else ranges.push({ fromEventId: events[start]!.id, toEventId });
    if (tools.has(turnId)) selectedTools.set(client, tools.get(turnId)!);
    previous = index;
    position = index + 1;
    priorTask = task;
  }
  return {
    ranges,
    tools: selectedTools,
    selected: selectForkRanges(events, ranges, provider, includeTools),
  };
}

// A copied transcript is the model's input. Publish its own independent display
// history as well. Raw tool fields can contain hidden data: use only the original
// journal's redacted display frames for calls actually copied into this fork.
export function publishContextFork(
  manager: SessionManager,
  source: SessionState,
  state: SessionState,
  events: readonly TranscriptEvent[],
  tools: Tools = new Map(),
) {
  const root = manager.getStorageDir();
  const sessionId = state.sessionId;
  state.origin = "desktop";
  bindSessionCreation(root, state, {
    project: source.project,
    capture: true,
    proof: { origin: "desktop", runtime: "native", id: randomUUID() },
  });
  if (!manager.saveState(state))
    throw new SessionError("Context fork creation proof was not saved");
  const output = new SessionOutputJournal(root, sessionId, { kind: "host", id: randomUUID() });
  let runId: string | undefined;
  let frames: ToolFrame[] = [];
  let timestamp = 0;
  let text = "";
  function finish() {
    if (runId)
      output.append({ type: "turn_complete", runId, timestamp, reason: "completed", text });
    text = "";
  }
  for (const event of events) {
    const data = event.data;
    if (event.type === "session_meta") continue;
    if (taskStart(event) || event.type === "context_transfer") {
      finish();
      runId = randomUUID();
      frames = tools.get(String(data.clientMessageId)) ?? [];
    }
    if (!runId) continue;
    timestamp = event.timestamp;
    if (event.type === "context_transfer") {
      const range = data.sourceRange as {
        sessionId: string;
        fromEventId: string;
        toEventId: string;
      };
      output.append({
        type: "context_transfer",
        runId,
        timestamp,
        summary: String(data.summary),
        sourceSessionId: range.sessionId,
        fromEventId: range.fromEventId,
        toEventId: range.toEventId,
        sourceEventCount: Number(data.sourceEventCount),
        estimatedTokens: Number(data.estimatedTokens),
      });
    } else if (event.type === "message" && data.role === "user" && !data.injected) {
      const input = outputUserMessage(data, sessionId, state.cwd);
      if (data.steerId)
        output.append({
          type: "steer_injected",
          runId,
          timestamp,
          id: String(data.steerId),
          text: input.text,
          clientMessageId: input.clientMessageId,
        });
      else output.append({ ...input, runId, timestamp });
    } else if (event.type === "message" && data.role === "assistant") {
      text =
        typeof data.content === "string"
          ? data.content
          : Array.isArray(data.content)
            ? data.content
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("")
            : "";
      if (text)
        output.append({
          type: "assistant_message",
          message: { role: "assistant", content: text },
          runId,
          timestamp,
        });
    } else if (event.type === "tool_use" || event.type === "tool_result") {
      const frame = frames.find((f) =>
        f.type === "tool_use_start"
          ? event.type === "tool_use" && f.toolCall.id === data.toolCallId
          : event.type === "tool_result" && f.result.id === data.toolCallId,
      );
      if (frame) output.append({ ...frame, runId });
    }
  }
  finish();
}
