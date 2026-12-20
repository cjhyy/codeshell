import { registerFixtureSessions } from "./workbench-directory-fixture.mjs";
/* global window, performance */
import { createWorkbenchDraft } from "./workbench-session-fixture.mjs";
import assert from "node:assert/strict";
import { desktopBenchmarkBuild } from "./desktop-benchmark-build.mjs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { loadavg, availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createSessionIndex } from "@cjhyy/code-shell-server/storage";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use the isolated Node smoke runner");
const diagnose = process.argv[3] === "--diagnose";
assert.equal(
  process.argv.length,
  diagnose ? 4 : 3,
  "Pass a new evidence directory and optionally --diagnose",
);
const evidence = resolve(process.argv[2]);
await mkdir(evidence, { mode: 0o700 });
const appDir = fileURLToPath(new URL("..", import.meta.url));
const build = await desktopBenchmarkBuild(appDir);
const isolated = await makeIsolatedElectronHome("codeshell-host-index-");
const rows = 5000;
const pageSize = 20;
const streamPrompt = "Stream the local index benchmark fixture.";
const cwd = join(isolated.codeShellHome, "no-repo");
let app, model, writer;
let chunks = 0;
let stopStream = false;
let locked = false;
const wait = async (check, message, timeout = 20_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(15);
  }
  throw new Error(message);
};
async function seedSessions() {
  const root = join(isolated.codeShellHome, "sessions");
  await mkdir(root, { recursive: true });
  for (let i = 0; i < rows; i += 40) {
    await Promise.all(
      Array.from({ length: Math.min(40, rows - i) }, async (_, n) => {
        const id = "bench-" + String(i + n).padStart(5, "0");
        const dir = join(root, id);
        await mkdir(dir);
        await writeFile(
          join(dir, "state.json"),
          JSON.stringify({
            id,
            title: id,
            cwd,
            origin: "desktop",
            parentSessionId: null,
            status: "completed",
          }),
        );
      }),
    );
  }
  await registerFixtureSessions(
    isolated.codeShellHome,
    Array.from({ length: rows }, (_, i) => ({
      id: "bench-" + String(i).padStart(5, "0"),
      createdAt: i + 1,
    })),
  );
  const index = createSessionIndex(root);
  try {
    assert.equal((await index.list({ limit: pageSize })).sessions.length, pageSize);
  } finally {
    await index.close();
  }
}
async function ready(page) {
  await page.waitForFunction(() => typeof window.codeshell?.onDesktopHostStatus === "function");
  await page.evaluate(() => {
    window.codeshell.onDesktopHostStatus((s) => (window.benchmarkHost = s));
    window.hostIndexStream = { frames: 0 };
    window.sampleHostIndex = async (count, pageSize, periodMs = 0) => {
      const began = performance.now();
      const samples = [];
      for (let n = 0; n < count; n++) {
        const pause = began + n * periodMs - performance.now();
        if (pause > 0) await new Promise((done) => setTimeout(done, pause));
        const start = performance.now();
        const result = await window.codeshell.sessionV3.listProject(
          window.codeshell.sessionV3.unassignedProject,
          pageSize,
        );
        const end = performance.now();
        if (
          result.sessions.length !== pageSize ||
          !result.sessions.some((row) => row.sessionId.startsWith("bench-"))
        )
          throw Error("Seeded index page missing");
        samples.push({
          at: performance.timeOrigin + start,
          end: performance.timeOrigin + end,
          ms: end - start,
        });
      }
      return samples;
    };
    window.codeshell.onStreamEvent(({ sessionId, event }) => {
      if (sessionId !== window.hostIndexStream.sessionId) return;
      if (event.type === "text_delta") window.hostIndexStream.frames++;
      if (event.type === "turn_complete") {
        window.hostIndexStream.terminal = Date.now();
        window.hostIndexStream.reason = event.reason;
      }
    });
  });
  await page.waitForFunction(() => window.benchmarkHost === "ready");
}
function readPage(page, count, periodMs = 0) {
  return page.evaluate(
    ({ count, pageSize, periodMs }) => window.sampleHostIndex(count, pageSize, periodMs),
    { count, pageSize, periodMs },
  );
}
function quantiles(samples) {
  const sorted = samples.map((row) => row.ms).sort((a, b) => a - b);
  const pick = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  return {
    count: sorted.length,
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    max: sorted.at(-1),
  };
}
const raw = {};
try {
  await mkdir(cwd, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedSessions();
  model = await startMockProviderServer({
    scriptResponse(body) {
      if (!body.stream || !JSON.stringify(body.messages).includes(streamPrompt)) return;
      return {
        textChunks: Array.from({ length: 1200 }, (_, i) => `word${i} `),
        async afterChunk() {
          chunks++;
          if (!stopStream) await delay(20);
        },
      };
    },
  });
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      credentials: [
        { id: "fixture", catalogId: "deepseek", apiKey: "fixture", baseUrl: model.baseUrl },
      ],
      modelConnections: [
        {
          id: "fixture",
          catalogId: "deepseek",
          tag: "text",
          model: "deepseek-v4-flash",
          credentialId: "fixture",
        },
      ],
      defaults: { text: "fixture" },
    }),
    { mode: 0o600 },
  );
  const traceFile = join(evidence, "reader-rpc.jsonl");
  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: model.origin,
    hostProbeModule: diagnose
      ? new URL("./__fixtures__/host-index-query-probe.mjs", import.meta.url).href
      : undefined,
  });
  if (diagnose) fixture.env.CODESHELL_HOT_QUERY_MEASUREMENTS = traceFile;
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: { ...fixture.env, CODESHELL_E2E_MOCK_KEYCHAIN: "1" },
    mainEntry: fixture.mainEntry,
    runtimeTimeoutMs: 180000,
  });
  const first = await findCodeShellWindow(app);
  await ready(first);
  const opened = app.waitForEvent("window");
  await first.evaluate(() => window.codeshell.newWindow());
  const pages = [first, await opened];
  await ready(pages[1]);
  // Host readiness precedes renderer mounting and catalog hydration. Measure
  // those first queries separately from the interactive workbench hot path.
  raw.startup = await Promise.all(pages.map((page) => readPage(page, 10)));
  for (const page of pages) {
    await page.locator('textarea[aria-autocomplete="list"]:visible').last().waitFor();
    await page.evaluate(
      () => new Promise((done) => window.requestIdleCallback(done, { timeout: 5000 })),
    );
  }
  // Warm the same bound query in each renderer before measuring.
  await Promise.all(pages.map((page) => readPage(page, 20)));
  const storage = join(isolated.codeShellHome, ".codeshell-state");
  const roots = await readdir(storage);
  assert.equal(roots.length, 1);
  writer = new DatabaseSync(join(storage, roots[0], "current", "state.sqlite"));
  writer.exec("PRAGMA busy_timeout=5000");
  assert.equal(writer.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(
    writer.prepare("SELECT count(*) AS n FROM sessions WHERE id LIKE 'bench-%'").get().n,
    rows,
  );
  raw.idle = await Promise.all(pages.map((page) => readPage(page, 200)));
  const streamSession = await createWorkbenchDraft(first);
  await first.evaluate(
    ({ cwd, streamSession, streamPrompt }) => {
      window.hostIndexStream.sessionId = streamSession;
      void window.codeshell
        .run(streamPrompt, {
          sessionId: streamSession,
          cwd,
          model: "fixture",
          clientMessageId: "fixture-stream",
        })
        .then(
          (result) => {
            window.hostIndexStream.result = result;
          },
          (err) => {
            window.hostIndexStream.error = String(err);
          },
        );
    },
    { cwd, streamSession, streamPrompt },
  );
  await fixture.assertWorker(app);
  await wait(() => chunks >= 2, "Stream did not start");
  const readAt = Date.now() + 500;
  await Promise.all(
    pages.map((page) =>
      page.evaluate(
        ({ readAt, pageSize }) => {
          window.stallRead = new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, readAt - Date.now())),
          ).then(() => window.sampleHostIndex(200, pageSize, 3));
        },
        { readAt, pageSize },
      ),
    ),
  );
  const native = await app.browserWindow(first);
  const blocked = await native.evaluate(() => {
    const start = Date.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    return { start, end: Date.now() };
  });
  raw.mainStall = await Promise.all(pages.map((page) => page.evaluate(() => window.stallRead)));
  console.log(
    "Main stall overlap (ms from stall start)",
    raw.mainStall.map((samples) => [
      samples[0].at - blocked.start,
      samples.at(-1).end - blocked.start,
    ]),
  );
  raw.afterMain = await Promise.all(pages.map((page) => readPage(page, 200)));
  // The release of Main flushes queued work. Keep that transition as a separate series.
  const newId = "lock-change-proof";
  const pendingSource = join(isolated.home, newId);
  await mkdir(pendingSource);
  await writeFile(
    join(pendingSource, "state.json"),
    JSON.stringify({
      id: newId,
      title: "Written while locked",
      cwd,
      origin: "desktop",
      parentSessionId: null,
      status: "completed",
    }),
  );
  const framesBefore = await first.evaluate(() => window.hostIndexStream.frames);
  const before = chunks;
  writer.exec("BEGIN IMMEDIATE");
  locked = true;
  const lockStart = performance.now();
  await rename(pendingSource, join(isolated.codeShellHome, "sessions", newId));
  const duringLock = Promise.all(pages.map((page) => readPage(page, 400, 11)));
  await delay(Math.max(0, lockStart + 3950 - performance.now()));
  const framesDuringLock =
    (await first.evaluate(() => window.hostIndexStream.frames)) - framesBefore;
  const cancel = await first.evaluate(async (id) => {
    const start = performance.now();
    await window.codeshell.cancel(id);
    return { ms: performance.now() - start, at: performance.timeOrigin + start };
  }, streamSession);
  const control = { ...cancel, completedDuringLock: performance.now() - lockStart < 5000 };
  while (performance.now() < lockStart + 5000) await delay(lockStart + 5000 - performance.now());
  writer.exec("ROLLBACK");
  locked = false;
  const unlockedAt = performance.now();
  const held = unlockedAt - lockStart;
  const chunksDuringLock = chunks - before;
  const caughtUp = wait(
    () => writer.prepare("SELECT 1 FROM sessions WHERE id=?").get(newId),
    "Index did not catch up after lock release",
    70000,
  ).then(() => performance.now() - unlockedAt);
  raw.locked = await duringLock;
  assert(
    framesDuringLock > 0 && chunksDuringLock > 0,
    "The indexed reads must overlap delivered output",
  );
  await first.waitForFunction(() => window.hostIndexStream.result || window.hostIndexStream.error);
  const stream = await first.evaluate(() => window.hostIndexStream);
  const metrics = {
    build,
    platform: process.platform,
    loadAverage: loadavg(),
    availableCpus: availableParallelism(),
    rows,
    pageSize,
    mainStallMs: blocked.end - blocked.start,
    writerLockMs: held,
    chunksDuringLock,
    framesDuringLock,
    terminalReason: stream.reason,
    cancel: control,
    terminalMs: stream.terminal === undefined ? null : stream.terminal - cancel.at,
    windows: Object.fromEntries(
      Object.entries(raw).map(([phase, windows]) => [phase, windows.map(quantiles)]),
    ),
  };
  if (diagnose) {
    await writeFile(traceFile + ".stop", "");
    await wait(
      () =>
        readFile(traceFile + ".cpuprofile").then(
          () => true,
          () => false,
        ),
      "Missing Host CPU profile",
    );
    await delay(300);
    const spans = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const windowsByTime = spans.filter((r) => r.accepted !== undefined);
    metrics.reader = Object.fromEntries(
      Object.entries(raw).map(([phase, windows]) => {
        const from = Math.min(...windows.map((samples) => samples[0].at));
        const to = Math.max(...windows.map((samples) => samples.at(-1).end));
        const phaseSpans = spans.filter((r) => r.sent >= from && r.received <= to);
        assert(
          phaseSpans.length >= windows[0].length,
          "Missing actual storage-reader measurements",
        );
        const portSpans = windowsByTime.filter((r) => r.accepted >= from && r.replied <= to);
        assert(portSpans.length >= windows[0].length, "Missing actual MessagePort measurements");
        return [
          phase,
          {
            hostPort: quantiles(portSpans.map((r) => ({ ms: r.replied - r.accepted }))),
            ...Object.fromEntries(
              Object.entries({
                queue: (r) => r.began - r.sent,
                sql: (r) => r.sql,
                readerThread: (r) => r.finished - r.began,
                storageRoundTrip: (r) => r.received - r.sent,
              }).map(([key, ms]) => [key, quantiles(phaseSpans.map((r) => ({ ms: ms(r) })))]),
            ),
          },
        ];
      }),
    );
  }
  metrics.indexCatchUpMs = await caughtUp;
  await writeFile(join(evidence, "samples.json"), JSON.stringify(raw) + "\n", { flag: "wx" });
  await writeFile(join(evidence, "metrics.json"), JSON.stringify(metrics, null, 2) + "\n", {
    flag: "wx",
  });
  console.log(JSON.stringify(metrics));
  for (const window of raw.mainStall)
    assert(
      window[0].at >= blocked.start - 2 && window.at(-1).end <= blocked.end + 2,
      "Query samples escaped the Main stall",
    );
  for (const samples of raw.locked)
    assert(
      samples[0].at >= performance.timeOrigin + lockStart - 2 &&
        samples.at(-1).end <= performance.timeOrigin + unlockedAt + 2,
      "Query samples escaped the writer lock",
    );
  assert.equal(
    stream.reason,
    "aborted_streaming",
    "The executor must end the active stream after cancellation",
  );
  assert(
    control.completedDuringLock,
    "The executor must acknowledge cancellation while the write lock is held",
  );
  for (const phase of ["idle", "mainStall", "locked"])
    for (const [n, w] of metrics.windows[phase].entries())
      assert(
        w.p99 < 2,
        `Window ${n + 1} ${phase} hot query p99 ${w.p99} ms reached the 2 ms target`,
      );
} finally {
  stopStream = true;
  if (locked) writer.exec("ROLLBACK");
  writer?.close();
  await app?.close().catch(() => {});
  await model?.close();
  await isolated.cleanup();
}
