import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { BackgroundShellManager } from "../../runtime/background-shell.js";
import { supportsOwnedServiceReadiness } from "../../runtime/owned-service-readiness.js";
import type { ToolContext } from "../context.js";
import { ToolRegistry } from "../registry.js";
import { createFakeToolContext } from "../testing/tool-registry-harness.js";
import { asyncAgentRegistry } from "./agent-registry.js";
import { notificationQueue } from "./agent-notifications.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { bashTool } from "./bash.js";
import { waitBackgroundTool } from "./background-wait.js";

const sessionId = "background-wait-fixture";
const shells = new BackgroundShellManager();
const ctx = createFakeToolContext(new ToolRegistry(), {
  sessionId,
  overrides: { backgroundShells: shells, allowBackgroundShells: true },
});

function wait(
  refs: string[],
  options: { match?: "all" | "any"; timeoutMs?: number; signal?: AbortSignal } = {},
) {
  return waitBackgroundTool(
    {
      targets: refs.map((work_ref) => ({ work_ref, until: "terminal" })),
      match: options.match ?? "all",
      mode: "bounded",
      timeout_ms: options.timeoutMs ?? 1_000,
    },
    { ...ctx, signal: options.signal },
  ).then((text) => JSON.parse(text));
}

afterEach(async () => {
  asyncAgentRegistry.reset();
  backgroundJobRegistry.reset();
  await shells.killAll();
  shells._clear();
});

test("native registry exposes the bounded wait; a background Bash receipt waits for real exit", async () => {
  expect(new ToolRegistry().getTool("WaitBackground")?.isReadOnly).toBe(true);
  const result = await bashTool(
    {
      command: "exit 7",
      run_in_background: true,
      background_behavior: "continue",
    },
    ctx,
  );
  const text = typeof result === "string" ? result : result.ok ? result.result : result.error;
  const reference = /^work_ref: (\S+)$/m.exec(text ?? "")?.[1];
  expect(reference).toBeDefined();
  const expected = {
    status: "satisfied",
    targets: [{ work_ref: reference, status: "failed", exit_code: 7 }],
  };
  expect(await wait([reference!])).toEqual(expected);
  // Exit before registration is still observed from the current owner record.
  expect(await wait([reference!])).toEqual(expected);
});

test("a shell launched for observation has a cold-readable receipt without a pending model delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeshell-observed-shell-"));
  const persistence = {
    fileForSession: (id: string) => join(root, id, "pending-notifications.json"),
    listSessionIds: () => [sessionId],
  };
  notificationQueue.reset();
  notificationQueue.attachPersistence(persistence);
  try {
    const result = await bashTool(
      { command: "exit 7", run_in_background: true, background_behavior: "observe_only" },
      ctx,
    );
    const text = typeof result === "string" ? result : result.ok ? result.result : result.error;
    const reference = /^work_ref: (\S+)$/m.exec(text ?? "")?.[1];
    expect(reference).toBeDefined();
    const expected = {
      status: "satisfied",
      targets: [{ work_ref: reference, status: "failed", exit_code: 7 }],
    };
    expect(await wait([reference!])).toEqual(expected);
    expect(notificationQueue.hasWakeableResults(sessionId)).toBe(false);
    expect(notificationQueue.hasPendingDelivery(sessionId)).toBe(false);
    expect(notificationQueue.drainAll(sessionId)).toEqual([]);
    expect(notificationQueue.getSnapshot(sessionId)).toMatchObject([
      { kind: "result", delivery: "observe-only", payload: { workRef: reference, exitCode: 7 } },
    ]);

    // Drop volatile owner and mailbox state while leaving the durable file.
    shells._clear();
    notificationQueue.attachPersistence(null);
    notificationQueue.reset();
    notificationQueue.attachPersistence(persistence);
    expect(notificationQueue.restorePersistedSessions()).toEqual([]);
    expect(await wait([reference!])).toEqual(expected);
    const foreign = await waitBackgroundTool(
      {
        mode: "bounded",
        match: "all",
        targets: [{ work_ref: reference, until: "terminal" }],
        timeout_ms: 100,
      },
      { ...ctx, sessionId: "another-session" },
    );
    expect(JSON.parse(foreign)).toEqual({ status: "unavailable" });
  } finally {
    notificationQueue.attachPersistence(null);
    notificationQueue.reset();
    rmSync(root, { recursive: true, force: true });
  }
});

test("closing the session suppresses late observed shell receipts", async () => {
  notificationQueue.reset(sessionId);
  try {
    const started = shells.spawnBackground({
      command: 'node -e "setTimeout(() => {}, 30000)"',
      sessionId,
      cwd: ctx.cwd!,
      observeOnly: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    const original = shells.waitSnapshot(started.shellId, sessionId)!;
    const pending = wait([original.work_ref], { timeoutMs: 8_000 });
    await shells.killSession(sessionId);
    expect(await pending).toMatchObject({
      status: "satisfied",
      targets: [{ work_ref: original.work_ref, status: "cancelled" }],
    });
    expect(notificationQueue.getSnapshot(sessionId)).toEqual([]);
  } finally {
    notificationQueue.reset(sessionId);
  }
});

test("any settles on a failure; all waits for the other owner and reports the separate outcomes", async () => {
  asyncAgentRegistry.register({
    agentId: "subtask",
    sessionId,
    status: "running",
    startedAt: Date.now(),
    description: "fixture child",
    abort: () => {
      throw new Error("Waiting does not abort the child");
    },
  });
  backgroundJobRegistry.start("render", sessionId);
  const job = backgroundJobRegistry.waitRef("render", sessionId)!;
  const agent = asyncAgentRegistry.waitRef("subtask", sessionId)!;
  let allSettled = false;
  const all = wait([agent, job]).finally(() => {
    allSettled = true;
  });
  const any = wait([agent, job], { match: "any" });
  backgroundJobRegistry.finish("render", { status: "failed" });
  expect(await any).toEqual({
    status: "satisfied",
    targets: [
      { work_ref: agent, status: "running" },
      { work_ref: job, status: "failed" },
    ],
  });
  expect(allSettled).toBe(false);
  asyncAgentRegistry.markCancelled("subtask");
  expect(await all).toEqual({
    status: "satisfied",
    targets: [
      { work_ref: agent, status: "cancelled" },
      { work_ref: job, status: "failed" },
    ],
  });
});

test("listing and waiting refuse another session and an earlier execution with a reused job ID", async () => {
  backgroundJobRegistry.start("other", "another-session");
  backgroundJobRegistry.start("same-id", sessionId);
  const previous = backgroundJobRegistry.waitRef("same-id", sessionId)!;
  const foreign = backgroundJobRegistry.waitRef("other", "another-session")!;
  expect(JSON.parse(await waitBackgroundTool({ action: "list" }, ctx))).toEqual({
    status: "listed",
    capabilities: {
      conditions: supportsOwnedServiceReadiness() ? ["terminal", "ready"] : ["terminal"],
      modes: ["bounded"],
    },
    targets: [{ work_id: "same-id", kind: "job", work_ref: previous, status: "running" }],
  });
  expect(await wait([foreign])).toEqual({ status: "unavailable" });

  const original = wait([previous]);
  backgroundJobRegistry.start("same-id", sessionId);
  const replacement = backgroundJobRegistry.waitRef("same-id", sessionId)!;
  expect(replacement).not.toBe(previous);
  backgroundJobRegistry.finish("same-id");
  expect(await original).toEqual({
    status: "unavailable",
    targets: [{ work_ref: previous, status: "unavailable" }],
  });
  expect(await wait([replacement, foreign], { match: "any" })).toEqual({ status: "unavailable" });
});

test("deadlines and Stop settle only the wait; a later wait can still see the original work", async () => {
  let stopped = false;
  backgroundJobRegistry.start("service", sessionId, "fixture", {
    abort: () => {
      stopped = true;
    },
  });
  const reference = backgroundJobRegistry.waitRef("service", sessionId)!;
  const running = [{ work_ref: reference, status: "running" }];
  expect(await wait([reference], { timeoutMs: 5 })).toEqual({
    status: "timed_out",
    targets: running,
  });
  const stop = new AbortController();
  const result = wait([reference], { signal: stop.signal });
  stop.abort();
  expect(await result).toEqual({ status: "cancelled", targets: running });
  expect(stopped).toBe(false);
  backgroundJobRegistry.finish("service");
  expect(await wait([reference])).toEqual({
    status: "satisfied",
    targets: [{ work_ref: reference, status: "completed" }],
  });
});

test("an owner cancellation remains pending until the job releases its resources", async () => {
  let release!: () => void;
  const teardown = new Promise<void>((done) => {
    release = done;
  });
  backgroundJobRegistry.start("stopping", sessionId, "fixture", { abort: () => teardown });
  const reference = backgroundJobRegistry.waitRef("stopping", sessionId)!;
  const cancelling = backgroundJobRegistry.cancel("stopping");
  try {
    expect(await wait([reference], { timeoutMs: 5 })).toEqual({
      status: "timed_out",
      targets: [{ work_ref: reference, status: "running" }],
    });
  } finally {
    release();
    await cancelling;
  }
  expect(await wait([reference])).toEqual({
    status: "satisfied",
    targets: [{ work_ref: reference, status: "cancelled" }],
  });
});

test("park arms only an exact observe-only Shell from an identified native run", async () => {
  const observed = shells.spawnBackground({
    command: 'node -e "setTimeout(() => {}, 30000)"',
    cwd: ctx.cwd!,
    sessionId,
    observeOnly: true,
  });
  if (!observed.ok) throw new Error(observed.error);
  const workRef = shells.waitSnapshot(observed.shellId, sessionId)!.work_ref;
  const requests: unknown[] = [];
  const args = {
    mode: "park",
    match: "all",
    timeout_ms: 60_000,
    targets: [{ work_ref: workRef, until: "terminal" }],
  };
  const result = await waitBackgroundTool(args, {
    ...ctx,
    originClientMessageId: "current-input",
    permissionMode: "default",
    armBackgroundPark: (request) => {
      requests.push(request);
      return "fixture-wait";
    },
  });
  expect(JSON.parse(result)).toEqual({ status: "parked", wait_id: "fixture-wait" });
  expect(requests).toEqual([
    {
      origin: "current-input",
      cwd: ctx.cwd,
      permissionMode: "default",
      refs: [workRef],
      match: "all",
      timeoutMs: 60_000,
    },
  ]);
  // A host-synthesized wake turn has no user message id but carries its own origin.
  const wake = await waitBackgroundTool(args, {
    ...ctx,
    backgroundParkOrigin: "background-wake:fixture",
    permissionMode: "default",
    armBackgroundPark: (request) => {
      requests.push(request);
      return "wake-wait";
    },
  });
  expect(JSON.parse(wake)).toEqual({ status: "parked", wait_id: "wake-wait" });
  expect(requests[1]).toMatchObject({ origin: "background-wake:fixture" });
  expect(shells.waitSnapshot(observed.shellId, sessionId)?.status).toBe("running");
});

test("unsupported waits and over-budget requests fail without subscribing", async () => {
  const target = { work_ref: "invalid", until: "terminal" };
  const bounded = { mode: "bounded", match: "all", targets: [target], timeout_ms: 10 };
  const run = (args: Record<string, unknown>) =>
    waitBackgroundTool({ ...bounded, ...args }, ctx).then((text) => JSON.parse(text));
  expect(await run({ mode: "park" })).toEqual({ status: "unsupported", mode: "park" });
  expect(await run({ targets: [{ ...target, until: "ready" }] })).toEqual({
    status: "unsupported",
    until: "ready",
  });
  expect(await run({ timeout_ms: 10_001 })).toEqual({ status: "invalid_request" });
  expect(await run({ targets: Array(17).fill(target) })).toEqual({ status: "invalid_request" });
});

test("an unconfirmed observed job cancellation cannot satisfy either wait mode", async () => {
  notificationQueue.reset(sessionId);
  const id = "unconfirmed-cancellation";
  backgroundJobRegistry.start(id, sessionId, "fixture", {
    kind: "drive-agent",
    observeOnly: true,
    abort: async () => {
      throw new Error("no owner confirmation");
    },
  });
  const reference = backgroundJobRegistry.waitRef(id, sessionId)!;
  expect(await backgroundJobRegistry.cancel(id)).toBe(true);
  expect(notificationQueue.observedResult(sessionId, reference)).toBeUndefined();
  expect(await wait([reference])).toEqual({
    status: "unavailable",
    targets: [{ work_ref: reference, status: "unavailable" }],
  });
  const result = await waitBackgroundTool(
    {
      targets: [{ work_ref: reference, until: "terminal" }],
      mode: "park",
      match: "all",
      timeout_ms: 1000,
    },
    {
      ...ctx,
      originClientMessageId: "origin",
      armBackgroundPark: () => {
        throw new Error("must not park for a terminal unknown");
      },
    },
  );
  expect(JSON.parse(result)).toEqual({
    status: "unavailable",
    targets: [{ work_ref: reference, status: "unavailable" }],
  });
});

async function openFixtureSocket() {
  const listener = createServer((socket) => socket.destroy());
  const opened = once(listener, "listening");
  listener.listen(0, "127.0.0.1");
  await opened;
  return {
    port: (listener.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => listener.close(() => resolve())),
  };
}

function readinessRequest(workRef: string, readinessRef: string, timeoutMs = 3_000) {
  return {
    mode: "bounded",
    match: "all",
    timeout_ms: timeoutMs,
    targets: [{ work_ref: workRef, until: "ready", readiness_ref: readinessRef }],
  };
}

test.skipIf(!supportsOwnedServiceReadiness())(
  "returns readiness only for the exact managed loopback service",
  async () => {
    const socket = await openFixtureSocket();
    await socket.close();
    const command = `node -e 'require("node:net").createServer(s => s.destroy()).listen(${socket.port}, "127.0.0.1")'`;
    const result = await bashTool(
      {
        command,
        run_in_background: true,
        background_behavior: "observe_only",
        service_port: socket.port,
      },
      ctx,
    );
    const text = typeof result === "string" ? result : result.ok ? result.result : result.error;
    const workRef = /^work_ref: (\S+)$/m.exec(text ?? "")?.[1];
    const readinessRef = /^readiness_ref: (\S+)$/m.exec(text ?? "")?.[1];
    if (!workRef || !readinessRef) throw new Error("Missing references for the managed service.");
    const list = { action: "list" };
    expect(JSON.parse(await waitBackgroundTool(list, ctx))).toMatchObject({
      capabilities: { conditions: ["terminal", "ready"] },
      targets: [{ work_ref: workRef, readiness_ref: readinessRef, status: "running" }],
    });
    expect(
      JSON.parse(await waitBackgroundTool(list, { ...ctx, sessionId: "different" })),
    ).toMatchObject({ targets: [] });
    const offline: ToolContext = {
      ...ctx,
      sandbox: {
        name: "seatbelt",
        network: "deny",
        wrap: () => {
          throw new Error("must reject before probing");
        },
      },
    };
    const offlineList = JSON.parse(await waitBackgroundTool(list, offline));
    expect(offlineList.capabilities.conditions).toEqual(["terminal"]);
    expect(offlineList.targets[0]?.readiness_ref).toBeUndefined();
    const request = readinessRequest(workRef, readinessRef);
    expect(
      JSON.parse(await waitBackgroundTool(request, { ...ctx, sessionId: "different" })),
    ).toEqual({
      status: "unavailable",
    });
    expect(JSON.parse(await waitBackgroundTool(request, offline))).toEqual({
      status: "unsupported",
      until: "ready",
    });
    expect(JSON.parse(await waitBackgroundTool(request, ctx))).toEqual({
      status: "satisfied",
      targets: [{ work_ref: workRef, status: "ready" }],
    });
    const running = shells.listForSession(sessionId)[0]!;
    expect(running.status).toBe("running");
    await shells.kill(running.shellId);
    expect(JSON.parse(await waitBackgroundTool(request, ctx))).toMatchObject({
      status: "condition_unreachable",
      targets: [{ work_ref: workRef, status: "condition_unreachable" }],
    });
  },
);

test.skipIf(!supportsOwnedServiceReadiness())(
  "an unrelated listener cannot satisfy managed readiness",
  async () => {
    const socket = await openFixtureSocket();
    try {
      const spawned = shells.spawnBackground({
        command: 'node -e "setTimeout(() => {}, 10000)"',
        cwd: ctx.cwd!,
        sessionId,
        observeOnly: true,
        servicePort: socket.port,
      });
      if (!spawned.ok) throw new Error(spawned.error);
      const workRef = shells.waitSnapshot(spawned.shellId, sessionId)!.work_ref;
      const readinessRef = shells.readinessRef(spawned.shellId, sessionId, workRef)!;
      const result = await waitBackgroundTool(readinessRequest(workRef, readinessRef, 450), ctx);
      expect(JSON.parse(result)).toEqual({
        status: "timed_out",
        targets: [{ work_ref: workRef, status: "running" }],
      });
    } finally {
      await socket.close();
    }
  },
);

test.skipIf(!supportsOwnedServiceReadiness())("a finished shell cannot become ready", async () => {
  const spawned = shells.spawnBackground({
    command: "exit 7",
    cwd: ctx.cwd!,
    sessionId,
    observeOnly: true,
    servicePort: 39999,
  });
  if (!spawned.ok) throw new Error(spawned.error);
  const workRef = shells.waitSnapshot(spawned.shellId, sessionId)!.work_ref;
  const readinessRef = shells.readinessRef(spawned.shellId, sessionId, workRef)!;
  expect(
    JSON.parse(await waitBackgroundTool(readinessRequest(workRef, readinessRef), ctx)),
  ).toEqual({
    status: "condition_unreachable",
    targets: [{ work_ref: workRef, status: "condition_unreachable", exit_code: 7 }],
  });
});

test("an offline shell cannot register a host-side readiness probe", () => {
  const spawn = shells.spawnBackground({
    command: "exit 0",
    cwd: ctx.cwd!,
    sessionId,
    observeOnly: true,
    servicePort: 31009,
    sandbox: {
      name: "seatbelt",
      network: "deny",
      wrap: () => {
        throw new Error("must reject before spawn");
      },
    },
  });
  expect(spawn).toEqual({
    ok: false,
    error: "Owned loopback readiness is unavailable for this shell.",
  });
  expect(shells.listForSession(sessionId)).toEqual([]);
});

test("explicit task isolation fails closed without a capability, including foreground requests", async () => {
  for (const run_in_background of [true, false]) {
    const result = await bashTool(
      {
        command: "echo synthetic",
        isolation: "worktree",
        background_behavior: "continue",
        run_in_background,
      },
      ctx,
    );
    expect(result).toMatchObject({ ok: false });
    expect(shells.listForSession(sessionId)).toHaveLength(0);
  }
});

test.skipIf(process.platform === "win32")("a shell task retains its lease for redirected children", async () => {
  const { createOffBackend } = await import("../sandbox/off.js");
  let captures = 0;
  let releases = 0;
  const result = await shells.spawnTask(
    { sessionId, cwd: ctx.cwd!, command: "nohup sleep 12 </dev/null >/dev/null 2>&1 & echo launched", observeOnly: true },
    async (attempt) => ({
      cwd: ctx.cwd!,
      sandbox: createOffBackend(),
      current: () => true,
      release: async () => { releases++; },
      async capture() {
        captures++;
        return undefined;
      },
      publish: () => attempt,
    }),
  );
  if (!result.ok) throw new Error(result.error);
  const deadline = Date.now() + 5_000;
  while (!shells.readOutputRaw(result.shellId)?.includes("launched") && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 20));
  expect(shells.readOutputRaw(result.shellId)).toContain("launched");
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect(releases).toBe(0);
  expect(shells.waitSnapshot(result.shellId, sessionId)?.status).toBe("running");
  await Promise.all([shells.kill(result.shellId, sessionId), shells.killAll()]);
  expect(shells.waitSnapshot(result.shellId, sessionId)?.status).toBe("cancelled");
  expect(captures).toBe(0);
  expect(releases).toBe(1);
});

test("task cancellation during capture cannot publish, even if the capability ignores abort", async () => {
  const { createOffBackend } = await import("../sandbox/off.js");
  let publish = 0,
    release = 0;
  let accept!: () => void, begin!: () => void;
  const pending = new Promise<void>((resolve) => {
    accept = resolve;
  });
  const capturing = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const result = await shells.spawnTask(
    { sessionId, cwd: ctx.cwd!, command: "exit 0", observeOnly: true },
    async (attempt) => ({
      cwd: ctx.cwd!,
      sandbox: createOffBackend(),
      current: () => true,
      release: async () => {
        release++;
      },
      async capture() {
        begin();
        await pending;
        return {
          repositoryRoot: "/repo",
          root: "/task",
          branch: "test",
          baseRef: "a".repeat(40),
          headRef: "b".repeat(40),
          hasUncommittedChanges: false,
        };
      },
      publish: () => {
        publish++;
        return attempt;
      },
    }),
  );
  if (!result.ok) throw new Error(result.error);
  await capturing;
  const initial = shells.waitSnapshot(result.shellId, sessionId)!;
  expect(initial.status).toBe("running");
  expect(shells.isObservedWait(result.shellId, sessionId, initial.work_ref)).toBe(true);
  const killed = shells.kill(result.shellId, sessionId);
  accept();
  await killed;
  expect((await wait([initial.work_ref])).targets[0].status).toBe("cancelled");
  expect(publish).toBe(0);
  expect(release).toBe(1);
});

test("closing a Session during task preparation prevents spawn and releases only that reservation", async () => {
  const { createOffBackend } = await import("../sandbox/off.js");
  let resume!: () => void;
  const ready = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let releases = 0;
  const launch = shells.spawnTask(
    { sessionId, cwd: ctx.cwd!, command: "echo must-not-run" },
    async () => {
      await ready;
      return {
        cwd: ctx.cwd!,
        sandbox: createOffBackend(),
        current: () => true,
        release: async () => {
          releases++;
        },
        capture: async () => undefined,
        publish: () => {
          throw new Error("unexpected publication");
        },
      };
    },
  );
  const closing = shells.killSession(sessionId);
  resume();
  await closing;
  expect((await launch).ok).toBe(false);
  expect(shells.listForSession(sessionId)).toEqual([]);
  expect(releases).toBe(1);
});

test("bounded Shell history rejects cross-owner, wrong-generation and incomplete records", async () => {
  const { SessionManager } = await import("../../session/session-manager.js");
  const { saveShellDelivery } = await import("../../session/shell-deliveries.js");
  const { backgroundWaitRef } = await import("../../runtime/background-wait.js");
  const { readFileSync, writeFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "shell-history-"));
  try {
    const sm = new SessionManager(root);
    sm.create(root, "m", "p", sessionId);
    const sessionStart = sm.readSessionState(sessionId)!.startedAt;
    const shellId = "bg_123";
    const delivery = {
      repositoryRoot: root,
      root: join(root, "task"),
      branch: "task",
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      hasUncommittedChanges: false,
    };
    const rows = Array.from({ length: 65 }, (_, index) => ({
      shellId,
      sessionId,
      workRef: backgroundWaitRef("shell", shellId, {}),
      startedAt: index + 1,
    }));
    for (const row of rows) saveShellDelivery(row, root, sessionStart, delivery);
    const history = sm.listShellDeliveries(sessionId);
    expect(history).toHaveLength(64);
    expect(sm.readShellDelivery(sessionId, rows[0]!)).toBeUndefined();
    expect(sm.readShellDelivery(sessionId, rows[1]!)).toEqual(delivery);
    expect(sm.readShellDelivery(sessionId, { ...rows[1]!, startedAt: 3 })).toBeUndefined();
    expect(() => saveShellDelivery(rows[1]!, root, sessionStart, delivery)).toThrow("Duplicate");
    const file = join(root, sessionId, "shell-deliveries.json");
    const row = JSON.parse(readFileSync(file, "utf8"))[0];
    for (const patch of [
      { shellId: "bg_another" },
      { sessionId: "foreign" },
      { status: "failed" },
      { exitCode: 1 },
      { startedAt: undefined },
      { workRef: undefined },
      { delivery: { ...delivery, headRef: "HEAD" } },
    ]) {
      writeFileSync(file, JSON.stringify([{ ...row, ...patch }]));
      expect(sm.listShellDeliveries(sessionId)).toEqual([]);
    }
    writeFileSync(file, "x".repeat(1024 * 1024 + 1));
    expect(sm.listShellDeliveries(sessionId)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ordinary non-Git background commands do not reserve a task workspace", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plain-shell-"));
  try {
    let prepared = false;
    const result = await bashTool(
      { command: "echo ordinary", run_in_background: true, background_behavior: "observe_only" },
      {
        ...ctx,
        cwd,
        prepareShellTask: async () => {
          prepared = true;
          throw new Error("unexpected checkout");
        },
      },
    );
    const text = typeof result === "string" ? result : result.ok ? result.result : result.error;
    const reference = /^work_ref: (\S+)$/m.exec(text ?? "")?.[1];
    expect(reference).toBeDefined();
    expect(await wait([reference!])).toEqual({
      status: "satisfied",
      targets: [{ work_ref: reference, status: "completed", exit_code: 0 }],
    });
    expect(prepared).toBe(false);
    expect(shells.listForSession(sessionId)[0]?.cwd).toBe(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("one explicit approval covers the isolated Bash invocation, including ordinary ask modes", async () => {
  const { ToolExecutor } = await import("../executor.js");
  const { HookRegistry } = await import("../../hooks/registry.js");
  const { PermissionClassifier } = await import("../permission.js");
  for (const mode of ["acceptEdits", "default", "bypassPermissions"] as const) {
    const prompts: boolean[] = [];
    const registry = new ToolRegistry();
    const permission = new PermissionClassifier([], mode, {
      async requestApproval(request, options) {
        prompts.push(
          options?.requireExplicitApproval === true && request.description.includes("worktree"),
        );
        return { approved: true };
      },
    });
    const executor = new ToolExecutor(registry, permission, new HookRegistry());
    let admitted = 0;
    executor.setContext({
      ...ctx,
      prepareShellTask: async () => {
        admitted++;
        throw new Error("fixture admission failed");
      },
    });
    const result = await executor.executeSingle({
      id: mode,
      toolName: "Bash",
      args: {
        command: "echo change > file",
        run_in_background: true,
        isolation: "worktree",
        background_behavior: "continue",
      },
    });
    expect(result.isError).toBe(true);
    expect(admitted).toBe(1);
    expect(prompts).toEqual([true]);
    expect(shells.listForSession(sessionId)).toEqual([]);
  }
});

test("remembered Bash grants cannot authorize a dedicated checkout or derive from one", async () => {
  const { InteractiveApprovalBackend } = await import("../permission.js");
  const backend = new InteractiveApprovalBackend();
  const seen: string[] = [];
  backend.setPromptFn(async (req) => {
    seen.push(String(req.args.isolation ?? "ordinary"));
    return { approved: true, always: true, scope: "session" };
  });
  const req = {
    sessionId,
    toolName: "Bash",
    description: "",
    riskLevel: "medium" as const,
    args: { command: "git status" },
  };
  const task = {
    ...req,
    args: {
      ...req.args,
      isolation: "worktree",
      run_in_background: true,
      background_behavior: "continue",
    },
  };
  const explicit = { requireExplicitApproval: true };
  await backend.requestApproval(req);
  await backend.requestApproval(req);
  await Promise.all([
    backend.requestApproval(task, explicit),
    backend.requestApproval(task, explicit),
  ]);
  await backend.requestApproval({ ...task, sessionId: "new" }, explicit);
  await backend.requestApproval({ ...req, sessionId: "new" });
  expect(seen).toEqual(["ordinary", "worktree", "worktree", "worktree", "ordinary"]);
});

test("an isolated launch also requires background_behavior before checkout or yield", async () => {
  let attempts = 0;
  const result = await bashTool(
    { command: "echo incomplete", run_in_background: true, isolation: "worktree" },
    {
      ...ctx,
      prepareShellTask: async () => {
        attempts++;
        throw new Error("unexpected checkout");
      },
    },
  );
  expect(result).toMatchObject({
    ok: false,
    error: expect.stringContaining("background_behavior is required"),
  });
  expect(attempts).toBe(0);
  expect(shells.listForSession(sessionId)).toEqual([]);
});

for (const phase of ["preparing", "capturing", "running"] as const) {
  test("all concurrent close callers drain the single task release while " + phase, async () => {
    const { createOffBackend } = await import("../sandbox/off.js");
    let begin!: () => void;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let released = 0;
    const launch = shells.spawnTask(
      {
        sessionId,
        cwd: ctx.cwd!,
        command: phase === "running" ? "sleep 10" : "exit 0",
        observeOnly: true,
      },
      async (_attempt, signal) => {
        if (phase === "preparing") {
          begin();
          await once(signal, "abort");
        }
        return {
          cwd: ctx.cwd!,
          sandbox: createOffBackend(),
          current: () => true,
          release: async () => {
            await Bun.sleep(40);
            released++;
          },
          capture: async (end) => {
            begin();
            await once(end, "abort");
            return undefined;
          },
          publish: () => {
            throw new Error("unexpected publication");
          },
        };
      },
    );
    if (phase === "running") expect((await launch).ok).toBe(true);
    else await started;
    const observed = await Promise.all(
      [shells.killSession(sessionId), shells.killAll(), shells.killSession(sessionId)].map(
        (close) => close.then(() => released),
      ),
    );
    expect((await launch).ok).toBe(phase !== "preparing");
    expect(observed).toEqual([1, 1, 1]);
    expect(released).toBe(1);
  });
}
