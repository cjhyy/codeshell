import { createFakeEngine } from "../testing/create-fake-engine.js";
import { describe, it, expect } from "bun:test";
import { AgentServer } from "./server.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { ErrorCodes } from "./types.js";
import type { EngineResult } from "../engine/engine.js";
import type { GoalConfig } from "../goal/lifecycle.js";

/**
 * `requireExisting`: agent/run must reject with SessionNotFound (and NOT run the
 * engine) when the target session isn't on disk. This is what lets a cron
 * "continue this conversation" job whose session was deleted fail loudly so the
 * scheduler can auto-disable it, instead of running the prompt against a fresh
 * blank session.
 */

function makeTransport() {
  const sent: any[] = [];
  let onMsg: (msg: unknown) => void = () => {};
  return {
    sent,
    deliver: (msg: unknown) => onMsg(msg),
    transport: {
      send: (m: unknown) => sent.push(m),
      onMessage: (cb: (msg: unknown) => void) => {
        onMsg = cb;
      },
      close: () => {},
    } as any,
  };
}

/** Fake engine with a controllable on-disk existence probe + run counter. */
function makeFakeEngine(existsOnDisk: boolean, goal?: GoalConfig) {
  const state = { runs: 0, options: undefined as unknown };
  const engine = createFakeEngine({
    // Preserve the optional-capability fallbacks exercised by this fixture.
    dispose: undefined,
    getSessionManager: undefined,
    prepareSessionCloseFinalization: undefined,

    isHeadless: () => false,
    sessionExistsOnDisk: () => existsOnDisk,
    getGoal: () => goal,
    async run(_task: string, options: unknown): Promise<EngineResult> {
      state.runs++;
      state.options = options;
      return {
        text: "ok",
        reason: "completed",
        sessionId: "sess-x",
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  });
  return { engine, state };
}

function lastError(sent: any[]): { code?: number; message?: string } | undefined {
  const errs = sent.filter((m) => m && m.error);
  return errs.length ? errs[errs.length - 1].error : undefined;
}

describe("agent/run requireExisting", () => {
  it.each([false, true])(
    "checks and forwards Goal continuation at admission (paused=%s)",
    async (paused) => {
      const { engine, state } = makeFakeEngine(true, {
        objective: "finish",
        goalId: "original",
        revision: 4,
        paused,
      });
      const chatManager = new ChatSessionManager({
        runtime: {} as never,
        engineFactory: () => engine,
        sessionMetadata: {
          exists: (id) => engine.sessionExistsOnDisk(id),
          readSessionMainRoot: () => undefined,
        },
      });
      const t = makeTransport();
      new AgentServer({ transport: t.transport, chatManager });
      const goalContinuation = { goalId: "original", revision: 4 };
      t.deliver({
        jsonrpc: "2.0",
        id: 10,
        method: "agent/run",
        params: {
          sessionId: "goal-continuation",
          task: "continue",
          requireExisting: true,
          goalContinuation,
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (paused) {
        expect(lastError(t.sent)?.message).toContain("Goal continuation is no longer authorized");
        expect(state.runs).toBe(0);
        expect(t.sent.some((event) => event.method === "agent/runAccepted")).toBe(false);
      } else {
        expect(lastError(t.sent)).toBeUndefined();
        expect(state.options).toMatchObject({ goalContinuation, goal: undefined });
      }
    },
  );
  it("rejects with SessionNotFound and does NOT run when the session is absent", async () => {
    const { engine, state } = makeFakeEngine(false);
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
      sessionMetadata: {
        exists: (id) => engine.sessionExistsOnDisk(id),
        readSessionMainRoot: () => undefined,
      },
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: "agent/run",
      params: { sessionId: "gone-sid", task: "continue", requireExisting: true },
    });
    await new Promise((r) => setTimeout(r, 10));

    const err = lastError(t.sent);
    expect(err?.code).toBe(ErrorCodes.SessionNotFound);
    expect(state.runs).toBe(0); // never ran against a blank session
    expect(chatManager.get("gone-sid")).toBeUndefined();
  });

  it("rejects absent requireExisting without consuming a maxSessions slot", async () => {
    const missing = makeFakeEngine(false);
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => missing.engine,
      maxSessions: 1,
    });
    await chatManager.getOrCreate("live-sid", {} as never);

    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 2,
      method: "agent/run",
      params: { sessionId: "gone-sid", task: "continue", requireExisting: true },
    });
    await new Promise((r) => setTimeout(r, 10));

    const err = lastError(t.sent);
    expect(err?.code).toBe(ErrorCodes.SessionNotFound);
    expect(chatManager.get("gone-sid")).toBeUndefined();
    expect(chatManager.sessionCount()).toBe(1);
    expect(missing.state.runs).toBe(0);
  });

  it("runs normally when the session exists on disk", async () => {
    const { engine, state } = makeFakeEngine(true);
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
      sessionMetadata: {
        exists: (id) => engine.sessionExistsOnDisk(id),
        readSessionMainRoot: () => undefined,
      },
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 2,
      method: "agent/run",
      params: { sessionId: "live-sid", task: "continue", requireExisting: true },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(lastError(t.sent)).toBeUndefined();
    expect(state.runs).toBe(1);
  });

  it("rejects an archived target before opening a cold session", async () => {
    const { engine, state } = makeFakeEngine(true);
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
      sessionMetadata: {
        exists: () => true,
        readSessionMainRoot: () => undefined,
        readSessionArchivedAt: () => 0,
      },
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });
    t.deliver({
      jsonrpc: "2.0",
      id: 4,
      method: "agent/run",
      params: {
        sessionId: "archived",
        task: "cron",
        requireExisting: true,
        requireUnarchived: true,
      },
    });

    expect(lastError(t.sent)?.code).toBe(ErrorCodes.SessionArchived);
    expect(chatManager.get("archived")).toBeUndefined();
    expect(state.runs).toBe(0);
    expect(t.sent.some((event) => event.method === "agent/runAccepted")).toBe(false);
  });

  it("rechecks archival before a queued turn starts and allows other turns to proceed", async () => {
    let archivedAt: number | undefined;
    const running = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { engine, state } = makeFakeEngine(true);
    const run = engine.run.bind(engine);
    engine.run = async (task, opts) => {
      if (task === "first") {
        running.resolve();
        await release.promise;
      }
      return run(task, opts);
    };
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
      sessionMetadata: {
        exists: () => true,
        readSessionMainRoot: () => undefined,
        readSessionArchivedAt: () => archivedAt,
      },
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });
    const send = (id: number, task: string, requireUnarchived = false) =>
      t.deliver({
        jsonrpc: "2.0",
        id,
        method: "agent/run",
        params: { sessionId: "bound", task, requireExisting: true, requireUnarchived },
      });

    send(1, "first");
    await running.promise;
    try {
      send(2, "cron", true);
      send(3, "third");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(chatManager.get("bound")?.queueDepth()).toBe(2);
      archivedAt = 8_000;
    } finally {
      release.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(t.sent.find((event) => event.id === 2)?.error?.code).toBe(ErrorCodes.SessionArchived);
    expect(t.sent.find((event) => event.id === 3)?.result?.reason).toBe("completed");
    expect(state.runs).toBe(2);
    await chatManager.closeAllAsync();
  });

  it("without requireExisting, an absent session still runs (create-fresh, unchanged)", async () => {
    const { engine, state } = makeFakeEngine(false);
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
      sessionMetadata: {
        exists: (id) => engine.sessionExistsOnDisk(id),
        readSessionMainRoot: () => undefined,
      },
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 3,
      method: "agent/run",
      params: { sessionId: "new-sid", task: "hello" },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(lastError(t.sent)).toBeUndefined();
    expect(state.runs).toBe(1);
  });
});
