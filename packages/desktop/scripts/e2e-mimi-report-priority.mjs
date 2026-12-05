/* A fresh workbench opens with two unacknowledged completions and a waiting user. */
/* global window */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPetLongTask, transitionPetLongTask } from "@cjhyy/code-shell-pet";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

assert.equal(process.env.CODE_SHELL_TEST_HOME, join(process.env.HOME, ".code-shell"));
const appDir = fileURLToPath(new URL("..", import.meta.url));
const isolated = await makeIsolatedElectronHome("mimi-report-priority-");
const userText = "MI4_DESKTOP_INPUT: which color is selected?";
const admitted = Promise.withResolvers();
const release = Promise.withResolvers();
const trace = [];
let model, app;

async function within(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
try {
  const directory = join(isolated.userDataDir, "pet");
  await mkdir(directory, { recursive: true });
  const taskFile = join(directory, "long-tasks.json");
  const at = Date.now() - 20_000;
  const tasks = ["amber", "blue"].map((color, index) => {
    const task = createPetLongTask({
      id: "pet-task-" + color,
      originClientMessageId: "original-" + color,
      objective: "MI4_REPORT_" + color,
      workspacePath: null,
      sessionId: "work-" + color,
      at: at + index,
    });
    return transitionPetLongTask(task, {
      kind: "completed",
      summary: "Finished " + color,
      at: at + index + 100,
    });
  });

  model = await startMockProviderServer({
    scriptResponse: async (body) => {
      const recent =
        body.messages?.slice(1 + body.messages.findLastIndex((row) => row.role === "assistant")) ??
        [];
      const user = recent
        .filter((row) => row.role === "user")
        .map((row) =>
          typeof row.content === "string" ? row.content : JSON.stringify(row.content),
        );

      if (
        user.some((message) =>
          message.startsWith(
            "<system-reminder>A trusted delegated Work Session has reached a terminal state",
          ),
        )
      ) {
        trace.push("report");
        if (trace.length === 1) {
          admitted.resolve();
          await release.promise;
        }
        return { text: "The scheduled color check is finished." };
      }
      if (user.some((message) => message === userText)) {
        trace.push("user");
        return { text: "Amber is selected." };
      }
      return { text: "Local fixture ready." };
    },
  });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      credentials: [
        { id: "local", catalogId: "deepseek", apiKey: "fixture", baseUrl: model.baseUrl },
      ],
      modelConnections: [
        {
          id: "local",
          credentialId: "local",
          catalogId: "deepseek",
          model: "deepseek-v4-flash",
          tag: "text",
        },
      ],
      defaults: { text: "local" },
    }),
    { mode: 0o600 },
  );
  const bootstrap = join(isolated.home, "priority-ipc.cjs");
  await writeFile(
    bootstrap,
    `const { ipcMain } = require("electron");
  const handle = ipcMain.handle;
  globalThis.priorityInputArrived = Promise.withResolvers();
  ipcMain.handle = function(channel, handler) {
    if (channel !== "pet:dispatch") return handle.call(this,channel,handler);
    return handle.call(this,channel,(event,command) => {
      if (command?.clientMessageId === "desktop-priority-input") globalThis.priorityInputArrived.resolve();
      return handler(event,command);
    });
  };`,
  );
  async function launch(name) {
    const receiptDirectory = join(isolated.home, name);
    await mkdir(receiptDirectory);
    const fixture = await prepareConfinedElectronFixture({
      appDir,
      isolated,
      origin: model.origin,
      receiptDirectory,
    });
    app = await launchCodeShellElectron({
      appDir,
      ...isolated,
      env: {
        ...fixture.env,
        ...(process.platform === "darwin" ? { CODESHELL_E2E_MOCK_KEYCHAIN: "1" } : {}),
      },
      mainEntry: fixture.mainEntry,
      mainBootstrap: bootstrap,
    });
    return { win: await findCodeShellWindow(app), fixture };
  }
  const original = await launch("original");
  const warm = original.win.evaluate(() =>
    window.codeshell.pet.dispatch({
      type: "chat",
      clientMessageId: "fixture-initial-chat",
      message: "MI4_SETUP: remember amber",
    }),
  );
  await original.fixture.assertWorker(app);
  assert.equal(
    (await within(warm, 20000, "Could not establish the original Mimi session")).ok,
    true,
  );
  await app.close();
  app = undefined;
  await writeFile(
    taskFile,
    JSON.stringify({ version: 1, revision: 4, observedAt: at + 500, tasks }),
    { mode: 0o600 },
  );
  const { win, fixture } = await launch("restored");
  await fixture.assertWorker(app);
  await within(admitted.promise, 20000, "No recovered completion reached the local model");
  await win.evaluate((message) => {
    window.priorityReply = window.codeshell.pet.dispatch({
      type: "chat",
      message,
      clientMessageId: "desktop-priority-input",
    });
  }, userText);
  // Wait for the IPC invocation to reach Main before releasing the model.
  await within(
    app.evaluate(() => globalThis.priorityInputArrived.promise),
    5000,
    "Mimi did not receive the window input",
  );
  release.resolve();
  const response = await within(
    win.evaluate(() => window.priorityReply),
    20000,
    "User input did not settle",
  );
  assert.equal(response.ok, true);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (JSON.parse(await readFile(taskFile, "utf8")).tasks.every((task) => task.closureRecordedAt))
      break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const restored = JSON.parse(await readFile(taskFile, "utf8")).tasks;
  assert.equal(restored.length, 2);
  assert(restored.every((task) => task.closureRecordedAt));
  assert.deepEqual(trace, ["report", "user", "report"]);
  console.log(
    "PASS: Electron accepted a user input between two recovered reports; both closures were acknowledged.",
  );
} catch (error) {
  console.error("Observed model calls", { trace, count: model?.requests.length });
  throw error;
} finally {
  release.resolve();
  try {
    await app?.close();
  } finally {
    await model?.close();
    await isolated.cleanup();
  }
}
