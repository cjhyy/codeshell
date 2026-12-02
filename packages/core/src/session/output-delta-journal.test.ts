import { expect, test } from "bun:test";
import type { StreamEvent } from "../types.js";
import { OutputDeltaJournal } from "./output-delta-journal.js";

function harness(flushMs = 60_000) {
  const committed: StreamEvent[][] = [];
  const live: StreamEvent[] = [];
  let next = 0;
  const journal = new OutputDeltaJournal({
    commit: (events) => {
      committed.push(events);
      return events.map(() => `c${++next}`);
    },
    publish: (event) => live.push(event),
    flushMs,
  });
  return { journal, committed, live };
}

test("contiguous deltas of one slot merge; a slot change starts a new record", () => {
  const { journal, committed, live } = harness();
  journal.push({ type: "text_delta", text: "a", tokens: 1, timestamp: 10 });
  journal.push({ type: "text_delta", text: "b", tokens: 2, timestamp: 20 });
  journal.push({ type: "text_delta", text: "x", agentId: "child" });
  journal.push({ type: "thinking_delta", text: "t" });
  journal.push({ type: "text_delta", text: "c", runId: "other" });
  expect(live.map((event) => event.outputCursor)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  const cursor = journal.commitWith({ type: "turn_complete", reason: "completed" });
  expect(cursor).toBe("c5");
  expect(committed).toHaveLength(1);
  expect(committed[0]).toEqual([
    { type: "text_delta", text: "ab", tokens: 3, timestamp: 10, outputCursor: undefined },
    { type: "text_delta", text: "x", agentId: "child", outputCursor: undefined },
    { type: "thinking_delta", text: "t", outputCursor: undefined },
    { type: "text_delta", text: "c", runId: "other", outputCursor: undefined },
    { type: "turn_complete", reason: "completed" },
  ]);
});

test("tool argument snapshots keep only the newest per call", () => {
  const { journal, committed } = harness();
  journal.push({ type: "tool_use_args_delta", toolCallId: "t1", args: { a: 1 } });
  journal.push({ type: "tool_use_args_delta", toolCallId: "t1", args: { a: 1, b: 2 } });
  journal.push({ type: "tool_use_args_delta", toolCallId: "t2", args: { z: 1 } });
  journal.flush();
  expect(committed[0].map((event) => (event as { args: unknown }).args)).toEqual([
    { a: 1, b: 2 },
    { z: 1 },
  ]);
});

test("a long run splits at the record bound and flushes before the batch bound", () => {
  const { journal, committed, live } = harness();
  const chunk = "x".repeat(16 * 1024);
  for (let index = 0; index < 13; index++) journal.push({ type: "text_delta", text: chunk });
  // 13 x 16 KiB: records of at most 64 KiB, flushed once 192 KiB is pending.
  expect(committed).toHaveLength(1);
  expect(committed[0].map((event) => (event as { text: string }).text.length)).toEqual([
    65536, 65536, 65536,
  ]);
  // The checkpoint follows the twelfth delta, before the thirteenth goes live.
  expect(live[12]).toEqual({ type: "output_checkpoint", outputCursor: "c3" });
  expect(live[13]).toMatchObject({ type: "text_delta", outputCursor: undefined });
  journal.flush();
  expect(committed[1].map((event) => (event as { text: string }).text.length)).toEqual([16384]);
});

test("a large durable event commits after the pending runs instead of in their batch", () => {
  const { journal, committed } = harness();
  journal.push({ type: "text_delta", text: "before" });
  const big = { type: "tool_result", result: { id: "r", result: "y".repeat(300 * 1024) } };
  journal.commitWith(big as StreamEvent);
  expect(committed.map((batch) => batch.map((event) => event.type))).toEqual([
    ["text_delta"],
    ["tool_result"],
  ]);
});

test("the timer journals a quiet run and announces its cursor", async () => {
  const { journal, committed, live } = harness(5);
  journal.push({ type: "text_delta", text: "slow", agentId: "child" });
  await new Promise((done) => setTimeout(done, 30));
  expect(committed).toHaveLength(1);
  expect(live.at(-1)).toEqual({
    type: "output_checkpoint",
    agentId: "child",
    outputCursor: "c1",
  });
  expect(journal.hasPending).toBe(false);
});
