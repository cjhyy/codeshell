import { expect, test } from "bun:test";
import type { AdmitRun } from "../run-admission-client.js";
import type { BrowserWindow } from "electron";
import type {
  ExternalRuntimeControl,
  ExternalRuntimeControlStartRequest,
} from "../external-runtime-control.js";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { nativeExternalGoals } from "./external-goals.js";

const window = { isDestroyed: () => false } as BrowserWindow;

const admits =
  (permissionMode: "default" | "bypassPermissions" | "plan"): AdmitRun =>
  async () => ({
    admission: {
      permissionMode,
      planMode: permissionMode === "plan",
      modelExplicit: false,
      settingsRevision: "1",
    },
    assertCurrent: async () => {},
  });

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
    mirror: { hasSession: () => false, isRunActive: () => false },
    admitRun: admits("default"),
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
      mirror: { hasSession: () => false, isRunActive: () => false },
      admitRun: admits("default"),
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

test("a cold Goal resume starts the runtime with the Session's stored permission", async () => {
  for (const mode of ["bypassPermissions", "plan"] as const) {
    const { signal } = new AbortController();
    const started: ExternalRuntimeControlStartRequest[] = [];
    let asked: unknown;
    let updates = 0;
    const runtime = {
      epoch: 1,
      canResumeGoal: async (_id: string, _owner: number, required: unknown) => {
        asked = required;
        return false;
      },
      ensure: async (request: ExternalRuntimeControlStartRequest) => {
        await request.authorize!();
        started.push(request);
      },
      updateGoal: async () => {
        updates++;
        return { goalId: "goal", revision: 2, paused: false, updated: true };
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
      mirror: { hasSession: () => false, isRunActive: () => false },
      admitRun: admits(mode),
      call: (async (method) =>
        method === "goals/read"
          ? { external: true, goal: { goalId: "goal", revision: 1 } }
          : {
              modelKey: "claude-code/fixture",
              cwd: "/fixture",
              mainRoot: "/fixture",
              identity: "same",
              projectBound: true,
            }) as CallShellBusiness,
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
    if (mode === "plan") {
      expect(result).toMatchObject({ error: { message: expect.stringContaining("计划模式") } });
      expect({ started, updates }).toEqual({ started: [], updates: 0 });
    } else {
      expect(asked).toEqual({ modelKey: "claude-code/fixture", permissionMode: mode });
      expect(started).toEqual([expect.objectContaining({ permissionMode: mode, hasGoal: true })]);
      expect(updates).toBe(1);
    }
  }
});
