import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capturePersistentFileIdentity } from "../session/persistent-file-identity.js";
import { backgroundShellManager } from "../runtime/background-shell.js";
import { backgroundWaitRef } from "../runtime/background-wait.js";
import { supportsOwnedServiceReadiness } from "../runtime/owned-service-readiness.js";
import {
  BackgroundParkLedger,
  MAX_CHAINED_BACKGROUND_PARKS,
} from "../session/background-park-ledger.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import {
  NotificationQueue,
  notificationQueue,
} from "../tool-system/builtin/agent-notifications.js";
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import { backgroundJobRegistry } from "../tool-system/builtin/background-jobs.js";
import { waitBackgroundTool } from "../tool-system/builtin/background-wait.js";
import { ScopedInputs } from "./scoped-input.js";
import { handleCancelRequest } from "./server-run-controls.js";
import { BackgroundParkHost } from "./background-park.js";
import { wakeSessionForBackgroundResults } from "./background-result-wakeup.js";
import { ChatSessionManager } from "./chat-session-manager.js";

const sessionId = "parked-shell";
const origin = "original-user-message";

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "codeshell-park-"));
  const directory = join(root, sessionId);
  const writeSession = () => {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, "state.json"), JSON.stringify({ sessionId, startedAt: 10 }));
  };
  writeSession();
  return { root, directory, writeSession };
}

function observe(queue: NotificationQueue, id: string, ref: string) {
  return queue.enqueue(
    {
      agentId: id,
      workKind: "shell",
      workRef: ref,
      delivery: "observe-only",
      description: "exact Shell receipt",
      status: "failed",
      exitCode: 7,
      enqueuedAt: Date.now(),
    },
    sessionId,
  );
}

test("a discarded pre-dispatch lease is reclaimed once and a dispatched lease is never replayed", () => {
  const { root } = createFixture();
  let now = 1_000;
  const clock = () => now;
  const first = new BackgroundParkLedger(root, clock);
  const restarted = new BackgroundParkLedger(root, clock);
  try {
    const request = {
      cwd: root,
      origin,
      permissionMode: "default" as const,
      refs: [backgroundWaitRef("shell", "fixture", {})],
      match: "all" as const,
      timeoutMs: 100,
    };
    const prepared = first.prepare(sessionId, request)!;
    const armed = first.activate(sessionId, prepared)!;
    const ready = first.ready(sessionId, armed, '{"status":"timed_out"}')!;
    const original = first.claim(sessionId, ready)!;
    expect(restarted.claim(sessionId, original)).toBeUndefined();
    now += 31_000;
    const reclaimed = restarted.claim(sessionId, restarted.read(sessionId)!)!;
    expect(reclaimed.id).toBe(original.id);
    expect(first.beginDispatch(sessionId, original)).toBeUndefined();
    const dispatch = restarted.beginDispatch(sessionId, reclaimed)!;
    now += 60_000;
    expect(first.claim(sessionId, dispatch)).toBeUndefined();
    expect(restarted.finish(sessionId, dispatch)?.stage).toBe("consumed");
    expect(first.claim(sessionId, dispatch)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("a new wait is tied to the volume rather than its current device number", () => {
  const { root, directory } = createFixture();
  try {
    const ledger = new BackgroundParkLedger(root);
    const row = ledger.prepare(sessionId, {
      cwd: root,
      origin,
      permissionMode: "default",
      refs: [backgroundWaitRef("shell", "fixture", {})],
      match: "any",
      timeoutMs: 1_000,
    })!;
    const { volume } = capturePersistentFileIdentity(directory);
    expect(row.incarnation).toContain(volume);
    const file = join(root, ".background-waits", sessionId, "wait.json");
    const foreign = { ...row, incarnation: row.incarnation.replace(volume, "other-volume") };
    writeFileSync(file, JSON.stringify(foreign));
    expect(ledger.read(sessionId)).toBeUndefined();
    expect(ledger.activate(sessionId, row)).toBeUndefined();
    const stat = lstatSync(directory, { bigint: true });
    const legacy = { ...row, incarnation: [stat.dev, stat.ino, stat.birthtimeNs, 10].join(":") };
    writeFileSync(file, JSON.stringify(legacy));
    expect(ledger.read(sessionId)).toEqual(legacy);
    const armed = ledger.activate(sessionId, legacy);
    expect(armed?.stage).toBe("armed");
    expect(armed?.incarnation).toBe(row.incarnation);
    expect(new BackgroundParkLedger(root).read(sessionId)?.stage).toBe("armed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a new Session at the same path and an unrelated Stop cannot claim the original wait", () => {
  const { root, directory, writeSession } = createFixture();
  const ledger = new BackgroundParkLedger(root);
  try {
    const row = ledger.prepare(sessionId, {
      cwd: root,
      origin,
      permissionMode: "default",
      refs: [backgroundWaitRef("shell", "fixture", {})],
      match: "any",
      timeoutMs: 1_000,
    })!;
    expect(ledger.revoke(sessionId, "wrong-origin")).toBe(false);
    rmSync(directory, { recursive: true, force: true });
    writeSession();
    expect(ledger.read(sessionId)).toBeUndefined();
    expect(ledger.activate(sessionId, row)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restart settles an expired wait once even with no completion in the mailbox", () => {
  const { root } = createFixture();
  const ledger = new BackgroundParkLedger(root, () => 0);
  const reference = backgroundWaitRef("shell", "lost-shell", {});
  const mailbox = new NotificationQueue();
  const deliveries: string[] = [];
  const host = new BackgroundParkHost(root, mailbox, (id) => {
    const delivery = host.claim(id, root);
    if (!delivery?.begin()) return;
    deliveries.push(delivery.message);
    delivery.accept();
  });
  try {
    const row = ledger.prepare(sessionId, {
      cwd: root,
      origin,
      permissionMode: "default",
      refs: [reference],
      match: "all",
      timeoutMs: 1,
    })!;
    expect(ledger.activate(sessionId, row)?.stage).toBe("armed");
    host.restore();
    host.restore();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toContain('"status":"timed_out"');
    expect(deliveries[0]).toContain('"status":"unavailable"');
    expect(ledger.read(sessionId)?.stage).toBe("consumed");
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a completion after the durable deadline does not overwrite the timeout", () => {
  const { root } = createFixture();
  const ledger = new BackgroundParkLedger(root, () => 0);
  const reference = backgroundWaitRef("shell", "late-shell", {});
  const mailbox = new NotificationQueue();
  const deliveries: string[] = [];
  const host = new BackgroundParkHost(root, mailbox, (id) => {
    const delivery = host.claim(id, root);
    if (!delivery?.begin()) return;
    deliveries.push(delivery.message);
    delivery.accept();
  });
  try {
    const row = ledger.prepare(sessionId, {
      cwd: root,
      origin,
      permissionMode: "default",
      refs: [reference],
      match: "any",
      timeoutMs: 1,
    })!;
    ledger.activate(sessionId, row);
    observe(mailbox, "late-shell", reference);
    host.restore();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toContain('"status":"timed_out"');
    expect(deliveries[0]).not.toContain('"exit_code":7');
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the host wakes exactly once with the selected receipt and retains unrelated observations", async () => {
  const { root } = createFixture();
  const mailbox = new NotificationQueue();
  const pending = new Set<Promise<boolean>>();
  const ran: string[] = [];
  const engine = createFakeEngine({
    getSessionManager: undefined,
    prepareSessionCloseFinalization: undefined,
    dispose: undefined,
    isHeadless: () => false,
    isGoalContinuationBlocked: () => false,
    run: async (task, options) => {
      expect(options?.permissionMode).toBe("dontAsk");
      ran.push(task);
      return {
        text: "finished",
        reason: "completed",
        sessionId,
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  });
  const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
  const session = await manager.getOrCreate(sessionId, { cwd: root });
  const host = new BackgroundParkHost(root, mailbox, () => {
    pending.add(
      wakeSessionForBackgroundResults({
        sessionId,
        manager,
        rehydrate: async () => session,
        approvalRouter: {} as never,
        notificationMailbox: mailbox,
        backgroundPark: host,
        resolveWorkspace: async () => ({ cwd: root }),
        onStream() {},
      }),
    );
  });
  session.setBackgroundParkFence(() => host.revoke(sessionId));
  const shell = backgroundShellManager.spawnBackground({
    sessionId,
    cwd: root,
    command: 'node -e "setTimeout(() => {}, 30000)"',
    observeOnly: true,
  });
  if (!shell.ok) throw new Error(shell.error);
  try {
    const target = backgroundShellManager.waitSnapshot(shell.shellId, sessionId)!;
    const prepared = host.prepare(
      sessionId,
      origin,
    )({
      cwd: root,
      origin,
      permissionMode: "dontAsk",
      refs: [target.work_ref],
      match: "all",
      timeoutMs: 10_000,
    })!;
    expect(prepared.activate()).toBe(true);
    const unrelated = backgroundWaitRef("shell", "other-shell", {});
    observe(mailbox, "other-shell", unrelated);
    host.update(sessionId);
    expect(pending.size).toBe(0);
    expect(host.status(sessionId)).toBe("waiting");
    observe(mailbox, shell.shellId, target.work_ref);
    host.update(sessionId);
    expect(await Promise.all(pending)).toContain(true);
    host.update(sessionId);
    expect(ran).toHaveLength(1);
    expect(ran[0]).toContain(target.work_ref);
    expect(ran[0]).not.toContain(unrelated);
    expect(host.status(sessionId)).toBe("inactive");
    expect(mailbox.observedResult(sessionId, unrelated)).toBeDefined();
  } finally {
    host.close();
    await backgroundShellManager.killSession(sessionId);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a mixed wait survives a cold start after the registered owners finish", async () => {
  const { root } = createFixture();
  const persistence = {
    fileForSession: (id: string) => join(root, id, "pending.json"),
    listSessionIds: () => [sessionId],
  };
  const wakeups: string[] = [];
  const host = new BackgroundParkHost(root, notificationQueue, (id) => wakeups.push(id));
  const coldMailbox = new NotificationQueue();
  const cold = new BackgroundParkHost(root, coldMailbox, (id) => wakeups.push(id));
  notificationQueue.reset();
  notificationQueue.attachPersistence(persistence);
  try {
    asyncAgentRegistry.register({
      agentId: "parked-child",
      sessionId,
      description: "child",
      observeOnly: true,
      status: "running",
      startedAt: Date.now(),
      abort: () => {},
    });
    backgroundJobRegistry.start("parked-job", sessionId, "movie", {
      kind: "video",
      observeOnly: true,
    });
    const childRef = asyncAgentRegistry.waitRef("parked-child", sessionId)!;
    const jobRef = backgroundJobRegistry.waitRef("parked-job", sessionId)!;
    let activate: (() => boolean) | undefined;
    const args = {
      targets: [childRef, jobRef].map((work_ref) => ({ work_ref, until: "terminal" })),
      match: "all",
      mode: "park",
      timeout_ms: 5_000,
    };
    const context = {
      cwd: root,
      sessionId,
      originClientMessageId: origin,
      armBackgroundPark: (request: Parameters<ReturnType<typeof host.prepare>>[0]) => {
        const armed = host.prepare(sessionId, origin)(request);
        activate = armed?.activate;
        return armed?.id;
      },
    };
    expect(
      JSON.parse(await waitBackgroundTool(args, { ...context, sessionId: "different" })),
    ).toEqual({ status: "unavailable" });
    expect(activate).toBeUndefined();
    expect(JSON.parse(await waitBackgroundTool(args, context)).status).toBe("parked");
    expect(activate?.()).toBe(true);
    host.update(sessionId);
    expect(host.status(sessionId)).toBe("waiting");

    asyncAgentRegistry.markCompleted("parked-child", "child result");
    host.update(sessionId);
    expect(host.status(sessionId)).toBe("waiting");
    backgroundJobRegistry.finish("parked-job", { status: "failed", finalText: "render refused" });
    expect(notificationQueue.hasPendingDelivery(sessionId)).toBe(false);
    expect(notificationQueue.drainAll(sessionId)).toEqual([]);
    host.close();
    notificationQueue.attachPersistence(null);
    notificationQueue.reset();
    asyncAgentRegistry.reset();
    backgroundJobRegistry.reset();

    coldMailbox.attachPersistence(persistence);
    expect(coldMailbox.restorePersistedSessions()).toEqual([]);
    cold.update(sessionId);
    expect(wakeups).toEqual([sessionId]);
    const claim = cold.claim(sessionId, root)!;
    expect(claim.message).toContain(
      JSON.stringify({
        status: "satisfied",
        targets: [
          { work_ref: childRef, status: "completed" },
          { work_ref: jobRef, status: "failed" },
        ],
      }),
    );
    expect(claim.begin()).toBe(true);
    claim.accept();
    expect(cold.claim(sessionId, root)).toBeUndefined();
  } finally {
    host.close();
    cold.close();
    notificationQueue.attachPersistence(null);
    notificationQueue.reset();
    asyncAgentRegistry.reset();
    backgroundJobRegistry.reset();
    rmSync(root, { recursive: true, force: true });
  }
});

async function armReadiness(host: BackgroundParkHost, root: string) {
  const reservation = createServer();
  const opened = once(reservation, "listening");
  reservation.listen(0, "127.0.0.1");
  await opened;
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const shell = backgroundShellManager.spawnBackground({
    sessionId,
    cwd: root,
    command: `node -e 'require("node:net").createServer(s => s.destroy()).listen(${port}, "127.0.0.1")'`,
    observeOnly: true,
    servicePort: port,
  });
  if (!shell.ok) throw new Error(shell.error);
  const workRef = backgroundShellManager.waitSnapshot(shell.shellId, sessionId)!.work_ref;
  const readinessRef = backgroundShellManager.readinessRef(shell.shellId, sessionId, workRef);
  expect(readinessRef).toBeDefined();
  let activate: (() => boolean) | undefined;
  const result = await waitBackgroundTool(
    {
      targets: [{ until: "ready", work_ref: workRef, readiness_ref: readinessRef }],
      match: "all",
      mode: "park",
      timeout_ms: 6_000,
    },
    {
      cwd: root,
      sessionId,
      originClientMessageId: origin,
      armBackgroundPark: (request) => {
        const prepared = host.prepare(sessionId, origin)(request);
        activate = prepared?.activate;
        return prepared?.id;
      },
    },
  );
  expect(JSON.parse(result).status).toBe("parked");
  expect(activate?.()).toBe(true);
  return { workRef, shellId: shell.shellId };
}

test.skipIf(!supportsOwnedServiceReadiness())(
  "a parked readiness wait rechecks ownership and resumes the original session once",
  async () => {
    const { root } = createFixture();
    const mailbox = new NotificationQueue();
    const ran: string[] = [];
    const engine = createFakeEngine({
      getSessionManager: undefined,
      prepareSessionCloseFinalization: undefined,
      dispose: undefined,
      isHeadless: () => false,
      isGoalContinuationBlocked: () => false,
      run: async (task) => {
        ran.push(task);
        return {
          text: "finished",
          reason: "completed",
          sessionId,
          turnCount: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      },
    });
    const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
    const session = await manager.getOrCreate(sessionId, { cwd: root });
    const { promise: wake, resolve: woken } = Promise.withResolvers<void>();
    const host = new BackgroundParkHost(root, mailbox, woken, () => true);
    try {
      const { workRef } = await armReadiness(host, root);
      expect(ran).toHaveLength(0);
      await wake;
      const runWake = () =>
        wakeSessionForBackgroundResults({
          sessionId,
          manager,
          rehydrate: async () => session,
          approvalRouter: {} as never,
          notificationMailbox: mailbox,
          backgroundPark: host,
          resolveWorkspace: async () => ({ cwd: root }),
          onStream() {},
        });
      expect(await runWake()).toBe(true);
      expect(await runWake()).toBe(false);
      expect(ran).toHaveLength(1);
      expect(ran[0]).toContain(JSON.stringify({ work_ref: workRef, status: "ready" }));
      expect(host.status(sessionId)).toBe("inactive");
    } finally {
      host.close();
      await backgroundShellManager.killSession(sessionId);
      rmSync(root, { force: true, recursive: true });
    }
  },
  12_000,
);

test.skipIf(!supportsOwnedServiceReadiness())(
  "a stopped service or revoked network policy cannot deliver a cached readiness result",
  async () => {
    for (const interrupt of ["exit", "deny"] as const) {
      const { root } = createFixture();
      const { promise: wake, resolve: woken } = Promise.withResolvers<void>();
      const retry = Promise.withResolvers<void>();
      let wakeCount = 0;
      let allowed = true;
      const host = new BackgroundParkHost(
        root,
        new NotificationQueue(),
        () => {
          if (wakeCount++ === 0) woken();
          else retry.resolve();
        },
        () => allowed,
      );
      try {
        const { workRef, shellId } = await armReadiness(host, root);
        await wake;
        const claim = await host.claimForWake(sessionId, root, undefined, () => true);
        expect(claim?.message).toContain('"status":"ready"');
        if (interrupt === "exit") await backgroundShellManager.kill(shellId);
        else allowed = false;
        expect(claim?.begin()).toBe(false);
        await retry.promise;
        const update = await host.claimForWake(sessionId, root, undefined, () => true);
        const status = interrupt === "exit" ? "condition_unreachable" : "unavailable";
        expect(update?.message).toContain(`"work_ref":"${workRef}","status":"${status}"`);
        expect(update?.begin()).toBe(true);
        update?.accept();
      } finally {
        host.close();
        await backgroundShellManager.killSession(sessionId);
        rmSync(root, { force: true, recursive: true });
      }
    }
  },
  20_000,
);

function fakeWakeEngine(
  run: (
    task: string,
    options: Parameters<ReturnType<typeof createFakeEngine>["run"]>[1],
  ) => "completed" | "model_error",
) {
  return createFakeEngine({
    getSessionManager: undefined,
    prepareSessionCloseFinalization: undefined,
    dispose: undefined,
    isHeadless: () => false,
    isGoalContinuationBlocked: () => false,
    run: async (task, options) => {
      const reason = run(task, options);
      return {
        text: reason,
        reason,
        sessionId,
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  });
}

function armTimedOutPark(root: string, request: { cwd?: string; workspaceKey?: string } = {}) {
  const ledger = new BackgroundParkLedger(root);
  const row = ledger.prepare(sessionId, {
    cwd: request.cwd ?? root,
    ...(request.workspaceKey !== undefined && { workspaceKey: request.workspaceKey }),
    origin,
    permissionMode: "default",
    refs: [backgroundWaitRef("shell", "slow-shell", {})],
    match: "all",
    timeoutMs: 1,
  })!;
  return ledger.ready(sessionId, ledger.activate(sessionId, row)!, '{"status":"timed_out"}')!;
}

test("a failed wake turn releases its dispatch so later results still wake the Session", async () => {
  const { root } = createFixture();
  const mailbox = new NotificationQueue();
  const ran: string[] = [];
  let fail = true;
  const engine = fakeWakeEngine((task) => {
    ran.push(task);
    return fail ? "model_error" : "completed";
  });
  const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
  const session = await manager.getOrCreate(sessionId, { cwd: root });
  const host = new BackgroundParkHost(root, mailbox, () => {});
  const runWake = () =>
    wakeSessionForBackgroundResults({
      sessionId,
      manager,
      rehydrate: async () => session,
      approvalRouter: {} as never,
      notificationMailbox: mailbox,
      backgroundPark: host,
      resolveWorkspace: async () => ({ cwd: root }),
      onStream() {},
    });
  try {
    armTimedOutPark(root);
    expect(await runWake()).toBe(false);
    expect(ran).toHaveLength(1);
    // Not "waiting": a stuck dispatch would swallow every later idle-drain result.
    expect(host.status(sessionId)).toBe("ready");
    expect(new BackgroundParkLedger(root).read(sessionId)?.stage).toBe("ready");

    fail = false;
    expect(await runWake()).toBe(true);
    expect(ran).toHaveLength(2);
    expect(ran[1]).toContain('"status":"timed_out"');
    expect(host.status(sessionId)).toBe("inactive");
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a dispatch left by a dead owner is recovered on restart", () => {
  const { root } = createFixture();
  const ledger = new BackgroundParkLedger(root);
  const deliveries: string[] = [];
  const host = new BackgroundParkHost(root, new NotificationQueue(), (id) => {
    const delivery = host.claim(id, root);
    if (!delivery?.begin()) return;
    deliveries.push(delivery.message);
    delivery.accept();
  });
  try {
    const claimed = ledger.claim(sessionId, armTimedOutPark(root))!;
    expect(ledger.beginDispatch(sessionId, claimed)?.stage).toBe("dispatching");
    host.restore();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toContain('"status":"timed_out"');
    expect(ledger.read(sessionId)?.stage).toBe("consumed");
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a workspace change during a long wait still delivers the result and says so", () => {
  const { root } = createFixture();
  const host = new BackgroundParkHost(root, new NotificationQueue(), () => {});
  try {
    armTimedOutPark(root, { workspaceKey: '["p",1]' });
    const moved = join(root, "moved");
    const claim = host.claim(sessionId, moved, '["p",2]');
    expect(claim).toBeDefined();
    expect(claim!.message).toContain('"status":"timed_out"');
    expect(claim!.message).toContain(`it began in ${JSON.stringify(root)}`);
    expect(claim!.begin()).toBe(true);
    claim!.accept();
    expect(host.status(sessionId)).toBe("inactive");

    armTimedOutPark(root, { workspaceKey: '["p",2]' });
    const same = host.claim(sessionId, root, '["p",2]')!;
    expect(same.message).not.toContain("workspace changed");
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["park", "park with old run", "result with old run", "result after rebinding"])("withdrawing the original message aborts a dispatched continuation (%s)", async (mode) => {
  const { root } = createFixture();
  const mailbox = new NotificationQueue();
  let started!: (signal: AbortSignal) => void;
  const running = new Promise<AbortSignal>((resolve) => {
    started = resolve;
  });
  const engine = fakeWakeEngine(() => "completed");
  const run = engine.run.bind(engine);
  engine.run = async (task, opts) => {
    if (opts?.backgroundParkOrigin) {
      if (mode === "result after rebinding")
        opts.onStream?.({
          type: "session_started",
          sessionId,
          promptTokens: 0,
          runId: "wake-run",
          previousRunId: "original-run",
        });
      started(opts.signal!);
      await new Promise<void>((resolve) => opts.signal!.addEventListener("abort", () => resolve()));
    }
    return run(task, opts);
  };
  const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
  const session = await manager.getOrCreate(sessionId, { cwd: root });
  const host = new BackgroundParkHost(root, mailbox, () => {});
  const scopedInputs = new ScopedInputs(root, mailbox, host, new Set());
  if (mode.startsWith("result")) {
    mailbox.attachWithdrawalCheck(scopedInputs.withdrawn);
    mailbox.enqueue(
      {
        agentId: "shell-1",
        workKind: "shell",
        description: "build",
        status: "completed",
        finalText: "ok",
        originClientMessageId: origin,
        enqueuedAt: Date.now(),
      },
      sessionId,
    );
  } else armTimedOutPark(root);
  const wake = wakeSessionForBackgroundResults({
    sessionId,
    manager,
    rehydrate: async () => session,
    approvalRouter: {} as never,
    notificationMailbox: mailbox,
    backgroundPark: host,
    resolveWorkspace: async () => ({ cwd: root }),
    onStream() {},
  });
  try {
    const signal = await running;
    if (mode === "result after rebinding") expect(session.activeRunId).toBe("wake-run");
    // Before session_started, two absent run IDs cannot authorize a regular Stop.
    expect(session.cancelActiveTurn(origin)).toBe(false);
    const cancel = (id: string) =>
      new Promise<void>((resolve) => {
        handleCancelRequest(
          {
            jsonrpc: "2.0",
            id,
            method: "agent/cancel",
            params: {
              sessionId,
              expectedClientMessageId: id,
              ...(mode === "result after rebinding"
                ? { expectedRunId: session.activeRunId }
                : {
                    withdrawInput: true,
                    ...(mode !== "park" && { expectedRunId: "original-run" }),
                  }),
            },
          },
          {
            chatManager: manager,
            scopedInputs,
            transport: {
              send(m) {
                if ("id" in m) resolve();
              },
            },
            cancelRunStarts: () => false,
            releaseGoal() {},
            cancelSessionApprovals() {},
            cancelLegacyRun: () => false,
          },
        );
      });
    await cancel("different-input");
    expect(signal.aborted).toBe(false);
    await cancel(origin);
    expect(signal.aborted).toBe(true);
  } finally {
    session.cancel();
    await wake;
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a wake turn can park again, but only within a bounded chain", async () => {
  const { root } = createFixture();
  const mailbox = new NotificationQueue();
  const parks: (string | undefined)[] = [];
  const reference = backgroundWaitRef("shell", "next-shell", {});
  const engine = fakeWakeEngine((_task, options) => {
    // The provider accepts the woken turn before any tool can park.
    options?.onStream?.({ type: "text_delta", text: "waiting again" });
    const parkOrigin = options?.backgroundParkOrigin;
    expect(parkOrigin).toBeString();
    const prepared = options?.prepareBackgroundPark?.({
      origin: parkOrigin!,
      cwd: root,
      permissionMode: "default",
      refs: [reference],
      match: "all",
      timeoutMs: 1,
    });
    parks.push(prepared?.id);
    prepared?.activate();
    return "completed";
  });
  const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
  const session = await manager.getOrCreate(sessionId, { cwd: root });
  const host = new BackgroundParkHost(root, mailbox, () => {});
  const runWake = () =>
    wakeSessionForBackgroundResults({
      sessionId,
      manager,
      rehydrate: async () => session,
      approvalRouter: {} as never,
      notificationMailbox: mailbox,
      backgroundPark: host,
      resolveWorkspace: async () => ({ cwd: root }),
      onStream() {},
    });
  const ledger = new BackgroundParkLedger(root);
  try {
    armTimedOutPark(root);
    for (let wake = 0; wake < MAX_CHAINED_BACKGROUND_PARKS + 1; wake++) {
      expect(await runWake()).toBe(true);
      await Promise.resolve();
      const row = ledger.read(sessionId)!;
      if (row.stage === "armed") ledger.ready(sessionId, row, '{"status":"timed_out"}');
    }
    expect(parks.slice(0, MAX_CHAINED_BACKGROUND_PARKS).every(Boolean)).toBe(true);
    expect(parks[MAX_CHAINED_BACKGROUND_PARKS]).toBeUndefined();
    expect(ledger.read(sessionId)?.stage).toBe("consumed");
    // A user-originated wait starts a fresh chain.
    expect(
      host.prepare(
        sessionId,
        origin,
      )({
        origin,
        cwd: root,
        permissionMode: "default",
        refs: [reference],
        match: "all",
        timeoutMs: 1,
      }),
    ).toBeDefined();
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("readiness checks never strand an armed row", () => {
  const shellRef = backgroundWaitRef("shell", "service", {});
  const readinessRef = `tcp1.${randomUUID()}`;
  let boundary: ReturnType<typeof spyOn>;
  let check: ReturnType<typeof spyOn>;

  function armReadinessRow(root: string) {
    const ledger = new BackgroundParkLedger(root);
    const row = ledger.prepare(sessionId, {
      origin,
      cwd: root,
      permissionMode: "default",
      refs: [shellRef],
      readiness: { [shellRef]: readinessRef },
      match: "all",
      timeoutMs: 30_000,
    })!;
    return { ledger, row: ledger.activate(sessionId, row)! };
  }

  beforeEach(() => {
    boundary = spyOn(backgroundShellManager, "readinessBoundary").mockImplementation(
      (_id, _sid, ref) => ({ work_ref: ref, status: "running" }),
    );
  });
  afterEach(() => {
    boundary.mockRestore();
    check?.mockRestore();
  });

  test("a thrown poll is retried", async () => {
    const { root } = createFixture();
    let calls = 0;
    check = spyOn(backgroundShellManager, "checkReadiness").mockImplementation(
      async (_id, _sid, ref) => {
        if (calls++ === 0) throw new Error("probe failed");
        return { work_ref: ref, status: "ready" };
      },
    );
    const woken = Promise.withResolvers<void>();
    const host = new BackgroundParkHost(
      root,
      new NotificationQueue(),
      () => woken.resolve(),
      () => true,
    );
    try {
      armReadinessRow(root);
      host.update(sessionId);
      await woken.promise;
      expect(calls).toBe(2);
      expect(host.status(sessionId)).toBe("ready");
    } finally {
      host.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a claim that loses currency, overlaps or throws rearms and wakes again", async () => {
    for (const interrupt of ["stale", "overlap", "throw"] as const) {
      const { root } = createFixture();
      let wakes = 0;
      let rewoken = Promise.withResolvers<void>();
      const host = new BackgroundParkHost(
        root,
        new NotificationQueue(),
        () => {
          wakes += 1;
          rewoken.resolve();
        },
        () => true,
      );
      const gate = Promise.withResolvers<void>();
      let thrown = false;
      check = spyOn(backgroundShellManager, "checkReadiness").mockImplementation(
        async (_id, _sid, ref) => {
          if (interrupt === "overlap") await gate.promise;
          if (interrupt === "throw" && !thrown) {
            thrown = true;
            throw new Error("probe failed");
          }
          return { work_ref: ref, status: "ready" };
        },
      );
      try {
        armReadinessRow(root);
        host.update(sessionId);
        if (interrupt === "overlap") gate.resolve();
        await rewoken.promise;
        rewoken = Promise.withResolvers<void>();
        expect(host.status(sessionId)).toBe("ready");

        if (interrupt === "overlap") {
          const blocked = Promise.withResolvers<void>();
          check.mockImplementation(async (_id, _sid, ref) => {
            await blocked.promise;
            return { work_ref: ref, status: "ready" };
          });
          const first = host.claimForWake(sessionId, root, undefined, () => true);
          const second = await host.claimForWake(sessionId, root, undefined, () => true);
          expect(second).toBeUndefined();
          blocked.resolve();
          expect(await first).toBeUndefined();
          check.mockImplementation(async (_id, _sid, ref) => ({ work_ref: ref, status: "ready" }));
        } else {
          thrown = false;
          let current = true;
          const claim = await host.claimForWake(sessionId, root, undefined, () => {
            if (interrupt === "throw") return true;
            const was = current;
            current = false;
            return was;
          });
          expect(claim).toBeUndefined();
        }
        await rewoken.promise;
        expect(wakes).toBe(2);
        const claim = await host.claimForWake(sessionId, root, undefined, () => true);
        expect(claim?.begin()).toBe(true);
        claim?.accept();
        expect(host.status(sessionId)).toBe("inactive");
      } finally {
        host.close();
        check.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
