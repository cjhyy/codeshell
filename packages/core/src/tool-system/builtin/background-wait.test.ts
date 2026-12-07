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
import { asyncAgentRegistry } from "./agent-registry.js";
import { notificationQueue } from "./agent-notifications.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { bashTool } from "./bash.js";
import { waitBackgroundTool } from "./background-wait.js";

const sessionId = "background-wait-fixture";
const shells = new BackgroundShellManager();
const ctx: ToolContext = { cwd: process.cwd(), sessionId, backgroundShells: shells };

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
  const reference = /^work_ref: (\S+)$/m.exec(text)?.[1];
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
    const reference = /^work_ref: (\S+)$/m.exec(text)?.[1];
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
    const workRef = /^work_ref: (\S+)$/m.exec(text)?.[1];
    const readinessRef = /^readiness_ref: (\S+)$/m.exec(text)?.[1];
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
