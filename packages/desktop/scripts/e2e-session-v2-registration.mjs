/* global window */
import { createWorkbenchDraft, loadReaderDocument } from "./workbench-session-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  verifyElectronMainIdentity,
  waitForAsyncFunction,
} from "./electron-harness.mjs";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use run-isolated-node-smoke.mjs");

const appDir = fileURLToPath(new URL("..", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-session-v2-registration-");
const { home, codeShellHome } = isolated;
const cwd = join(home, "workspace");
const projectId = "project-fixture";
const mainRootId = "root";
const legacyId = "legacy-session";
const dbPath = join(codeShellHome, "session-v2", "directory.sqlite");
const sessions = sessionsRoot(codeShellHome);
const bootstrap = join(home, "no-lan.cjs");
let app, provider, cli;
const raceText = "desktop v2 racing receipt sample";
const externalText = "desktop v2 external runtime sample";
const deliveries = [];
let releaseProvider;
const holdProvider = new Promise((resolve) => {
  releaseProvider = resolve;
});

async function launch(receiptDirectory) {
  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: provider.origin,
    receiptDirectory,
  });
  app = await launchCodeShellElectron(
    {
      appDir,
      ...isolated,
      mainEntry: fixture.mainEntry,
      mainBootstrap: bootstrap,
      env: {
        ...fixture.env,
        PATH: cli.bin + ":" + fixture.env.PATH,
        CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
        CODESHELL_E2E_MOCK_KEYCHAIN: "1",
      },
      runtimeTimeoutMs: 90_000,
    },
    {
      launch: (options) =>
        _electron.launch({
          ...options,
          args: [...options.args, "--use-mock-keychain", "--password-store=basic"],
          executablePath: createRequire(import.meta.url)("electron"),
        }),
    },
  );
  const page = await findCodeShellWindow(app);
  await page.waitForFunction(() => typeof window.codeshell?.sessionV2?.initialize === "function");
  const identity = await verifyElectronMainIdentity(app, {
    home,
    executable: createRequire(import.meta.url)("electron"),
  });
  return { fixture, page, pid: identity.pid };
}

async function seededJson(path, value) {
  await writeFile(join(codeShellHome, path), JSON.stringify(value));
}

async function state(sessionId) {
  return JSON.parse(await readFile(join(sessions, sessionId, "state.json"), "utf8"));
}

// These triggers live only in the isolated fixture. Observe the old summary
// BEFORE INSERT because the worker replaces the row. First publication and
// changes to the watermark alone do not change the effective activity time.
function observeDirectory() {
  // Use the directory writer's busy limit only for installing the observer.
  const db = new DatabaseSync(dbPath, { timeout: 100 });
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE observed_changes(kind TEXT, id TEXT, version INTEGER);
      CREATE TRIGGER observe_registration AFTER INSERT ON registered_sessions BEGIN
        INSERT INTO observed_changes VALUES ('register', NEW.sessionId, NULL);
      END;
      CREATE TRIGGER observe_activity BEFORE INSERT ON directory_activity BEGIN
        INSERT INTO observed_changes
          SELECT 'activity', NEW.sessionId, NULL
          FROM directory_activity a JOIN registered_sessions r USING(sessionId)
          WHERE a.sessionId = NEW.sessionId
            -- A rejected journal head invalidates the cache, not the activity.
            AND instr(NEW.head, 'damaged:') <> 1
            AND coalesce(a.activity, r.createdAt) <> coalesce(NEW.activity, r.createdAt);
      END;
      CREATE TRIGGER observe_initial_version AFTER INSERT ON project_versions BEGIN
        INSERT INTO observed_changes VALUES ('version', NEW.projectId, NEW.version);
      END;
      CREATE TRIGGER observe_version AFTER UPDATE ON project_versions BEGIN
        INSERT INTO observed_changes VALUES ('version', NEW.projectId, NEW.version);
      END;
      COMMIT;
    `);
  } finally {
    db.close();
  }
}

function persistedDirectory() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("BEGIN");
    const events = db.prepare("SELECT * FROM observed_changes ORDER BY rowid");
    events.setReturnArrays(true);
    const rows = db.prepare(`
      SELECT r.*, c.proofId FROM registered_sessions r
      LEFT JOIN session_creation_receipts c USING(sessionId, incarnation)
      ORDER BY r.sessionId
    `);
    const version = db
      .prepare("SELECT version FROM project_versions WHERE projectId = ?")
      .get(projectId);
    return {
      directoryVersion: version?.version ?? 0,
      rows: rows.all().map((row) => ({ ...row })),
      events: events.all(),
    };
  } finally {
    db.close();
  }
}

// A completed Run can reach the renderer before its terminal frame is indexed.
// Require the expected completed turns and the same verified history boundary in
// the directory. An unregistered legacy Run must only reach the history index.
async function waitForProjection(sessionId, turnCount) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.prepare("ATTACH DATABASE ? AS history").run(
      join(codeShellHome, "session-v2", "history-2.sqlite"),
    );
    const query = db.prepare(`
      SELECT 1 FROM history.projection_state p
      LEFT JOIN directory_activity a USING(sessionId)
      WHERE p.sessionId = ? AND (
        SELECT count(*) FROM history.turns WHERE sessionId = p.sessionId AND status = 'completed'
      ) = ? AND CASE WHEN p.sessionId = ? THEN a.sessionId IS NULL
        ELSE a.incarnation = p.incarnation AND a.watermark = p.nextSequence - 1
          AND a.head = p.hash AND a.activity IS NOT NULL END
    `);
    const deadline = performance.now() + 10_000;
    while (!query.get(sessionId, turnCount, legacyId)) {
      assert.ok(
        performance.now() < deadline,
        `Projection did not reach turn ${turnCount} for ${sessionId}`,
      );
      await delay(25);
    }
  } finally {
    db.close();
  }
}

function run(page, sessionId, clientMessageId, includeProject = true) {
  return page.evaluate(
    async (options) =>
      (await window.codeshell.run("Reply briefly to this fixture", options)).reason,
    { cwd, sessionId, clientMessageId, ...(includeProject && { projectId }) },
  );
}

function trust(page, level) {
  return page.evaluate(({ cwd, level }) => window.codeshell.setTrust(cwd, level), { cwd, level });
}

async function directorySnapshot(page, hostId) {
  const { directoryVersion, sessions } = await page.evaluate(
    (query) => window.codeshell.sessionV2.listSessions(query),
    { hostId, projectId },
  );
  const snapshot = persistedDirectory();
  assert.equal(directoryVersion, snapshot.directoryVersion);
  assert.deepEqual(
    sessions.map((row) => row.sessionId),
    snapshot.rows.map((row) => row.sessionId),
  );
  return snapshot;
}

// Match each independently observed cause with exactly one consecutive
// version write. Only this Run may change activity, after any first registration.
function assertRun(before, after, sessionId, created) {
  const events = [...before.events];
  const rows = [...before.rows];
  let directoryVersion = before.directoryVersion;
  function change(kind) {
    events.push([kind, sessionId, null], ["version", projectId, ++directoryVersion]);
  }
  if (created) {
    assert.equal(created.sessionId, sessionId);
    const { coverage, id } = created.sessionV2Creation;
    assert.ok(coverage && id);
    rows.push({
      sessionId,
      projectId,
      createdAt: created.startedAt,
      incarnation: coverage,
      proofId: id,
    });
    change("register");
  }
  const changes = after.events.slice(before.events.length);
  const activities = changes.filter(([kind]) => kind === "activity").length;
  if (!created) assert.ok(activities, "A new completed Run must change the prior activity");
  for (let i = 0; i < activities; i++) change("activity");
  assert.deepEqual(after, { directoryVersion, rows, events });
  console.log("Verified directory commits", {
    sessionId,
    registrations: created ? 1 : 0,
    activities,
    directoryVersion,
  });
}

function output(page, hostId, sessionId, after) {
  return page.evaluate((query) => window.codeshell.sessionV2.readOutput(query), {
    hostId,
    projectId,
    sessionId,
    ...(after && { after }),
  });
}

async function assertDenied(page, method, params) {
  assert.equal(
    await page.evaluate(
      ({ method, params }) =>
        window.codeshell.sessionV2[method](params).then(
          () => false,
          (error) => /-32010/.test(error.message),
        ),
      { method, params },
    ),
    true,
    method,
  );
}

const getReceipt = (page, key) =>
  page.evaluate((params) => window.codeshell.sessionV2.getInputReceipt(params), key);

const transcriptRows = async ({ sessionId, inputId }) =>
  (await readFile(join(sessions, sessionId, "transcript.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(({ type, data }) => type === "message" && data.clientMessageId === inputId);

try {
  cli = await installExternalCliFixture(join(home, "fake-cli"));
  provider = await startMockProviderServer({
    async scriptResponse(body) {
      const user = body.messages?.filter((message) => message.role === "user").at(-1);
      if (JSON.stringify(user ?? null).includes(raceText)) {
        deliveries.push(raceText);
        await holdProvider;
      }
      return { text: "Controlled v2 result" };
    },
  });
  await mkdir(cwd);
  await seedOfflinePluginBootstrap(codeShellHome);
  await mkdir(join(codeShellHome, "desktop"), { recursive: true });
  await seededJson("desktop/projects.json", {
    version: 2,
    projects: [
      {
        id: projectId,
        name: "Fixture",
        primaryRootId: mainRootId,
        roots: [{ id: mainRootId, name: "Root", path: cwd, canonicalIdentity: cwd, addedAt: 1 }],
        createdAt: 1,
        updatedAt: 1,
        lastOpenedAt: 1,
        revision: 1,
      },
    ],
  });
  await seededJson("settings.json", {
    autoUpdates: false,
    credentials: [
      { id: "fixture-key", catalogId: "deepseek", apiKey: "synthetic", baseUrl: provider.baseUrl },
    ],
    modelConnections: [
      {
        id: "fixture",
        catalogId: "deepseek",
        tag: "text",
        model: "deepseek-v4-flash",
        credentialId: "fixture-key",
      },
    ],
    defaults: { text: "fixture" },
  });
  // Suppress LAN listener startup in the isolated app.
  await writeFile(
    bootstrap,
    'require("node:os").networkInterfaces=()=>({}); require("node:module").syncBuiltinESMExports();',
  );
  const manager = new SessionManager(sessions);
  const legacy = manager.create(cwd, "local", "fixture", legacyId, null, "desktop");
  manager.saveStateOrUpdateFields(legacy.state, { project: { projectId, mainRootId } });

  const first = await launch(home);
  const controlId = await createWorkbenchDraft(first.page, projectId);
  await trust(first.page, "trusted");
  observeDirectory();
  const empty = { directoryVersion: 0, rows: [], events: [] };
  assert.deepEqual(persistedDirectory(), empty);
  const [, firstRun] = await Promise.all([
    first.fixture.assertWorker(app),
    run(first.page, controlId, "control-first"),
  ]);
  assert.equal(firstRun, "completed");
  await loadReaderDocument(first.page);
  const { hostId } = await first.page.evaluate(() => window.codeshell.sessionV2.initialize());
  const controlOutput = await output(first.page, hostId, controlId);
  assert.equal(controlOutput.journal.status, "ok");
  assert.equal(controlOutput.journal.complete, true);
  const controlCursor = controlOutput.journal.through;
  assert.ok(controlCursor);
  await waitForProjection(controlId, 1);
  const initial = await directorySnapshot(first.page, hostId);
  assertRun(empty, initial, controlId, await state(controlId));

  const operation = {
    hostId,
    projectId,
    sessionId: controlId,
    operationId: "desktop-operation",
    inputId: "desktop-input",
  };
  const submission = { ...operation, channel: "native", input: { task: raceText } };
  await first.page.evaluate((input) => {
    window.inputRace = Promise.all([
      window.codeshell.sessionV2.submitInput(input),
      window.codeshell.sessionV2.submitInput(input),
    ]);
  }, submission);
  let raceReceipt;
  try {
    // The provider is held. The original input must already be independently queryable.
    raceReceipt = await waitForAsyncFunction(
      first.page,
      async (key) => {
        const receipt = await window.codeshell.sessionV2.getInputReceipt(key);
        return receipt.status === "accepted" ? receipt : undefined;
      },
      operation,
    );
    assert.equal(raceReceipt.operationId, operation.operationId);
    assert.equal(raceReceipt.inputId, operation.inputId);
    assert.deepEqual(
      (await transcriptRows(operation)).map((row) => row.id),
      [raceReceipt.turnId],
    );
    assert.equal(
      await first.page
        .evaluate(
          (params) =>
            window.codeshell.sessionV2
              .submitInput({
                ...params,
                input: { task: "conflicting body" },
              })
              .then(
                () => "",
                (error) => error.message,
              ),
          submission,
        )
        .then((message) => /-32022/.test(message)),
      true,
    );
  } finally {
    releaseProvider();
  }
  const race = await first.page.evaluate(() => window.inputRace);
  assert.ok(
    race.some(
      ({ receipt, execution }) =>
        receipt.turnId === raceReceipt.turnId && execution?.reason === "completed",
    ),
  );
  assert.deepEqual(deliveries, [raceText]);
  assert.deepEqual(
    (await transcriptRows(operation)).map((row) => row.id),
    [raceReceipt.turnId],
  );

  await waitForProjection(controlId, 2);
  const before = await directorySnapshot(first.page, hostId);
  assertRun(initial, before, controlId);
  await first.page.reload();
  const deferredId = await createWorkbenchDraft(first.page, projectId);
  const lock = new DatabaseSync(dbPath);
  let created;
  try {
    lock.exec("BEGIN IMMEDIATE");
    assert.deepEqual(persistedDirectory(), before);
    assert.equal(await run(first.page, deferredId, "deferred-first"), "completed");
    assert.equal(
      lock
        .prepare("SELECT count(*) AS count FROM registered_sessions WHERE sessionId = ?")
        .get(deferredId).count,
      0,
    );
    created = await state(deferredId);
    assert.equal(created.turnSeq, 1);
    assert.deepEqual(created.project, { projectId, mainRootId });
    assert.ok(Number.isSafeInteger(created.startedAt));
    assert.equal(created.sessionV2CreatedAt, created.startedAt);
    assert.deepEqual(persistedDirectory(), before);
  } finally {
    if (lock.isTransaction) lock.exec("ROLLBACK");
    lock.close();
  }
  console.log("Write lock blocked registration while the first Run persisted its creation receipt");

  await loadReaderDocument(first.page);
  assert.equal(
    (await first.page.evaluate(() => window.codeshell.sessionV2.initialize())).hostId,
    hostId,
  );
  assert.deepEqual(await directorySnapshot(first.page, hostId), before);
  await app.close();
  assert.deepEqual(persistedDirectory(), before);
  app = undefined;
  const restartReceipts = join(home, "restart-receipts");
  await mkdir(restartReceipts);
  const reopened = await launch(restartReceipts);
  const { page } = reopened;
  await loadReaderDocument(page);
  assert.equal((await page.evaluate(() => window.codeshell.sessionV2.initialize())).hostId, hostId);
  assert.notEqual(first.pid, reopened.pid);
  assert.deepEqual(await directorySnapshot(page, hostId), before);
  assert.deepEqual(await getReceipt(page, operation), raceReceipt);
  const retried = await page.evaluate(
    (input) => window.codeshell.sessionV2.submitInput(input),
    submission,
  );
  assert.deepEqual(retried, { receipt: raceReceipt });
  assert.deepEqual(deliveries, [raceText]);
  assert.deepEqual(await directorySnapshot(page, hostId), before);
  const resumed = await output(page, hostId, controlId, controlCursor);
  assert.equal(resumed.journal.status, "ok");
  assert.equal(resumed.journal.from, controlCursor);
  assert.deepEqual(persistedDirectory(), before);
  console.log(
    "Write lock, restart, receipt replay and cursor read preserved registrations and version",
  );

  const [, secondRun] = await Promise.all([
    reopened.fixture.assertWorker(app),
    run(page, deferredId, "deferred-reopen"),
  ]);
  assert.equal(secondRun, "completed");
  const resumedState = await state(deferredId);
  assert.equal(resumedState.turnSeq, 2);
  assert.equal(resumedState.startedAt, created.startedAt);
  assert.equal(resumedState.sessionV2CreatedAt, created.sessionV2CreatedAt);
  assert.deepEqual(resumedState.project, created.project);

  await waitForProjection(deferredId, 2);
  const repaired = await directorySnapshot(page, hostId);
  assertRun(before, repaired, deferredId, created);
  const recovered = await output(page, hostId, deferredId);
  assert.equal(recovered.journal.status, "ok");
  assert.equal(recovered.journal.complete, true);
  assert.equal(new Set(recovered.turns.map(({ turnId }) => turnId)).size, 2);
  const item = recovered.items.find(({ preview }) => preview);
  assert.ok(item);
  const detail = await page.evaluate(
    (key) => window.codeshell.sessionV2.readItem(key),
    item.detail,
  );
  assert.equal(detail.status, "ok");
  assert.ok(detail.text?.startsWith(item.preview));
  console.log(
    "Restart preserved the Host and control cursor; the resumed Run registered one row and exposed output and detail",
  );

  assert.deepEqual(persistedDirectory(), repaired);
  assert.equal(await run(page, deferredId, "deferred-repeat", false), "completed");
  assert.equal((await state(deferredId)).turnSeq, 3);
  await waitForProjection(deferredId, 3);
  const repeated = await directorySnapshot(page, hostId);
  assertRun(repaired, repeated, deferredId);

  assert.equal(await run(page, legacyId, "legacy-reopen"), "completed");
  assert.equal((await state(legacyId)).sessionV2CreatedAt, undefined);
  await waitForProjection(legacyId, 1);
  assert.deepEqual(await directorySnapshot(page, hostId), repeated);
  await assertDenied(page, "readOutput", { hostId, projectId, sessionId: legacyId });
  console.log(
    "Repeat changed only activity. Legacy Run preserved all registrations and the version",
  );

  const otherScope = { ...operation, sessionId: deferredId };
  assert.equal((await getReceipt(page, otherScope)).status, "missing");
  await assertDenied(page, "getInputReceipt", { ...operation, sessionId: legacyId });
  assert.deepEqual(persistedDirectory(), repeated);

  const externalKey = {
    ...operation,
    operationId: "external-operation",
    inputId: "external-input",
  };
  const external = await page.evaluate(
    async ({ cwd, sessionId, text, inputId }) => {
      const runtime = window.codeshell.externalRuntime;
      const started = await runtime.start({ cwd, sessionId, modelKey: "claude-code/sonnet" });
      const input = {
        sessionId,
        text,
        clientMessageId: inputId,
        submissionTarget: started.submissionTarget,
      };
      // Use the same preload entry as the desktop composer.
      return Promise.allSettled([runtime.send(input), runtime.send(input)]).then((results) =>
        results.map((entry) => (entry.status === "fulfilled" ? entry.value : String(entry.reason))),
      );
    },
    { cwd, sessionId: controlId, text: externalText, inputId: externalKey.inputId },
  );
  // The ordinary composer uses one value for both ids.
  const externalReceipt = await getReceipt(page, {
    ...externalKey,
    operationId: externalKey.inputId,
  });
  assert.equal(externalReceipt.status, "accepted", JSON.stringify(external));
  assert.deepEqual(
    (await transcriptRows(externalKey)).map((row) => row.id),
    [externalReceipt.turnId],
  );
  assert.equal(
    (await cli.invocations()).filter(({ prompt }) => prompt.includes(externalText)).length,
    1,
  );

  await trust(page, "untrusted");
  await assertDenied(page, "getInputReceipt", operation);
  await assertDenied(page, "submitInput", {
    ...submission,
    operationId: "revoked-operation",
    inputId: "revoked-input",
  });
  assert.deepEqual(await transcriptRows({ ...operation, inputId: "revoked-input" }), []);
  await page.waitForFunction((scope) => window.codeshell.sessionV2.output(scope) === undefined, {
    hostId,
    projectId,
    sessionId: deferredId,
  });
  await assertDenied(page, "listSessions", { hostId, projectId });
  await assertDenied(page, "readOutput", { hostId, projectId, sessionId: deferredId });
  await assertDenied(page, "readItem", item.detail);
  console.log("After trust revocation, the workbench rejected directory, output and item reads");

  // Return from the isolated v2 conformance document to a production
  // workbench. start must publish a new external session before either send.
  await trust(page, "trusted");
  await page.reload();
  const newId = await createWorkbenchDraft(page, projectId);
  const target = await page.evaluate(
    async ({ sessionId, cwd }) => {
      const start = await window.codeshell.externalRuntime.start({
        sessionId,
        cwd,
        modelKey: "claude-code/sonnet",
      });
      return start.submissionTarget;
    },
    { sessionId: newId, cwd },
  );
  assert.ok(target);
  assert.equal(
    persistedDirectory().rows.filter(
      (row) => row.sessionId === newId && row.projectId === projectId,
    ).length,
    1,
  );
  const baseline = (await cli.invocations()).length;
  for (const inputId of ["first-external", "next-external"]) {
    const result = await page.evaluate(
      (payload) => window.codeshell.externalRuntime.send(payload),
      {
        sessionId: newId,
        projectId,
        submissionTarget: target,
        text: inputId,
        clientMessageId: inputId,
      },
    );
    assert.ok(result.ok);
    assert.equal((await transcriptRows({ sessionId: newId, inputId })).length, 1);
  }
  assert.equal((await cli.invocations()).length, baseline + 2);
  console.log("PASS: v3 external start registered before two distinct workbench inputs");
  console.log(
    JSON.stringify({
      mainPids: [first.pid, reopened.pid],
      files: Object.fromEntries(
        await Promise.all(
          ["main/index.mjs", "main/desktop-host.mjs", "preload/index.cjs"].map(async (file) => [
            file,
            createHash("sha256")
              .update(await readFile(join(appDir, "out", file)))
              .digest("hex"),
          ]),
        ),
      ),
      native: { receipt: raceReceipt, persistedInputs: 1, providerDeliveries: deliveries.length },
      external: { receipt: externalReceipt, persistedInputs: 1, providerDeliveries: 1 },
    }),
  );
} finally {
  releaseProvider();
  try {
    await app?.close();
  } finally {
    await provider?.close();
    await isolated.cleanup();
  }
}
