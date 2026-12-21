/**
 * What a view must show, derived from the raw events without running the
 * fold. The four paths are compared with each other elsewhere; these checks
 * keep them from agreeing on a wrong answer.
 */
import { expect } from "bun:test";
import type { SessionItem } from "../../../packages/core/src/protocol/session-v3-items.js";
import { allItems, type ReplayCase, type ReplayFrame, type ReplayView } from "./replay-cases.js";

type Loose = Record<string, any>;
const OPENERS = new Set(["session_started", "session_user_message", "stream_request_start"]);
const INTERRUPTED = new Set(["aborted_streaming", "aborted_tools"]);
const FAILED = new Set([
  "model_error",
  "prompt_too_long",
  "image_error",
  "replay_incomplete",
  "unverified_write",
  "batch_incomplete",
]);
const REMOVERS = new Set(["tombstone", "tool_use_start", "tool_result"]);

/** Plan §13.2: an opener starts its run's turn; anything else joins the latest turn. */
function turnsOf(sample: ReplayCase) {
  const started = new Map<string, number>();
  const owner = new Map<ReplayFrame, string>();
  let latest: string | undefined;
  for (const frame of sample.frames) {
    const event = frame.event as Loose;
    const runId: string | undefined = event.runId;
    let turnId = runId !== undefined && started.has(runId) ? runId : undefined;
    if (turnId === undefined && runId !== undefined && (OPENERS.has(event.type) || !latest))
      turnId = runId;
    turnId ??= latest ?? `pre:${sample.sessionId}`;
    if (!started.has(turnId)) {
      started.set(turnId, frame.ordinal);
      latest = turnId;
    }
    owner.set(frame, turnId);
  }
  return { started, owner };
}

const position = (item: SessionItem) => [item.ordinal, item.ordinalInFrame];
function expectAscending(items: SessionItem[]): void {
  for (let n = 1; n < items.length; n++) {
    const [a, b] = [position(items[n - 1]!), position(items[n]!)];
    expect(a[0]! < b[0]! || (a[0] === b[0] && a[1]! < b[1]!)).toBe(true);
  }
}

export function expectSemantics(sample: ReplayCase, view: ReplayView): void {
  const { started, owner } = turnsOf(sample);
  const ordinals = new Set(sample.frames.map((frame) => frame.ordinal));
  const last = sample.frames.at(-1)!.ordinal;
  const eventAt = new Map(sample.frames.map((frame) => [frame.ordinal, frame.event]));

  // Turns: the runs that opened, in the order they opened.
  expect(view.turns.map((turn) => [turn.turnId, turn.ordinal])).toEqual([...started]);

  for (const turn of view.turns) {
    const every = [...turn.items, ...Object.values(turn.children).flat()];
    const ids = new Set(every.map((item) => item.itemId));
    expect(ids.size).toBe(every.length);
    expectAscending(turn.items);
    for (const item of turn.items) expect(item.parentItemId).toBeUndefined();
    for (const [parent, children] of Object.entries(turn.children)) {
      expect(ids.has(parent)).toBe(true);
      expectAscending(children);
      for (const child of children) expect(child.parentItemId).toBe(parent);
      const agent = every.find((item) => item.itemId === parent)!;
      if (agent.type === "subAgent") expect(agent.childCount).toBe(children.length);
    }
    for (const item of every) {
      expect(item.turnId).toBe(turn.turnId);
      expect(ordinals.has(item.ordinal)).toBe(true);
      expect(item.ordinal).toBeGreaterThanOrEqual(turn.ordinal);
      expect(item.updatedOrdinal).toBeGreaterThanOrEqual(item.ordinal);
      expect(item.updatedOrdinal).toBeLessThanOrEqual(last);
      if (item.type === "subAgent" && !(item.itemId in turn.children))
        expect(item.childCount).toBe(0);
    }
    // Stats count the turn's own items; the turn-wide file summary is not an operation.
    const counted: Record<string, number> = {};
    for (const item of turn.items)
      if (!(item.type === "fileChange" && item.scope !== "tool"))
        counted[item.type] = (counted[item.type] ?? 0) + 1;
    expect(turn.stats.byType).toEqual(counted);
    expect(turn.stats.subAgents).toBe(counted.subAgent ?? 0);
  }

  for (const entry of view.removed) {
    const cause = eventAt.get(entry.removedOrdinal)!;
    if (cause.type === "background_work_started") {
      expect(cause.workKind).toBe("cc");
      expect(entry.itemId).toBe(cause.toolCallId);
      expect(allItems(view)).toContainEqual(
        expect.objectContaining({
          turnId: entry.turnId,
          type: "subAgent",
          workId: cause.workId,
          toolCallId: cause.toolCallId,
        }),
      );
    } else expect(REMOVERS.has(cause.type)).toBe(true);
    const turn = view.turns.find((candidate) => candidate.turnId === entry.turnId);
    expect(
      turn && allItems({ turns: [turn], removed: [] }).map((item) => item.itemId),
    ).not.toContain(entry.itemId);
  }

  // Terminal state: the first top-level `turn_complete` of each turn decides it.
  const ended = new Map<string, ReplayFrame>();
  for (const frame of sample.frames) {
    const event = frame.event as Loose;
    const turnId = owner.get(frame)!;
    if (event.type === "turn_complete" && !event.agentId && !ended.has(turnId))
      ended.set(turnId, frame);
  }
  for (const turn of view.turns) {
    const frame = ended.get(turn.turnId);
    if (!frame) {
      expect([turn.status, turn.endOrdinal]).toEqual(["inProgress", undefined]);
      continue;
    }
    const event = frame.event as Loose;
    const status = INTERRUPTED.has(event.reason)
      ? "interrupted"
      : FAILED.has(event.reason)
        ? "failed"
        : "completed";
    expect([turn.status, turn.endOrdinal, turn.reason]).toEqual([
      status,
      frame.ordinal,
      event.reason,
    ]);
    if (!event.text) {
      expect(turn.finalAgentItemId).toBeUndefined();
      continue;
    }
    const reply = turn.items.find((item) => item.itemId === turn.finalAgentItemId);
    expect(reply).toMatchObject({ type: "agentMessage", final: true, text: { text: event.text } });
    expect(turn.summary.map((item) => item.itemId)).toContain(turn.finalAgentItemId!);
  }

  // Each user message is one item under its client id, at the frame that first carried it.
  const users = new Set<string>();
  for (const frame of sample.frames) {
    const event = frame.event as Loose;
    const user = event.type === "session_user_message" || event.type === "steer_injected";
    const id: string | undefined = event.clientMessageId;
    if (!user || id === undefined || event.agentId || users.has(id)) continue;
    users.add(id);
    const turn = view.turns.find((candidate) => candidate.turnId === owner.get(frame))!;
    expect(turn.items.find((item) => item.itemId === id)).toMatchObject({
      type: "userMessage",
      ordinal: frame.ordinal,
      clientMessageId: id,
      text: { text: event.text },
      status: "completed",
    });
  }

  // Each visible tool call is one item under its call id, unless it was revoked.
  const items = new Map(allItems(view).map((item) => [item.itemId, item]));
  const revoked = new Set(view.removed.map((entry) => entry.itemId));
  const results = new Map<string, Loose>();
  const calls = new Map<string, Loose>();
  const key = (event: Loose, id: string) => (event.agentId ? `${event.agentId}:${id}` : id);
  for (const { event } of sample.frames as { event: Loose }[]) {
    if (event.type === "tool_use_start" && !calls.has(key(event, event.toolCall.id)))
      calls.set(key(event, event.toolCall.id), event.toolCall);
    if (event.type === "tool_result" && !results.has(key(event, event.result.id)))
      results.set(key(event, event.result.id), event.result);
  }
  for (const [id, call] of calls) {
    const shown = call.presentation ?? "toolCall";
    if (call.uiVisibility === "hidden" || shown === "subAgent" || shown === "todoList") continue;
    const item = items.get(id) as Loose | undefined;
    if (!item) {
      expect(revoked.has(id) || results.get(id)?.uiVisibility === "hidden").toBe(true);
      continue;
    }
    expect(item).toMatchObject({ type: shown, toolCallId: call.id });
    const result = results.get(id);
    if (!result || item.workId !== undefined) continue;
    if (result.question?.status === "asked") {
      const requestId = result.question.requestId;
      const closure = sample.frames.find(
        ({ event }) =>
          (event.type === "question_closed" && event.requestId === requestId) ||
          ((event.type === "session_user_message" || event.type === "steer_injected") &&
            event.clientMessageId === `ask-user-${requestId}`),
      );
      expect(item.requestId).toBe(requestId);
      expect(item.status).toBe(closure ? "completed" : "waiting");
      if (closure) expect(item.updatedOrdinal).toBe(closure.ordinal);
    } else
      expect(item.status).toBe(
        result.isError || result.error !== undefined ? "failed" : "completed",
      );
  }
}
