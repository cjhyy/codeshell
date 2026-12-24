import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOutputJournal, SessionOutputJournal } from "../session/output-journal.js";
import { SessionManager } from "../session/session-manager.js";
import type { StreamCallback, StreamEvent, TaskInfo } from "../types.js";
import { buildWrappedOnStream, createRunOutputJournalPolicy } from "./run-stream.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(options: { ephemeral?: boolean; onStream?: StreamCallback } = {}) {
  const root = mkdtempSync(join(tmpdir(), "codeshell-run-stream-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const id = "parent-session";
  const manager = new SessionManager(root);
  const session = manager.create(
    root,
    "fixture",
    "fixture",
    id,
    null,
    undefined,
    "work",
    options.ephemeral === true,
  );
  const runId = session.transcript.appendMessage("user", "start background work").id;
  manager.startSessionRun(session.state, runId);
  const events: StreamEvent[] = [];
  const todoSnapshots: TaskInfo[][] = [];
  const wrapped = buildWrappedOnStream({
    getSession: () => session,
    setLatestTodos: (todos) => todoSnapshots.push(todos),
    outputJournal: {
      ...createRunOutputJournalPolicy(
        manager,
        () => session,
        () => runId,
      ),
      deltaFlushMs: 5,
    },
    userOnStream: (event) => {
      events.push(event);
      options.onStream?.(event);
    },
  });
  cleanups.push(() => wrapped.finish());
  wrapped({ type: "session_started", sessionId: id, promptTokens: 0 });
  return {
    root,
    id,
    manager,
    session,
    runId,
    events,
    todoSnapshots,
    wrapped,
    directory: join(root, id),
    journal: join(root, id, "output-journal.jsonl"),
    nextRun() {
      const nextRunId = session.transcript.appendMessage("user", "next parent run").id;
      manager.startSessionRun(session.state, nextRunId);
      return nextRunId;
    },
  };
}

const childStart: StreamEvent = {
  type: "agent_start",
  agentId: "background-child",
  name: "Background check",
  description: "Check the message",
};

/** Lets the 8ms delta batch timer run its flush. */
const batchFlushed = () => new Promise((done) => setTimeout(done, 30));

describe("run stream background output boundaries", () => {
  test("tool settlement is journaled before transport without a canonical tool result", () => {
    const f = fixture({
      onStream: (event) => {
        if (event.type !== "tool_execution_settled") return;
        const last = readOutputJournal(f.root, f.id).frames.at(-1);
        const { outputCursor, ...recorded } = event;
        expect(last?.event).toEqual(recorded);
        expect(last?.runId).toBe(f.runId);
        expect(last?.cursor).toBe(outputCursor);
      },
    });
    f.wrapped({
      type: "tool_use_start",
      toolCall: { id: "fixture-tool", toolName: "Read", args: {} },
    });
    f.wrapped({
      type: "tool_execution_settled",
      toolCallId: "fixture-tool",
      batchId: "fixture-batch",
      outcome: "completed",
      settledAt: Date.now(),
      elapsedMs: 2,
    });
    expect(f.events.at(-1)).toMatchObject({
      type: "tool_execution_settled",
      runId: f.runId,
    });
    expect(f.session.transcript.getEvents().some((event) => event.type === "tool_result")).toBe(
      false,
    );
  });

  test("late parent text and thinking are rejected without marking recovery incomplete", () => {
    const f = fixture();
    f.wrapped({ type: "text_delta", text: "parent output" });
    f.wrapped.finish();
    const before = readFileSync(f.journal);
    for (const type of ["text_delta", "thinking_delta"] as const) {
      expect(() => f.wrapped({ type, text: "late parent output" })).toThrow("closed");
    }
    expect(f.manager.readSessionState(f.id)?.outputRecoveryIncomplete).not.toBe(true);
    expect(readFileSync(f.journal)).toEqual(before);
    expect(readOutputJournal(f.root, f.id).status).toBe("ok");
  });

  test("child lifecycle and late details keep parent cursors after finish and a successor run", () => {
    const f = fixture();
    const child = fixture();
    child.wrapped({ type: "text_delta", text: "late child output" });
    child.wrapped.finish();
    const origin = child.events.at(-1)!.outputCursor!;
    f.wrapped(childStart);
    f.wrapped({
      type: "agent_backgrounded",
      agentId: "background-child",
      description: "Check the message",
    });
    f.wrapped.finish();
    const nextRunId = f.nextRun();
    f.wrapped({
      type: "text_delta",
      agentId: "background-child",
      text: "late child output",
      outputCursor: origin,
    });
    f.wrapped({ type: "thinking_delta", agentId: "background-child", text: "late thinking" });
    f.wrapped({
      type: "agent_end",
      agentId: "background-child",
      description: "Check the message",
      text: "Check complete",
    });
    const page = readOutputJournal(f.root, f.id);
    expect(page.status).toBe("ok");
    const frames = page.frames.filter((frame) => frame.event && "agentId" in frame.event);
    expect(frames.map((frame) => frame.event?.type)).toEqual([
      "agent_start",
      "agent_backgrounded",
      "text_delta",
      "thinking_delta",
      "agent_end",
    ]);
    expect(frames.every((frame) => frame.producer?.kind === "host" && !frame.runId)).toBe(true);
    const forwarded = f.events.find(
      (event) => event.type === "text_delta" && event.agentId === "background-child",
    )!;
    expect(forwarded.outputOriginCursor).toBe(origin);
    // Deltas are live-only; their merged run is journaled with the next event.
    expect(forwarded.outputCursor).toBeUndefined();
    expect(frames[2].event?.outputOriginCursor).toBe(origin);
    for (const event of f.events.filter(
      (event) =>
        "agentId" in event && event.type !== "text_delta" && event.type !== "thinking_delta",
    )) {
      expect(event.outputCursor).toEqual(expect.any(String));
      expect(
        readOutputJournal(f.root, f.id, {
          after: event.outputCursor,
          through: event.outputCursor,
        }).status,
      ).toBe("ok");
    }
    expect(f.manager.readSessionState(f.id)?.runId).toBe(nextRunId);
    expect(f.manager.readSessionState(f.id)?.outputRecoveryIncomplete).not.toBe(true);
  });

  test("child Todos and Goal progress persist without changing parent run state", () => {
    const f = fixture();
    const parentTasks: TaskInfo[] = [{ id: "parent-task", subject: "Parent", status: "pending" }];
    const childTasks: TaskInfo[] = [{ id: "child-task", subject: "Child", status: "completed" }];
    f.wrapped({ type: "task_update", tasks: parentTasks });
    f.wrapped(childStart);
    f.wrapped({ type: "task_update", agentId: "background-child", tasks: childTasks });
    f.wrapped({
      type: "goal_progress",
      agentId: "background-child",
      goalId: "child-goal",
      status: "met",
      round: 2,
    });
    expect(f.todoSnapshots).toEqual([parentTasks]);
    expect(
      f.session.transcript.getEvents().filter((event) => event.type === "goal_progress"),
    ).toEqual([]);
    const replay = readOutputJournal(f.root, f.id).frames.map((frame) => frame.event);
    expect(replay).toContainEqual(
      expect.objectContaining({
        type: "task_update",
        agentId: "background-child",
        tasks: childTasks,
      }),
    );
    expect(replay).toContainEqual(
      expect.objectContaining({
        type: "goal_progress",
        agentId: "background-child",
        goalId: "child-goal",
      }),
    );
  });

  test("a child title matching the parent title remains durable after a successor run", () => {
    const f = fixture();
    f.wrapped(childStart);
    f.wrapped.finish();
    f.nextRun();
    f.manager.updateSessionState(f.id, { title: "Shared title" });
    f.wrapped({
      type: "session_title",
      sessionId: "background-child",
      agentId: "background-child",
      title: "Shared title",
    });
    expect(f.events.at(-1)?.outputCursor).toEqual(expect.any(String));
    expect(readOutputJournal(f.root, f.id).frames.at(-1)?.event).toMatchObject({
      type: "session_title",
      sessionId: "background-child",
      agentId: "background-child",
      title: "Shared title",
    });
  });

  test("a late parent cannot mark a successor bundle as damaged after a new run claims it", () => {
    const f = fixture();
    const nextRun = f.nextRun();
    const before = readFileSync(f.journal);
    expect(() => f.wrapped({ type: "turn_complete", reason: "completed" })).toThrow();
    f.wrapped({ type: "turn_complete", reason: "model_error" });
    expect(f.events.map((event) => event.type)).toEqual(["session_started"]);
    expect(readFileSync(f.journal)).toEqual(before);
    expect(f.session.state.runId).toBe(nextRun);
    expect(f.session.state.outputRecoveryIncomplete).toBeUndefined();
    const reopened = new SessionManager(f.root).resume(f.id);
    expect(reopened.state.outputRecoveryIncomplete).toBeUndefined();
    expect(readOutputJournal(f.root, f.id).status).toBe("ok");
    const next = buildWrappedOnStream({
      getSession: () => reopened,
      setLatestTodos() {},
      userOnStream: undefined,
      outputJournal: createRunOutputJournalPolicy(
        f.manager,
        () => reopened,
        () => nextRun,
      ),
    });
    next({ type: "session_started", sessionId: f.id, promptTokens: 0 });
    next({ type: "turn_complete", reason: "completed" });
    next.finish();
    expect(readOutputJournal(f.root, f.id).frames.at(-1)).toMatchObject({
      runId: nextRun,
      event: { type: "turn_complete" },
    });
  });

  test("a late parent cannot write a recovery marker into a copied directory with the same run id", () => {
    const f = fixture();
    const original = join(f.root, "original-parent");
    renameSync(f.directory, original);
    cpSync(original, f.directory, { recursive: true });
    const statePath = join(f.directory, "state.json");
    const before = readFileSync(statePath, "utf8");
    const journal = readFileSync(f.journal);
    expect(() => f.wrapped({ type: "turn_complete", reason: "completed" })).toThrow();
    expect(readFileSync(f.journal)).toEqual(journal);
    expect(readFileSync(statePath, "utf8") === before).toBe(true);
    expect(readFileSync(join(original, "state.json"), "utf8")).toBe(before);
  });

  test("a late parent cannot recreate a deleted Session", () => {
    const f = fixture();
    rmSync(f.directory, { recursive: true });
    expect(() => f.wrapped({ type: "turn_complete", reason: "completed" })).toThrow();
    expect(existsSync(f.directory)).toBe(false);
  });

  test("a child journal failure fences the same Session after its parent run was replaced", async () => {
    const f = fixture();
    f.wrapped(childStart);
    f.wrapped.finish();
    const nextRunId = f.nextRun();
    truncateSync(f.journal, 0);
    // Deltas are batched; the failure surfaces at the deferred flush.
    f.wrapped({ type: "text_delta", agentId: "background-child", text: "cannot persist" });
    await batchFlushed();
    const state = f.manager.readSessionState(f.id);
    expect(state?.runId).toBe(nextRunId);
    expect(state?.outputRecoveryIncomplete).toBe(true);
    expect(() =>
      f.wrapped({
        type: "agent_end",
        agentId: "background-child",
        description: "Check the message",
        text: "must not publish success",
      }),
    ).toThrow("incomplete");
    // The live delta was delivered; nothing durable followed it.
    expect(f.events.at(-1)?.type).toBe("text_delta");
  });

  test("a late child cannot recreate its deleted parent Session", async () => {
    const f = fixture();
    f.wrapped(childStart);
    f.wrapped.finish();
    rmSync(f.directory, { recursive: true });
    f.wrapped({ type: "text_delta", agentId: "background-child", text: "orphan output" });
    await batchFlushed();
    expect(() =>
      f.wrapped({ type: "agent_end", agentId: "background-child", description: "late" }),
    ).toThrow();
    expect(existsSync(f.directory)).toBe(false);
    // The live delta was delivered; nothing durable followed it.
    expect(f.events.at(-1)?.type).toBe("text_delta");
  });

  test("a late child rejects a copied replacement without changing its state or journal", async () => {
    const f = fixture();
    f.wrapped(childStart);
    f.wrapped.finish();
    const original = join(f.root, "original-parent");
    renameSync(f.directory, original);
    cpSync(original, f.directory, { recursive: true });
    const stateBefore = readFileSync(join(f.directory, "state.json"));
    const journalBefore = readFileSync(f.journal);
    f.wrapped({ type: "text_delta", agentId: "background-child", text: "wrong incarnation" });
    await batchFlushed();
    expect(() =>
      f.wrapped({ type: "agent_end", agentId: "background-child", description: "late" }),
    ).toThrow();
    expect(readFileSync(join(f.directory, "state.json"))).toEqual(stateBefore);
    expect(readFileSync(f.journal)).toEqual(journalBefore);
    expect(f.manager.readSessionState(f.id)?.outputRecoveryIncomplete).not.toBe(true);
  });

  test("ephemeral child output remains process local after parent finalization", () => {
    const f = fixture({ ephemeral: true });
    f.wrapped(childStart);
    f.wrapped.finish();
    f.wrapped({ type: "text_delta", agentId: "background-child", text: "private late output" });
    f.wrapped({ type: "thinking_delta", agentId: "background-child", text: "private thinking" });
    f.wrapped({
      type: "agent_end",
      agentId: "background-child",
      description: "Check the message",
    });
    expect(f.events.slice(1).map((event) => event.type)).toEqual([
      "agent_start",
      "text_delta",
      "thinking_delta",
      "agent_end",
    ]);
    expect(f.events.every((event) => !event.outputCursor)).toBe(true);
    expect(existsSync(f.directory)).toBe(false);
    expect(readOutputJournal(f.root, f.id).status).toBe("unavailable");
  });

  test("consumer callback failures do not mark durable output as damaged", () => {
    for (const route of ["child", "parent", "finish", "control-flush"] as const) {
      let throwFromConsumer = false;
      const f = fixture({
        onStream() {
          if (throwFromConsumer) throw new Error("UI callback failed");
        },
      });
      throwFromConsumer = true;
      if (route === "child") expect(() => f.wrapped(childStart)).toThrow("UI callback failed");
      else if (route === "parent")
        expect(() => f.wrapped({ type: "error", error: "parent control event" })).toThrow(
          "UI callback failed",
        );
      else {
        // Live deltas reach the consumer at once; its failure keeps the text queued.
        expect(() =>
          f.wrapped({ type: "text_delta", text: "durable before consumer failure" }),
        ).toThrow("UI callback failed");
        if (route === "finish") f.wrapped.finish();
        else
          expect(() => f.wrapped({ type: "error", error: "flush prior output" })).toThrow(
            "UI callback failed",
          );
      }
      throwFromConsumer = false;
      expect(f.manager.readSessionState(f.id)?.outputRecoveryIncomplete).not.toBe(true);
      expect(readOutputJournal(f.root, f.id).status).toBe("ok");
    }
  });
  test("a long reply whose chunks are already buffered is not journaled chunk by chunk", async () => {
    // Between buffered chunks only microtasks run, so every synchronous append
    // made here holds back timers and the output already queued for the host.
    const f = fixture();
    const append = SessionOutputJournal.prototype.appendBatch;
    let appends = 0;
    const hook = spyOn(SessionOutputJournal.prototype, "appendBatch").mockImplementation(function (
      this: SessionOutputJournal,
      events,
    ) {
      appends++;
      return append.call(this, events);
    });
    try {
      const before = f.events.length;
      for (let index = 0; index < 1_500; index++) {
        f.wrapped({ type: "text_delta", text: "word " });
        await Promise.resolve();
      }
      expect(f.events.length - before).toBe(1_500);
      expect(appends).toBeLessThanOrEqual(2);
    } finally {
      hook.mockRestore();
    }
  });

  test("streamed tool argument snapshots are batched and only the newest is journaled", () => {
    const f = fixture();
    f.wrapped({
      type: "tool_use_start",
      toolCall: { id: "call-1", toolName: "Write", args: {} },
    });
    for (let index = 1; index <= 40; index++)
      f.wrapped({
        type: "tool_use_args_delta",
        toolCallId: "call-1",
        args: { content: "x".repeat(index) },
      });
    // Every snapshot is delivered live, without a cursor.
    const live = f.events.filter((event) => event.type === "tool_use_args_delta");
    expect(live).toHaveLength(40);
    expect(live.every((event) => event.outputCursor === undefined)).toBe(true);
    f.wrapped({ type: "text_delta", text: "after" });
    f.wrapped.finish();
    const page = readOutputJournal(f.root, f.id);
    expect(page.status).toBe("ok");
    const frames = page.frames.filter((frame) => frame.event?.type === "tool_use_args_delta");
    expect(frames).toHaveLength(1);
    expect(frames[0].event).toMatchObject({ args: { content: "x".repeat(40) } });
  });
});
