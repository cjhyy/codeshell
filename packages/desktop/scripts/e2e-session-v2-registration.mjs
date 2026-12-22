/* global window */
import {
  completedWorkbenchTurn, createWorkbenchDraft, readFixtureSnapshot, runWorkbenchTurn,
  startSessionReader, waitForWorkbenchTitle,
} from "./workbench-session-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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
const raceText = "desktop v3 racing receipt sample";
const externalText = "desktop v3 external runtime sample";
const deliveries = [];
const sideQuestions = ["isolated side prompt", "follow-up in private"];
const sideAnswers = ["private answer one", "private answer two"];
const sideInputs = [];
const afterSide = "resume the main conversation";
const afterSideInputs = [];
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
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    mainEntry: fixture.mainEntry,
    mainBootstrap: bootstrap,
    env: {
      ...fixture.env,
      PATH: cli.bin + ":" + fixture.env.PATH,
      CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
      ...(process.platform !== "linux" && { CODESHELL_E2E_MOCK_KEYCHAIN: "1" }),
    },
    runtimeTimeoutMs: 90_000,
  });
  const page = await findCodeShellWindow(app);
  await page.waitForFunction(() => typeof window.codeshell?.sessionV3?.listen === "function");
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
// BEFORE INSERT because the worker replaces the row. A first message changes
// the directory even when the effective activity time stays the same.
function observeDirectory() {
  // Use the directory writer's busy limit for the isolated observers.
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
          FROM registered_sessions r LEFT JOIN directory_activity a USING(sessionId)
          WHERE r.sessionId = NEW.sessionId AND (
            coalesce(a.activity, r.createdAt) <> coalesce(NEW.activity, r.createdAt)
            OR a.firstMessage IS NOT NEW.firstMessage
            OR instr(a.head, 'damaged:') = 1 OR instr(NEW.head, 'damaged:') = 1
          );
      END;
      -- Registration includes the first state projection. Subsequent
      -- replacements precede their own version change in the writer.
      CREATE TRIGGER observe_state AFTER INSERT ON directory_state BEGIN
        INSERT INTO observed_changes VALUES ('state', NEW.sessionId, NULL);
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
  return readFixtureSnapshot(dbPath, (db) => {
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
  });
}

// A completed Run can reach the renderer before its terminal frame is indexed.
// Verify each completed turn and the directory watermark.
async function waitForProjection(sessionId, turnCount) {
  const projected = () => readFixtureSnapshot(dbPath, (db) => {
    db.prepare("ATTACH DATABASE ? AS history").run(
      join(codeShellHome, "session-v2", "history-2.sqlite"),
    );
    const query = db.prepare(`
      SELECT 1 FROM history.projection_state p
      LEFT JOIN directory_activity a USING(sessionId)
      WHERE p.sessionId = ? AND (
        SELECT count(*) FROM history.turns WHERE sessionId = p.sessionId AND status = 'completed'
      ) = ? AND a.incarnation = p.incarnation AND a.watermark = p.nextSequence - 1
          AND a.head = p.hash AND a.activity IS NOT NULL
    `);
    return query.get(sessionId, turnCount);
  });
  const deadline = performance.now() + 10_000;
  while (!(await projected())) {
    assert.ok(
      performance.now() < deadline,
      `Projection did not reach turn ${turnCount} for ${sessionId}`,
    );
    await delay(25);
  }
}

async function run(page, sessionId, clientMessageId, includeProject = true) {
  const turn = await runWorkbenchTurn(page, codeShellHome, "Reply briefly to this fixture", {
    cwd, sessionId, clientMessageId, ...(includeProject && { projectId }),
  });
  return turn.status;
}

function trust(page, level) {
  return page.evaluate(({ cwd, level }) => window.codeshell.setTrust(cwd, level), { cwd, level });
}

async function directorySnapshot(page, hostId) {
  const before = await persistedDirectory();
  const { directoryVersion, sessions } = await page.evaluate(
    (query) => window.readSession("session-v2/sessions/list", query),
    { hostId, projectId },
  );
  const snapshot = await persistedDirectory();
  assert.deepEqual(snapshot, before, "Listing the committed projection must not publish changes");
  assert.equal(directoryVersion, snapshot.directoryVersion);
  assert.deepEqual(
    sessions.map((row) => row.sessionId).sort(),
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
    events.push(["register", sessionId, null]);
    change("state");
  }
  const changes = after.events.slice(before.events.length);
  const activities = changes.filter(([kind]) => kind === "activity").length;
  if (!created) assert.ok(activities, "A new completed Run must change the prior activity");
  for (let i = created ? 3 : 0; i < changes.length; i += 2) {
    change(changes[i][0] === "activity" ? "activity" : "state");
  }
  assert.deepEqual(after, { directoryVersion, rows, events });
  console.log("Verified directory commits", {
    sessionId,
    registrations: created ? 1 : 0,
    activities,
    directoryVersion,
  });
}

function output(page, hostId, sessionId) {
  return page.evaluate((key) => window.readSession("session-v2/sessions/open", key), {
    hostId,
    sessionId,
    initialTurnsPage: { itemsView: "full" },
  });
}

async function assertDenied(page, method, params) {
  assert.equal(
    await page.evaluate(
      ({ method, params }) =>
        window.readSession("session-v2/" + method, params).then(
          () => false,
          (error) => error.message === "-32010",
        ),
      { method, params },
    ),
    true,
    method,
  );
}

const getReceipt = (page, key) =>
  page.evaluate((params) => window.readSession("session-v2/sessions/getInputReceipt", params), key);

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
      const prompt = JSON.stringify(user ?? null);
      const question = sideQuestions.findIndex((text) => prompt.includes(text));
      if (question >= 0) {
        sideInputs.push(JSON.stringify(body.messages));
        return { text: sideAnswers[question] };
      }
      if (prompt.includes(afterSide)) afterSideInputs.push(JSON.stringify(body.messages));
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
  assert.deepEqual(await persistedDirectory(), empty);
  const [, firstRun] = await Promise.all([
    first.fixture.assertWorker(app),
    run(first.page, controlId, "control-first"),
  ]);
  assert.equal(firstRun, "completed");
  await waitForWorkbenchTitle(codeShellHome, controlId, "Controlled v2 result");
  const { hostId } = await startSessionReader(first.page);
  const controlOutput = await output(first.page, hostId, controlId);
  assert.equal(controlOutput.turns.length, 1);
  const controlCursor = {
    hostId,
    sessionId: controlId,
    incarnation: controlOutput.incarnation,
    since: controlOutput.watermark,
  };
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
    // A concurrent caller can only observe the owner's receipt. Until the
    // claim commits, the preload must report uncertain delivery, never resend.
    const send = () =>
      window.readSession("session-v2/sessions/submitInput", input).catch((error) => {
        if (error.delivery !== "unknown") throw error;
        return { delivery: error.delivery };
      });
    window.inputRace = Promise.all([send(), send()]);
  }, submission);
  let raceReceipt;
  try {
    // The provider is held. The original input must already be independently queryable.
    raceReceipt = await waitForAsyncFunction(
      first.page,
      async (key) => {
        const receipt = await window.readSession("session-v2/sessions/getInputReceipt", key);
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
            window
              .readSession("session-v2/sessions/submitInput", {
                ...params,
                input: { task: "conflicting body" },
              })
              .then(
                () => "",
                (error) => error.message,
              ),
          submission,
        )
        .then((message) => message === "-32022"),
      true,
    );
  } finally {
    releaseProvider();
  }
  const race = await first.page.evaluate(() => window.inputRace);
  assert.ok(race.some(({ receipt }) => receipt?.turnId === raceReceipt.turnId));
  await completedWorkbenchTurn(codeShellHome, raceReceipt, controlId, operation.inputId);
  for (const reply of race) {
    if (reply.delivery) assert.equal(reply.delivery, "unknown");
    else assert.deepEqual(reply.receipt, raceReceipt);
  }
  assert.deepEqual(deliveries, [raceText]);
  assert.deepEqual(
    (await transcriptRows(operation)).map((row) => row.id),
    [raceReceipt.turnId],
  );

  await waitForProjection(controlId, 2);
  assert.equal((await output(first.page, hostId, controlId)).turns.length, 2);
  let before = await directorySnapshot(first.page, hostId);
  assertRun(initial, before, controlId);
  await first.page.reload();
  const secondId = await createWorkbenchDraft(first.page, projectId);
  assert.equal(await run(first.page, secondId, "second-first"), "completed");
  await waitForWorkbenchTitle(codeShellHome, secondId, "Controlled v2 result");
  const created = await state(secondId);
  assert.equal(created.turnSeq, 1);
  assert.deepEqual(created.project, { projectId, mainRootId });
  assert.equal(created.sessionV2CreatedAt, created.startedAt);
  await waitForProjection(secondId, 1);
  assert.equal((await startSessionReader(first.page)).hostId, hostId);
  // Capture the settled state after open has verified the finished Run.
  // Listing alone must neither reconcile a late state write nor bump the version.
  assert.equal((await output(first.page, hostId, secondId)).turns.length, 1);
  const registered = await directorySnapshot(first.page, hostId);
  assertRun(before, registered, secondId, created);
  before = registered;
  await app.close();
  assert.deepEqual(await persistedDirectory(), before);
  app = undefined;
  const restartReceipts = join(home, "restart-receipts");
  await mkdir(restartReceipts);
  const reopened = await launch(restartReceipts);
  const { page } = reopened;
  // The preload exists before the replacement workbench has its first
  // authorized listing. Wait for the directory gate, then check the exact
  // project and session. A denied read must still fail this test.
  await page.locator('[data-chat-variant="main"]:visible').first().waitFor();
  await waitForAsyncFunction(
    page,
    async ({ projectId, sessionId }) => {
      const listed = await window.codeshell.sessionV3.listProject(projectId, 64);
      return listed?.sessions.some((row) => row.sessionId === sessionId);
    },
    { projectId, sessionId: secondId },
  );
  assert.equal((await startSessionReader(page)).hostId, hostId);
  await output(page, hostId, controlId);
  await output(page, hostId, secondId);
  assert.notEqual(first.pid, reopened.pid);
  assert.deepEqual(await directorySnapshot(page, hostId), before);
  assert.deepEqual(await getReceipt(page, operation), raceReceipt);
  const retried = await page.evaluate(
    (input) => window.readSession("session-v2/sessions/submitInput", input),
    submission,
  );
  assert.deepEqual(retried, { receipt: raceReceipt });
  for (const reply of race) {
    if (reply.delivery) assert.equal(reply.delivery, "unknown");
    else assert.deepEqual(reply.receipt, raceReceipt);
  }
  assert.deepEqual(deliveries, [raceText]);
  assert.deepEqual(await directorySnapshot(page, hostId), before);
  const resumed = await page.evaluate(
    (key) => window.readSession("session-v2/sessions/changes", key),
    controlCursor,
  );
  assert.equal(resumed.reset, false);
  assert.ok(resumed.items.length);
  assert.deepEqual(await persistedDirectory(), before);
  console.log("Restart, receipt replay and cursor read preserved registrations and version");

  const [, secondRun] = await Promise.all([
    reopened.fixture.assertWorker(app),
    run(page, secondId, "deferred-reopen"),
  ]);
  assert.equal(secondRun, "completed");
  const resumedState = await state(secondId);
  assert.equal(resumedState.turnSeq, 2);
  assert.equal(resumedState.startedAt, created.startedAt);
  assert.equal(resumedState.sessionV2CreatedAt, created.sessionV2CreatedAt);
  assert.deepEqual(resumedState.project, created.project);

  await waitForProjection(secondId, 2);
  const recovered = await output(page, hostId, secondId);
  const continued = await directorySnapshot(page, hostId);
  assertRun(before, continued, secondId);
  assert.equal(new Set(recovered.turns.map(({ turnId }) => turnId)).size, 2);
  const item = recovered.turns
    .flatMap((turn) => turn.items)
    .find((item) => item.type === "agentMessage");
  assert.ok(item?.text.text);
  const detailKey = { hostId, sessionId: secondId, turnId: item.turnId, itemIds: [item.itemId] };
  const detail = await page.evaluate(
    (key) => window.readSession("session-v2/items/read", key),
    detailKey,
  );
  assert.deepEqual(detail.data, [item]);
  console.log("Restart preserved the Host, change watermark and item details");
  assert.deepEqual(await persistedDirectory(), continued);
  assert.equal(await run(page, secondId, "deferred-repeat", false), "completed");
  assert.equal((await state(secondId)).turnSeq, 3);
  await waitForProjection(secondId, 3);
  assert.equal((await output(page, hostId, secondId)).turns.length, 3);
  const repeated = await directorySnapshot(page, hostId);
  assertRun(continued, repeated, secondId);

  await assertDenied(page, "sessions/open", { hostId, sessionId: legacyId });
  assert.equal((await state(legacyId)).sessionV2CreatedAt, undefined);
  assert.deepEqual(await directorySnapshot(page, hostId), repeated);

  const otherScope = { ...operation, sessionId: secondId };
  assert.equal((await getReceipt(page, otherScope)).status, "missing");
  await assertDenied(page, "sessions/getInputReceipt", { ...operation, sessionId: legacyId });
  assert.deepEqual(await persistedDirectory(), repeated);

  // Run against a live Host, Worker and isolated provider. A hidden child
  // must inherit completed parent turns without changing the parent journal.
  const parent = { hostId, projectId, sessionId: secondId };
  const parentPath = join(sessions, secondId, "transcript.jsonl");
  const beforeSide = await readFile(parentPath, "utf8");
  const side = await page.evaluate(
    (address) => window.readSession("session-v2/sessions/openQuickChat", address),
    parent,
  );
  assert.equal(side.kind, "open");
  const child = side.childSessionId;
  for (const [index, text] of sideQuestions.entries()) {
    const inputId = "fixture-private-input-" + index;
    const sideReply = await page.evaluate(
      (command) => window.readSession("session-v2/sessions/submitInput", command),
      {
        hostId, projectId, sessionId: child, inputId, operationId: inputId, channel: "session",
        input: { target: { kind: "quickChat", ref: side.ref }, text },
      },
    );
    await completedWorkbenchTurn(codeShellHome, sideReply.receipt, child, inputId);
    assert.equal(sideInputs.length, index + 1);
    assert.equal((await transcriptRows({ sessionId: child, inputId })).length, 1);
    // The v3 opening page lists the newest turn first. Check the visible answer for each receipt.
    const visible = await output(page, hostId, child);
    assert.equal(visible.turns.length, index + 1);
    assert.equal(visible.turns[0].turnId, sideReply.receipt.turnId);
    const messages = visible.turns.flatMap((turn) => turn.items);
    assert.deepEqual(
      messages.filter((item) => item.type === "agentMessage").map((item) => item.text.text),
      sideAnswers.slice(0, index + 1).reverse(),
    );
    assert.ok(JSON.stringify(messages).includes(text));
    assert.ok(!JSON.stringify(messages).includes("Controlled v2 result"));
  }
  assert.ok(sideInputs[1].includes(sideAnswers[0]), "child forgot its own first reply");
  assert.ok(sideInputs[0].includes("Reply briefly to this fixture"), "child did not inherit the parent input");
  assert.ok(sideInputs[0].includes("Controlled v2 result"), "child did not inherit the parent answer");
  assert.equal(await readFile(parentPath, "utf8"), beforeSide);
  assert.equal((await output(page, hostId, secondId)).turns.length, 3);
  assert.deepEqual(await page.evaluate(
    (view) => window.readSession("session-v2/sessions/closeQuickChat", view),
    { ...parent, ref: side.ref, viewId: side.viewId },
  ), { closed: true });
  await assert.rejects(readFile(join(sessions, child, "transcript.jsonl")), { code: "ENOENT" });
  assert.ok(!(await persistedDirectory()).rows.some((row) => row.sessionId === child));
  const resumedParent = await runWorkbenchTurn(page, codeShellHome, afterSide, {
    cwd, sessionId: secondId, clientMessageId: "after-private", projectId,
  });
  assert.equal(resumedParent.status, "completed");
  assert.equal(afterSideInputs.length, 1);
  for (const text of [...sideQuestions, ...sideAnswers])
    assert.ok(!afterSideInputs[0].includes(text), "private history leaked into the next parent turn");
  console.log("Verified both private replies, inherited context, isolated parent continuation and cleanup");

  const draft = await createWorkbenchDraft(page, projectId);
  const blank = await page.evaluate(
    (address) => window.readSession("session-v2/sessions/openQuickChat", address),
    { hostId, projectId, sessionId: draft },
  );
  assert.equal(blank.kind, "open");
  const childState = join(sessions, blank.childSessionId, "state.json");
  assert.equal(JSON.parse(await readFile(childState, "utf8")).ephemeral, true);
  await page.evaluate((id) => window.codeshell.sessionV3.discardDraft(id), draft);
  await assert.rejects(readFile(childState), { code: "ENOENT" });
  assert.ok(!(await persistedDirectory()).rows.some((row) => [draft, blank.childSessionId].includes(row.sessionId)));
  console.log("Verified explicit draft discard through the workbench preload and Host");

  const externalKey = {
    ...operation,
    operationId: "external-operation",
    inputId: "external-input",
  };
  await page.evaluate((key) => window.readSession("session-v2/sessions/updateSettings", key), {
    hostId,
    sessionId: controlId,
    operationId: "switch-executor",
    model: "claude-code/sonnet",
  });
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
  await completedWorkbenchTurn(codeShellHome, externalReceipt, controlId, externalKey.inputId);
  assert.deepEqual(
    (await transcriptRows(externalKey)).map((row) => row.id),
    [externalReceipt.turnId],
  );
  assert.equal(
    (await cli.invocations()).filter(({ prompt }) => prompt.includes(externalText)).length,
    1,
  );

  const latest = await output(page, hostId, secondId);
  await page.evaluate((key) => window.readSession("session-v2/sessions/subscribe", key), {
    hostId,
    sessionId: secondId,
    incarnation: latest.incarnation,
    since: latest.watermark,
  });
  await trust(page, "untrusted");
  await assertDenied(page, "sessions/getInputReceipt", operation);
  await assertDenied(page, "sessions/submitInput", {
    ...submission,
    operationId: "revoked-operation",
    inputId: "revoked-input",
  });
  assert.deepEqual(await transcriptRows({ ...operation, inputId: "revoked-input" }), []);
  await page.waitForFunction(
    (id) =>
      window.sessionNotices.some(
        (n) =>
          n.method === "session-v2/session/unsubscribed" &&
          n.params.sessionId === id &&
          n.params.reason === "revoked",
      ),
    secondId,
  );
  await assertDenied(page, "sessions/list", { hostId, projectId });
  await assertDenied(page, "sessions/open", { hostId, sessionId: secondId });
  await assertDenied(page, "items/read", detailKey);
  console.log("After trust revocation, the workbench rejected directory, output and item reads");

  // Use the production workbench path. The first input reserves the draft
  // before Host startup, and the follow-up must use its registered binding.
  await trust(page, "trusted");
  await page.reload();
  const newId = await createWorkbenchDraft(page, projectId);
  assert.ok(!(await persistedDirectory()).rows.some((row) => row.sessionId === newId));
  const baseline = (await cli.invocations()).length;
  for (const inputId of ["first-external", "next-external"]) {
    const result = await page.evaluate(
      (payload) => window.codeshell.externalRuntime.send(payload),
      {
        sessionId: newId,
        projectId,
        startup: { modelKey: "claude-code/sonnet", hasGoal: false },
        text: inputId,
        clientMessageId: inputId,
      },
    );
    assert.ok(result.accepted, JSON.stringify(result));
    await completedWorkbenchTurn(codeShellHome, result.receipt, newId, inputId);
    assert.equal((await persistedDirectory()).rows.filter(
      (row) => row.sessionId === newId && row.projectId === projectId,
    ).length, 1);
    assert.equal((await transcriptRows({ sessionId: newId, inputId })).length, 1);
  }
  assert.equal((await cli.invocations()).length, baseline + 2);
  console.log("PASS: v3 external first send and follow-up used one registration and two CLI calls");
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
