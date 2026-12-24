import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerBridgeCore } from "@cjhyy/code-shell-server/worker";
import { WorkerSteerReadiness } from "../worker-steer-readiness";
import { PetDispatchService } from "@cjhyy/code-shell-pet/host";

// Real stdio transport and child exits; only the model worker's behavior is
// scripted. The dispatcher's options must propagate through to correlation.
const workerScript = `
if (process.env.MIMI_LIFECYCLE_MODE === "startup-failure") {
  console.error("No configured text model");
  process.exit(1);
}
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    if (request.method === "agent/run" && request.params.notifySteerReady) {
      process.stdout.write(JSON.stringify({method:"agent/steerReady", params:{
        requestId:request.id, sessionId:request.params.sessionId, clientMessageId:request.params.clientMessageId
      }}) + "\\n");
    }
    if (process.env.MIMI_LIFECYCLE_MODE === "slow-healthy") {
      if (request.method === "agent/run") {
        process.stdout.write(JSON.stringify({ method: "agent/runAccepted", params: {
          requestId: request.id, sessionId: request.params.sessionId,
        } }) + "\\n");
        setTimeout(() => process.stdout.write(JSON.stringify({ id: request.id,
          result: { text: "Recovered reply", reason: "completed" } }) + "\\n"), 400);
      } else process.stdout.write(JSON.stringify({ id: request.id, result: {} }) + "\\n");
    } else if (process.env.MIMI_LIFECYCLE_MODE === "healthy") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
        result: { text: "Recovered reply", reason: "completed" } }) + "\\n");
    } else if (process.env.MIMI_LIFECYCLE_MODE === "accepted-steer" && request.method === "agent/steer") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
        result: { accepted: true } }) + "\\n");
      setTimeout(() => process.exit(1), 20);
    } else if (request.method === "agent/run") {
      process.stdout.write(JSON.stringify({ method: "test/runStarted" }) + "\\n");
    } else if (request.method === process.env.MIMI_LIFECYCLE_MODE) {
      process.exit(1);
    }
  }
});
process.stdout.write(JSON.stringify({ method: "test/ready" }) + "\\n");
`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function makeHarness(initialMode: string) {
  const dir = mkdtempSync(join(tmpdir(), "mimi-worker-lifecycle-"));
  const entryPath = join(dir, "worker.cjs");
  writeFileSync(entryPath, workerScript);
  let mode = initialMode;
  let resolveStarted!: () => void;
  const runStarted = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const outcomes: Array<{ method: string; status: string }> = [];
  const core = new WorkerBridgeCore({
    entryPath,
    fallbackCwd: () => dir,
    buildEnv: () => ({ ...process.env, MIMI_LIFECYCLE_MODE: mode }),
    onExit: () => {
      mode = "healthy";
    },
  });
  const readiness = new WorkerSteerReadiness();
  core.subscribeLines((line) => {
    const frame = JSON.parse(line);
    if (readiness.consume(frame)) return;
    if (frame.method === "test/runStarted") resolveStarted();
    if (frame.method === "test/ready") resolveReady();
  });
  cleanups.push(() => {
    core.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  let requestId = 0;
  const service = new PetDispatchService({
    hostCwd: dir,
    metadata: { ensure: async () => ({ petSessionId: "pet-lifecycle" }) },
    aggregator: {
      getSnapshot: () => ({
        version: 1,
        generation: 1,
        workerState: "active",
        observedAt: Date.now(),
        sessions: [],
        pending: [],
        workMemorySegments: [],
      }),
      resolveNavigation: async () => ({ status: "not-found" }),
    },
    worker: {
      requestWorker: async (method, params, options) => {
        const id = String(++requestId);
        const outcome = await readiness.request(id, method, params, options.onSteerReady, (input) =>
          core.request(method, input, {
            ...options,
            id,
            // Require an exit/send failure before the deadline on unhealthy workers.
            timeoutMs: initialMode === "slow-healthy" ? 200 : 1_000,
            ensureWorker: method === "agent/run",
            ensureWorkerCwd: dir,
          }),
        );
        outcomes.push({ method, status: outcome.status });
        return outcome.status === "result"
          ? { ok: true, result: outcome.result }
          : { ok: false, message: outcome.status };
      },
    },
  });
  return {
    service,
    runStarted,
    outcomes,
    startWorker: () => {
      core.ensureWorker(dir);
      return ready;
    },
  };
}

describe("Mimi real worker lifecycle", () => {
  test("internal reports and subsequent chat both retain results beyond the admission deadline", async () => {
    const { service, outcomes, startWorker } = makeHarness("slow-healthy");
    await startWorker();
    await service.reportSessionMessage({
      reportId: "b".repeat(32),
      sourceSessionId: "work-session",
      message: "The work finished",
    });
    expect(
      await service.dispatch({
        type: "chat",
        message: "Continue",
        clientMessageId: "after-report",
      }),
    ).toMatchObject({ ok: true, result: { text: "Recovered reply", reason: "completed" } });
    expect(
      outcomes.filter(({ method }) => method === "agent/run").map(({ status }) => status),
    ).toEqual(["result", "result"]);
  });

  test("startup failure settles the input on exit and a subsequent input recovers", async () => {
    const { service, outcomes } = makeHarness("startup-failure");
    expect(
      await service.dispatch({ type: "chat", message: "First input", clientMessageId: "first" }),
    ).toEqual({ ok: false, code: "worker-error", message: "workerExit" });
    expect(
      await service.dispatch({ type: "chat", message: "Try again", clientMessageId: "second" }),
    ).toMatchObject({ ok: true, result: { text: "Recovered reply", reason: "completed" } });
    expect(outcomes.map(({ status }) => status)).toEqual(["workerExit", "result"]);
  });

  test("worker exit during stop settles both requests and releases the chat", async () => {
    const { service, runStarted, outcomes } = makeHarness("agent/cancel");
    const chat = service.dispatch({ type: "chat", message: "Wait", clientMessageId: "first" });
    await runStarted;
    const stop = service.dispatch({ type: "stop_chat", clientMessageId: "first" });
    expect(await stop).toEqual({ ok: false, code: "worker-error", message: "workerExit" });
    expect(await chat).toEqual({ ok: false, code: "worker-error", message: "workerExit" });
    expect(await service.dispatch({ type: "stop_chat", clientMessageId: "first" })).toEqual({
      ok: true,
      type: "chat_stopped",
      stopped: false,
    });
    expect(outcomes).toEqual([
      { method: "agent/run", status: "workerExit" },
      { method: "agent/cancel", status: "workerExit" },
    ]);
  });

  test("worker exit during steer releases the queued input to a fresh worker", async () => {
    const { service, runStarted, outcomes } = makeHarness("agent/steer");
    const first = service.dispatch({ type: "chat", message: "Wait", clientMessageId: "first" });
    await runStarted;
    const second = service.dispatch({
      type: "chat",
      message: "Follow up",
      clientMessageId: "second",
    });
    expect(await first).toEqual({ ok: false, code: "worker-error", message: "workerExit" });
    expect(await second).toMatchObject({
      ok: true,
      result: { text: "Recovered reply", reason: "completed" },
    });
    expect(outcomes).toEqual([
      { method: "agent/run", status: "workerExit" },
      { method: "agent/steer", status: "workerExit" },
      { method: "agent/run", status: "result" },
    ]);
  });

  test("accepted steer cleanup fails fast after exit so the next input is not blocked", async () => {
    const { service, runStarted, outcomes } = makeHarness("accepted-steer");
    const first = service.dispatch({ type: "chat", message: "Wait", clientMessageId: "first" });
    await runStarted;
    const second = service.dispatch({
      type: "chat",
      message: "Follow up",
      clientMessageId: "second",
    });
    expect(await first).toEqual({ ok: false, code: "worker-error", message: "workerExit" });
    expect(await second).toMatchObject({
      ok: true,
      result: { text: "Recovered reply", reason: "completed" },
    });
    expect(outcomes).toEqual([
      { method: "agent/steer", status: "result" },
      { method: "agent/run", status: "workerExit" },
      { method: "agent/unsteer", status: "sendFailed" },
      { method: "agent/run", status: "result" },
    ]);
  });

  test("an internal report releases its reservation when worker startup fails", async () => {
    const { service, outcomes } = makeHarness("startup-failure");
    await expect(
      service.reportSessionMessage({
        reportId: "a".repeat(32),
        sourceSessionId: "work-session",
        message: "The work finished",
      }),
    ).rejects.toThrow("workerExit");
    expect(
      await service.dispatch({ type: "chat", message: "New input", clientMessageId: "new" }),
    ).toMatchObject({ ok: true, result: { text: "Recovered reply", reason: "completed" } });
    expect(outcomes.map(({ status }) => status)).toEqual(["workerExit", "result"]);
  });
});
