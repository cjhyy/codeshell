import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine as NativeEngine } from "../engine/engine.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import { SessionManager } from "../session/session-manager.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { describe, it, expect } from "bun:test";
import { ChatSession } from "./chat-session.js";
import { runOptions } from "./server-run-controls.js";
import type { Engine, EngineResult } from "../engine/engine.js";

/**
 * A2: model switch must be per-session and must not mutate the model mid-run.
 * ChatSession.requestModelSwitch applies immediately when idle; when a turn is
 * in flight it defers to the next run boundary (mirrors planMode/permissionMode
 * per-session handling and the "don't change the model under a running client"
 * rule from the session-isolation research).
 */
function fakeEngine(models?: string[]): {
  engine: Engine;
  switched: string[];
  switchedOpts: Array<{ persist?: boolean } | undefined>;
  resetUsage: string[];
  release: () => void;
  runStarted: Promise<void>;
} {
  const switched: string[] = [];
  const switchedOpts: Array<{ persist?: boolean } | undefined> = [];
  const resetUsage: string[] = [];
  let releaseRun!: () => void;
  let signalStarted!: () => void;
  const runStarted = new Promise<void>((r) => (signalStarted = r));
  const gate = new Promise<void>((r) => (releaseRun = r));

  const engine = createFakeEngine({
    switchModel(key: string, opts?: { persist?: boolean }) {
      switched.push(key);
      switchedOpts.push(opts);
      return { key, model: key } as never;
    },
    resetSessionUsage(sessionId: string) {
      resetUsage.push(sessionId);
    },
    resolveModelEntry: (key: string) =>
      models && !models.includes(key) ? undefined : ({ key, model: key } as never),
    getModelPool: () => {
      const pool = models ? new Set(models) : null;
      return {
        get: (key: string) => (pool && !pool.has(key) ? undefined : ({ key, model: key } as never)),
      };
    },
    async run(): Promise<EngineResult> {
      signalStarted();
      await gate; // hold the turn open until the test releases it
      return {
        text: "ok",
        reason: "completed",
        sessionId: "s",
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  });

  return { engine, switched, switchedOpts, resetUsage, release: releaseRun, runStarted };
}

describe("ChatSession.requestModelSwitch", () => {
  it("applies immediately when the session is idle", () => {
    const { engine, switched } = fakeEngine();
    const session = new ChatSession({ id: "s", engine });
    session.requestModelSwitch("haiku");
    expect(switched).toEqual(["haiku"]);
  });

  it("never persists the switch as the global default model", async () => {
    // A per-session switch (e.g. the Pet manager passing its own chatModelKey
    // on every agent/run) must not overwrite settings.defaults.text — that
    // field is the user's boot default for every future session.
    const { engine, switchedOpts, release, runStarted } = fakeEngine();
    const session = new ChatSession({ id: "s", engine });
    session.requestModelSwitch("haiku");
    expect(switchedOpts).toEqual([{ persist: false }]);

    const turn = session.enqueueTurn("do work", {});
    await runStarted;
    session.requestModelSwitch("gpt");
    release();
    await turn;
    // The deferred run-boundary path must not persist either.
    expect(switchedOpts).toEqual([{ persist: false }, { persist: false }]);
  });

  it("resets session cumulative usage on an idle switch", () => {
    const { engine, resetUsage } = fakeEngine();
    const session = new ChatSession({ id: "s", engine });
    session.requestModelSwitch("haiku");
    // Different model = different prompt cache → cumulative cache stats reset.
    expect(resetUsage).toEqual(["s"]);
  });

  it("resets usage on a deferred (mid-run) switch too, at the run boundary", async () => {
    const { engine, resetUsage, release, runStarted } = fakeEngine();
    const session = new ChatSession({ id: "s", engine });
    const turn = session.enqueueTurn("do work", {});
    await runStarted;
    session.requestModelSwitch("gpt");
    expect(resetUsage).toEqual([]); // deferred, not yet
    release();
    await turn;
    expect(resetUsage).toEqual(["s"]);
  });

  it("defers the switch until the run boundary when a turn is in flight", async () => {
    const { engine, switched, release, runStarted } = fakeEngine();
    const session = new ChatSession({ id: "s", engine });

    const turn = session.enqueueTurn("do work", {});
    await runStarted; // turn is now mid-run

    // Switch requested mid-run: must NOT apply yet.
    session.requestModelSwitch("gpt");
    expect(switched).toEqual([]);

    release(); // let the turn finish
    await turn;

    // Applied at the run boundary.
    expect(switched).toEqual(["gpt"]);
  });

  it("names the model of the next turn, also while its switch waits for the current one", async () => {
    const { engine, release, runStarted } = fakeEngine();
    engine.getConfig = () => ({ llm: { modelKey: "haiku" } }) as never;
    const session = new ChatSession({ id: "s", engine });
    const turn = session.enqueueTurn("do work", {});
    await runStarted;
    expect(session.nextModelKey).toBe("haiku");

    session.requestModelSwitch("gpt");
    session.cancel(); // the stopped turn is still settling
    expect(session.nextModelKey).toBe("gpt");

    release();
    await turn;
  });

  it("rejects an unknown model immediately even while a turn is in flight", async () => {
    const { engine, release, runStarted } = fakeEngine(["known"]);
    const session = new ChatSession({ id: "s", engine });

    const turn = session.enqueueTurn("do work", {});
    await runStarted;
    expect(() => session.requestModelSwitch("missing")).toThrow("Model not found: missing");
    release();
    await turn;
  });

  it("resolves settled before a deferred model switch throws", async () => {
    const { engine, release, runStarted } = fakeEngine();
    engine.switchModel = () => {
      throw new Error("switch persistence failed");
    };
    const session = new ChatSession({ id: "s", engine });
    const turn = session.enqueueTurn("do work", {});
    await runStarted;
    session.requestModelSwitch("gpt");

    let settled = false;
    void session.settled.then(() => {
      settled = true;
    });
    release();
    await turn;
    await Promise.resolve();

    expect(settled).toBe(true);
  });
});

it("a queued mobile Goal cannot replace the newer desktop version", async () => {
  const { engine, release, runStarted } = fakeEngine();
  let revision = 1;
  engine.getGoal = () => ({ objective: "desktop", goalId: "g", revision });
  const session = new ChatSession({ id: "s", engine });
  const first = session.enqueueTurn("block", {});
  await runStarted;
  const second = session.enqueueTurn("new", {
    goal: "new",
    mobileGoalBase: { goalId: "g", revision },
  });
  revision++;
  release();
  await first;
  await expect(second).rejects.toThrow(/Goal/);
});

const provider = "mobile-goal-write-test";
let calls = 0;
const prompts: string[] = [];
class GoalClient extends LLMClientBase {
  protected initClient() {}
  async createMessage(request: any) {
    calls++;
    prompts.push(JSON.stringify(request.messages));
    return {
      text: "done",
      toolCalls: [],
      stopReason: "stop" as const,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }
}
registerProvider(provider, GoalClient);

it.each(["create", "edit", "replace", "clear", "complete", "continue"])(
  "native mobile Goal loses to desktop %s after the last check",
  async (action) => {
    const cwd = mkdtempSync(join(tmpdir(), "goal-submit-"));
    const storage = join(cwd, "sessions");
    const engine = new NativeEngine({
      cwd,
      sessionStorageDir: storage,
      headless: true,
      maxTurns: 1,
      llm: { provider, model: "fixture", apiKey: "fixture" } as never,
    });
    try {
      const id = "native";
      const manager = engine.getSessionManager();
      const { state } = manager.create(cwd, "fixture", provider, id);
      const base = { goalId: "original", revision: 1 };
      const old = { ...base, objective: "before" };
      const desktop = new SessionManager(storage);
      if (action !== "create") expect(manager.saveActiveGoal(state, old)).toBe(true);
      const updated = { ...base, goalId: "new", objective: "desktop" };
      let winner: typeof state.goalLifecycle;
      // Write through another manager after Engine's last read. For a create,
      // interleave earlier, while the engine yields after the queue-head check.
      const write = () => {
        const fresh = desktop.readSessionState(id)!;
        if (action === "clear") expect(desktop.clearActiveGoal(id, base)).toBe(true);
        else if (action === "complete")
          expect(desktop.saveGoalTerminal(fresh, old, "completed")).toBe(true);
        else if (action === "edit" || action === "continue")
          expect(
            desktop.updateActiveGoal(id, {
              objective: "edited",
              expectedGoalId: base.goalId,
              expectedRevision: 1,
            }),
          ).toBeDefined();
        else expect(desktop.saveActiveGoal(fresh, updated, { replaceCurrent: true })).toBe(true);
        winner = desktop.readSessionState(id)!.goalLifecycle;
      };
      const save = manager.saveActiveGoal.bind(manager);
      manager.saveActiveGoal = (...args) => {
        if (!winner) write();
        return save(...args);
      };
      calls = 0;
      const events: string[] = [];
      const session = new ChatSession({ id, engine });
      const turn = session.enqueueTurn("phone", {
        clientMessageId: "operation",
        sessionInputToken: "reservation",
        ...(action === "continue"
          ? { goalContinuation: base }
          : { goal: "phone", mobileGoalBase: action === "create" ? null : base }),
        onStream: (event) => events.push(event.type),
      });
      if (action === "create") write();
      const result = await turn;
      expect(winner).toBeDefined();
      expect(new SessionManager(storage).readSessionState(id)!.goalLifecycle).toEqual(winner!);
      expect(result).toMatchObject({ reason: "model_error", turnCount: 0 });
      expect(result.text).toContain("Goal");
      const replay = await session.enqueueTurn("phone", { clientMessageId: "operation" });
      expect(replay.replayed).toBe(true);
      expect(events).not.toContain("goal_set");
      expect(calls).toBe(0);
    } finally {
      await engine.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it.each(["create", "continue", "replace"])(
  "admits a matching native mobile Goal exactly once for %s",
  async (action) => {
    const cwd = mkdtempSync(join(tmpdir(), "goal-admit-"));
    const storage = join(cwd, "sessions");
    const engine = new NativeEngine({
      cwd,
      sessionStorageDir: storage,
      headless: true,
      maxTurns: 1,
      llm: { provider, model: "fixture", apiKey: "fixture" } as never,
    });
    try {
      const id = "native";
      const base = { goalId: "old", revision: 1 };
      const manager = engine.getSessionManager();
      if (action !== "create") {
        const { state } = manager.create(cwd, "fixture", provider, id);
        expect(manager.saveActiveGoal(state, { ...base, objective: "old" })).toBe(true);
      }
      const chat = new ChatSession({ id, engine });
      calls = 0;
      const options = {
        sessionInputToken: "reserved",
        clientMessageId: "operation",
        ...(action === "continue"
          ? { goalContinuation: base }
          : { goal: "phone", mobileGoalBase: action === "create" ? null : base }),
      };
      await chat.enqueueTurn("phone", options);
      const count = calls;
      expect(count).toBeGreaterThan(0);
      const cold = new SessionManager(storage);
      const saved = cold.readSessionState(id)!.goalLifecycle!;
      expect(saved.config.objective).toBe(action === "continue" ? "old" : "phone");
      expect(saved.goalId === base.goalId).toBe(action === "continue");
      const replay = await chat.enqueueTurn("phone", { clientMessageId: "operation" });
      expect(replay.replayed).toBe(true);
      expect(calls).toBe(count);
      expect(cold.readSessionState(id)?.goalLifecycle).toEqual(saved);
      expect(
        cold
          .resume(id)
          .transcript.getEvents("message")
          .filter((row) => row.data.clientMessageId === "operation"),
      ).toHaveLength(1);
    } finally {
      await engine.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it("a Host run may require that no Goal exists, but needs a reservation to replace one", () => {
  const run = { sessionId: "s", clientMessageId: "m", task: "go", goal: "go" };
  const none = () => undefined;
  expect(runOptions({ ...run, mobileGoalBase: null }, none)).toMatchObject({
    mobileGoalBase: null,
  });
  const base = { goalId: "g", revision: 1 };
  expect(() => runOptions({ ...run, mobileGoalBase: base }, none)).toThrow("Invalid mobile Goal");
});

it("a failed conditional Goal does not borrow prior turns or enter the next model prompt", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "goal-retry-"));
  const storage = join(cwd, "sessions");
  const id = "existing";
  const engine = new NativeEngine({
    cwd,
    sessionStorageDir: storage,
    headless: true,
    maxTurns: 1,
    llm: { provider, model: "fixture", apiKey: "fixture" } as never,
  });
  try {
    const session = new ChatSession({ id, engine });
    const previous = await session.enqueueTurn("previous ordinary user input", {});
    expect(previous.turnCount).toBe(1);
    const desktop = new SessionManager(storage);
    const manager = engine.getSessionManager();
    const save = manager.saveActiveGoal.bind(manager);
    manager.saveActiveGoal = (...args) => {
      manager.saveActiveGoal = save;
      expect(
        desktop.saveActiveGoal(desktop.readSessionState(id)!, {
          objective: "desktop",
          goalId: "other",
          revision: 1,
          paused: true,
        }),
      ).toBe(true);
      return save(...args);
    };
    const totals = desktop.readSessionState(id)!.tokenUsage;
    expect(totals.totalTokens).toBeGreaterThan(0);
    const text = "UNAPPLIED_GOAL_SENTINEL";
    prompts.length = calls = 0;
    const failed = await session.enqueueTurn(text, {
      goal: text,
      mobileGoalBase: null,
      clientMessageId: "loser",
      // Mimi's delegations carry no reserved input token.
    });
    const replay = await session.enqueueTurn(text, { clientMessageId: "loser" });
    expect(calls).toBe(0);
    expect(replay).toMatchObject({ ...failed, replayed: true });
    expect(failed.usage.totalTokens).toBe(0);
    expect(replay.usage.totalTokens).toBe(0);
    expect(desktop.readSessionState(id)!.tokenUsage).toEqual(totals);
    expect(desktop.readActiveGoal(id)?.goalId).toBe("other");
    await session.enqueueTurn("unrelated next input", { clientMessageId: "next" });
    expect(prompts.length).toBeGreaterThan(0);
    const cold = new SessionManager(storage).resume(id).transcript;
    expect(cold.hasClientMessageId("loser")).toBe(true);
    expect({
      turns: failed.turnCount,
      receipt: cold.findRunResultByClientMessageId("loser")?.turnCount,
      leaked: prompts.some((p) => p.includes(text)),
      cold: JSON.stringify(cold.toMessages()).includes(text),
    }).toEqual({ turns: 0, receipt: 0, leaked: false, cold: false });
    expect(failed.reason).toBe("model_error");
    // The ordinary message resumed the paused Goal, which then used up its one turn.
    expect(desktop.readSessionState(id)?.goalLifecycle).toMatchObject({
      goalId: "other",
      revision: 2,
      terminal: { reason: "max_turns_exhausted" },
    });
    const retry = await session.enqueueTurn(text, {
      goal: text,
      mobileGoalBase: null,
      clientMessageId: "new-intent",
      sessionInputToken: "fresh",
    });
    expect(retry.turnCount).toBe(1);
    expect(desktop.readSessionState(id)?.goalLifecycle?.config.objective).toBe(text);
    expect(
      desktop
        .resume(id)
        .transcript.toMessages()
        .filter((m) => m.content === text),
    ).toHaveLength(1);
  } finally {
    await engine.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
});
