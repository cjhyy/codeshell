import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../session/session-manager.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { notificationQueue } from "../tool-system/builtin/agent-notifications.js";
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
