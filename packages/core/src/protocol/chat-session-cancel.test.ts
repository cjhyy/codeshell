import { createFakeEngine } from "../testing/create-fake-engine.js";
import { describe, it, expect } from "bun:test";
import { ChatSession } from "./chat-session.js";
import type { Engine, EngineResult } from "../engine/engine.js";

// Bug: the onboarding flow does cancel() + immediately re-run the same task.
// The cancelled in-flight run's abort error was reject()ed out of enqueueTurn,
// which the RPC layer surfaced as "Error: Request cancelled" red text in the
// UI — on what was a user-initiated Stop. Fix: a user-cancelled turn resolves
// as a clean aborted result instead of rejecting.

/** Fake engine whose run() rejects with an AbortError when its signal fires. */
function abortableEngine(): { engine: Engine; runStarted: Promise<void> } {
  let signalStarted!: () => void;
  const runStarted = new Promise<void>((r) => (signalStarted = r));
  const engine = createFakeEngine({
    switchModel: () => ({}) as never,
    async run(_task: string, opts: { signal?: AbortSignal }): Promise<EngineResult> {
      signalStarted();
      return new Promise((resolve, reject) => {
        opts.signal?.addEventListener("abort", () => {
          const e = new Error("Request was aborted.");
          e.name = "AbortError";
          reject(e);
        });
        // Never resolves on its own — only via abort.
      });
    },
  });
  return { engine, runStarted };
}

describe("ChatSession.cancel resolves the in-flight turn cleanly", () => {
  it("cancel() makes the active turn RESOLVE as aborted, not reject", async () => {
    const { engine, runStarted } = abortableEngine();
    const session = new ChatSession({ id: "s", engine });

    const turn = session.enqueueTurn("你好", { cwd: "/tmp" });
    await runStarted; // ensure the run is in-flight
    session.cancel();

    // Must resolve (not throw) with an aborted reason.
    const result = await turn;
    expect(result.reason).toBe("aborted_streaming");
    expect(result.sessionId).toBe("s");
  });

  it("a genuine (non-cancel) error still rejects", async () => {
    const engine = createFakeEngine({
      switchModel: () => ({}) as never,
      async run(): Promise<EngineResult> {
        throw new Error("real failure: model exploded");
      },
    });
    const session = new ChatSession({ id: "s", engine });
    await expect(session.enqueueTurn("hi", { cwd: "/tmp" })).rejects.toThrow(
      /real failure/,
    );
  });

  it("queued turns are still rejected on cancel", async () => {
    const { engine, runStarted } = abortableEngine();
    const session = new ChatSession({ id: "s", engine });
    const first = session.enqueueTurn("first", { cwd: "/tmp" });
    const second = session.enqueueTurn("second", { cwd: "/tmp" }); // queued behind first
    // Attach the rejection handler BEFORE cancel() so the synchronous reject of
    // the queued turn inside cancel() isn't seen as an unhandled rejection.
    const secondSettled = second.then(
      () => "resolved",
      (e) => `rejected:${(e as Error).message}`,
    );
    await runStarted;
    session.cancel();
    // first (active) resolves aborted; second (queued) rejects.
    await expect(first).resolves.toMatchObject({ reason: "aborted_streaming" });
    expect(await secondSettled).toContain("rejected:cancelled");
  });
});

it("revises or withdraws only the captured queued input, preserving its Host brief and attachments", async () => {
  const gate = Promise.withResolvers<void>();
  const calls: Array<{ task: string; options: object }> = [];
  const engine = createFakeEngine({
    async run(task: string, options: object) {
      calls.push({ task, options });
      if (task === "active") await gate.promise;
      return { reason: "completed", text: "done", sessionId: "s", turnCount: 1 };
    },
  });
  const session = new ChatSession({ id: "s", engine });
  const active = session.enqueueTurn("active", { clientMessageId: "active" });
  const prefix = "immutable Host brief\n\n";
  const suffix = "\n\n<verified attachments>";
  const attachment = { id: "image", path: "image.png" } as import("./types.js").InputAttachmentMeta;
  const input = session.enqueueTurn(
    prefix + "old" + suffix,
    {
      clientMessageId: "edit",
      displayText: "old",
      attachments: [attachment],
      permissionMode: "dontAsk",
    },
    { start: prefix.length, end: prefix.length + 3 },
  );
  const dropped = session
    .enqueueTurn("withdraw", { clientMessageId: "drop" }, { start: 0, end: 8 })
    .catch((error) => (error as Error).name);
  const successor = session.enqueueTurn("successor", { clientMessageId: "next" });
  try {
    const revision = session.queuedInputRevision("edit")!;
    expect(revision).toBeDefined();
    expect(session.changeQueuedInput("drop", revision)).toBeUndefined();
    expect(session.changeQueuedInput("edit", revision, "new")).toBe(1);
    expect(session.changeQueuedInput("edit", revision, "stale")).toBeUndefined();
    const latest = session.queuedInputRevision("edit")!;
    expect(latest).not.toBe(revision);
    expect(session.changeQueuedInput("edit", latest, "final 🌱")).toBe(2);
    expect(session.changeQueuedInput("drop", session.queuedInputRevision("drop")!)).toBe(1);
    expect(await dropped).toBe("AbortError");
  } finally {
    gate.resolve();
  }
  await Promise.all([active, input, successor]);
  expect(calls.map((call) => call.task)).toEqual([
    "active",
    prefix + "final 🌱" + suffix,
    "successor",
  ]);
  expect(calls[1]?.options).toMatchObject({
    clientMessageId: "edit",
    displayText: "final 🌱",
    permissionMode: "dontAsk",
    attachments: [attachment],
  });
  expect(session.queuedInputRevision("edit")).toBeUndefined();
});
