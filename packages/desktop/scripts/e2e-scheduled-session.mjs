import { registerFixtureSessions } from "./workbench-directory-fixture.mjs";
/* A scheduled task and a person share one real Session: queue, worker and composer are the app's own. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@cjhyy/code-shell-core";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  chooseViewOnlyIfPrompted,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const isolated = await makeIsolatedElectronHome("codeshell-scheduled-session-");
const appDir = fileURLToPath(new URL("..", import.meta.url));
const task = "SCHEDULED check the build";
const prompts = ["first question", "second question", "third question", task];
/** Turns the provider holds open until the test lets them go. */
const holds = new Map();
const asked = [];
const hold = (text) => holds.set(text, Promise.withResolvers());
let model, app;
const until = async (ready, what) => {
  for (let i = 0; i < 400; i++) {
    const value = await ready();
    if (value) return value;
    await delay(50);
  }
  assert.fail(what);
};
try {
  model = await startMockProviderServer({
    scriptResponse: async (body) => {
      // The newest of them: context the engine adds may follow it.
      const users = JSON.stringify(body.messages.filter((message) => message.role === "user"));
      const at = prompts.map((text) => users.lastIndexOf(text));
      const name = Math.max(...at) < 0 ? undefined : prompts[at.indexOf(Math.max(...at))];
      if (name) asked.push(name);
      await holds.get(name)?.promise;
      return { scenario: "text", text: name ? `Answer to ${name}.` : "Scheduled fixture" };
    },
  });
  const fixture = await prepareConfinedElectronFixture({ appDir, isolated, origin: model.origin });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedViewOnlyWorkbench(isolated);
  const connection = { id: "local-mock", catalogId: "deepseek" };
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      credentials: [{ ...connection, apiKey: "fixture", baseUrl: model.baseUrl }],
      modelConnections: [
        { ...connection, tag: "text", model: "deepseek-v4-flash", credentialId: connection.id },
      ],
      defaults: { text: connection.id },
    }),
    { mode: 0o600 },
  );
  const manager = new SessionManager(join(isolated.codeShellHome, "sessions"));
  const cwd = join(isolated.codeShellHome, "no-repo");
  await mkdir(cwd, { recursive: true });
  const { state } = manager.create(
    cwd,
    "deepseek-v4-flash",
    "deepseek",
    "scheduled-session-engine",
    null,
    "desktop",
  );
  state.title = "Scheduled Session fixture";
  // A persisted native session needs its exact connection to resume without a model picker.
  state.modelConnectionId = connection.id;
  assert.ok(manager.saveState(state));
  const turn = { user: "An earlier question", assistant: "An earlier answer." };
  await registerFixtureSessions(isolated.codeShellHome, [{ id: state.sessionId, turn }]);
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: fixture.env,
    mainEntry: fixture.mainEntry,
  });
  const page = await findCodeShellWindow(app);
  page.setDefaultTimeout(15_000);
  await chooseViewOnlyIfPrompted(page, 2500);
  await page.getByText(state.title, { exact: true }).first().click();
  await chooseViewOnlyIfPrompted(page, 1500);
  const input = page.locator("textarea:visible").first();
  await page.getByText("An earlier answer.", { exact: true }).first().waitFor();
  const send = async (text) => {
    await input.fill(text);
    await input.press("Enter");
  };
  const answer = (text) => page.getByText(`Answer to ${text}.`, { exact: true });
  const stop = page.getByRole("button", { name: /^(停止|Stop)$/ });
  const job = await page.evaluate((fields) => globalThis.codeshell.createAutomation(fields), {
    name: "Build check",
    schedule: "12h",
    prompt: task,
    resumeSessionId: state.sessionId,
  });
  const runNow = () => page.evaluate((id) => globalThis.codeshell.runAutomationNow(id), job.id);
  const counts = () => asked.filter((name) => name === task).length;

  // A person's turn runs when the task is due: it waits for that turn, then runs once.
  hold("first question");
  await send("first question");
  assert.ok((await fixture.assertWorker(app)).workerCreated);
  await until(() => asked.includes("first question"), "the first turn reached the provider");
  await runNow();
  await delay(1500);
  assert.equal(counts(), 0);
  holds.get("first question").resolve();
  await answer(task).first().waitFor({ timeout: 25_000 });
  assert.deepEqual(asked.slice(-2), ["first question", task]);
  await stop.waitFor({ state: "hidden" });

  // A person's Stop holds the queue, so the waiting task does not start behind it.
  hold("second question");
  await send("second question");
  await until(() => asked.includes("second question"), "the second turn reached the provider");
  await runNow();
  await delay(1500);
  await stop.click();
  await stop.waitFor({ state: "hidden" });
  holds.get("second question").resolve();
  await delay(4000);
  assert.equal(counts(), 1, "the stopped Session started no scheduled turn");

  // The Session still takes a person's message, and the next run goes through.
  await send("third question");
  await answer("third question").first().waitFor({ timeout: 25_000 });
  await stop.waitFor({ state: "hidden" });
  await runNow();
  await until(() => counts() === 2, "the next scheduled run reached the provider");
  await delay(1000);
  const saved = new SessionManager(join(isolated.codeShellHome, "sessions")).resume(
    state.sessionId,
  );
  const said = saved.transcript
    .toMessages()
    .filter((message) => message.role === "user")
    .map((message) => JSON.stringify(message.content));
  assert.equal(said.filter((text) => text.includes(task)).length, 2);
  assert.equal(
    (await page.evaluate((id) => globalThis.codeshell.getAutomation(id), job.id)).enabled,
    true,
  );
  console.log(
    "PASS: a scheduled task waited for a person's turn, stayed out after their Stop, and ran once per trigger.",
  );
} catch (error) {
  console.error("asked:", asked, await app?.windows()[0]?.locator("body").innerText());
  throw error;
} finally {
  for (const gate of holds.values()) gate.resolve();
  try {
    await app?.close();
  } finally {
    await model?.close();
    await isolated.cleanup();
  }
}
