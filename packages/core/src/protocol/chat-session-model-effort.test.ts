import { describe, expect, it } from "bun:test";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { ChatSession } from "./chat-session.js";
import type { Engine, EngineResult } from "../engine/engine.js";

function fakeEngine() {
  const switched: Array<{ key: string; opts?: { persist?: boolean; effort?: string } }> = [];
  let release!: () => void;
  let started!: () => void;
  const runStarted = new Promise<void>((resolve) => (started = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const engine = createFakeEngine({
    switchModel(key: string, opts?: { persist?: boolean; effort?: string }) {
      switched.push({ key, opts });
      return { key, model: key } as never;
    },
    resetSessionUsage() {},
    resolveModelEntry: (key: string) => ({ key, model: key }) as never,
    getModelPool: () => ({ get: (key: string) => ({ key, model: key }) as never }),
    async run(): Promise<EngineResult> {
      started();
      await gate;
      return {
        text: "ok",
        reason: "completed",
        sessionId: "s",
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  }) as Engine;
  return { engine, switched, release, runStarted };
}

describe("ChatSession model switch carries an explicit effort", () => {
  it("passes the effort to the engine when idle, per-session only", () => {
    const { engine, switched } = fakeEngine();
    new ChatSession({ id: "s", engine }).requestModelSwitch("gpt-5", "high");
    expect(switched).toEqual([{ key: "gpt-5", opts: { persist: false, effort: "high" } }]);
  });

  it("keeps the effort with its model across a deferred run-boundary switch", async () => {
    const { engine, switched, release, runStarted } = fakeEngine();
    const session = new ChatSession({ id: "s", engine });
    const turn = session.enqueueTurn("work", {});
    await runStarted;
    session.requestModelSwitch("gpt-5", "low");
    expect(switched).toEqual([]);
    release();
    await turn;
    expect(switched).toEqual([{ key: "gpt-5", opts: { persist: false, effort: "low" } }]);
  });

  it("a later switch without effort does not inherit an earlier one", () => {
    const { engine, switched } = fakeEngine();
    const session = new ChatSession({ id: "s", engine });
    session.requestModelSwitch("gpt-5", "high");
    session.requestModelSwitch("gpt-5");
    expect(switched[1]).toEqual({ key: "gpt-5", opts: { persist: false } });
  });

  it("binds a busy run's selection to its own entry; a usage reset failure does not reject it", async () => {
    const { engine, switched, release, runStarted } = fakeEngine();
    (engine as any).resetSessionUsage = () => {
      throw new Error("usage window unavailable");
    };
    const session = new ChatSession({ id: "s", engine });
    const first = session.enqueueTurn("work", {});
    await runStarted;
    const modelSelection = session.selectRunModel("gpt-5", "high");
    expect(modelSelection).toEqual({ key: "gpt-5", effort: "high" });
    expect(switched).toEqual([]);
    const second = session.enqueueTurn("next", { modelSelection });
    release();
    await first;
    expect((await second).reason).toBe("completed");
    expect(switched).toEqual([{ key: "gpt-5", opts: { persist: false, effort: "high" } }]);
  });
});
