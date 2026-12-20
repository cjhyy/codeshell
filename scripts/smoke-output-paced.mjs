import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
  confinedWorkerEnvironment,
  installLocalNetworkGuard,
} from "./runtime-cost-smoke-isolation.mjs";
assert.ok(process.env.CODE_SHELL_TEST_HOME && process.env.CODE_SHELL_HOME);
const repo = resolve("."),
  root = process.env.CODE_SHELL_HOME;
const server = fork(resolve("scripts/fixtures/output-paced-sse.mjs"), [], {
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});
server.stderr.pipe(process.stderr);
const [{ origin, pid: serverPid }] = await once(server, "message");
assert.notEqual(serverPid, process.pid);
let sourceTiming;
server.on("message", (message) => {
  if (message?.pacedSourceTiming) sourceTiming = message;
});
installLocalNetworkGuard(origin);
const { WorkerBridgeCore } = await import("../packages/server/dist/index.worker.js");
const { sessionsRoot } = await import("../packages/core/dist/index.js");
const core = await import("../packages/core/dist/index.internal.js");
const adapters = resolve("packages/desktop/node_modules/.cache/output-paced-adapters.fixture.mjs");
mkdirSync(resolve("packages/desktop/node_modules/.cache"), { recursive: true });
const built = spawnSync(
  "bun",
  [
    "build",
    "scripts/fixtures/output-journal-adapters.ts",
    "--target=node",
    "--packages=external",
    // Resolve the published Web build with its bundled private Session client.
    "--external=@cjhyy/*",
    "--outfile",
    adapters,
  ],
  { encoding: "utf8" },
);
assert.equal(built.status, 0, built.stderr);
const { MainOutputPublisher, SessionSnapshotStore } = await import(pathToFileURL(adapters));
const snapshots = new SessionSnapshotStore({
  coverage: new core.SessionOutputCoverageStore(sessionsRoot),
});
const delays = [],
  controls = [],
  events = [],
  mainTiming = [];
let firstEntry;
// Each latency attempt streams into its own Session.
let pacedSessionId = "paced-output";
const main = new MainOutputPublisher({
  root: sessionsRoot,
  latest: (id) => snapshots.get(id).outputCursor,
  worker: (id, event) => apply(id, event),
});
function apply(id, event, entry) {
  const paced = id === pacedSessionId && event.type === "text_delta";
  const observeStarted = paced ? performance.now() : 0;
  if (!main.observeWorker(id, event)) return false;
  const snapshotStarted = paced ? performance.now() : 0;
  snapshots.append(id, event);
  const snapshotFinished = paced ? performance.now() : 0;
  events.push({ id, event, at: Date.now() });
  if (paced) {
    for (const line of event.text.trim().split("\n")) {
      delays.push(Date.now() - JSON.parse(line).sentAt);
      if (mainTiming.length < 150) {
        firstEntry ??= entry;
        // index, original wall delay, local entry mono/wall offsets,
        // entry->observe, observeWorker, snapshotAppend (milliseconds).
        mainTiming.push([
          JSON.parse(line).index,
          delays.at(-1),
          entry && firstEntry ? entry.mono - firstEntry.mono : -1,
          entry && firstEntry ? entry.wall - firstEntry.wall : -1,
          entry ? observeStarted - entry.mono : -1,
          snapshotStarted - observeStarted,
          snapshotFinished - snapshotStarted,
        ]);
      }
    }
  }
  return true;
}
writeFileSync(
  join(root, "settings.json"),
  JSON.stringify({
    credentials: [
      { id: "fixture", catalogId: "openai", apiKey: "synthetic-paced", baseUrl: origin + "/v1" },
    ],
    modelConnections: [
      { id: "fixture", catalogId: "openai", tag: "text", model: "gpt-4o", credentialId: "fixture" },
    ],
    defaults: { text: "fixture" },
    agent: { preset: "general", maxTurns: 1 },
  }),
  { mode: 0o600 },
);
const env = {
  ...confinedWorkerEnvironment(
    process.env,
    process.env.HOME,
    origin,
    new URL("./runtime-cost-smoke-isolation.mjs", import.meta.url).href,
  ),
  AGENT_CWD: root,
  CODE_SHELL_CAPABILITY_MODULES: "",
  CODE_SHELL_CREDENTIAL_ACCESS: "local",
  CODESHELL_SELF_UPDATE_CHECK: "0",
  CODESHELL_COST_SMOKE_GUARD_LOG: join(root, "paced-worker-guard.jsonl"),
  CODESHELL_PACED_TIMING_PARENT_PID: String(process.pid),
};
// The unchanged network/HOME guard remains the first preload.
env.NODE_OPTIONS += ` --import ${new URL("./fixtures/output-paced-worker-observer.mjs", import.meta.url).href}`;
let observedWorkerPid;
const worker = new WorkerBridgeCore({
  execPath: process.execPath,
  entryPath: resolve("packages/core/dist/cli/agent-server-stdio.js"),
  buildEnv: () => env,
  onStderr: (line) => {
    if (!line.includes("Warning:")) process.stderr.write(line);
  },
  onWorkerStarted: ({ pid }) => {
    observedWorkerPid = pid;
  },
});
worker.subscribeLines((line) => {
  const entry = { mono: performance.now(), wall: Date.now() };
  const message = JSON.parse(line);
  if (message.method === "agent/streamEvent")
    apply(message.params.sessionId, message.params.event, entry);
});
let serial = 0;
function rpc(method, params) {
  return worker.request(method, params, {
    id: ++serial,
    consume: true,
    timeoutMs: 30000,
    settleOnExit: true,
    failFast: true,
    meta: { origin: "host", producer: "paced-output-smoke" },
  });
}
const PACED_LATENCY_ATTEMPTS = 3;
const quantile = (values, fraction) =>
  values.slice().sort((a, b) => a - b)[
    Math.min(values.length - 1, Math.floor(values.length * fraction))
  ];
const diagnosticMs = (value) =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 3_600_000
    ? Math.round(value * 1000) / 1000
    : -1;
function sourceDiagnostics() {
  const frames = sourceTiming?.pacedSourceTiming;
  if (
    !Array.isArray(frames) ||
    frames.length !== 150 ||
    frames.some(
      (row, index) =>
        !Array.isArray(row) ||
        row.length !== 6 ||
        row.some((value) => typeof value !== "number" || !Number.isFinite(value)) ||
        row[0] !== index ||
        !Number.isSafeInteger(row[1]) ||
        row[1] < 0 ||
        row[2] < 0 ||
        row[2] > 3_600_000 ||
        row[3] < 0 ||
        row[3] > 3_600_000 ||
        ![0, 1].includes(row[4]) ||
        !Number.isSafeInteger(row[5]) ||
        row[5] < 0 ||
        row[5] > 64 * 1024 * 1024,
    )
  )
    return { available: 0, frames: [] };
  // Source-local wall/mono offsets only; never compare absolute clocks across
  // processes. Columns: index, wall offset, mono offset, write ms, writable,
  // writableLength. A missing/late receipt never delays the business check.
  return {
    available: 1,
    frames: frames.map((row) => [
      row[0],
      diagnosticMs(row[1] - frames[0][1]),
      diagnosticMs(row[2] - frames[0][2]),
      diagnosticMs(row[3]),
      row[4],
      row[5],
    ]),
  };
}
function workerDiagnostics() {
  let fd,
    result = { available: 0 };
  try {
    const file = join(process.env.HOME, "paced-worker-timing.json");
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(fd);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.uid !== process.getuid?.() ||
      (before.mode & 0o777) !== 0o600 ||
      before.size < 1 ||
      before.size > 512 * 1024
    )
      return result;
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd),
      path = lstatSync(file);
    if (
      length !== before.size ||
      ["dev", "ino", "size", "mtimeMs", "ctimeMs", "mode", "uid", "nlink"].some(
        (key) => before[key] !== after[key] || after[key] !== path[key],
      ) ||
      !path.isFile() ||
      path.isSymbolicLink()
    )
      return result;
    const data = JSON.parse(bytes.subarray(0, length).toString("utf8"));
    const count = (value) => Number.isSafeInteger(value) && value >= 0;
    const ms = (value) =>
      typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 3_600_000;
    if (
      !data ||
      Object.keys(data).sort().join() !==
        "fsyncOverflow,fsyncRows,pid,ppid,stdoutOverflow,stdoutRows,version" ||
      data.version !== 1 ||
      data.pid !== observedWorkerPid ||
      data.ppid !== process.pid ||
      !count(data.fsyncOverflow) ||
      !count(data.stdoutOverflow) ||
      !Array.isArray(data.fsyncRows) ||
      data.fsyncRows.length > 4096 ||
      data.fsyncRows.some(
        (row) =>
          !Array.isArray(row) ||
          row.length !== 3 ||
          !row.every(ms) ||
          row[0] < 0 ||
          row[1] < 0 ||
          ![0, 1].includes(row[2]),
      ) ||
      !Array.isArray(data.stdoutRows) ||
      data.stdoutRows.length > 150 ||
      data.stdoutRows.some(
        (row) =>
          !Array.isArray(row) ||
          row.length !== 7 ||
          !row.slice(0, 6).every(ms) ||
          !count(row[0]) ||
          row[0] >= 150 ||
          row[2] < 0 ||
          row[4] < 0 ||
          ![0, 1].includes(row[5]) ||
          !count(row[6]) ||
          row[6] > 64 * 1024 * 1024,
      )
    )
      return result;
    result = { available: 1, ...data };
  } catch {
    /* One bounded read only; missing or invalid diagnostics stay unavailable. */
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {
        result = { available: 0 };
      }
  }
  return result;
}
async function waitFor(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Paced worker did not produce the expected event");
    await new Promise((done) => setTimeout(done, 5));
  }
}
try {
  worker.ensureWorker(root);
  // Shared CI runners add occasional scheduling stalls. Correctness is asserted
  // on every attempt; the p95 bounds must hold in at least one of a few
  // attempts, so a real regression (slow every time) still fails.
  const latencyAttempts = [];
  for (let attempt = 1; ; attempt++) {
    pacedSessionId = attempt === 1 ? "paced-output" : `paced-output-${attempt}`;
    delays.length = 0;
    controls.length = 0;
    mainTiming.length = 0;
    firstEntry = undefined;
    const run = rpc("agent/run", {
      sessionId: pacedSessionId,
      task: "PACED_FIXTURE",
      clientMessageId: `paced-main-${attempt}`,
      behaviorMode: "isolatedTask",
    });
    void run.then((result) => {
      if (result.status !== "result" || result.result?.reason !== "completed")
        console.error("paced fixture run result", result);
    });
    await waitFor(() =>
      events.some((item) => item.id === pacedSessionId && item.event.type === "text_delta"),
    );
    for (let index = 0; index < 12; index++) {
      const started = performance.now();
      const result = await rpc("agent/goalGet", { sessionId: pacedSessionId });
      controls.push(performance.now() - started);
      assert.equal(result.status, "result");
      await new Promise((done) => setTimeout(done, 100));
    }
    const completed = await run;
    assert.equal(completed.status, "result");
    assert.equal(completed.result.reason, "completed");
    assert.equal(delays.length, 150);
    assert.equal(snapshots.get(pacedSessionId).outputUnpaired, undefined);
    const page = core.readOutputJournal(sessionsRoot(), pacedSessionId);
    assert.equal(page.complete, true);
    assert.equal(page.through, snapshots.get(pacedSessionId).outputCursor);
    console.log(
      JSON.stringify({
        pacedTimingDiagnostics: {
          version: 1,
          attempt,
          observedFrames: delays.length,
          mainFrames: mainTiming.map((row) => row.map(diagnosticMs)),
          observedControls: controls.slice(0, 12).map(diagnosticMs),
          source: sourceDiagnostics(),
        },
      }),
    );
    const streamP95Ms = quantile(delays, 0.95),
      controlP95Ms = quantile(controls, 0.95);
    latencyAttempts.push({ streamP95Ms, controlP95Ms: Math.round(controlP95Ms) });
    if (streamP95Ms < 200 && controlP95Ms < 200) break;
    assert.ok(
      attempt < PACED_LATENCY_ATTEMPTS,
      `stream/control p95 reached 200ms in every attempt: ${JSON.stringify(latencyAttempts)}`,
    );
  }
  const cancelledRun = rpc("agent/run", {
    sessionId: "cancel-output",
    task: "CANCEL_FIXTURE",
    clientMessageId: "cancel-main",
    behaviorMode: "isolatedTask",
  });
  await waitFor(() =>
    events.some((item) => item.id === "cancel-output" && item.event.type === "text_delta"),
  );
  const cancelAt = Date.now(),
    cancel = await rpc("agent/cancel", { sessionId: "cancel-output" });
  assert.equal(cancel.status, "result");
  assert.equal(cancel.result.ok, true);
  const cancelled = await cancelledRun;
  assert.equal(cancelled.status, "result");
  assert.notEqual(cancelled.result.reason, "completed");
  const terminal = events.filter((item) => item.id === "cancel-output").at(-1);
  assert.equal(terminal.event.type, "turn_complete");
  const seq = snapshots.get("cancel-output").nextSeq;
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(snapshots.get("cancel-output").nextSeq, seq);
  assert.equal(
    core.readOutputJournal(sessionsRoot(), "cancel-output").through,
    terminal.event.outputCursor,
  );
  const shutdownRun = rpc("agent/run", {
    sessionId: "shutdown-output",
    task: "CANCEL_FIXTURE",
    clientMessageId: "shutdown-main",
    behaviorMode: "isolatedTask",
  });
  await waitFor(() =>
    events.some((item) => item.id === "shutdown-output" && item.event.type === "text_delta"),
  );
  const publishedBeforeShutdown = snapshots.get("shutdown-output").outputCursor;
  await worker.stopAndWait(); // Real SIGTERM, awaited through the actual child exit.
  const shutdown = await shutdownRun;
  assert.ok(
    shutdown.status === "workerExit" ||
      (shutdown.status === "result" && shutdown.result.reason !== "completed"),
  );
  const shutdownPage = core.readOutputJournal(sessionsRoot(), "shutdown-output");
  assert.equal(shutdownPage.status, "ok");
  assert.equal(shutdownPage.complete, true);
  assert.equal(shutdownPage.frames.at(-1).event.type, "turn_complete");
  assert.notEqual(shutdownPage.frames.at(-1).event.reason, "completed");
  assert.equal(
    core.readOutputJournal(sessionsRoot(), "shutdown-output", {
      through: publishedBeforeShutdown,
    }).complete,
    true,
  );
  const receipts = readFileSync(env.CODESHELL_COST_SMOKE_GUARD_LOG, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(
    receipts.some((receipt) => receipt.ppid === process.pid),
    true,
  );
  console.log(
    JSON.stringify({
      pacedIndependentSse: true,
      sourcePid: serverPid,
      workerPid: receipts[0].pid,
      fps: 50,
      frames: 150,
      streamP50Ms: quantile(delays, 0.5),
      streamP95Ms: quantile(delays, 0.95),
      streamMaxMs: Math.max(...delays),
      controlP95Ms: Math.round(quantile(controls, 0.95)),
      controls: controls.length,
      latencyAttempts,
      cancelledMs: terminal.at - cancelAt,
      terminalCursorDurable: true,
      noPostTerminalTimer: true,
      gracefulProcessExitDurable: true,
      mainCoverageComplete: true,
      noExternalNetwork: true,
    }),
  );
} finally {
  await worker.stopAndWait();
  server.disconnect();
  await once(server, "exit");
  try {
    console.log(JSON.stringify({ pacedWorkerTimingDiagnostics: workerDiagnostics() }));
  } catch {
    /* Diagnostic output cannot mask the original stream/control assertion. */
  }
}
