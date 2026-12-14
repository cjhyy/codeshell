/* global window */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
const controlId = "control-session";
const deferredId = "deferred-registration";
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
  const { hostId } = await page.evaluate(() => window.codeshell.sessionV2.initialize());
  const identity = await verifyElectronMainIdentity(app, {
    home,
    executable: createRequire(import.meta.url)("electron"),
  });
  return { fixture, page, hostId, pid: identity.pid };
}

async function seededJson(path, value) {
  await writeFile(join(codeShellHome, path), JSON.stringify(value));
}

async function state(sessionId) {
  return JSON.parse(await readFile(join(sessions, sessionId, "state.json"), "utf8"));
}

function registeredRows() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM registered_sessions ORDER BY sessionId").all();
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
  return { directoryVersion, ids: sessions.map((row) => row.sessionId) };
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
  const { hostId } = first;
  await trust(first.page, "trusted");
  const [, firstRun] = await Promise.all([
    first.fixture.assertWorker(app),
    run(first.page, controlId, "control-first"),
  ]);
  assert.equal(firstRun, "completed");
  const controlOutput = await output(first.page, hostId, controlId);
  assert.equal(controlOutput.journal.status, "ok");
  assert.equal(controlOutput.journal.complete, true);
  const controlCursor = controlOutput.journal.through;
  assert.ok(controlCursor);
  const before = await directorySnapshot(first.page, hostId);
  assert.deepEqual(before.ids, [controlId]);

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

  const lock = new DatabaseSync(dbPath);
  let created;
  try {
    lock.exec("BEGIN IMMEDIATE");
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
  } finally {
    if (lock.isTransaction) lock.exec("ROLLBACK");
    lock.close();
  }
  console.log("Write lock blocked registration while the first Run persisted its creation receipt");

  await app.close();
  app = undefined;
  const restartReceipts = join(home, "restart-receipts");
  await mkdir(restartReceipts);
  const reopened = await launch(restartReceipts);
  const { page } = reopened;
  assert.equal(reopened.hostId, hostId);
  assert.notEqual(first.pid, reopened.pid);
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

  const repaired = await directorySnapshot(page, hostId);
  assert.deepEqual(repaired.ids, [controlId, deferredId]);
  assert.equal(repaired.directoryVersion, before.directoryVersion + 1);
  const rows = registeredRows();
  assert.deepEqual(
    rows.map((row) => row.sessionId),
    [controlId, deferredId],
  );
  assert.equal(rows[1].projectId, projectId);
  assert.equal(rows[1].createdAt, created.startedAt);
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

  assert.equal(await run(page, deferredId, "deferred-repeat", false), "completed");
  assert.equal((await state(deferredId)).turnSeq, 3);
  assert.equal(await run(page, legacyId, "legacy-reopen"), "completed");
  assert.equal((await state(legacyId)).sessionV2CreatedAt, undefined);
  assert.deepEqual(await directorySnapshot(page, hostId), repaired);
  assert.deepEqual(registeredRows(), rows);
  await assertDenied(page, "readOutput", { hostId, projectId, sessionId: legacyId });
  console.log("Repeat and legacy Runs left the directory rows and version unchanged");

  const otherScope = { ...operation, sessionId: deferredId };
  assert.equal((await getReceipt(page, otherScope)).status, "missing");
  await assertDenied(page, "getInputReceipt", { ...operation, sessionId: legacyId });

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
