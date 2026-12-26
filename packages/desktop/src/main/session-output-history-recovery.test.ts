import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { SessionOutputCoverageStore } from "@cjhyy/code-shell-core/internal";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SessionDirectoryService, SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { ExternalRuntimeSessionRecorder } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { SessionSnapshotStore } from "./SessionSnapshotStore.js";
import { SessionOutputHistoryRecovery } from "./session-output-history-recovery.js";
import { __resetProjectStoreForTest } from "./project-store.js";
import { createDesktopOutputRecoveryAuthorizer } from "./session-output-history-host.js";
import {
  acquireOutputHistoryRecovery,
  assertOutputHistoryWriteAvailable,
  outputHistoryRecoveryRevision,
} from "./session-output-history-lease.js";
import {
  cleanupHistoryFixtures,
  hostItems,
} from "../../../host/src/services/session-history-pages.fixture.js";

let previous: string | undefined, directory: string;
beforeEach(() => {
  previous = process.env.CODE_SHELL_HOME;
  directory = mkdtempSync(join(tmpdir(), "host-history-recovery-"));
  process.env.CODE_SHELL_HOME = directory;
  __resetProjectStoreForTest();
});
afterEach(() => {
  __resetProjectStoreForTest();
  if (previous === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previous;
  rmSync(directory, { recursive: true, force: true });
});
/** The Host storage worker's directory, reached only while the fence is held. */
function registry(fault: { settle?: number }, cwd: string) {
  const store = new SessionV2Directory(join(directory, "session-v2"), sessionsRoot(), cwd);
  const held = new Map<string, number>();
  let tokens = 0;
  return {
    store,
    scope: (sessionId: string) => ({
      hostId: store.hostId,
      projectId: unassignedSessionProject,
      sessionId,
    }),
    identity: (sessionId: string) =>
      store.historyIdentity(
        { hostId: store.hostId, projectId: unassignedSessionProject, sessionId },
        [unassignedSessionProject],
        cwd,
      ),
    acquireFence: async (sessionId: string) => {
      const release = acquireOutputHistoryRecovery(sessionId);
      const token = ++tokens;
      held.set(sessionId, token);
      return () => {
        if (held.get(sessionId) === token) held.delete(sessionId);
        release();
      };
    },
    registration: {
      pending: async (sessionId: string) => store.recoveryRebindPending(sessionId),
      async change(
        action: "prepare" | "settle",
        sessionId: string,
        projectId: string | null,
        planId?: string,
      ) {
        if (!held.has(sessionId)) throw new Error("fence not held");
        const project = projectId ?? unassignedSessionProject;
        if (action === "prepare") return store.prepareRecoveryRebind(sessionId, project, planId!);
        if (fault.settle) {
          fault.settle--;
          throw new Error("synthetic Host restart");
        }
        return store.settleRecoveryRebind(sessionId, project);
      },
    },
  };
}

type Deps = ConstructorParameters<typeof SessionOutputHistoryRecovery>[0];
function fixture(options: { registered?: boolean; cwd?: string; deps?: Partial<Deps> } = {}) {
  const id = `history-${Math.random().toString(36).slice(2)}`;
  const cwd = options.cwd ?? directory;
  const recorder = new ExternalRuntimeSessionRecorder(id, cwd, "fixture", "codex");
  const coverage = new SessionOutputCoverageStore(sessionsRoot);
  const snapshots = new SessionSnapshotStore({ coverage });
  snapshots.append(
    id,
    recorder.beginTurn({ text: "synthetic question", clientMessageId: "input" }),
  );
  snapshots.append(id, recorder.startEvent());
  snapshots.append(
    id,
    recorder.onEvent({ type: "stream_request_start", turnNumber: 1, messageId: "reply" })!,
  );
  snapshots.append(id, recorder.onEvent({ type: "text_delta", text: "synthetic answer" })!);
  snapshots.append(id, recorder.onEvent({ type: "turn_complete", reason: "completed" })!);
  snapshots.append(id, {
    type: "background_agent_completed",
    agentId: "old",
    description: "old notification",
    status: "completed",
    enqueuedAt: 1,
  });
  let revoked = false,
    busy = false,
    resetFails = false,
    retirementFails = false,
    retired = 0,
    closed = 0;
  let pause: Promise<void> | undefined;
  const fault: { settle?: number } = {};
  const registered = options.registered ? registry(fault, cwd) : undefined;
  if (registered) {
    const startedAt = new SessionManager().readSessionState(id)!.startedAt;
    expect(
      registered.store.register({
        sessionId: id,
        projectId: unassignedSessionProject,
        createdAt: startedAt,
      }),
    ).toBe(true);
  }
  const deps: ConstructorParameters<typeof SessionOutputHistoryRecovery>[0] = {
    ...(registered && {
      acquireFence: registered.acquireFence,
      registration: registered.registration,
    }),
    bridge: () => ({
      isSessionRunning: () => busy,
      readSnapshot: async (id) => snapshots.get(id),
      async quiesceForOutputRecovery() {
        closed++;
        await pause;
      },
      resetOutputHistoryRecovery: (id) => {
        if (resetFails) throw new Error("reset failed");
        snapshots.resetForHistoryCheckpoint(id);
      },
    }),
    external: () => null,
    authorize: async (_id, caller) => ({
      key: JSON.stringify(caller),
      ownerWebContentsId: undefined,
      projectId: null,
      assertCurrent() {
        if (revoked) throw new Error("revoked");
      },
    }),
    assertBackgroundIdle() {
      if (busy) throw new Error("background work");
    },
    retire() {
      if (retirementFails) throw new Error("retire failed");
      retired++;
    },
  };
  Object.assign(deps, options.deps);
  const service = new SessionOutputHistoryRecovery(deps);
  const caller = { kind: "mobile" as const, deviceId: "paired", viewerId: "viewer" };
  return {
    id,
    service,
    snapshots,
    recorder,
    caller,
    revoke: () => {
      revoked = true;
    },
    unrevoke: () => {
      revoked = false;
    },
    setBusy: () => {
      busy = true;
    },
    pause: (value: Promise<void>) => {
      pause = value;
    },
    failRetirement: (value: boolean) => {
      retirementFails = value;
    },
    failReset: (value: boolean) => {
      resetFails = value;
    },
    closed: () => closed,
    retired: () => retired,
    registered,
    fault,
    /** A new Main process: no in-memory plan, fence or pending retirement. */
    restart: () => new SessionOutputHistoryRecovery(deps),
  };
}

test("confirmed Host recovery fences pending ingress and fully reloads canonical history before a new turn", async () => {
  const f = fixture(),
    plan = await f.service.plan(f.id, f.caller);
  expect(plan.status).toBe("ready");
  if (plan.status !== "ready") return;
  const before = f.snapshots.get(f.id),
    revision = outputHistoryRecoveryRevision(f.id);
  let resume!: () => void;
  f.pause(
    new Promise<void>((resolve) => {
      resume = resolve;
    }),
  );
  const pending = f.service.apply(
    f.id,
    { planId: plan.planId, acceptHistoricalGap: true },
    f.caller,
  );
  for (let attempt = 0; attempt < 100 && !f.closed(); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(f.closed()).toBe(1);
  expect(() => assertOutputHistoryWriteAvailable(f.id, revision)).toThrow();
  resume();
  expect((await pending).status).toBe("applied");
  const after = f.snapshots.get(f.id);
  expect(after).toMatchObject({ nextSeq: before.nextSeq, historicalGap: true });
  expect(after.outputUnpaired).not.toBe(true);
  expect(() => assertOutputHistoryWriteAvailable(f.id, revision)).toThrow();
  expect(() => assertOutputHistoryWriteAvailable(f.id)).not.toThrow();
  expect(f.retired()).toBe(1);
  try {
    // The Desktop reloads through the Host v3 reader over the new checkpoint.
    expect(hostItems(sessionsRoot(), f.id)).toContainEqual(
      expect.objectContaining({ type: "agentMessage", text: { text: "synthetic answer" } }),
    );
  } finally {
    cleanupHistoryFixtures();
  }
  expect(() => f.recorder.recordIndependentOutput({ type: "error", error: "late" })).toThrow();
  const next = new ExternalRuntimeSessionRecorder(f.id, directory, "fixture", "codex");
  f.snapshots.append(f.id, next.beginTurn({ text: "explicit new question" }));
  f.snapshots.append(f.id, next.onEvent({ type: "turn_complete", reason: "completed" })!);
  expect(f.snapshots.get(f.id).outputUnpaired).not.toBe(true);
  expect(new SessionManager().readSessionState(f.id)?.outputHistoryRecovery?.historicalGap).toBe(
    true,
  );
});

test("a fresh plan finishes failed snapshot retirement without another epoch", async () => {
  const f = fixture(),
    plan = await f.service.plan(f.id, f.caller);
  if (plan.status !== "ready") throw new Error("fixture plan failed");
  f.failReset(true);
  expect(
    await f.service.apply(f.id, { planId: plan.planId, acceptHistoricalGap: true }, f.caller),
  ).toMatchObject({ status: "blocked", reason: "storage_error" });
  const first = new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!.recoveryId;
  expect(() => assertOutputHistoryWriteAvailable(f.id)).toThrow();
  f.failReset(false);
  // A snapshot failure must not postpone independent revocation of other viewers.
  expect(f.retired()).toBe(1);
  expect(await f.service.plan(f.id, f.caller)).toMatchObject({
    status: "blocked",
    reason: "not_needed",
  });
  expect(() => assertOutputHistoryWriteAvailable(f.id)).not.toThrow();
  expect(new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!.recoveryId).toBe(
    first,
  );
});

test("recovery ignores old renderer caches even under the canonical Session id", async () => {
  const f = fixture();
  const hash = createHash("sha256")
    .update(JSON.stringify(["__no_repo__", f.id]))
    .digest("hex");
  for (const kind of ["transcript-cache", "legacy-transcript-cache"]) {
    const path = join(directory, "desktop", kind);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, hash + ".json"), JSON.stringify({ synthetic: kind }));
  }
  const plan = await f.service.plan(f.id, f.caller);
  if (plan.status !== "ready") throw new Error("fixture plan failed");
  expect(
    (await f.service.apply(f.id, { planId: plan.planId, acceptHistoricalGap: true }, f.caller))
      .status,
  ).toBe("applied");
  const record = new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!;
  const archive = join(sessionsRoot(), f.id, ".output-history-recovery", record.recoveryId);
  const aliases = readdirSync(archive).filter((name) => /^(current|legacy)-/.test(name));
  expect(aliases).toEqual([]);
  for (const kind of ["transcript-cache", "legacy-transcript-cache"]) {
    expect(readFileSync(join(directory, "desktop", kind, hash + ".json"), "utf8")).toEqual(
      JSON.stringify({ synthetic: kind }),
    );
  }
});

test.each(["throw", "blocked"])(
  "a %s after durable commit still retires the old snapshot and reports the storage fault",
  async (failure) => {
    const f = fixture(),
      plan = await f.service.plan(f.id, f.caller);
    if (plan.status !== "ready") throw new Error("fixture plan failed");
    const core = (f.service as any).recovery;
    const apply = core.apply.bind(core);
    core.apply = (...args: any[]) => {
      const result = apply(...args);
      expect(result.status).toBe("applied");
      if (failure === "throw") throw new Error("synthetic lease release failure");
      return { status: "blocked", sessionId: f.id, reason: "storage_error" };
    };
    expect(
      await f.service.apply(f.id, { planId: plan.planId, acceptHistoricalGap: true }, f.caller),
    ).toMatchObject({ status: "blocked", reason: "storage_error" });
    expect(f.snapshots.get(f.id).outputUnpaired).not.toBe(true);
    expect(f.snapshots.get(f.id).historicalGap).toBe(true);
    expect(f.retired()).toBe(1);
    expect(() => assertOutputHistoryWriteAvailable(f.id)).not.toThrow();
    expect(await f.service.plan(f.id, f.caller)).toMatchObject({
      status: "blocked",
      reason: "not_needed",
    });
  },
);

test.each(["wrong owner", "revoked", "busy", "generation"] as const)(
  "Host refuses %s before closing any runtime",
  async (reason) => {
    const f = fixture(),
      plan = await f.service.plan(f.id, f.caller);
    if (plan.status !== "ready") throw new Error("fixture plan failed");
    let caller = f.caller;
    if (reason === "wrong owner") caller = { ...caller, viewerId: "another-viewer" };
    if (reason === "revoked") f.revoke();
    if (reason === "busy") f.setBusy();
    if (reason === "generation") new SessionManager().incrementSessionGeneration(f.id);
    expect(
      (await f.service.apply(f.id, { planId: plan.planId, acceptHistoricalGap: true }, caller))
        .status,
    ).not.toBe("applied");
    expect(f.closed()).toBe(0);
    expect(new SessionManager().readSessionState(f.id)?.outputCoverage?.unpaired).toBe(true);
  },
);

test("a failed cross-viewer retirement retains the write fence and retries without a second epoch", async () => {
  const f = fixture(),
    plan = await f.service.plan(f.id, f.caller);
  if (plan.status !== "ready") throw new Error("fixture plan failed");
  const input = { planId: plan.planId, acceptHistoricalGap: true as const };
  f.failRetirement(true);
  expect(await f.service.apply(f.id, input, f.caller)).toMatchObject({
    status: "blocked",
    reason: "storage_error",
  });
  const first = new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!.recoveryId;
  expect(() => assertOutputHistoryWriteAvailable(f.id)).toThrow();
  f.failRetirement(false);
  expect((await f.service.apply(f.id, input, f.caller)).status).toBe("applied");
  expect(() => assertOutputHistoryWriteAvailable(f.id)).not.toThrow();
  expect(new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!.recoveryId).toBe(
    first,
  );
  expect(f.closed()).toBe(1);
});

test("an explicitly recovered registered Session reopens under the checkpoint's new identity only", async () => {
  const f = fixture({ registered: true });
  const v2 = f.registered!;
  const before = v2.identity(f.id);
  expect(before).toEqual(expect.any(String));
  const plan = await f.service.plan(f.id, f.caller);
  if (plan.status !== "ready") throw new Error("fixture plan failed");
  expect(v2.identity(f.id)).toBe(before);
  const input = { planId: plan.planId, acceptHistoricalGap: true as const };
  expect((await f.service.apply(f.id, input, f.caller)).status).toBe("applied");
  const after = v2.identity(f.id);
  expect(after).toBe(new SessionManager().readSessionState(f.id)!.outputCoverageIdentity!);
  expect(after).not.toBe(before);
  expect(v2.store.recoveryRebindPending(f.id)).toBe(false);
  expect(() => assertOutputHistoryWriteAvailable(f.id)).not.toThrow();
  expect(f.retired()).toBe(1);
  // A repeated confirmation neither publishes another epoch nor moves anything.
  const recoveryId = new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!.recoveryId;
  expect((await f.service.apply(f.id, input, f.caller)).status).toBe("applied");
  expect(new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!.recoveryId).toBe(
    recoveryId,
  );
  expect(v2.identity(f.id)).toBe(after);
  expect(f.closed()).toBe(1);
  v2.store.close();
});

test("a registration fault after Core commits keeps the write fence until the same confirmation settles it", async () => {
  const f = fixture({ registered: true });
  const v2 = f.registered!;
  const plan = await f.service.plan(f.id, f.caller);
  if (plan.status !== "ready") throw new Error("fixture plan failed");
  const input = { planId: plan.planId, acceptHistoricalGap: true as const };
  f.fault.settle = 1;
  expect(await f.service.apply(f.id, input, f.caller)).toMatchObject({
    status: "blocked",
    reason: "storage_error",
  });
  const recoveryId = new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!.recoveryId;
  // No reader admits the half-finished change, and no writer crosses it.
  expect(v2.identity(f.id)).toBeNull();
  expect(() => assertOutputHistoryWriteAvailable(f.id)).toThrow();
  expect(f.retired()).toBe(0);
  expect((await f.service.apply(f.id, input, f.caller)).status).toBe("applied");
  expect(v2.identity(f.id)).toEqual(expect.any(String));
  expect(() => assertOutputHistoryWriteAvailable(f.id)).not.toThrow();
  expect(new SessionManager().readSessionState(f.id)!.outputHistoryRecovery!.recoveryId).toBe(
    recoveryId,
  );
  expect(f.retired()).toBe(1);
  expect(f.closed()).toBe(1);
  v2.store.close();
});

test("after a Main restart the authorized recovery status finishes only the prepared change", async () => {
  const f = fixture({ registered: true });
  const v2 = f.registered!;
  const plan = await f.service.plan(f.id, f.caller);
  if (plan.status !== "ready") throw new Error("fixture plan failed");
  f.fault.settle = 1;
  await f.service.apply(f.id, { planId: plan.planId, acceptHistoricalGap: true }, f.caller);
  expect(v2.identity(f.id)).toBeNull();
  // The process exits: its in-memory fence goes with it, the SQLite preparation stays.
  (f.service as any).pendingRetirement.get(f.id)();
  const restarted = f.restart();
  f.revoke();
  await expect(restarted.status(f.id, f.caller)).rejects.toThrow("revoked");
  expect(v2.identity(f.id)).toBeNull();
  expect(v2.store.recoveryRebindPending(f.id)).toBe(true);
  f.unrevoke();
  expect(await restarted.status(f.id, f.caller)).toMatchObject({
    incomplete: false,
    historicalGap: true,
  });
  expect(v2.identity(f.id)).toBe(
    new SessionManager().readSessionState(f.id)!.outputCoverageIdentity!,
  );
  expect(v2.store.recoveryRebindPending(f.id)).toBe(false);
  expect(() => assertOutputHistoryWriteAvailable(f.id)).not.toThrow();
  expect(f.retired()).toBe(1);
  // Nothing further is owed: another status neither fences nor retires again.
  await restarted.status(f.id, f.caller);
  expect(f.retired()).toBe(1);
  v2.store.close();
});

test("a registration that no longer matches stops recovery before Core publishes a checkpoint", async () => {
  const f = fixture({ registered: true });
  const v2 = f.registered!;
  const plan = await f.service.plan(f.id, f.caller);
  if (plan.status !== "ready") throw new Error("fixture plan failed");
  // The registered row belongs to a different Session generation on disk.
  const state = new SessionManager().readSessionState(f.id)!;
  new SessionManager().updateSessionState(f.id, { startedAt: state.startedAt + 1 } as never);
  expect(
    await f.service.apply(f.id, { planId: plan.planId, acceptHistoricalGap: true }, f.caller),
  ).toMatchObject({ status: "blocked" });
  const after = new SessionManager().readSessionState(f.id)!;
  expect(after.outputCoverage?.unpaired).toBe(true);
  expect(after.outputHistoryRecovery).toBeUndefined();
  expect(v2.store.recoveryRebindPending(f.id)).toBe(false);
  expect(() => assertOutputHistoryWriteAvailable(f.id)).not.toThrow();
  v2.store.close();
});

test("a known gap offers a review; only an unextendable record blocks new messages", async () => {
  const f = fixture();
  const manager = new SessionManager();
  const state = manager.readSessionState(f.id)!;
  expect(state.outputCoverage?.unpaired).toBe(true);
  expect(await f.service.status(f.id, f.caller)).toMatchObject({
    incomplete: true,
    blocked: false,
  });
  manager.updateSessionState(f.id, { outputRecoveryIncomplete: true });
  expect(await f.service.status(f.id, f.caller)).toMatchObject({
    incomplete: true,
    blocked: true,
  });
});

/** The real Desktop authorizer over a Session without a project, as a window asks. */
function windowDeps(): Partial<Deps> {
  const window = {
    isDestroyed: () => false,
    webContents: { id: 71, mainFrame: {}, isDestroyed: () => false },
  };
  const bridge = { panelOwnerWebContentsId: () => undefined, sessionPanelOwnerRevision: () => 0 };
  const authorize = createDesktopOutputRecoveryAuthorizer({
    windows: () => [window] as never,
    bridge: () => bridge,
  });
  return { authorize: (id, caller) => authorize(id, caller as never), freeBytes: () => 1e12 };
}
const windowCaller = { kind: "desktop" as const, webContentsId: 71 };

/** A Session behind the barrier of a failed write, and the Host that Main asks to repair it. */
function barrier(options: Partial<Deps> = {}, idle = async () => false) {
  const cwd = join(directory, "no-repo");
  mkdirSync(cwd);
  const repair = (id: string) => host.refresh([id]);
  const f = fixture({ cwd, registered: true, deps: { ...windowDeps(), repair, ...options } });
  const { store } = f.registered!;
  const host = new SessionDirectoryService({
    hostId: async () => store.hostId,
    project: async (id) => store.registeredProject(id) ?? null,
    request: async (command) => store.directory.run(command),
    repair: async () => {},
    idle,
  });
  const manager = new SessionManager();
  manager.updateSessionState(f.id, { status: "model_error", outputRecoveryIncomplete: true });
  return { ...f, manager, file: join(sessionsRoot(), f.id, "output-journal.jsonl") };
}

for (const ask of ["status", "plan"] as const)
  test(`a Session behind the write-failure barrier is healed by asking for its ${ask}`, async () => {
    const f = barrier();
    // What a write cut short by a full disk leaves behind.
    appendFileSync(f.file, '{"version":2,"cut');
    if (ask === "status")
      expect(await f.service.status(f.id, windowCaller)).toMatchObject({ blocked: false });
    else
      expect(await f.service.plan(f.id, windowCaller)).toEqual({
        status: "blocked",
        sessionId: f.id,
        reason: "not_needed",
      });
    expect(f.manager.readSessionState(f.id)!.outputRecoveryIncomplete).toBeUndefined();
  });

test("a run its process left recorded as active is over once the Host says so, and not before", async () => {
  let idle = false;
  const f = barrier({}, async () => idle);
  f.manager.updateSessionState(f.id, { status: "active" });
  expect(await f.service.status(f.id, windowCaller)).toMatchObject({ blocked: true });
  expect(f.manager.readSessionState(f.id)).toMatchObject({ status: "active" });
  idle = true;
  expect(await f.service.status(f.id, windowCaller)).toMatchObject({ blocked: false });
  expect(f.manager.readSessionState(f.id)).toMatchObject({ status: "completed" });
});

test("a barrier that cannot be lifted names the full disk or the damaged record, not the connection", async () => {
  let free = 0;
  const f = barrier({ repair: async () => {}, freeBytes: () => free });
  const reason = async () => {
    const plan = await f.service.plan(f.id, windowCaller);
    return plan.status === "blocked" && plan.reason;
  };
  expect(await f.service.status(f.id, windowCaller)).toMatchObject({
    incomplete: true,
    blocked: true,
  });
  expect(await reason()).toBe("disk_full");
  free = 1e12;
  // It verifies; the Host just has not lifted it yet.
  expect(await reason()).toBe("busy");
  appendFileSync(f.file, "foreign bytes\n");
  expect(await reason()).toBe("damaged_record");
  expect(f.manager.readSessionState(f.id)!.outputRecoveryIncomplete).toBe(true);
  // Accepting a gap never turns a damaged record into a usable one.
  const applied = await f.service.apply(
    f.id,
    { planId: "guess", acceptHistoricalGap: true },
    windowCaller,
  );
  expect(applied.status).not.toBe("applied");
  expect(f.manager.readSessionState(f.id)!.outputRecoveryIncomplete).toBe(true);
});
