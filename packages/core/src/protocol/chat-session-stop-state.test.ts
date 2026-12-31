import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../session/session-manager.js";
import { recordSessionStop, retrySessionStop, type StopStateStore } from "../session/stop-state.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { notificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { handleCancelRequest } from "./server-run-controls.js";
import { ChatSession } from "./chat-session.js";
import { releaseStoredGoal, isGoalLeftIdle } from "./goal-resume-turn.js";

test("a scoped Stop survives a cold open, host input and shutdown until a user takes the result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "session-stopped-"));
  const id = "test-stopped-session";
  const sessions = new SessionManager(dir);
  const seen: string[] = [];
  let started!: () => void;
  const active = new Promise<void>((ready) => {
    started = ready;
  });
  const open = () =>
    new ChatSession({
      id,
      stopState: new SessionManager(dir),
      engine: createFakeEngine({
        async run(task, options) {
          if (task === "run") {
            started();
            await new Promise<void>((resolve) =>
              options!.signal!.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
          if (options?.recoveredResults) seen.push(options.recoveredResults.message);
          return {
            sessionId: id,
            text: "ok",
            reason: "completed",
            turnCount: 1,
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          };
        },
      }),
    });
  try {
    sessions.create(dir, "model", "provider", id);
    const first = open();
    const turn = first.enqueueTurn("run", { clientMessageId: "input" });
    await active;
    expect(first.cancelActiveTurn("other")).toBe(false);
    expect(sessions.readSessionState(id)?.backgroundStopped).toBeUndefined();
    expect(first.cancelActiveTurn("input")).toBe(true);
    await turn;
    notificationQueue.enqueue(
      {
        agentId: "source",
        description: "finished",
        status: "completed",
        finalText: "held output",
        enqueuedAt: 1,
      },
      id,
    );
    expect(isGoalLeftIdle(sessions, id)).toBe(true);
    const reopened = open();
    await reopened.enqueueTurn("status", { trigger: "host_message", injected: true });
    expect(reopened.wasCancelledSinceLastTurn()).toBe(true);
    expect(seen).toEqual([]);
    expect(notificationQueue.hasWakeableResults(id)).toBe(true);
    await reopened.enqueueTurn("continue", { trigger: "user" });
    expect(notificationQueue.hasWakeableResults(id)).toBe(false);
    reopened.cancel("shutdown");
    const restarted = open();
    expect(restarted.wasCancelledSinceLastTurn()).toBe(false);
    await restarted.enqueueTurn("more", {});
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("held output");
    releaseStoredGoal(sessions, id);
    expect(open().wasCancelledSinceLastTurn()).toBe(true);
  } finally {
    notificationQueue.reset(id);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stop reports an unsaved marker and retries at turn end and shutdown", async () => {
  let writes = 0;
  let stopped = false;
  const session = new ChatSession({
    id: "stop-retry",
    stopState: {
      readSessionState: () => ({ backgroundStopped: stopped }) as never,
      updateSessionState(_, patch) {
        if (++writes <= 2) throw Error("disk busy");
        stopped = patch.backgroundStopped === true;
        return 1;
      },
    },
    engine: createFakeEngine({
      run: async (_, opts) =>
        new Promise((_, reject) => {
          opts!.signal!.addEventListener("abort", () => reject(opts!.signal!.reason));
        }),
    }),
  });
  const turn = session.enqueueTurn("run", {});
  await Promise.resolve();
  const replies: unknown[] = [];
  handleCancelRequest(
    { jsonrpc: "2.0", id: 1, method: "agent/cancel", params: { sessionId: session.id } },
    {
      chatManager: { get: () => session } as never,
      transport: { send: (m) => replies.push(m) },
      cancelRunStarts: () => false,
      releaseGoal() {},
      cancelSessionApprovals() {},
      cancelLegacyRun: () => false,
    },
  );
  await turn;
  expect(writes).toBe(2);
  expect(replies).toMatchObject([
    { result: { ok: true, stopSaved: false, message: expect.any(String) } },
  ]);
  session.cancel("shutdown");
  expect(stopped).toBe(true);
});

test("an unreadable cold Stop cannot pick up the next run's identity on retry", () => {
  let readable = false;
  let writes = 0;
  const store: StopStateStore = {
    exists: () => true,
    readSessionState: () =>
      readable ? ({ startedAt: 10, runId: "replacement" } as never) : undefined,
    updateSessionState: () => ++writes,
  };
  expect(recordSessionStop(store, "cold", true)).toBe(false);
  readable = true;
  retrySessionStop(store, "cold");
  expect(writes).toBe(0);
});

test("ending a turn without a saved or retryable Stop cannot confirm the marker", async () => {
  const session = new ChatSession({
    id: "stop-before-start",
    stopState: { exists: () => true, readSessionState: () => undefined },
    engine: createFakeEngine({
      run: async (_, options) =>
        new Promise<never>((_, reject) =>
          options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason)),
        ),
    }),
  });
  const turn = session.enqueueTurn("run", {});
  await Promise.resolve();
  session.cancel();
  expect(session.lastStopSaved).toBe(false);
  await turn;
  session.cancel("shutdown");
  expect(session.lastStopSaved).toBe(false);
});

test.each(["original", "replacement"])(
  "a Stop that cannot read state retries only against the active run (%s)",
  async (runId) => {
    const started = Promise.withResolvers<void>();
    const writes: Array<string | undefined> = [];
    let readable = false;
    const session = new ChatSession({
      id: "stop-bound",
      stopState: {
        exists: () => true,
        readSessionState: () => (readable ? ({ startedAt: 10, runId } as never) : undefined),
        updateSessionState(_, patch, expectedRunId) {
          if (patch.backgroundStopped) writes.push(expectedRunId);
          return 1;
        },
      },
      engine: createFakeEngine({
        async run(_, options) {
          options!.onStream!({
            type: "session_started",
            sessionId: "stop-bound",
            promptTokens: 0,
            runId: "original",
          });
          started.resolve();
          return new Promise<never>((_, reject) =>
            options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason)),
          );
        },
      }),
    });
    const turn = session.enqueueTurn("run", { clientMessageId: "input" });
    await started.promise;
    expect(session.cancelActiveTurn("input", "original")).toBe(true);
    expect(session.lastStopSaved).toBe(false);
    readable = true;
    await turn;
    session.cancel("shutdown");
    expect(writes).toEqual(runId === "original" ? ["original"] : []);
  },
);

test("an unavailable state store cannot veto a Stop", async () => {
  let signal: AbortSignal | undefined;
  let abortedAtWrite = false;
  let started!: () => void;
  const active = new Promise<void>((ready) => {
    started = ready;
  });
  const session = new ChatSession({
    id: "stop-write-failure",
    stopState: {
      readSessionState: () => ({}) as never,
      updateSessionState() {
        abortedAtWrite = signal?.aborted === true;
        throw Error("no space left");
      },
    },
    engine: createFakeEngine({
      async run(_, options) {
        signal = options!.signal;
        started();
        return new Promise((_, reject) =>
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
        );
      },
    }),
  });
  const turn = session.enqueueTurn("run", {});
  await active;
  session.cancel();
  expect(abortedAtWrite).toBe(true);
  expect((await turn).reason).toBe("aborted_streaming");
  expect(session.wasCancelledSinceLastTurn()).toBe(true);
});
