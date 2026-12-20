import { startSessionReader } from "./workbench-session-fixture.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, LLMClientBase, registerProvider } from "@cjhyy/code-shell-core";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";

class FailingProvider extends LLMClientBase {
  initClient() {}

  async createMessage() {
    throw Object.assign(new Error("Fixture provider refused the order lookup"), { status: 400 });
  }
}

const id = "exported-native-order";
const clientMessageId = "order-lookup";
const source = await makeIsolatedElectronHome("codeshell-native-receipt-source-");
const exported = await makeIsolatedElectronHome("codeshell-native-receipt-export-");
const appDir = fileURLToPath(new URL("../", import.meta.url));
let app;
try {
  const provider = "fixture-native-order";
  registerProvider(provider, FailingProvider);
  const sourceSessions = join(source.codeShellHome, "sessions");
  const engine = new Engine({
    llm: { provider, model: "fixture", apiKey: "synthetic" },
    cwd: source.home,
    sessionStorageDir: sourceSessions,
    settingsScope: "isolated",
    headless: true,
    enabledBuiltinTools: [],
    maxTurns: 1,
  });
  try {
    engine.getHookRegistry().clear();
    const result = await engine.run("Find the purchase order.", {
      sessionId: id,
      clientMessageId,
      behaviorMode: "isolatedTask",
    });
    assert.equal(result.reason, "model_error");
  } finally {
    await engine.dispose();
  }

  const sourceDir = join(sourceSessions, id);
  const raw = await readFile(join(sourceDir, "transcript.jsonl"));
  const rows = raw
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const input = rows.find(
    (row) => row.type === "message" && row.data.clientMessageId === clientMessageId,
  );
  const receipt = rows.find((row) => row.type === "run_result");
  assert.ok(input?.id);
  assert.equal(receipt?.data.clientMessageId, clientMessageId);
  assert.equal(receipt?.data.result.runId, input.id);
  assert.equal(receipt?.data.result.reason, "model_error");
  assert.equal(
    rows.some((row) => row.type === "turn_boundary"),
    false,
  );

  await seedOfflinePluginBootstrap(exported.codeShellHome);
  const exportSessions = join(exported.codeShellHome, "sessions");
  await mkdir(exportSessions, { recursive: true });
  const exportedDir = join(exportSessions, id);
  await cp(sourceDir, exportedDir, { recursive: true });
  const transcript = join(exportedDir, "transcript.jsonl");
  const before = await stat(transcript, { bigint: true });

  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated: exported,
    origin: "http://127.0.0.1:9",
  });
  app = await launchCodeShellElectron({
    appDir,
    ...exported,
    env: { ...fixture.env, CODESHELL_E2E_MOCK_KEYCHAIN: "1" },
    mainEntry: fixture.mainEntry,
    runtimeTimeoutMs: 90_000,
  });
  const window = await findCodeShellWindow(app);
  await fixture.assertWorker(app, { requireWorker: false });
  const journal = readOutputJournal(exportSessions, id);
  const { hostId } = await startSessionReader(window);
  const actual = {
    journal: journal.status,
    frames: journal.frames.length,
    denied: await window.evaluate(
      async (key) =>
        globalThis.window.readSession("session-v2/sessions/open", key).then(
          () => false,
          (error) => error.message === "-32010",
        ),
      { hostId, sessionId: id },
    ),
  };
  const after = await stat(transcript, { bigint: true });
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(after.ctimeNs, before.ctimeNs);
  assert.deepEqual(await readFile(transcript), raw);
  console.log("Unregistered receipt in Electron", JSON.stringify(actual));
  assert.deepEqual(actual, { journal: "cursor_invalid", frames: 0, denied: true });
} finally {
  try {
    await app?.close();
  } finally {
    await Promise.all([exported.cleanup(), source.cleanup()]);
  }
}
