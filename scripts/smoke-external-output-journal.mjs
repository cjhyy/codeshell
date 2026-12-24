// Real Node + synthetic stdio CLIs, compiled Core/coding and the actual Main adapters.
// Run only in a fresh private HOME with external-output-smoke-isolation preloaded.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";

assert(
  globalThis[Symbol.for("codeshell.external-output.fixture-guard")],
  "pre-Core guard required",
);
const root = process.env.CODESHELL_OUTPUT_ROOT;
assert(root && resolve(root) === root && root.includes("/codeshell-external-output-native-"));
const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const identity = () => ({
  pid: process.pid,
  ppid: process.ppid,
  uid: process.getuid?.(),
  homeHash: process.env.CODESHELL_OUTPUT_HOME_HASH,
  nodeVersion: process.versions.node,
  execPath: process.execPath,
  nodeBinaryHash: hash(readFileSync(process.execPath)),
});
const adapters = process.env.CODESHELL_OUTPUT_ADAPTERS;
assert(adapters);
const core = await import("@cjhyy/code-shell-core");
const { SessionOutputCoverageStore, readOutputJournal, saveWorkspaceProfile } =
  await import("@cjhyy/code-shell-core/internal");
const coding = await import(
  pathToFileURL(join(repo, "packages/coding/dist/external-runtimes/index.js"))
);
const { compareOutputCursors, applyOutputJournalPage } = await import(
  pathToFileURL(join(repo, "packages/web/dist/index.js"))
);
const { listDiskSessions } = await import(
  pathToFileURL(join(repo, "packages/server/dist/index.storage.js"))
);
const {
  ExternalRuntimeService,
  ExternalRuntimeMirror,
  ExternalRuntimeSessionRecorder,
  SessionSnapshotStore,
  publishOwnedExternalStream,
  createTaskInboxSources,
} = await import(pathToFileURL(adapters));
// Rebuild the top-level answer and inputs from every verified journal page.
const recover = (sessionId) => {
  const recovery = { incomplete: false };
  const result = { text: "", inputs: [] };
  let page = readOutputJournal(core.sessionsRoot(), sessionId);
  for (let pages = 0; pages < 4096; pages++) {
    const complete = applyOutputJournalPage(recovery, page, (event) => {
      if (event.agentId) return;
      if (event.type === "text_delta") result.text += event.text;
      // Injected continuations are model input, never a displayed request.
      if (event.type === "session_user_message" && !event.injected)
        result.inputs.push(event.clientMessageId);
    });
    assert.equal(recovery.incomplete, false);
    if (complete) return { ...result, outputCursor: recovery.cursor };
    page = readOutputJournal(core.sessionsRoot(), sessionId, {
      after: recovery.cursor,
      through: recovery.through,
    });
  }
  throw new Error("journal recovery exceeded its page bound");
};
if (process.argv[2] === "cold") {
  const recovery = recover(process.argv[3]);
  console.log(
    JSON.stringify({
      ...identity(),
      cursor: recovery.outputCursor,
      bytes: Buffer.byteLength(recovery.text),
      textHash: hash(recovery.text),
    }),
  );
  process.exit(0);
}

const bin = join(root, "bin");
const workspace = join(root, "workspace");
mkdirSync(bin, { recursive: true, mode: 0o700 });
mkdirSync(workspace, { recursive: true, mode: 0o700 });
const requests = () => {
  try {
    return readFileSync(process.env.CODESHELL_OUTPUT_REQUEST_LOG, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};
const turns = () => requests().filter((event) => event.event === "physical-turn").length;
const part = (index) => `${index.toString().padStart(4, "0")}-汉🙂${"x".repeat(48 * 1024)}\n`;
function createService(onEvent = () => {}) {
  const snapshots = new SessionSnapshotStore({
    coverage: new SessionOutputCoverageStore(core.sessionsRoot),
  });
  const live = [];
  const wrongOwner = [];
  const windows = [
    {
      isDestroyed: () => false,
      webContents: { id: 77, send: (channel, payload) => live.push({ channel, ...payload }) },
    },
    {
      isDestroyed: () => false,
      webContents: { id: 88, send: (channel, payload) => wrongOwner.push({ channel, ...payload }) },
    },
  ];
  const service = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }),
    registerSession: () => {},
    releaseSession: () => {},
    ownerAlive: (id) => windows.some((window) => window.webContents.id === id),
    readMainAuthority: () => ({ projectTrusted: true }),
    prepareCodexLaunch: async () => ({ command: join(bin, "codex"), env: process.env }),
    emit: (sessionId, event) => {
      publishOwnedExternalStream(snapshots, windows, 77, sessionId, event);
      onEvent(sessionId, event);
    },
  });
  // Main reads runtime state through the mirror, as in the app.
  const mirror = new ExternalRuntimeMirror();
  service.subscribeViews((sessionId, view) => mirror.apply(sessionId, view));
  return { service, mirror, snapshots, live, wrongOwner };
}
const start = (service, sessionId, kind = "codex") =>
  service.start({ sessionId, kind, cwd: workspace, model: "synthetic", ownerWebContentsId: 77 });
const output = { ...identity(), compiledCore: true, syntheticCliOnly: true, cases: [] };
const waitUntil = async (predicate) => {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("fixture wait bound exceeded");
    await new Promise((done) => setTimeout(done, 10));
  }
};
const cold = async (sessionId) => {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "cold", sessionId], {
    cwd: repo,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((done) => child.once("exit", done));
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout.trim());
};

// >8MiB forces the actual Main snapshot to evict a prefix. A second Node Main
// reads through actual IPC + renderer recovery, not a test-only file parser.
for (const kind of ["codex", "claude-code"]) {
  process.env.CODESHELL_OUTPUT_PARTS = "192";
  const id = `long-${kind}`;
  const { service, snapshots, live, wrongOwner } = createService();
  try {
    await start(service, id, kind);
    const before = turns();
    await assert.rejects(service.send(id, "closed window", 99), /window is closed/);
    assert.equal(turns(), before);
    const input = {
      text: "synthetic input",
      displayText: "【Fixture】 synthetic input",
      clientMessageId: `input-${kind}`,
    };
    const outcome = await service.send(id, input, 77);
    assert.equal(outcome.ok, true);
    const expected = Array.from({ length: 192 }, (_, index) => part(index)).join("");
    assert(Buffer.byteLength(expected) > 8 * 1024 * 1024);
    assert.equal(outcome.text, undefined);
    assert.equal(outcome.receipt?.sessionId, id);
    assert.equal(outcome.receipt?.operationId, input.clientMessageId);
    assert.equal(outcome.receipt?.outputReferenced, true);
    assert.equal(wrongOwner.length, 0);
    // Deltas go out live without a cursor; every other frame carries one.
    const liveDelta = (event) =>
      event.type === "text_delta" ||
      event.type === "thinking_delta" ||
      event.type === "tool_use_args_delta";
    assert(
      live.every(
        (frame) =>
          frame.channel === "agent:streamEvent" &&
          (liveDelta(frame.event) ? !frame.event.outputCursor : frame.event.outputCursor) &&
          frame.epoch === snapshots.epoch,
      ),
    );
    const cursored = live.filter((frame) => frame.event.outputCursor);
    assert(cursored.length > 0);
    for (let index = 1; index < cursored.length; index++)
      assert.equal(
        compareOutputCursors(
          cursored[index].event.outputCursor,
          cursored[index - 1].event.outputCursor,
        ),
        1,
      );
    assert.notEqual(snapshots.get(id).outputUnpaired, true);
    assert(snapshots.get(id).events[0].seq > 1);
    const recovered = recover(id);
    assert.equal(hash(recovered.text), hash(expected));
    const restarted = await cold(id);
    assert.notEqual(restarted.pid, process.pid);
    assert.equal(restarted.cursor, recovered.outputCursor);
    assert.equal(restarted.textHash, hash(expected));
    const originalJournal = readFileSync(join(core.sessionsRoot(), id, "output-journal.jsonl"));
    assert.deepEqual(await service.send(id, input, 77), outcome);
    assert(
      live.some(
        ({ event }) => event.type === "turn_complete" && event.runId === outcome.receipt.turnId,
      ),
    );
    await assert.rejects(
      service.send(id, { text: "conflicting input", clientMessageId: `input-${kind}` }, 77),
      /already recorded/,
    );
    assert(
      readFileSync(join(core.sessionsRoot(), id, "output-journal.jsonl")).equals(originalJournal),
    );
    process.env.CODESHELL_OUTPUT_PARTS = "1";
    // Codex's fake emits a tombstoned previous-turn delta and terminal here.
    assert.equal(
      (await service.send(id, { text: "next", clientMessageId: `next-${kind}` }, 77)).ok,
      true,
    );
    assert(
      !readFileSync(join(core.sessionsRoot(), id, "output-journal.jsonl"), "utf8").includes(
        "STALE-OLD-TURN",
      ),
    );
    output.cases.push({
      kind,
      case: "large-hot-cold-recovery-owner-duplicate-stale",
      bytes: Buffer.byteLength(expected),
      textHash: hash(expected),
      cold: restarted,
      physicalTurns: turns() - before,
      ownerFrames: live.length,
      otherOwnerFrames: wrongOwner.length,
    });
  } finally {
    await service.stopAll();
  }
}

process.env.CODESHELL_OUTPUT_PARTS = "1";
// Run real pipe teardown and all three classes of evidence through the Host writer.
// The stubborn CLI requires POSIX executable scripts and signals.
if (process.platform !== "win32") {
  const id = "claude-stdin-terminal";
  const { service, live } = createService();
  const request = {
    sessionId: id,
    kind: "claude-code",
    cwd: workspace,
    model: "synthetic",
    ownerWebContentsId: 77,
  };
  const cases = [
    { mode: "closed", reason: "model_error", error: /input pipe closed/ },
    { mode: "recovered", reason: "completed" },
    { mode: "failed", reason: "model_error", error: /synthetic Claude root failure/ },
    { mode: "lost", reason: "replay_incomplete", error: /without a terminal result/ },
  ];
  const completed = [];
  const before = requests().length;
  const pids = new Set();
  try {
    await service.start(request);
    for (const { mode, reason, error } of cases) {
      // New user input follows the same explicit replacement paths as Desktop.
      if (mode === "recovered") await service.ensure(request);
      if (mode === "lost") await service.ensureContinuation(request);
      process.env.CODESHELL_OUTPUT_CLAUDE_STDIN_CASE = mode;
      const input = {
        text: mode === "closed" ? "x".repeat(512 * 1024) : mode,
        clientMessageId: mode,
      };
      const requestStart = requests().length;
      const eventStart = live.length;
      const outcome = await service.send(id, input, 77);
      assert.equal(outcome.reason, reason, mode);
      assert.equal(outcome.ok, reason === "completed");
      assert.equal(outcome.receipt.operationId, mode);
      const { turnId } = outcome.receipt;
      const events = live.slice(eventStart).map(({ event }) => event);
      assert.deepEqual(
        events
          .filter(({ type }) => type === "turn_complete")
          .map((event) => [event.runId, event.reason]),
        [[turnId, reason]],
      );
      const errors = events.filter(({ type }) => type === "error");
      assert.equal(errors.length, error ? 1 : 0);
      if (error) assert.match(errors[0].error, error);
      assert.equal(outcome.text, error ? errors[0].error : part(0));
      const launches = requests().slice(requestStart);
      assert.deepEqual(
        launches.map(({ event }) => event),
        ["stdin-case-launch", mode === "closed" ? "stdin-closed" : "physical-turn"],
      );
      const { pid } = launches[0];
      assert.equal(launches[1].pid, pid);
      assert.equal(pids.has(pid), false);
      pids.add(pid);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.deepEqual(await service.send(id, input, 77), outcome);
      assert.equal(requests().length, requestStart + 2);
      completed.push({ input, outcome });
    }
    const history = new core.SessionManager().resume(id).transcript;
    assert.deepEqual(
      history
        .getEvents("external_run_result")
        .map(({ data }) => [data.operationId, data.turnId, data.reason, data.text]),
      completed.map(({ outcome }) => [
        outcome.receipt.operationId,
        outcome.receipt.turnId,
        outcome.reason,
        outcome.text,
      ]),
    );
    const journal = readOutputJournal(core.sessionsRoot(), id);
    assert.equal(journal.status, "ok");
    assert.deepEqual(
      journal.frames.flatMap(({ event }) =>
        event?.type === "turn_complete" ? [[event.runId, event.reason]] : [],
      ),
      completed.map(({ outcome }) => [outcome.receipt.turnId, outcome.reason]),
    );
    await service.stop(id, 77);
    const coldHost = createService().service;
    for (const { input, outcome } of completed)
      assert.deepEqual(await coldHost.lookupSubmission(request, input), outcome);
    assert.equal(requests().length, before + 2 * cases.length);
    output.cases.push({
      case: "actual-claude-stdin-terminal-receipts",
      terminals: cases.map(({ mode, reason }) => ({ mode, reason })),
      reaped: pids.size,
      physicalTurns: requests()
        .slice(before)
        .filter(({ event }) => event === "physical-turn").length,
      warmReplay: true,
      coldReceipt: true,
    });
  } finally {
    delete process.env.CODESHELL_OUTPUT_CLAUDE_STDIN_CASE;
    await service.stopAll();
  }
}

// A cold recorder sees aggregate main+aux usage, while Codex reports only its
// own thread total. Those domains must never become each other's baseline.
{
  const id = "cold-aux-accounting";
  // External starts resolve a Session's pinned digital human like the native
  // Engine and refuse an unavailable one, so the retained pin must exist.
  saveWorkspaceProfile({ name: "fixture-profile", label: "Fixture", basePreset: "general" });
  const manager = new core.SessionManager();
  manager.create(workspace, "codex/synthetic", "codex", id);
  manager.updateSessionState(id, {
    tokenUsage: {
      promptTokens: 100,
      completionTokens: 10,
      totalTokens: 110,
      cacheReadTokens: 20,
      cacheCreationTokens: 0,
    },
    cacheUsageVersion: 1,
    cumulativePromptTokens: 100,
    cumulativeCacheReadTokens: 20,
    cumulativeCacheCreationTokens: 0,
    title: "retained title",
    workspaceProfile: "fixture-profile",
  });
  const ledgerRoot = manager.getStorageDir();
  const ledger = new core.UsageLedger({ sessionsRoot: ledgerRoot });
  const auxiliaryUsage = {
    promptTokens: 30,
    completionTokens: 3,
    totalTokens: 33,
    cacheReadTokens: 27,
    cacheCreationTokens: 1,
  };
  const receipt = ledger.begin(ledger.owner(id, "auxiliary-run", [], "aux_summary", ledgerRoot), {
    provider: "openai",
    model: "gpt-4o",
  });
  ledger.settle(receipt, auxiliaryUsage);
  ledger.finish(receipt, "completed");
  // Production Engine persists an opaque CostStateStore only in legacyStore,
  // alongside a scope-pinned UsageLedger reference, never as arbitrary ledger fields.
  const costState = {
    ...ledger.sessionReference(id, ledgerRoot),
    legacyStore: { marker: "preserved" },
  };
  manager.recordAuxiliaryUsage(id, auxiliaryUsage, costState);
  // cacheUsageVersion 1 counts foreground input/cache only. Auxiliary requests
  // remain in billed tokenUsage and their ledger purpose, even after cold resume.
  const afterAuxiliary = manager.readSessionState(id);
  assert.deepEqual(afterAuxiliary.tokenUsage, {
    promptTokens: 130,
    completionTokens: 13,
    totalTokens: 143,
    cacheReadTokens: 47,
    cacheCreationTokens: 1,
  });
  assert.deepEqual(
    {
      version: afterAuxiliary.cacheUsageVersion,
      prompt: afterAuxiliary.cumulativePromptTokens,
      read: afterAuxiliary.cumulativeCacheReadTokens,
      creation: afterAuxiliary.cumulativeCacheCreationTokens,
    },
    { version: 1, prompt: 100, read: 20, creation: 0 },
  );
  const { service, live } = createService();
  try {
    await start(service, id);
    assert.equal(
      (await service.send(id, { text: "cold accounting", clientMessageId: "cold-accounting" }, 77))
        .ok,
      true,
    );
    const state = manager.readSessionState(id);
    assert.deepEqual(state.tokenUsage, {
      promptTokens: 150,
      completionTokens: 15,
      totalTokens: 165,
      cacheReadTokens: 51,
      cacheCreationTokens: 1,
    });
    assert.deepEqual(
      {
        version: state.cacheUsageVersion,
        prompt: state.cumulativePromptTokens,
        read: state.cumulativeCacheReadTokens,
        creation: state.cumulativeCacheCreationTokens,
      },
      { version: 1, prompt: 120, read: 24, creation: 0 },
    );
    assert.deepEqual(
      live
        .filter((item) => item.sessionId === id && item.event.type === "usage_update")
        .map(({ event }) => ({
          version: event.cacheUsageVersion,
          prompt: event.cumulativePromptTokens,
          read: event.cumulativeCacheReadTokens,
          creation: event.cumulativeCacheCreationTokens,
          turnPrompt: event.singleTurnPromptTokens,
          turnRead: event.singleTurnCacheReadTokens,
          turnCreation: event.singleTurnCacheCreationTokens,
        })),
      [
        {
          version: 1,
          prompt: 120,
          read: 24,
          creation: 0,
          turnPrompt: 20,
          turnRead: 4,
          turnCreation: 0,
        },
      ],
    );
    assert.equal(state.title, "retained title");
    assert.equal(state.workspaceProfile, "fixture-profile");
    assert.equal(state.costState.legacyStore.marker, "preserved");
    const expectedCostState = JSON.parse(JSON.stringify(costState));
    expectedCostState.historicalCoverageIncomplete = true;
    // Admission keeps the accounting reference only; history reads the receipts.
    assert.deepEqual(state.costState, expectedCostState);
    // Reopen independently: keep the auxiliary API request and this CLI turn
    // separate, without importing the provider's older thread totals.
    const restartedLedger = new core.UsageLedger({
      sessionsRoot: ledgerRoot,
    });
    assert.equal(restartedLedger.adoptSession(id, state.costState, ledgerRoot), true);
    const summary = restartedLedger.summary({ scope: "session", sessionId: id }, ledgerRoot);
    assert.equal(summary.requests, 2);
    assert.equal(summary.promptTokens, 50);
    assert.equal(summary.completionTokens, 5);
    assert.equal(summary.totalTokens, 55);
    assert.equal(summary.cacheReadTokens, 31);
    assert.equal(summary.cacheCreationTokens, 1);
    assert.equal(summary.knownEstimatedCostUsd, receipt.estimatedCostUsd);
    assert(summary.knownEstimatedCostUsd > 0);
    assert.equal(summary.unknownCostRequests, 1);
    assert.equal(summary.unknownUsageRequests, 0);
    assert.deepEqual(summary.byPurpose.map((item) => item.purpose).sort(), [
      "aux_summary",
      "external",
    ]);
    const auxiliary = summary.byPurpose.find((item) => item.purpose === "aux_summary");
    assert.equal(auxiliary.requests, 1);
    assert.equal(auxiliary.totalTokens, 33);
    assert.equal(auxiliary.knownEstimatedCostUsd, receipt.estimatedCostUsd);
    assert.equal(auxiliary.unknownCostRequests, 0);
    const external = summary.byPurpose.find((item) => item.purpose === "external");
    assert.equal(external.requests, 1);
    assert.equal(external.totalTokens, 22);
    assert.equal(external.knownEstimatedCostUsd, 0);
    assert.equal(external.unknownCostRequests, 1);
    assert.equal(summary.byModel.length, 2);
    const cli = summary.byModel.find((item) => item.providerKind === "external-cli");
    assert.equal(cli.provider, "codex");
    assert.equal(cli.model, "cli-turn-aggregate");
    assert.equal(cli.requests, 1);
    assert.equal(cli.promptTokens, 20);
    assert.equal(cli.completionTokens, 2);
    assert.equal(cli.cacheReadTokens, 4);
    assert.equal(cli.cacheCreationTokens, 0);
    assert.equal(cli.unknownCostRequests, 1);
    assert.equal(summary.partial, true);
    output.cases.push({
      case: "cold-aux-provider-accounting",
      prompt: 150,
      completion: 15,
      total: 165,
      foregroundPrompt: 120,
      foregroundCacheRead: 24,
      auxiliaryPrompt: 30,
      auxiliaryCacheRead: 27,
      ledgerRequests: summary.requests,
      recordedTokens: summary.totalTokens,
      cliTurns: cli.requests,
      cliTokens: cli.totalTokens,
      cliUnknownCost: cli.unknownCostRequests,
      cacheUsageVersion: 1,
      metadataRetained: true,
    });
  } finally {
    await service.stopAll();
  }
}
// Repeated actual translator partial reports have no request identity.
{
  process.env.CODESHELL_OUTPUT_PARTIAL_USAGE = "1";
  const { service } = createService();
  const id = "partial-usage";
  try {
    await start(service, id);
    assert.equal((await service.send(id, "synthetic partial usage", 77)).ok, true);
    const state = new core.SessionManager().readSessionState(id);
    assert.deepEqual(
      {
        prompt: state.tokenUsage.promptTokens,
        completion: state.tokenUsage.completionTokens,
        total: state.tokenUsage.totalTokens,
      },
      { prompt: 10, completion: 2, total: 12 },
    );
    output.cases.push({
      case: "actual-repeated-partial-usage",
      prompt: 10,
      completion: 2,
      total: 12,
    });
  } finally {
    delete process.env.CODESHELL_OUTPUT_PARTIAL_USAGE;
    await service.stopAll();
  }
}
// Finalization happens after a provider succeeded. A failed logical terminal
// must override that success, including the result returned to Panel submit.
{
  const id = "goal-finalization-fault";
  let injected = false;
  const { service, live } = createService((_id, event) => {
    if (!injected && event.type === "goal_progress" && event.gaps?.includes("目标已暂停")) {
      const path = join(core.sessionsRoot(), id, "output-journal.jsonl");
      renameSync(path, `${path}.retained`);
      mkdirSync(path);
      injected = true;
    }
  });
  try {
    await start(service, id);
    const before = turns();
    const outcome = await service.send(
      id,
      { text: "finalization must fail", goal: { objective: "synthetic", maxTurns: 1 } },
      77,
    );
    assert(injected);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, "model_error");
    assert.equal(turns() - before, 1);
    assert.equal(
      live.filter(({ event }) => event.type === "turn_complete" && event.reason === "completed")
        .length,
      0,
    );
    assert.equal(new core.SessionManager().readSessionState(id).status, "model_error");
    output.cases.push({
      case: "goal-finalization-failure-overrides-success",
      physicalTurns: 1,
      noCompleted: true,
    });
  } finally {
    await service.stopAll();
  }
}
// Actual filesystem failures; no mocks and no chmod/root assumptions. The old
// file is retained, and a directory occupies precisely the next writer's path.
for (const stage of ["input", "delta", "terminal"]) {
  const id = `fault-${stage}`;
  let injected = false;
  const inject = () => {
    const path = join(
      core.sessionsRoot(),
      id,
      stage === "delta" ? "output-journal.jsonl" : "transcript.jsonl",
    );
    renameSync(path, `${path}.retained`);
    mkdirSync(path);
    injected = true;
  };
  const { service, mirror, live } = createService((_id, event) => {
    if (
      !injected &&
      ((stage === "delta" && event.type === "stream_request_start") ||
        (stage === "terminal" && event.type === "text_delta"))
    )
      inject();
  });
  try {
    await start(service, id);
    const before = turns();
    if (stage === "input") inject();
    const first = service.send(id, { text: "disk failure", clientMessageId: `fault-${stage}` }, 77);
    const queued = service.send(
      id,
      { text: "must never physically send", clientMessageId: `blocked-${stage}` },
      77,
    );
    assert.equal((await first).ok, false);
    assert.equal((await queued).ok, false);
    assert(injected);
    assert.equal(turns() - before, stage === "input" ? 0 : 1);
    assert.equal(
      live.filter(({ event }) => event.type === "turn_complete" && event.reason === "completed")
        .length,
      0,
    );
    assert.equal(
      live.filter(({ event }) => event.type === "error" && event.outputRecovery === "incomplete")
        .length,
      1,
    );
    const state = new core.SessionManager().readSessionState(id);
    assert.equal(state.outputRecoveryIncomplete, true);
    assert.equal(state.status, "model_error");
    assert.equal(mirror.isSessionRunning(id), false);
    const sources = createTaskInboxSources({
      diskSessions: async () => (await listDiskSessions({ limit: 100 })).sessions,
      native: {
        hasLiveWorker: () => false,
        isSessionRunning: () => false,
        cancel: async () => false,
      },
      external: {
        hasSession: (id) => mirror.hasSession(id),
        isSessionRunning: (id) => mirror.isSessionRunning(id),
        kind: () => "codex",
        interrupt: (id) => service.interrupt(id),
      },
    });
    const row = (
      await sources.readers.find((reader) => reader.source === "external-runtime").read()
    ).find((row) => row.sessionId === id);
    assert.equal(row.status, "failed");
    assert.equal(row.runId, state.runId);
    assert(!row.capabilities.includes("cancel"));
    output.cases.push({
      case: "actual-disk-failure",
      stage,
      physicalTurns: turns() - before,
      taskStatus: row.status,
      noCompleted: true,
      stickyQueuedFence: true,
    });
  } finally {
    await service.stopAll();
  }
}

// A failed turn/start must never allow an already queued request to reuse the
// process and acquire delayed, untombstoned output from the failed start.
{
  process.env.CODESHELL_OUTPUT_START_ERROR = "1";
  const { service, live } = createService();
  const id = "failed-start-queue";
  try {
    await start(service, id);
    const before = turns();
    const first = service.send(id, { text: "failed start", clientMessageId: "failed-start" }, 77);
    const queued = service.send(id, { text: "do not reuse", clientMessageId: "after-failure" }, 77);
    assert.equal((await first).ok, false);
    assert.equal((await queued).ok, false);
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(turns() - before, 1);
    assert.equal(live.filter(({ event }) => event.type === "turn_complete").length, 1);
    assert.notEqual(new core.SessionManager().readSessionState(id).outputRecoveryIncomplete, true);
    delete process.env.CODESHELL_OUTPUT_START_ERROR;
    await start(service, id);
    assert.equal(
      (
        await service.send(
          id,
          { text: "replacement works", clientMessageId: "replacement-input" },
          77,
        )
      ).ok,
      true,
    );
    output.cases.push({
      case: "failed-start-queue-replacement",
      failedProcessRequests: 1,
      replacementAccepted: true,
      storageNotPoisoned: true,
    });
  } finally {
    delete process.env.CODESHELL_OUTPUT_START_ERROR;
    await service.stopAll();
  }
}

// Actual close and same-id replacement while a provider turn is live.
for (const mode of ["stop", "replace"]) {
  process.env.CODESHELL_OUTPUT_HOLD = "1";
  const { service, live } = createService();
  const id = `live-${mode}`;
  try {
    await start(service, id);
    const before = turns();
    const pending = service.send(id, { text: "hold", clientMessageId: `held-${mode}` }, 77);
    await waitUntil(() => live.some(({ event }) => event.type === "text_delta"));
    if (mode === "stop") await service.stop(id, 77);
    else {
      delete process.env.CODESHELL_OUTPUT_HOLD;
      await start(service, id);
    }
    assert.equal((await pending).reason, "aborted_streaming");
    assert.equal(
      live.filter(
        ({ event }) => event.type === "turn_complete" && event.reason === "aborted_streaming",
      ).length,
      1,
    );
    assert.equal(turns() - before, 1);
    if (mode === "replace")
      assert.equal(
        (await service.send(id, { text: "replacement", clientMessageId: "after-replace" }, 77)).ok,
        true,
      );
    output.cases.push({
      case: `actual-live-${mode}`,
      oldTerminal: "aborted_streaming",
      replacementAccepted: mode === "replace",
    });
  } finally {
    delete process.env.CODESHELL_OUTPUT_HOLD;
    await service.stopAll();
  }
}

// One journal owner for two physical Goal turns; output metadata is captured
// within this logical submission, never an unrelated later active turn.
{
  const { service, snapshots, live } = createService();
  const id = "goal-two-rounds";
  try {
    await start(service, id);
    const before = turns();
    const outcome = await service.send(
      id,
      {
        text: "Goal input",
        clientMessageId: "goal-input",
        goal: { objective: "synthetic unfinished goal", maxTurns: 2 },
      },
      77,
    );
    assert.equal(outcome.ok, true);
    assert.equal(turns() - before, 2);
    const state = new core.SessionManager().readSessionState(id);
    assert.equal(state.turnSeq, 1);
    assert.equal(state.turnCount, 2);
    assert.equal(live.filter(({ event }) => event.type === "turn_complete").length, 1);
    assert(
      live.every(
        ({ event }) =>
          event.type === "text_delta" ||
          event.type === "thinking_delta" ||
          event.type === "tool_use_args_delta" ||
          typeof event.outputCursor === "string",
      ),
    );
    const recovered = recover(id);
    assert.equal(hash(recovered.text), hash(part(0) + part(0)));
    assert.equal(recovered.inputs.length, 1);
    output.cases.push({
      case: "goal-logical-owner",
      physicalTurns: 2,
      turnSeq: state.turnSeq,
      turnCount: state.turnCount,
      terminalCount: 1,
      recoverable: true,
    });
  } finally {
    await service.stopAll();
  }
}

// Claude can print its provider result before the process exits. Goal Stop
// in that gap still owns an open logical run and must abort it exactly once.
for (const mode of ["interrupt", "stop", "replace"]) {
  process.env.CODESHELL_OUTPUT_DELAYED_EXIT = "1";
  const { service, live } = createService();
  const id = `goal-result-gap-${mode}`;
  try {
    await start(service, id, "claude-code");
    const pending = service.send(
      id,
      { text: "Goal gap", goal: { objective: "synthetic unfinished", maxTurns: 2 } },
      77,
    );
    await waitUntil(() => new core.SessionManager().readSessionState(id)?.turnCount === 1);
    assert.equal(live.filter(({ event }) => event.type === "turn_complete").length, 0);
    if (mode === "interrupt") await service.interrupt(id, 77);
    else if (mode === "stop") await service.stop(id, 77);
    else {
      delete process.env.CODESHELL_OUTPUT_DELAYED_EXIT;
      await start(service, id, "claude-code");
    }
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, "aborted_streaming");
    assert.equal(live.filter(({ event }) => event.type === "turn_complete").length, 1);
    assert.equal(new core.SessionManager().readSessionState(id).status, "aborted_streaming");
    if (mode === "replace")
      assert.equal(
        (await service.send(id, { text: "next after Goal abort", disableGoal: true }, 77)).ok,
        true,
      );
    output.cases.push({
      case: `actual-claude-goal-result-gap-${mode}`,
      logicalTerminal: "aborted_streaming",
      falseSuccess: false,
    });
  } finally {
    delete process.env.CODESHELL_OUTPUT_DELAYED_EXIT;
    await service.stopAll();
  }
}

// A real MCP call starts without a turn, waits, and finishes during a new turn.
// Neither the lifetime fallback nor the new turn may receive its late output.
{
  process.env.CODESHELL_OUTPUT_DELAYED_TOOL = "1";
  let release, entered;
  const blocked = new Promise((done) => {
    release = done;
  });
  const ready = new Promise((done) => {
    entered = done;
  });
  const old = [],
    current = [];
  // External exposure only admits reviewed contracts, so borrow a reviewed
  // read-only tool's definition and exposure and replace only its execution.
  const reviewed = new core.ToolRegistry({ builtinTools: ["ListShells"] });
  const registry = new core.ToolRegistry({
    toolCatalog: [
      {
        definition: reviewed.listToolsDetailed().find((tool) => tool.name === "ListShells"),
        execute: async (_args, context) => {
          entered();
          await blocked;
          await context.streamCallback?.({ type: "text_delta", text: "UNOWNED-LATE-TOOL" });
          return "synthetic done";
        },
        exposure: reviewed.getExposure("ListShells"),
      },
    ],
  });
  const session = await coding.startExternalRuntimeSession({
    kind: "codex",
    businessSessionId: "factory-bound",
    cwd: workspace,
    registry,
    permissionMode: "default",
    presetRules: [{ tool: "ListShells", decision: "allow" }],
    projectTrusted: true,
    planMode: false,
    exposure: { mode: "allowlist", toolNames: new Set(["ListShells"]) },
    visibility: { cwd: workspace, hasGoal: false, host: "desktop", isSubAgent: false },
    contextOverrides: { streamCallback: (event) => old.push(event) },
    codexClient: { command: join(bin, "codex"), env: process.env },
    hooks: { onEvent: (event) => old.push(event) },
  });
  try {
    await Promise.race([
      ready,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("MCP fixture did not enter")), 10000).unref(),
      ),
    ]);
    const turn = await session.send({ text: "owned provider turn" }, (event) =>
      current.push(event),
    );
    release();
    await turn.done;
    await waitUntil(() => requests().some((entry) => entry.event === "old-tool-returned"));
    assert(
      ![...old, ...current].some(
        (event) =>
          (event.type === "text_delta" && event.text.includes("UNOWNED-LATE-TOOL")) ||
          event.type === "tool_use_start" ||
          event.type === "tool_result",
      ),
    );
    assert(current.some((event) => event.type === "text_delta"));
    output.cases.push({
      case: "real-mcp-unowned-delayed-tool",
      lateToolOutputFrames: 0,
      actualProviderOutput: true,
    });
  } finally {
    release();
    await session.close();
    delete process.env.CODESHELL_OUTPUT_DELAYED_TOOL;
  }
}

// In-place state replacement and delete/reuse are distinct from ordinary stop.
{
  const manager = new core.SessionManager();
  for (const mode of ["state-incarnation", "delete-reuse"]) {
    const id = `ownership-${mode}`;
    const recorder = new ExternalRuntimeSessionRecorder(id, workspace, "synthetic", "codex");
    const directory = join(core.sessionsRoot(), id);
    if (mode === "state-incarnation") {
      const state = manager.readSessionState(id);
      state.startedAt++;
      state.title = "replacement";
      writeFileSync(join(directory, "state.json"), JSON.stringify(state));
    } else {
      manager.incrementSessionGeneration(id);
      rmSync(directory, { recursive: true });
      manager.create(workspace, "synthetic", "codex", id);
    }
    const state = readFileSync(join(directory, "state.json"));
    const transcript = readFileSync(join(directory, "transcript.jsonl"));
    assert.throws(
      () => recorder.beginTurn({ text: "stale", clientMessageId: "stale-input" }),
      /owner/,
    );
    recorder.failOutput();
    assert(readFileSync(join(directory, "state.json")).equals(state));
    assert(readFileSync(join(directory, "transcript.jsonl")).equals(transcript));
    output.cases.push({ case: mode, zeroCanonicalWrites: true });
  }
}
output.requests = requests();
assert(
  output.requests
    .filter((entry) => entry.event === "physical-turn")
    .every(
      (entry) =>
        entry.homeHash === process.env.CODESHELL_OUTPUT_HOME_HASH && entry.ppid === process.pid,
    ),
);
const guard = readFileSync(process.env.CODESHELL_OUTPUT_GUARD_LOG, "utf8")
  .trim()
  .split("\n")
  .map(JSON.parse);
const pids = new Set([
  process.pid,
  ...output.requests.map((entry) => entry.pid),
  ...output.cases.flatMap((entry) => (entry.cold ? [entry.cold.pid] : [])),
]);
assert(
  [...pids].every((pid) =>
    guard.some(
      (entry) =>
        entry.pid === pid &&
        entry.event === "pre-core" &&
        entry.negativeProbes === 10 &&
        entry.nodeVersion === process.versions.node &&
        entry.execPath === process.execPath &&
        entry.nodeBinaryHash === hash(readFileSync(process.execPath)) &&
        entry.homeHash === process.env.CODESHELL_OUTPUT_HOME_HASH,
    ),
  ),
);
output.guard = {
  observedPids: [...pids],
  negativeProbesPerProcess: 10,
  processLocalOnly: true,
  guardHash: hash(readFileSync(process.env.CODESHELL_OUTPUT_GUARD_LOG)),
};
writeFileSync(join(root, "native-receipt.json"), JSON.stringify(output, null, 2) + "\n", {
  mode: 0o600,
});
console.log(JSON.stringify({ passed: true, cases: output.cases.length, ...identity() }));
