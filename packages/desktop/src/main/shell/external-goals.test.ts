import { expect, test } from "bun:test";
import type { BrowserWindow } from "electron";
import type {
  ExternalRuntimeControl,
  ExternalRuntimeControlStartRequest,
} from "../external-runtime-control.js";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { nativeExternalGoals } from "./external-goals.js";

const window = { isDestroyed: () => false } as BrowserWindow;

test("a reloaded workbench never receives the stored goal or starts a cold external runtime", async () => {
  const doc = new AbortController();
  const stored = Promise.withResolvers<unknown>();
  const entered = Promise.withResolvers<void>();
  const calls: string[] = [];
  const runtime = {
    epoch: 1,
    ensure: () => {
      calls.push("ensure");
    },
  };
  let release = 0;
  const handle = nativeExternalGoals({
    window: () => window,
    ownsMimiDocument: () => false,
    documentSignal: () => doc.signal,
    watchOwner: () => ({
      signal: new AbortController().signal,
      release: () => {
        release++;
      },
    }),
    call: (async (method) => {
      calls.push(method);
      entered.resolve();
      return stored.promise;
    }) as CallShellBusiness,
    runtime: () => runtime as unknown as ExternalRuntimeControl,
    mirror: { hasSession: () => false },
    admitRun: async () => {
      throw Error("Unexpected admission");
    },
    hasWorker: () => false,
    onGoalRead: () => calls.push("notice"),
  });
  const pending = handle({ id: "read", method: "agent/goalGet", params: { sessionId: "cold" } }, 7);
  await entered.promise;
  doc.abort(Error("Reload"));
  stored.resolve({ external: true, goal: { goal: "fixture" } });
  await expect(pending).rejects.toThrow("Reload");
  expect(calls).toEqual(["goals/read"]);
  expect(release).toBe(1);
});

test("a changed project or Session during persisted Goal resume prevents the provider launch", async () => {
  for (const changed of [
    { identity: "new-generation", projectBound: true },
    { identity: "old", projectBound: false },
  ]) {
    const signal = new AbortController().signal;
    const runtime = {
      epoch: 1,
      canResumeGoal: async () => false,
      async ensure(request: ExternalRuntimeControlStartRequest) {
        await request.authorize!();
        throw Error("Unexpected provider launch");
      },
      updateGoal: () => {
        throw Error("Unexpected Goal mutation");
      },
      deleteGoal: () => {},
      extendGoal: () => {},
    };
    let reads = 0;
    const handle = nativeExternalGoals({
      window: () => window,
      ownsMimiDocument: () => false,
      documentSignal: () => signal,
      watchOwner: () => ({ signal, release: () => {} }),
      runtime: () => runtime as unknown as ExternalRuntimeControl,
      mirror: { hasSession: () => false },
      call: (async (method) => {
        if (method === "goals/read")
          return { external: true, goal: { goalId: "goal", revision: 1 } };
        if (method !== "goals/resume") throw Error("Unexpected Goal read");
        reads++;
        return {
          modelKey: "claude-code/fixture",
          cwd: "/fixture",
          mainRoot: "/fixture",
          ...(reads === 1 ? { identity: "old", projectBound: true } : changed),
        };
      }) as CallShellBusiness,
      admitRun: async () => ({
        admission: { permissionMode: "default", planMode: false } as never,
        assertCurrent: async () => {},
      }),
      hasWorker: () => false,
      onGoalRead: () => {},
    });
    const result = await handle(
      {
        id: "resume",
        method: "agent/goalUpdate",
        params: {
          sessionId: "fixture",
          expectedGoalId: "goal",
          expectedRevision: 1,
          paused: false,
        },
      },
      7,
    );
    expect(result).toMatchObject({
      error: { message: "External goal Session changed before startup" },
    });
    expect(reads).toBe(2);
  }
});

function resumable(options: {
  goal?: Record<string, unknown>;
  external?: boolean;
  live?: boolean;
  permissionMode?: string;
  planMode?: boolean;
}) {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const started: ExternalRuntimeControlStartRequest[] = [];
  const updates: unknown[] = [];
  const goal = { goalId: "goal", revision: 4, goal: "fixture", ...options.goal };
  const runtime = {
    epoch: 1,
    canResumeGoal: async () => options.live === true,
    async ensure(request: ExternalRuntimeControlStartRequest) {
      await request.authorize!();
      started.push(request);
    },
    getGoal: async () => goal,
    updateGoal: async (_id: string, patch: unknown) => {
      updates.push(patch);
      return { ok: true, updated: true };
    },
    deleteGoal: () => {},
    extendGoal: () => {},
  };
  const handle = nativeExternalGoals({
    window: () => window,
    ownsMimiDocument: () => false,
    documentSignal: () => signal,
    watchOwner: () => ({ signal, release: () => {} }),
    runtime: () => runtime as unknown as ExternalRuntimeControl,
    mirror: { hasSession: () => options.live === true },
    call: (async (method) => {
      calls.push(method);
      if (method === "goals/read") return { external: options.external !== false, goal };
      return {
        modelKey: "codex/fixture",
        cwd: "/fixture",
        mainRoot: "/fixture",
        identity: "same",
        projectBound: true,
      };
    }) as CallShellBusiness,
    admitRun: async (request) => {
      expect(request).toMatchObject({
        sessionId: "fixture",
        version: 3,
        requested: { model: "codex/fixture" },
      });
      return {
        admission: {
          permissionMode: options.permissionMode ?? "default",
          planMode: options.planMode ?? false,
          model: "codex/fixture",
        } as never,
        assertCurrent: async () => {
          calls.push("assertCurrent");
        },
      };
    },
    hasWorker: () => true,
    onGoalRead: () => {},
  });
  const update = (extra: Record<string, unknown> = {}) =>
    handle(
      {
        id: "resume",
        method: "agent/goalUpdate",
        params: {
          sessionId: "fixture",
          expectedGoalId: "goal",
          expectedRevision: 4,
          paused: false,
          ...extra,
        },
      },
      7,
    );
  return { update, calls, started, updates };
}

test("resuming a Goal starts the runtime with the Session's own permission", async () => {
  for (const [stored, planMode, expected] of [
    ["bypassPermissions", false, "bypassPermissions"],
    ["acceptEdits", false, "acceptEdits"],
    ["auto", false, "default"],
    ["default", true, "default"],
  ] as const) {
    const f = resumable({ permissionMode: stored, planMode });
    expect(await f.update()).toMatchObject({ result: { updated: true } });
    expect(f.started).toMatchObject([
      { permissionMode: expected, planMode, modelKey: "codex/fixture", model: "fixture" },
    ]);
    expect(f.calls).toContain("assertCurrent");
  }
});

test("a Goal cut off by a restart continues only while it is active and nothing runs it", async () => {
  const cut = resumable({ goal: { paused: false } });
  expect(await cut.update({ interrupted: true })).toMatchObject({ result: { updated: true } });
  expect(cut.started).toHaveLength(1);
  expect(cut.updates).toHaveLength(1);

  for (const skipped of [
    // The user's own pause or stop survives a restart.
    { goal: { paused: true, pauseReason: "user_stop" } },
    { goal: { paused: false, waitingForUser: "Which?" } },
    // This process already has its runtime.
    { goal: { paused: false }, live: true },
    // The native engine cannot tell a user stop from a restart.
    { goal: { paused: false }, external: false },
  ]) {
    const f = resumable(skipped);
    expect(await f.update({ interrupted: true })).toMatchObject({
      result: { ok: true, updated: false },
    });
    expect(f.started).toEqual([]);
    expect(f.updates).toEqual([]);
  }
});
