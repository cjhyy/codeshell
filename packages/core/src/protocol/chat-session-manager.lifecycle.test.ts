import { createFakeEngine } from "../testing/create-fake-engine.js";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engine, EngineResult } from "../engine/engine.js";
import type { EngineRuntime } from "../engine/runtime.js";
import { MemoryClosureScheduler } from "../services/memory-closure.js";
import { SessionManager } from "../session/session-manager.js";
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import { backgroundJobRegistry } from "../tool-system/builtin/background-jobs.js";
import { CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT, ChatSessionManager } from "./chat-session-manager.js";

function result(sessionId: string): EngineResult {
  return {
    text: "ok",
    reason: "completed",
    sessionId,
    turnCount: 1,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ChatSessionManager serialized lifecycle", () => {
  it("shutdown awaits an already evicted Engine and rejects new Session acquisition", async () => {
    const release = deferred();
    let disposed = false;
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          getSessionManager: undefined,
          prepareSessionCloseFinalization: undefined,

          isHeadless: () => false,
          async dispose() {
            await release.promise;
            disposed = true;
          },
        }),
    });
    await manager.getOrCreate("evicted", {});
    const individual = manager.close("evicted");
    expect(manager.get("evicted")).toBeUndefined();
    let closed = false;
    const shutdown = manager.closeAllAsync();
    expect(manager.closeAllAsync()).toBe(shutdown);
    void shutdown.then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    await expect(manager.getOrCreate("late", {})).rejects.toThrow("closed");
    release.resolve();
    await Promise.all([individual, shutdown]);
    expect(disposed).toBe(true);
    expect(closed).toBe(true);
  });

  it("sweeps an outdated idle Engine while pending approvals and quick chats keep theirs", async () => {
    const outdated = new Set<Engine>();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      isEngineOutdated: (engine) => outdated.has(engine),
      engineFactory: () =>
        createFakeEngine({
          dispose: undefined,
          getSessionManager: undefined,
          prepareSessionCloseFinalization: undefined,
          restoreSessionModel: undefined,
          isHeadless: () => false,
        }),
    });
    try {
      const idle = await manager.getOrCreate("idle", {});
      const waiting = await manager.getOrCreate("waiting", {});
      const quick = await manager.getOrCreate("qchat-live", {});
      for (const session of [idle, waiting, quick]) outdated.add(session.engine);
      waiting.pendingApprovals.set("decision", {} as never);
      manager.sweepIdle();
      expect(manager.get("idle")).toBeUndefined();
      expect((await manager.getOrCreate("idle", {})).engine).not.toBe(idle.engine);
      expect(await manager.getOrCreate("waiting", {})).toBe(waiting);
      expect(manager.get("qchat-live")).toBe(quick);
      waiting.pendingApprovals.clear();
      manager.sweepIdle();
      expect((await manager.getOrCreate("waiting", {})).engine).not.toBe(waiting.engine);
    } finally {
      await manager.closeAllAsync();
    }
  });

  it("keeps the Session its Host has on screen and releases the others when asked for room", async () => {
    const manager = new ChatSessionManager({
      runtime: {} as never,
      keepResident: (sessionId) => sessionId === "on-screen",
      engineFactory: () =>
        createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          dispose: undefined,
          getSessionManager: undefined,
          prepareSessionCloseFinalization: undefined,
          isHeadless: () => false,
        }),
    });
    try {
      const shown = await manager.getOrCreate("on-screen", {});
      const left = await manager.getOrCreate("left", {});
      const recent = await manager.getOrCreate("recent", {});
      shown.lastActivityAt = left.lastActivityAt = Date.now() - 60 * 60_000;
      recent.lastActivityAt = Date.now() - 60_000;

      manager.sweepIdle();
      expect(manager.get("on-screen")).toBe(shown);
      expect(manager.get("left")).toBeUndefined();
      expect(manager.get("recent")).toBe(recent);

      manager.sweepIdle(0);
      expect(manager.get("on-screen")).toBe(shown);
      expect(manager.get("recent")).toBeUndefined();
    } finally {
      await manager.closeAllAsync();
    }
  });

  it("keeps a Quick Chat Engine resident until its owner explicitly closes it", async () => {
    let engines = 0;
    const manager = new ChatSessionManager({
      runtime: {} as never,
      idleTtlMs: 0,
      engineFactory: () => {
        engines += 1;
        return createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          dispose: undefined,
          getSessionManager: undefined,
          prepareSessionCloseFinalization: undefined,
          isHeadless: () => false,
        });
      },
    });

    const session = await manager.getOrCreate("qchat-owner-lifecycle", {} as never);
    session.lastActivityAt = 0;
    manager.sweepIdle();
    await Promise.resolve();

    expect(manager.get("qchat-owner-lifecycle")).toBe(session);
    expect(manager.sessionCount()).toBe(1);
    expect(engines).toBe(1);

    await manager.close("qchat-owner-lifecycle");
    expect(manager.get("qchat-owner-lifecycle")).toBeUndefined();
  });

  it("an idle unload keeps a persisted Quick Chat's history; its owner deletes it on close", async () => {
    const storageDir = mkdtempSync(join(tmpdir(), "chat-ephemeral-close-"));
    tempDirs.push(storageDir);
    const sid = "qchat-idle-unload";
    const creator = new SessionManager(storageDir);
    creator
      .create("/tmp/project", "model", "provider", sid)
      .transcript.appendMessage("user", "kept");

    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          dispose: undefined,
          prepareSessionCloseFinalization: undefined,
          getSessionManager: () => new SessionManager(storageDir),
        }),
    });
    const probe = new SessionManager(storageDir);
    expect(existsSync(join(storageDir, sid, "state.json"))).toBe(true);

    await manager.getOrCreate(sid, {});
    await manager.unloadIdleSession(sid);
    expect(manager.get(sid)).toBeUndefined();
    expect(probe.exists(sid)).toBe(true);
    const messages = () =>
      probe
        .resume(sid)
        .transcript.getEvents("message")
        .map((event) => event.data.content);
    expect(messages()).toEqual(["kept"]);

    // Closing the Engine does not delete files: Desktop's owner removes the
    // directory and Host rows together when the panel closes.
    await manager.close(sid);
    expect(messages()).toEqual(["kept"]);
  });

  it("an explicit close still forgets a process-local ephemeral run", async () => {
    const storageDir = mkdtempSync(join(tmpdir(), "chat-ephemeral-close-"));
    tempDirs.push(storageDir);
    const sid = "panel-task-local";
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          dispose: undefined,
          prepareSessionCloseFinalization: undefined,
          getSessionManager: () => new SessionManager(storageDir),
        }),
    });
    const probe = new SessionManager(storageDir);
    probe.create("/tmp/project", "model", "provider", sid, null, undefined, "work", true);
    expect(probe.exists(sid)).toBe(true);
    expect(existsSync(join(storageDir, sid))).toBe(false);

    await manager.getOrCreate(sid, {});
    await manager.close(sid);

    expect(probe.exists(sid)).toBe(false);
    expect(() => probe.resume(sid)).toThrow();
  });

  it("bounds closed-session tombstones and evicts the oldest id", async () => {
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => ({}) as Engine,
    });

    for (let i = 0; i <= CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT; i++) {
      await manager.close(`closed-${i}`);
    }

    expect(manager.isClosed("closed-0")).toBe(false);
    expect(manager.isClosed(`closed-${CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT}`)).toBe(true);
  });
  it("fences a closing Engine's late save before reopening the same sid", async () => {
    const storageDir = mkdtempSync(join(tmpdir(), "chat-generation-fence-"));
    tempDirs.push(storageDir);
    const sid = "same-sid";
    const seed = new SessionManager(storageDir);
    seed.create("/tmp/project", "model", "provider", sid);

    const oldRunStarted = deferred();
    const releaseOldRun = deferred();
    const staleSaveResults: boolean[] = [];
    let engineNumber = 0;
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => {
        const number = ++engineNumber;
        const sessions = new SessionManager(storageDir);
        const engine = createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          dispose: undefined,
          prepareSessionCloseFinalization: undefined,

          getSessionManager: () => sessions,
          isHeadless: () => false,
          async run(): Promise<EngineResult> {
            const bundle = sessions.resume(sid);
            if (number === 1) {
              oldRunStarted.resolve();
              await releaseOldRun.promise;
              bundle.state.title = "stale old engine";
              staleSaveResults.push(sessions.saveState(bundle.state));
            } else {
              bundle.state.title = "fresh new engine";
              sessions.saveState(bundle.state);
            }
            return result(sid);
          },
        });
        return engine;
      },
    });

    const oldSession = await manager.getOrCreate(sid, {} as never);
    const oldTurn = oldSession.enqueueTurn("old", {});
    await oldRunStarted.promise;

    const closing = manager.close(sid);
    const reopening = manager.getOrCreate(sid, {} as never);
    let reopened = false;
    void reopening.then(() => {
      reopened = true;
    });
    await Promise.resolve();
    expect(reopened).toBe(false);

    releaseOldRun.resolve();
    await oldTurn;
    await closing;
    const newSession = await reopening;
    await newSession.enqueueTurn("new", {});

    expect(staleSaveResults).toEqual([false]);
    expect(seed.resume(sid).state.title).toBe("fresh new engine");
    expect(engineNumber).toBe(2);
  });

  it("keeps the live Map entry until the active run settles", async () => {
    const started = deferred();
    const release = deferred();
    let engines = 0;
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => {
        engines += 1;
        return createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          dispose: undefined,
          getSessionManager: undefined,
          prepareSessionCloseFinalization: undefined,

          isHeadless: () => false,
          async run(): Promise<EngineResult> {
            started.resolve();
            await release.promise;
            return result("settle-sid");
          },
        });
      },
    });
    const session = await manager.getOrCreate("settle-sid", {} as never);
    const turn = session.enqueueTurn("work", {});
    await started.promise;

    const closing = manager.close("settle-sid");
    expect(manager.get("settle-sid")).toBe(session);
    expect(manager.sessionCount()).toBe(1);

    release.resolve();
    await turn;
    await closing;
    expect(manager.get("settle-sid")).toBeUndefined();
    expect(manager.sessionCount()).toBe(0);

    await manager.getOrCreate("settle-sid", {} as never);
    expect(engines).toBe(2);
  });

  it("preserves ordinary close-open-run serialization", async () => {
    const runs: number[] = [];
    let engines = 0;
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => {
        const number = ++engines;
        return createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          dispose: undefined,
          getSessionManager: undefined,
          prepareSessionCloseFinalization: undefined,

          isHeadless: () => false,
          async run(): Promise<EngineResult> {
            runs.push(number);
            return result("serial-sid");
          },
        });
      },
    });

    const first = await manager.getOrCreate("serial-sid", {} as never);
    await first.enqueueTurn("first", {});
    await manager.close("serial-sid");
    const second = await manager.getOrCreate("serial-sid", {} as never);
    await second.enqueueTurn("second", {});

    expect(runs).toEqual([1, 2]);
    expect(manager.get("serial-sid")).toBe(second);
  });

  it("holds queued turns behind an exclusive summary operation", async () => {
    const summaryStarted = deferred();
    const releaseSummary = deferred();
    const order: string[] = [];
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          getSessionManager: undefined,

          isHeadless: () => false,
          async run(): Promise<EngineResult> {
            order.push("turn");
            return result("exclusive-sid");
          },
        }),
    });
    const session = await manager.getOrCreate("exclusive-sid", {} as never);

    const summary = session.runExclusive(async () => {
      order.push("summary-start");
      summaryStarted.resolve();
      await releaseSummary.promise;
      order.push("summary-end");
    });
    await summaryStarted.promise;
    const turn = session.enqueueTurn("queued-during-summary", {});
    await Promise.resolve();

    expect(session.isBusy()).toBe(true);
    expect(session.queueDepth()).toBe(1);
    expect(order).toEqual(["summary-start"]);

    releaseSummary.resolve();
    await summary;
    await turn;
    expect(order).toEqual(["summary-start", "summary-end", "turn"]);
  });

  it("applies a model switch requested during exclusive work before the queued run", async () => {
    const summaryStarted = deferred();
    const releaseSummary = deferred();
    const order: string[] = [];
    let activeModel = "old";
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          getSessionManager: undefined,

          isHeadless: () => false,
          resolveModelEntry: (key: string) => ({ key, model: key }),
          getModelPool: () => ({
            get: (key: string) => ({ key, model: key }),
          }),
          switchModel(key: string) {
            activeModel = key;
            order.push(`switch:${key}`);
            return { key, model: key };
          },
          resetSessionUsage() {},
          async run(): Promise<EngineResult> {
            order.push(`run:${activeModel}`);
            return result("exclusive-model-sid");
          },
        }),
    });
    const session = await manager.getOrCreate("exclusive-model-sid", {} as never);

    const summary = session.runExclusive(async () => {
      summaryStarted.resolve();
      await releaseSummary.promise;
    });
    await summaryStarted.promise;
    session.requestModelSwitch("new");
    const turn = session.enqueueTurn("queued-during-summary", {});

    releaseSummary.resolve();
    await summary;
    await turn;

    expect(order).toEqual(["switch:new", "run:new"]);

    await session.runExclusive(async () => {
      session.requestModelSwitch("newest");
    });
    expect(order).toEqual(["switch:new", "run:new", "switch:newest"]);
  });
});

describe("a Session whose plugins changed", () => {
  /** A manager whose Engines remember which plugins they were built with. */
  function harness(runtime: Partial<EngineRuntime> = {}) {
    const engines = new Map<Engine, number>();
    const h = {
      plugins: 1,
      loading: undefined as Promise<void> | undefined,
      buildError: undefined as Error | undefined,
      /** Every turn that ran, with the plugins of the Engine it ran on. */
      runs: [] as [task: string, plugins: number][],
      released: [] as number[],
      manager: new ChatSessionManager({
        runtime: runtime as EngineRuntime,
        beforeSession: () => h.loading,
        isEngineOutdated: (engine) => engines.get(engine) !== h.plugins,
        engineFactory: () => {
          if (h.buildError) throw h.buildError;
          const plugins = h.plugins;
          const engine = createFakeEngine({
            getConfig: () => ({}),
            restoreSessionModel: () => {},
            getSessionManager: undefined,
            prepareSessionCloseFinalization: undefined,
            isHeadless: () => false,
            switchModel: () => ({}) as never,
            resetSessionUsage: () => {},
            async run(task, options) {
              h.runs.push([task, plugins]);
              return result(options!.sessionId!);
            },
            dispose: async () => void h.released.push(plugins),
          });
          engines.set(engine, plugins);
          return engine;
        },
      }),
    };
    return h;
  }

  afterEach(() => {
    asyncAgentRegistry.reset();
    backgroundJobRegistry.reset();
  });

  it.each(["nothing else going on", "a Quick Chat", "an open question", "a running job"])(
    "starts its next turn with the new ones (%s)",
    async (having) => {
      const h = harness();
      const id = having === "a Quick Chat" ? "qchat-plugins" : "plugins";
      const session = await h.manager.getOrCreate(id, {});
      if (having === "an open question") session.pendingApprovals.set("question", {} as never);
      if (having === "a running job") backgroundJobRegistry.start("job", id, "Rendering");
      await session.enqueueTurn("before", {});

      h.plugins = 2;
      expect(await h.manager.getOrCreate(id, {})).toBe(session);
      await session.enqueueTurn("after", {});

      expect(h.runs).toEqual([
        ["before", 1],
        ["after", 2],
      ]);
      expect(h.released).toEqual([1]);
      expect(session.pendingApprovals.has("question")).toBe(having === "an open question");
      expect(backgroundJobRegistry.hasRunningForSession(id)).toBe(having === "a running job");
    },
  );

  it("releases the lead after all member turns settle, including rejected or cancelled turns", async () => {
    const { manager } = harness();
    const lead = await manager.getOrCreate("team-lead", {});
    const first = Promise.withResolvers<EngineResult>();
    const last = Promise.withResolvers<EngineResult>();
    lead.trackMemberTurn(first.promise);
    lead.trackMemberTurn(last.promise);
    expect(lead.isBusy()).toBe(false);
    first.resolve(result("first"));
    await first.promise;
    manager.sweepIdle(0);
    expect(manager.get(lead.id)).toBe(lead);
    await expect(manager.unloadIdleSession(lead.id)).rejects.toThrow("not idle");
    last.reject(new Error("cancelled"));
    await expect(last.promise).rejects.toThrow("cancelled");
    await manager.unloadIdleSession(lead.id);
    expect(manager.get(lead.id)).toBeUndefined();
  });

  it("closing a lead never transfers an old member's hold to a reopened Session", async () => {
    const { manager } = harness();
    const original = await manager.getOrCreate("team-lead", {});
    const old = Promise.withResolvers<EngineResult>();
    original.trackMemberTurn(old.promise);
    await manager.close(original.id);
    const current = await manager.getOrCreate(original.id, {});
    expect(current.retainsEngine).toBe(false);
    const fresh = Promise.withResolvers<EngineResult>();
    current.trackMemberTurn(fresh.promise);
    old.resolve(result("old"));
    await old.promise;
    expect(current.retainsEngine).toBe(true);
    fresh.resolve(result("fresh"));
    await fresh.promise;
    await manager.unloadIdleSession(current.id);
  });

  it("keeps the Engine its sub-agent was started from until that one has ended", async () => {
    const h = harness();
    const session = await h.manager.getOrCreate("plugins", {});
    asyncAgentRegistry.register({
      agentId: "child",
      sessionId: "plugins",
      description: "child",
      status: "running",
      startedAt: Date.now(),
      abort() {},
    });

    h.plugins = 2;
    h.manager.sweepIdle();
    await expect(h.manager.unloadIdleSession("plugins")).rejects.toThrow("not idle");
    expect(h.manager.get("plugins")).toBe(session);
    await session.enqueueTurn("meanwhile", {});
    asyncAgentRegistry.markCompleted("child", "done");
    await session.enqueueTurn("after", {});

    expect(h.runs).toEqual([
      ["meanwhile", 1],
      ["after", 2],
    ]);
  });

  it("keeps the memory closure of its last turn when only the model is changed", async () => {
    const memoryClosures = new MemoryClosureScheduler({ idleMs: 20 });
    const h = harness({ memoryClosures });
    const session = await h.manager.getOrCreate("plugins", {});
    const reading = deferred();
    memoryClosures.schedule("plugins", () => reading.promise);

    h.plugins = 2;
    session.requestModelSwitch("other");
    await Bun.sleep(60);
    // It has begun, on the Engine that ended the turn it reads.
    expect(memoryClosures.hasPending("plugins")).toBe(true);
    expect(h.released).toEqual([]);
    reading.resolve();
    await memoryClosures.idle("plugins");
    await Bun.sleep(0);
    expect(h.released).toEqual([1]);
    memoryClosures.dispose();
  });

  it("waits for plugins that are still loading, in the order its runs came in", async () => {
    const h = harness();
    const session = await h.manager.getOrCreate("plugins", {});
    const loaded = deferred();
    h.loading = loaded.promise;
    const send = async (task: string) =>
      (await h.manager.getOrCreate("plugins", {})).enqueueTurn(task, {});
    const stop = new AbortController();
    const stopped = h.manager.getOrCreate("plugins", {}, { signal: stop.signal });
    const turns = [send("first"), send("second")];
    stop.abort(new Error("stopped"));
    await expect(stopped).rejects.toThrow("stopped");
    expect(session.isBusy()).toBe(false);

    h.plugins = 2;
    loaded.resolve();
    await Promise.all(turns);
    expect(h.runs).toEqual([
      ["first", 2],
      ["second", 2],
    ]);
  });

  it("refuses a turn no Engine can be built for, and says why", async () => {
    const h = harness();
    const session = await h.manager.getOrCreate("plugins", {});
    h.plugins = 2;
    h.buildError = new Error("settings are unreadable");
    await expect(session.enqueueTurn("next", {})).rejects.toThrow(
      /plugins changed.*settings are unreadable/,
    );
    h.buildError = undefined;
    await session.enqueueTurn("again", {});
    expect(h.runs).toEqual([["again", 2]]);
  });
});

describe("Stop policy across idle eviction", () => {
  function stoppedManager() {
    return new ChatSessionManager({
      runtime: {} as never,
      idleTtlMs: 0,
      engineFactory: () =>
        createFakeEngine({
          getSessionManager: undefined,
          prepareSessionCloseFinalization: undefined,
          isHeadless: () => false,
          async run(_task, options) {
            return result(options?.sessionId ?? "stopped");
          },
        }),
    });
  }
  it("holds Stop across host messages and clears it only for user input or explicit resume", async () => {
    const manager = stoppedManager();
    try {
      let session = await manager.getOrCreate("stopped", {});
      session.cancel();
      await manager.unloadIdleSession("stopped");
      session = await manager.getOrCreate("stopped", {}, { allowReopen: false });
      expect(session.wasCancelledSinceLastTurn()).toBe(true);
      await session.enqueueTurn("host context", { trigger: "host_message" });
      expect(session.wasCancelledSinceLastTurn()).toBe(true);
      await session.enqueueTurn("host reminder", { trigger: "user", injected: true });
      expect(session.wasCancelledSinceLastTurn()).toBe(true);
      await session.enqueueTurn("real answer", { trigger: "user" });
      expect(session.wasCancelledSinceLastTurn()).toBe(false);
      session.cancel();
      await manager.unloadIdleSession("stopped");
      await manager.close("stopped");
      session = await manager.getOrCreate("stopped", {}, { allowReopen: true });
      expect(session.wasCancelledSinceLastTurn()).toBe(false);
    } finally {
      await manager.closeAllAsync();
    }
  });
  it("retention capacity keeps the stopped owner resident and reports a failed explicit unload", async () => {
    const manager = stoppedManager();
    try {
      const session = await manager.getOrCreate("stopped", {});
      session.cancel();
      session.lastActivityAt = 0;
      const retained = (manager as any).evictedStops as Set<string>;
      for (let i = 0; i < CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT; i++) retained.add(`older-${i}`);
      manager.sweepIdle();
      expect(manager.get("stopped")).toBe(session);
      await expect(manager.unloadIdleSession("stopped")).rejects.toThrow("retention is full");
      expect(retained.size).toBe(CLOSED_CHAT_SESSION_TOMBSTONE_LIMIT);
      await manager.close("stopped");
      expect(manager.isClosed("stopped")).toBe(true);
    } finally {
      await manager.closeAllAsync();
    }
  });
});
