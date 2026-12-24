/** Real Engine startup controls: asynchronous hooks must not undo durable Goal CAS. */
import { afterAll, expect, test, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFixtureNetworkGuard } from "./helpers/network-fixture.js";

// Sandbox cannot run DiskManagement. Fixture only the external OS lookup;
// the real persistent identity reader still checks actual device/inode/birthtime.
const childProcess = await import("node:child_process");
const realExecFileSync = childProcess.execFileSync;
const diskInfo = spyOn(childProcess, "execFileSync").mockImplementation(((
  file: any,
  args: any,
  options: any,
) => {
  if (file === "/usr/sbin/diskutil")
    return `<plist><dict><key>VolumeUUID</key><string>11111111-2222-3333-4444-555555555555</string><key>DeviceNode</key><string>${args[2]}</string><key>MountPoint</key><string>/private/tmp</string></dict></plist>`;
  return realExecFileSync(file, args, options);
}) as any);
const network = installFixtureNetworkGuard(); // No origins allowed; installed before Engine import.
const { Engine } = await import("../packages/core/src/engine/engine.js");
const { PROVIDER_REGISTRY, registerProvider } =
  await import("../packages/core/src/llm/client-factory.js");
const { LLMClientBase } = await import("../packages/core/src/llm/client-base.js");
const { ChatSessionManager } =
  await import("../packages/core/src/protocol/chat-session-manager.js");
const { wakeSessionForBackgroundResults } =
  await import("../packages/core/src/protocol/background-result-wakeup.js");
const { backgroundShellManager } = await import("../packages/core/src/runtime/background-shell.js");
const { backgroundJobRegistry } =
  await import("../packages/core/src/tool-system/builtin/background-jobs.js");
const { notificationQueue } =
  await import("../packages/core/src/tool-system/builtin/agent-notifications.js");
const { ApprovalRouter } = await import("../packages/core/src/tool-system/permission.js");
afterAll(() => {
  network.restore();
  diskInfo.mockRestore();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const action of ["pause", "edit"] as const) {
  test(`waiting re-arm must preserve ${action} accepted during on_agent_start`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-goal-startup-"));
    const startEntered = deferred();
    const startRelease = deferred();
    const modelEntered = deferred();
    const modelRelease = deferred();
    const saved = new Map(PROVIDER_REGISTRY);
    let calls = 0;
    class FakeProvider extends LLMClientBase {
      protected initClient() {}
      async createMessage() {
        calls++;
        modelEntered.resolve();
        await modelRelease.promise;
        return {
          text: "fixture answer",
          toolCalls: [],
          stopReason: "stop",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        } as any;
      }
    }
    PROVIDER_REGISTRY.clear();
    registerProvider("openai", FakeProvider);
    const engine = new Engine({
      cwd,
      sessionStorageDir: join(cwd, "sessions"),
      llm: {
        provider: "openai",
        providerKind: "openai",
        model: "fixture",
        apiKey: "fixture",
        enableStreaming: false,
      },
      enabledBuiltinTools: [],
      maxTurns: 1,
      headless: true,
      permissionMode: "bypassPermissions",
      hooks: [
        {
          event: "on_agent_start",
          async handler() {
            startEntered.resolve();
            await startRelease.promise;
            return {};
          },
        },
      ],
    });
    let running: Promise<unknown> | undefined;
    try {
      const manager = engine.getSessionManager();
      const { state } = manager.create(cwd, "fixture", "openai", "startup-race");
      const goal = {
        objective: "original objective",
        goalId: "startup-goal",
        revision: 7,
        tokenBudget: 10000,
      };
      expect(manager.saveActiveGoal(state, goal)).toBe(true);
      expect(manager.markGoalWaiting(state, goal, "background")).toBe(true);
      running = engine.run("continue from background", {
        sessionId: state.sessionId,
        injected: true,
      });
      await Promise.race([
        startEntered.promise,
        running.then(() => {
          throw new Error("run ended before startup hook");
        }),
      ]);
      expect(calls).toBe(0);
      const updated = engine.updateGoal(state.sessionId, {
        ...(action === "pause" ? { paused: true } : { objective: "edited objective" }),
        expectedGoalId: goal.goalId,
        expectedRevision: 7,
      });
      expect(updated?.revision).toBe(8);
      expect(manager.readActiveGoal(state.sessionId)).toEqual(updated);
      startRelease.resolve();
      const outcome = await Promise.race([
        modelEntered.promise.then(() => "provider"),
        running.then(() => "settled"),
      ]);
      expect(outcome).toBe("settled");
      expect(calls).toBe(0);
      expect(await running).toMatchObject({
        reason: "aborted_streaming",
        turnCount: 0,
        text: expect.stringContaining(
          action === "pause"
            ? "automatic continuation held"
            : "retry with the current Goal version",
        ),
      });
      const actual = manager.readActiveGoal(state.sessionId);
      expect(actual).toEqual(updated);
      const stopping = engine.dispose();
      modelRelease.resolve();
      await running;
      await stopping;
      expect(manager.readActiveGoal(state.sessionId)).toEqual(updated);
    } finally {
      startRelease.resolve();
      modelRelease.resolve();
      await running?.catch(() => {});
      await engine.dispose();
      PROVIDER_REGISTRY.clear();
      for (const [key, provider] of saved) PROVIDER_REGISTRY.set(key, provider);
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test("saveActiveGoal with expected revision rejects a stale waiting snapshot", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "engine-goal-fence-"));
  const engine = new Engine({
    cwd,
    sessionStorageDir: join(cwd, "sessions"),
    llm: { provider: "openai", model: "fixture", apiKey: "fixture" },
    enabledBuiltinTools: [],
  });
  try {
    const manager = engine.getSessionManager();
    const { state } = manager.create(cwd, "fixture", "openai", "fenced");
    const goal = { objective: "original", goalId: "fenced-goal", revision: 7 };
    expect(manager.saveActiveGoal(state, goal)).toBe(true);
    expect(manager.markGoalWaiting(state, goal)).toBe(true);
    const updated = manager.updateActiveGoal(state.sessionId, {
      paused: true,
      expectedRevision: 7,
    });
    expect(
      manager.saveActiveGoal(state, goal, { expectedGoalId: goal.goalId, expectedRevision: 7 }),
    ).toBe(false);
    expect(manager.readActiveGoal(state.sessionId)).toEqual(updated?.goal);
  } finally {
    await engine.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("objective-only live edit must preserve previously extended token and time budgets", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "engine-goal-extend-edit-"));
  const entered = deferred();
  const release = deferred();
  const saved = new Map(PROVIDER_REGISTRY);
  class FakeProvider extends LLMClientBase {
    protected initClient() {}
    async createMessage() {
      entered.resolve();
      await release.promise;
      return {
        text: "fixture response",
        toolCalls: [],
        stopReason: "stop",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      } as any;
    }
  }
  PROVIDER_REGISTRY.clear();
  registerProvider("openai", FakeProvider);
  const engine = new Engine({
    cwd,
    sessionStorageDir: join(cwd, "sessions"),
    llm: {
      provider: "openai",
      providerKind: "openai",
      model: "fixture",
      apiKey: "fixture",
      enableStreaming: false,
    },
    enabledBuiltinTools: [],
    maxTurns: 1,
    headless: true,
    permissionMode: "bypassPermissions",
  });
  let running: Promise<unknown> | undefined;
  try {
    const sessionId = "extend-edit";
    engine.getSessionManager().create(cwd, "fixture", "openai", sessionId);
    running = engine.run("work on the goal", {
      sessionId,
      goal: { objective: "original objective", tokenBudget: 1000, timeBudgetMs: 600000 },
    });
    await Promise.race([
      entered.promise,
      running.then((result) => {
        throw new Error(`run ended before fake provider gate: ${JSON.stringify(result)}`);
      }),
    ]);
    const original = engine.getGoal(sessionId)!;
    expect(original).toBeDefined();
    const extended = engine.extendGoalRun({
      addTurns: 2,
      addTokenBudget: 5000,
      addTimeBudgetMs: 600000,
      addStopBlocks: 7,
    });
    expect(extended).toMatchObject({ tokenBudget: 6000, timeBudgetMs: 1200000 });
    // CONTROL: a repeated live query retains the extension before any edit.
    expect(engine.extendGoalRun({})).toEqual(extended);
    const edited = engine.updateGoal(sessionId, {
      objective: "edited objective only",
      expectedGoalId: original.goalId,
      expectedRevision: original.revision,
    });
    expect(edited?.objective).toBe("edited objective only");
    expect(edited?.revision).toBe((original.revision ?? 1) + 1);
    const actual = engine.extendGoalRun({});
    // CONTROL: all live extensions survive an objective edit; disk budgets remain original.
    expect(actual?.maxTurns).toBe(extended?.maxTurns);
    expect(actual?.maxStopBlocks).toBe(extended?.maxStopBlocks);
    expect(edited?.tokenBudget).toBe(1000); // Run-scoped extensions stay out of disk.
    expect(edited?.timeBudgetMs).toBe(600000);
    expect({ tokenBudget: actual?.tokenBudget, timeBudgetMs: actual?.timeBudgetMs }).toEqual({
      tokenBudget: extended?.tokenBudget,
      timeBudgetMs: extended?.timeBudgetMs,
    });
    const paused = engine.updateGoal(sessionId, { paused: true });
    expect(paused?.paused).toBe(true);
    engine.updateGoal(sessionId, { paused: false });
    expect(engine.extendGoalRun({})).toMatchObject({ tokenBudget: 1000, timeBudgetMs: 600000 });
  } finally {
    const disposed = engine.dispose();
    release.resolve();
    await running?.catch(() => {});
    await disposed;
    PROVIDER_REGISTRY.clear();
    for (const [key, provider] of saved) PROVIDER_REGISTRY.set(key, provider);
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const end of ["user stop", "process exit"] as const)
  test(`a Goal run ended by a ${end} records whether a later process may continue it`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-goal-driver-"));
    const saved = new Map(PROVIDER_REGISTRY);
    const entered = deferred();
    class HangingProvider extends LLMClientBase {
      protected initClient() {}
      async createMessage(request: any): Promise<any> {
        entered.resolve();
        await new Promise<void>((_resolve, reject) => {
          const abort = () =>
            reject(Object.assign(new Error("fixture request aborted"), { name: "AbortError" }));
          if (request.signal?.aborted) abort();
          else request.signal?.addEventListener("abort", abort, { once: true });
        });
      }
    }
    PROVIDER_REGISTRY.clear();
    registerProvider("openai", HangingProvider);
    const sessionStorageDir = join(cwd, "sessions");
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionStorageDir,
      engineFactory: (slice) =>
        new Engine({
          ...slice,
          cwd,
          sessionStorageDir,
          llm: {
            provider: "openai",
            providerKind: "openai",
            model: "fixture",
            apiKey: "fixture",
            enableStreaming: false,
          },
          enabledBuiltinTools: [],
          headless: false,
          maxTurns: 1,
          permissionMode: "bypassPermissions",
        }),
    });
    let running: Promise<unknown> | undefined;
    try {
      const session = await manager.getOrCreate("driven", {
        cwd,
        permissionMode: "bypassPermissions" as const,
      });
      const sessions = session.engine.getSessionManager();
      sessions.create(cwd, "fixture", "openai", "driven");
      const driver = () => sessions.readSessionState("driven")?.goalLifecycle?.driver;
      running = session.enqueueTurn("work", { cwd, goal: { objective: "render" } });
      void running.catch(() => {});
      await entered.promise;
      expect(driver()).toMatchObject({ pid: process.pid, continues: true });
      if (end === "user stop") {
        session.cancel();
        await running;
        await session.settled;
        expect(driver()).toBeUndefined();
      }
      await manager.closeAllAsync();
      expect(sessions.readSessionState("driven")?.goalLifecycle?.phase).toBe("active");
      if (end === "user stop") expect(driver()).toBeUndefined();
      else expect(driver()).toMatchObject({ pid: process.pid, continues: true });
    } finally {
      await manager.closeAllAsync().catch(() => {});
      await running?.catch(() => {});
      PROVIDER_REGISTRY.clear();
      for (const [key, provider] of saved) PROVIDER_REGISTRY.set(key, provider);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

test("a Goal the user stopped while its run was still starting never continues by itself", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "engine-goal-startup-stop-"));
  const saved = new Map(PROVIDER_REGISTRY);
  const starting = deferred();
  const release = deferred();
  let calls = 0;
  class UnusedProvider extends LLMClientBase {
    protected initClient() {}
    async createMessage(): Promise<any> {
      calls++;
      throw new Error("The stopped run reached the model");
    }
  }
  PROVIDER_REGISTRY.clear();
  registerProvider("openai", UnusedProvider);
  const engine = new Engine({
    cwd,
    sessionStorageDir: join(cwd, "sessions"),
    llm: {
      provider: "openai",
      providerKind: "openai",
      model: "fixture",
      apiKey: "fixture",
      enableStreaming: false,
    },
    enabledBuiltinTools: [],
    headless: false,
    maxTurns: 1,
    permissionMode: "bypassPermissions",
    hooks: [
      {
        event: "on_agent_start",
        async handler() {
          starting.resolve();
          await release.promise;
          return {};
        },
      },
    ],
  });
  let running: Promise<unknown> | undefined;
  try {
    const sessions = engine.getSessionManager();
    const { state } = sessions.create(cwd, "fixture", "openai", "startup-stop");
    sessions.saveActiveGoal(state, { objective: "render", goalId: "g", revision: 1 });
    const stop = new AbortController();
    // An injected turn is admitted only after its Goal was prepared.
    running = engine.run("continue", {
      sessionId: "startup-stop",
      injected: true,
      signal: stop.signal,
    });
    await starting.promise;
    engine.releaseGoalDriver("startup-stop");
    stop.abort();
    release.resolve();
    expect(await running).toMatchObject({ reason: "aborted_streaming" });
    expect(calls).toBe(0);
    const goal = sessions.readSessionState("startup-stop")!.goalLifecycle!;
    expect(goal.phase).toBe("active");
    expect(goal.driver).toBeUndefined();
  } finally {
    release.resolve();
    await running?.catch(() => {});
    await engine.dispose();
    PROVIDER_REGISTRY.clear();
    for (const [key, provider] of saved) PROVIDER_REGISTRY.set(key, provider);
    rmSync(cwd, { recursive: true, force: true });
  }
});

async function until(condition: () => boolean, label: string) {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Fixture timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

for (const evict of [false, true]) {
  test(`Stop must suppress a real shell completion ${evict ? "after idle eviction and cold rehydrate" : "while the ChatSession remains resident"}`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "engine-stop-idle-shell-"));
    const previousHome = process.env.CODE_SHELL_HOME;
    process.env.CODE_SHELL_HOME = cwd;
    notificationQueue.reset();
    backgroundJobRegistry.reset();
    const saved = new Map(PROVIDER_REGISTRY);
    const modelEntered = deferred();
    const events: any[] = [];
    let providerCalls = 0;
    let engineCount = 0;
    class FakeProvider extends LLMClientBase {
      protected initClient() {}
      async createMessage(request: any) {
        providerCalls++;
        if (providerCalls === 1) {
          modelEntered.resolve();
          // A real active Engine run is stopped by the real ChatSession signal.
          await new Promise<void>((_resolve, reject) => {
            const abort = () =>
              reject(Object.assign(new Error("fixture request aborted"), { name: "AbortError" }));
            if (request.signal?.aborted) abort();
            else request.signal?.addEventListener("abort", abort, { once: true });
          });
        }
        const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
        this.recordUsage(usage, request);
        return {
          text: "fixture background result received",
          toolCalls: [],
          stopReason: "stop",
          usage,
        } as any;
      }
    }
    PROVIDER_REGISTRY.clear();
    registerProvider("openai", FakeProvider);
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionStorageDir: join(cwd, "sessions"),
      idleTtlMs: 1,
      engineFactory: (slice) => {
        engineCount++;
        return new Engine({
          ...slice,
          cwd,
          sessionStorageDir: join(cwd, "sessions"),
          llm: {
            provider: "openai",
            providerKind: "openai",
            model: "fixture",
            apiKey: "fixture",
            enableStreaming: false,
          },
          enabledBuiltinTools: [],
          headless: false,
          maxTurns: 1,
          permissionMode: "bypassPermissions",
        });
      },
    });
    const sessionId = evict ? "stop-then-evict" : "stop-still-resident";
    const slice = { cwd, permissionMode: "bypassPermissions" as const };
    const session = await manager.getOrCreate(sessionId, slice);
    session.engine.getSessionManager().create(cwd, "fixture", "openai", sessionId);
    let running: Promise<unknown> | undefined;
    try {
      const shell = backgroundShellManager.spawnBackground({
        // The child remains alive across Stop/eviction; test releases it through
        // a local file instead of relying on wall-clock sleeps or a fake registry.
        command: "while [ ! -f release-shell ]; do sleep 0.05; done; printf 'fixture-complete\\n'",
        cwd,
        sessionId,
      });
      expect(shell.ok).toBe(true);
      if (!shell.ok) throw new Error(shell.error);
      expect(backgroundShellManager.get(shell.shellId)?.status).toBe("running");
      expect(backgroundJobRegistry.hasRunningForSession(sessionId)).toBe(false);

      running = session.enqueueTurn("Fixture foreground run to Stop", { cwd });
      await Promise.race([
        modelEntered.promise,
        running.then(() => {
          throw new Error("run ended before provider gate");
        }),
      ]);
      session.cancel();
      await running;
      await session.settled;
      expect(session.wasCancelledSinceLastTurn()).toBe(true);
      expect(session.isBusy()).toBe(false);
      const callsAtStop = providerCalls;
      expect(backgroundShellManager.get(shell.shellId)?.status).toBe("running");

      if (evict) {
        session.lastActivityAt = Date.now() - 60_000;
        manager.sweepIdle();
        await until(() => !manager.isClosing(sessionId), "idle disposal");
        expect(manager.get(sessionId)).toBeUndefined();
        expect(manager.isUnavailable(sessionId)).toBe(false);
        expect(backgroundShellManager.get(shell.shellId)?.status).toBe("running");
      }
      writeFileSync(join(cwd, "release-shell"), "finish");
      await until(
        () => notificationQueue.getSnapshot(sessionId).length > 0,
        "real shell completion notification",
      );
      expect(backgroundShellManager.get(shell.shellId)?.status).toBe("exited");
      expect(manager.sessionExistsOnDisk(sessionId, slice)).toBe(true);
      let coldStopFlag: boolean | undefined;
      const woke = await wakeSessionForBackgroundResults({
        sessionId,
        manager,
        notificationMailbox: notificationQueue,
        rehydrate: async (id) => {
          const cold = await manager.getOrCreate(id, slice, {
            allowReopen: false,
            restorePersistedModel: true,
          });
          coldStopFlag = cold.wasCancelledSinceLastTurn();
          return cold;
        },
        approvalRouter: new ApprovalRouter(),
        resolveWorkspace: async () => ({ cwd }),
        onStream: (event) => events.push(event),
      });
      const actual = {
        woke,
        providerCallsAfterStop: providerCalls - callsAtStop,
        pendingResults: notificationQueue.getSnapshot(sessionId).length,
        backgroundWakeStarted: events.some(
          (event) => event.type === "session_started" && event.trigger === "background_wake",
        ),
      };
      expect(engineCount).toBe(evict ? 2 : 1);
      if (evict) expect(coldStopFlag).toBe(true);
      expect(actual).toEqual({
        woke: false,
        providerCallsAfterStop: 0,
        pendingResults: 1,
        backgroundWakeStarted: false,
      });
      const current = manager.get(sessionId)!;
      await current.enqueueTurn("Read the queued shell result now", { cwd, trigger: "user" });
      expect(current.wasCancelledSinceLastTurn()).toBe(false);
      expect(providerCalls).toBeGreaterThan(callsAtStop);
    } finally {
      session.cancel();
      writeFileSync(join(cwd, "release-shell"), "finish");
      await running?.catch(() => {});
      await manager.closeAllAsync();
      backgroundShellManager._clear();
      notificationQueue.reset();
      backgroundJobRegistry.reset();
      PROVIDER_REGISTRY.clear();
      for (const [key, provider] of saved) PROVIDER_REGISTRY.set(key, provider);
      if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
      else process.env.CODE_SHELL_HOME = previousHome;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

for (const action of ["pause", "edit"] as const)
  test(`${action} during actual background wake preserves controls and executes only the latest Goal`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "goal-wake-hold-"));
    const saved = new Map(PROVIDER_REGISTRY);
    let calls = 0;
    let providerCalls = 0;
    const backgroundInput = "goal-admission-fixture-result";
    let starts = 0;
    const entered = deferred();
    const release = deferred();
    const events: any[] = [];
    class NoProvider extends LLMClientBase {
      protected initClient() {}
      async createMessage(request: any): Promise<any> {
        providerCalls++;
        const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
        this.recordUsage(usage, request);
        if (request.usagePurpose === "goal_judge") {
          // Goal objectives are consumed by the judge, not repeated in the
          // primary prompt's capability-only Goal tool guidance.
          expect(JSON.stringify(request)).toContain("latest objective");
          expect(JSON.stringify(request)).not.toContain("OLD_GOAL_OBJECTIVE_SENTINEL");
          return {
            text: JSON.stringify({
              met: true,
              waiting: false,
              blockedOnUser: false,
              gaps: "",
            }),
            toolCalls: [],
            stopReason: "stop",
            usage,
          };
        }
        if (request.usagePurpose === "title")
          return { text: "fixture", toolCalls: [], stopReason: "stop", usage };
        calls++;
        expect(action).toBe("edit");
        expect(
          request.messages.filter(
            (message: { role: string; content: unknown }) =>
              message.role === "user" && JSON.stringify(message.content).includes(backgroundInput),
          ),
        ).toHaveLength(1);
        expect(JSON.stringify(request)).not.toContain("OLD_GOAL_OBJECTIVE_SENTINEL");
        expect(engine.getGoal("wake-held")).toMatchObject({
          objective: "latest objective",
          revision: 8,
        });
        return {
          text: "done",
          toolCalls: [],
          stopReason: "stop",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      }
    }
    PROVIDER_REGISTRY.clear();
    registerProvider("openai", NoProvider);
    let engine: InstanceType<typeof Engine>;
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionStorageDir: join(cwd, "sessions"),
      engineFactory: () =>
        (engine = new Engine({
          cwd,
          sessionStorageDir: join(cwd, "sessions"),
          enabledBuiltinTools: [],
          maxTurns: 3,
          llm: {
            provider: "openai",
            providerKind: "openai",
            model: "fixture",
            apiKey: "fixture",
            enableStreaming: false,
          },
          hooks: [
            {
              event: "on_agent_start",
              async handler() {
                if (starts++ > 0) return {};
                entered.resolve();
                await release.promise;
                return {};
              },
            },
          ],
        })),
    });
    try {
      const session = await manager.getOrCreate("wake-held", { cwd });
      const state = session.engine
        .getSessionManager()
        .create(cwd, "fixture", "openai", session.id).state;
      const goal = { objective: "OLD_GOAL_OBJECTIVE_SENTINEL", goalId: "wake", revision: 7 };
      session.engine.getSessionManager().saveActiveGoal(state, goal);
      session.engine.getSessionManager().markGoalWaiting(state, goal, "background");
      const original = notificationQueue.enqueue(
        {
          agentId: "job",
          description: backgroundInput,
          finalText: "done",
          status: "completed",
          enqueuedAt: 1,
        },
        session.id,
      );
      const waking = wakeSessionForBackgroundResults({
        sessionId: session.id,
        manager,
        rehydrate: async () => session,
        approvalRouter: new ApprovalRouter(),
        resolveWorkspace: async () => ({ cwd }),
        onStream: (event) => events.push(event),
      });
      await Promise.race([
        entered.promise,
        waking.then(() => {
          throw new Error("wake ended before startup gate");
        }),
      ]);
      expect(providerCalls).toBe(0);
      expect(
        engine!.updateGoal("wake-held", {
          ...(action === "pause" ? { paused: true } : { objective: "latest objective" }),
          expectedGoalId: "wake",
          expectedRevision: 7,
        })?.revision,
      ).toBe(8);
      release.resolve();
      const woke = await waking;
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect({ woke, starts, calls }).toEqual({
        woke: action === "edit",
        starts: action === "edit" ? 2 : 1,
        calls: action === "edit" ? 1 : 0,
      });
      expect(calls).toBe(action === "edit" ? 1 : 0);
      if (action === "pause") expect(providerCalls).toBe(0);
      else expect(providerCalls).toBeGreaterThan(0);
      expect(starts).toBe(action === "edit" ? 2 : 1);
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(notificationQueue.getSnapshot(session.id)).toEqual(
        action === "pause" ? [original] : [],
      );
      if (action === "pause")
        expect(session.engine.getGoal(session.id)).toMatchObject({
          goalId: "wake",
          revision: 8,
          paused: true,
        });
      else
        expect(
          session.engine.getSessionManager().readSessionState(session.id)?.goalLifecycle,
        ).toMatchObject({
          goalId: "wake",
          revision: 8,
          phase: "terminal",
          config: { objective: "latest objective" },
        });
      const persisted = session.engine.getSessionManager().resume(session.id);
      const raw = persisted.transcript.getEvents();
      const attempts = raw.filter(
        (event) => event.type === "message" && event.data.pendingRunInput,
      );
      const admitted = raw.filter((event) => event.type === "run_input_admitted");
      expect(attempts).toHaveLength(action === "edit" ? 2 : 1);
      expect(new Set(attempts.map((event) => event.id)).size).toBe(attempts.length);
      expect(admitted.map((event) => event.data.inputEventId)).toEqual(
        action === "edit" ? [attempts[1].id] : [],
      );
      // Engine context (ledger snapshot, hook reminders) is history but not input.
      const injected = persisted.transcript
        .toConversationMessages()
        .filter((m) => m.role === "user");
      expect(injected.map((message) => message.content)).toEqual(
        action === "edit" ? [attempts[1].data.content] : [],
      );
      const { readOutputJournal } = await import("../packages/core/src/session/output-journal.js");
      const journal = readOutputJournal(join(cwd, "sessions"), session.id);
      expect(journal.status).toBe("ok");
      const inputs = journal.frames.filter((f) => f.event.type === "session_user_message");
      expect(inputs.map((frame) => frame.event.runId)).toEqual(
        action === "edit" ? [attempts[1].id] : [],
      );
      expect(
        journal.frames.some(
          (frame) =>
            frame.event.type === "turn_complete" &&
            frame.event.reason === "aborted_streaming" &&
            frame.event.runId === attempts[0].id,
        ),
      ).toBe(true);
    } finally {
      release.resolve();
      await manager.closeAllAsync();
      notificationQueue.reset();
      PROVIDER_REGISTRY.clear();
      for (const [name, provider] of saved) PROVIDER_REGISTRY.set(name, provider);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

const sameText = "admission-same-text";
const admissionProvider = "goal-admission-fixture";
const admissionRequests: any[] = [];
class AdmissionProvider extends LLMClientBase {
  protected initClient() {}
  async createMessage(request: any) {
    admissionRequests.push(request);
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    this.recordUsage(usage, request);
    const text =
      request.usagePurpose === "goal_judge"
        ? JSON.stringify({ met: true, waiting: false, blockedOnUser: false, gaps: "" })
        : "acknowledged";
    return {
      text,
      toolCalls: [],
      stopReason: "stop" as const,
      usage,
    };
  }
}

async function admissionFixture(
  run: (context: {
    chat: import("../packages/core/src/protocol/chat-session.js").ChatSession;
    storage: string;
    startup: { enter: () => Promise<void> };
  }) => Promise<void>,
) {
  const cwd = mkdtempSync(join(tmpdir(), "goal-admission-"));
  const storage = join(cwd, "sessions");
  const startup = { enter: async () => {} };
  const saved = new Map(PROVIDER_REGISTRY);
  admissionRequests.length = 0;
  PROVIDER_REGISTRY.clear();
  registerProvider(admissionProvider, AdmissionProvider);
  const manager = new ChatSessionManager({
    runtime: {} as never,
    sessionStorageDir: storage,
    engineFactory: () =>
      new Engine({
        cwd,
        sessionStorageDir: storage,
        enabledBuiltinTools: [],
        maxTurns: 1,
        llm: {
          provider: admissionProvider,
          model: "fixture",
          apiKey: "fixture",
          enableStreaming: false,
        } as any,
        hooks: [
          {
            event: "on_agent_start",
            async handler() {
              await startup.enter();
              return {};
            },
          },
        ],
      }),
  });
  try {
    const chat = await manager.getOrCreate("admission", { cwd });
    chat.engine.getSessionManager().create(cwd, "fixture", admissionProvider, chat.id);
    await run({ chat, storage, startup });
  } finally {
    await manager.closeAllAsync();
    PROVIDER_REGISTRY.clear();
    for (const [k, v] of saved) PROVIDER_REGISTRY.set(k, v);
    rmSync(cwd, { recursive: true, force: true });
  }
}

const { SessionManager } = await import("../packages/core/src/session/session-manager.js");
const { readOutputJournal } = await import("../packages/core/src/session/output-journal.js");
const { readFileSync } = await import("node:fs");

function checkAdmission(storage: string, attempts: number, inputs: number) {
  const id = "admission";
  const manager = new SessionManager(storage);
  const rows = readFileSync(join(storage, id, "transcript.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const pending = rows.filter((row) => row.type === "message" && row.data.pendingRunInput);
  const admitted = rows
    .filter((row) => row.type === "run_input_admitted")
    .map((row) => row.data.inputEventId);
  expect(pending).toHaveLength(attempts);
  expect(new Set(pending.map((row) => row.id)).size).toBe(attempts);
  expect(admitted).toEqual(pending.slice(attempts - inputs).map((row) => row.id));
  const journal = readOutputJournal(storage, id);
  expect(journal.status).toBe("ok");
  expect(
    journal.frames.filter((f) => f.event.type === "session_user_message").map((f) => f.event.runId),
  ).toEqual(admitted);
  for (const bundle of [manager.resume(id), manager.resumeForRun(id), manager.resumeForRun(id)]) {
    expect(
      bundle.transcript.toConversationMessages().filter((m) => m.role === "user"),
    ).toHaveLength(inputs);
  }
}

for (const control of [
  "repeat",
  "replace",
  "delete",
  "stop",
  "supersede",
  "after-ready",
] as const) {
  test(`real startup admission fences ${control}`, async () => {
    await admissionFixture(async ({ chat, storage, startup }) => {
      const external = new SessionManager(storage);
      const goal = { goalId: "current", revision: 1, objective: "first" };
      expect(external.saveActiveGoal(external.readSessionState(chat.id)!, goal)).toBe(true);
      let starts = 0;
      let successor: Promise<boolean> | undefined;
      const first = deferred(),
        release = deferred();
      startup.enter = async () => {
        starts++;
        if (starts === 1) {
          first.resolve();
          await release.promise;
        } else if (control === "repeat") {
          expect(
            external.updateActiveGoal(chat.id, { objective: "third", expectedRevision: 2 })?.goal
              .revision,
          ).toBe(3);
        }
      };
      const running = chat.enqueueGoalResumeTurn(goal, {
        onSteerReady: () => {
          if (control === "after-ready")
            external.updateActiveGoal(chat.id, { paused: true, expectedRevision: 1 });
        },
      });
      try {
        await Promise.race([
          first.promise,
          running.then(() => {
            throw Error("missing startup");
          }),
        ]);
        if (control === "stop") chat.cancel();
        if (control === "replace")
          expect(
            external.saveActiveGoal(
              external.readSessionState(chat.id)!,
              { ...goal, goalId: "other" },
              { replaceCurrent: true },
            ),
          ).toBe(true);
        if (control === "delete") expect(external.clearActiveGoal(chat.id, goal)).toBe(true);
        if (control === "repeat" || control === "supersede") {
          const updated = external.updateActiveGoal(chat.id, {
            objective: "second",
            expectedRevision: 1,
          })!;
          if (control === "supersede") successor = chat.enqueueGoalResumeTurn(updated.goal);
        }
      } finally {
        release.resolve();
      }
      const result = await running;
      if (successor) expect(await successor).toBe(true);
      await chat.settled;
      if (control !== "stop") expect(result).toBe(false);
      else expect(chat.wasCancelledSinceLastTurn()).toBe(true);
      const attempts = control === "repeat" || control === "supersede" ? 2 : 1;
      expect(starts).toBe(attempts);
      if (control === "supersede") expect(admissionRequests.length).toBeGreaterThan(0);
      else expect(admissionRequests).toHaveLength(0);
      checkAdmission(storage, attempts, control === "supersede" ? 1 : 0);
      if (control === "repeat") expect(external.readActiveGoal(chat.id)?.revision).toBe(3);
      if (control === "after-ready") expect(external.readActiveGoal(chat.id)?.paused).toBe(true);
    });
  });
}

test("a held first injection has an audit receipt but no preview, echo or cached input", async () => {
  await admissionFixture(async ({ chat, storage, startup }) => {
    const disk = new SessionManager(storage);
    const goal = { goalId: "hold", revision: 1, objective: "first" };
    expect(disk.saveActiveGoal(disk.readSessionState(chat.id)!, goal)).toBe(true);
    const entered = deferred(),
      release = deferred();
    startup.enter = async () => {
      entered.resolve();
      await release.promise;
    };
    const events: any[] = [];
    const opts = {
      injected: true,
      clientMessageId: "held-attempt",
      displayText: sameText,
      echoDisplayTextOnStart: true,
      onStream: (e: any) => events.push(e),
    };
    const running = chat.enqueueTurn(sameText, opts);
    try {
      await Promise.race([
        entered.promise,
        running.then(() => {
          throw Error("missing startup");
        }),
      ]);
      expect(disk.updateActiveGoal(chat.id, { paused: true })?.goal.paused).toBe(true);
    } finally {
      release.resolve();
    }
    const held = await running;
    expect(held).toMatchObject({ reason: "aborted_streaming", turnCount: 0 });
    expect(await chat.enqueueTurn(sameText, opts)).toMatchObject({
      replayed: true,
      runId: held.runId,
      turnCount: 0,
    });
    expect(admissionRequests).toHaveLength(0);
    checkAdmission(storage, 1, 0);
    expect({
      preview: disk.readSessionState(chat.id)?.summary,
      echo: events.filter((e) => e.type === "session_user_message"),
    }).toEqual({ preview: undefined, echo: [] });
    expect(
      disk.resume(chat.id).transcript.findRunResultByClientMessageId("held-attempt")?.runId,
    ).toBe(held.runId);
    expect(disk.clearActiveGoal(chat.id, { goalId: "hold", revision: 2 })).toBe(true);
    // Reuse the very same bytes, never the failed operation id.
    for (const [i, injected] of [false, false, true, true].entries()) {
      const clientMessageId = "next-" + i;
      admissionRequests.length = 0;
      const result = await chat.enqueueTurn(sameText, {
        ...opts,
        injected,
        clientMessageId,
        trigger: "user",
      });
      expect(result.turnCount).toBe(1);
      const prompts = admissionRequests.filter(
        (r) => r.usagePurpose !== "title" && r.usagePurpose !== "goal_judge",
      );
      expect(prompts).toHaveLength(1);
      expect(
        prompts[0].messages.filter((m: any) => m.role === "user" && m.content === sameText),
      ).toHaveLength(i + 1);
      expect(
        events.filter(
          (e) => e.type === "session_user_message" && e.clientMessageId === clientMessageId,
        ),
      ).toHaveLength(1);
    }
    const cold = new SessionManager(storage).resume(chat.id).transcript;
    expect(cold.toConversationMessages().filter((m) => m.role === "user")).toHaveLength(4);
    expect(cold.toMessagesWithIndex().liveIndexByClientMessageId.has("held-attempt")).toBe(false);
    expect(
      readOutputJournal(storage, chat.id).frames.filter(
        (f) => f.event.type === "session_user_message",
      ),
    ).toHaveLength(4);
  });
});

for (const point of ["before", "after"] as const) {
  test(`process exit ${point} admission preserves the exact prefix and cannot replay a missing receipt`, async () => {
    await admissionFixture(async ({ chat, storage }) => {
      const fixture = join(import.meta.dir, "fixtures", "goal-admission-exit.ts");
      const { capturePersistentFileIdentity } =
        await import("../packages/core/src/session/persistent-file-identity.js");
      const volume = capturePersistentFileIdentity(storage).volume;
      const result = Bun.spawnSync(
        [process.execPath, fixture, join(storage, ".."), point, volume],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(point === "before" ? 71 : 72);
      const path = join(storage, chat.id, "transcript.jsonl");
      const before = readFileSync(path);
      const count = point === "before" ? 0 : 1;
      checkAdmission(storage, 1, count);
      const manager = chat.engine.getSessionManager();
      // Exercise the actual settled-file fast path, including its return by reference.
      await Bun.sleep(2100);
      const { TranscriptRunCache } =
        await import("../packages/core/src/session/transcript-run-cache.js");
      const read = spyOn(TranscriptRunCache.prototype, "read");
      try {
        for (let n = 0; n < 2; n++) {
          const replay = manager.resumeForRun(chat.id).transcript;
          expect(
            replay.toConversationMessages().filter((m) => m.content === sameText),
          ).toHaveLength(count);
        }
        expect(read.mock.results[0].value).toBeDefined();
        expect(read.mock.results[0].value).toBe(read.mock.results[1].value);
      } finally {
        read.mockRestore();
      }
      const duplicate = await chat.enqueueTurn(sameText, {
        injected: true,
        clientMessageId: "exit-key",
      });
      expect(duplicate.reason).toBe("replay_incomplete");
      expect(admissionRequests).toHaveLength(0);
      expect(readFileSync(path).equals(before)).toBe(true);
      await chat.enqueueTurn("later", { clientMessageId: "later" });
      const main = admissionRequests.filter((r) => r.usagePurpose !== "title");
      expect(main).toHaveLength(1);
      expect(
        main[0].messages.filter((m: any) => m.role === "user" && m.content === sameText),
      ).toHaveLength(count);
      expect(readFileSync(path).subarray(0, before.length).equals(before)).toBe(true);
      // The completed successor's bill is not a receipt for the crashed input.
      const prior = manager.readSessionState(chat.id)!.tokenUsage.totalTokens;
      expect(prior).toBeGreaterThan(0);
      const unresolved = await chat.enqueueTurn(sameText, {
        injected: true,
        clientMessageId: "exit-key",
      });
      const scoped = await chat.enqueueTurn(sameText, {
        clientMessageId: "exit-key",
        turnModel: { id: "stale", expectedFingerprint: "a".repeat(64), effort: "high" },
      });
      for (const outcome of [unresolved, scoped])
        expect(outcome).toMatchObject({
          reason: "replay_incomplete",
          turnCount: 0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        });
      expect(manager.readSessionState(chat.id)!.tokenUsage.totalTokens).toBe(prior);
      expect(admissionRequests.filter((r) => r.usagePurpose !== "title")).toHaveLength(1);
    });
  });
}

test("failure to write the admission marker records an error without dispatching input", async () => {
  await admissionFixture(async ({ chat, storage }) => {
    const { Transcript } = await import("../packages/core/src/session/transcript.js");
    const write = spyOn(Transcript.prototype, "admitRunInput").mockImplementation(() => {
      throw Error("fixture marker write");
    });
    try {
      const result = await chat.enqueueTurn(sameText, {
        injected: true,
        clientMessageId: "write-failed",
      });
      expect(result).toMatchObject({ turnCount: 0, reason: "model_error" });
      expect(result.text).toContain("fixture marker write");
      checkAdmission(storage, 1, 0);
      expect(admissionRequests).toHaveLength(0);
      expect(
        new SessionManager(storage)
          .resume(chat.id)
          .transcript.findRunResultByClientMessageId("write-failed")?.reason,
      ).toBe("model_error");
    } finally {
      write.mockRestore();
    }
  });
});

test("journal failure after admission fences recovery and leaves one durable input", async () => {
  await admissionFixture(async ({ chat, storage }) => {
    const { SessionOutputJournal } = await import("../packages/core/src/session/output-journal.js");
    const append = SessionOutputJournal.prototype.append;
    const write = spyOn(SessionOutputJournal.prototype, "append").mockImplementation(function (
      this: InstanceType<typeof SessionOutputJournal>,
      event,
    ) {
      if (event.type === "session_user_message") throw Error("fixture input journal write");
      return append.call(this, event);
    });
    const opts = { injected: true, clientMessageId: "publish-failed" };
    try {
      const result = await chat.enqueueTurn(sameText, opts);
      expect(result).toMatchObject({ reason: "model_error", turnCount: 0 });
      expect(result.text).toContain("fixture input journal write");
    } finally {
      write.mockRestore();
    }
    const disk = new SessionManager(storage);
    expect(disk.readSessionState(chat.id)?.outputRecoveryIncomplete).toBe(true);
    expect(readOutputJournal(storage, chat.id).status).toBe("incomplete");
    const transcript = disk.resume(chat.id).transcript;
    const receipt = transcript.findRunResultByClientMessageId(opts.clientMessageId);
    expect(receipt?.reason).toBe("model_error");
    expect(transcript.getEvents("run_input_admitted").map((e) => e.data.inputEventId)).toEqual([
      receipt?.runId,
    ]);
    expect(transcript.toMessages().filter((m) => m.content === sameText)).toHaveLength(1);
    expect(await chat.enqueueTurn(sameText, opts)).toMatchObject({
      replayed: true,
      runId: receipt?.runId,
    });
    expect(admissionRequests).toHaveLength(0);
  });
});
