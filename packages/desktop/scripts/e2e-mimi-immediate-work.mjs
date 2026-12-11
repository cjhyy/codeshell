/* Real Electron, native manager worker and a delegated Work Session using a local model. */
/* global window */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
const isolated = await makeIsolatedElectronHome("mimi-immediate-work-");
const message = "MI7_LOCAL_INPUT: delegate the fixture document check";
const objective = "MI7_WORK_OBJECTIVE: check the fixture document and report its title";
const clientMessageId = "mi7-local-manager-input";
const toolResult = Promise.withResolvers();
const appendReceipt = Promise.withResolvers();
const appended = Promise.withResolvers();
const followUp = "MI7_FOLLOWUP: also report the page count";
const nextMessage = "MI7_CHECK_ACTIVE: inspect the work I just assigned";
const inspected = Promise.withResolvers();
const workEntered = Promise.withResolvers();
const releaseManager = Promise.withResolvers();
const releaseWork = Promise.withResolvers();
// What Mimi says once the work has ended, and the turn that asks her for it.
const closureText = "MI7_CLOSURE: the fixture document has two pages.";
const closureTurn = "A trusted delegated Work Session has reached a terminal state";
let workRequests = 0;
let model, app;
let timer;
try {
  model = await startMockProviderServer({
    scriptResponse: async (body) => {
      const messages = body.messages ?? [];
      const latestTool = messages.findLast(
        (row) => row.role === "tool" && row.tool_call_id === "mimi-stable-call",
      );
      const hasManager = body.tools?.some((tool) => tool.function?.name === "DelegateWork");
      if (
        hasManager &&
        messages.some((row) =>
          (typeof row.content === "string"
            ? row.content
            : JSON.stringify(row.content ?? "")
          ).includes(closureTurn),
        )
      )
        return { text: closureText };
      if (
        hasManager &&
        messages.some((row) => row.role === "user" && row.content === nextMessage)
      ) {
        const result = messages.findLast(
          (row) => row.role === "tool" && row.tool_call_id === "mimi-later-inspect",
        );
        if (result) {
          inspected.resolve(JSON.parse(result.content));
          return { text: "The original work is still running." };
        }
        const context = messages
          .map((row) =>
            typeof row.content === "string" ? row.content : JSON.stringify(row.content),
          )
          .reverse()
          .find((content) => content?.includes('"delegatedWorkControls"'));
        const selector = context?.match(
          /"delegatedWorkControls"\s*:\s*\[\s*\{[^}]*?"selector"\s*:\s*"([^"]+)"/,
        )?.[1];
        if (!selector) throw Error("Missing current-turn selector for the original delegated work");
        return {
          toolCall: {
            id: "mimi-later-inspect",
            toolName: "DelegateWork",
            args: {
              workspace_id: "no-workspace",
              work_selector: selector,
              operation: "inspect",
              objective: "Check this task's current state",
            },
          },
        };
      }
      const append = messages.findLast(
        (row) => row.role === "tool" && row.tool_call_id === "mimi-append-call",
      );
      if (hasManager && append) {
        appendReceipt.resolve(append.content);
        return { text: "The document check and its follow-up have been registered." };
      }
      if (hasManager && latestTool) {
        toolResult.resolve(latestTool.content);
        await releaseManager.promise;
        return {
          toolCall: {
            id: "mimi-append-call",
            toolName: "DelegateWork",
            args: {
              workspace_id: "no-workspace",
              work_selector: JSON.parse(latestTool.content).work.selector,
              operation: "append",
              objective: followUp,
            },
          },
        };
      }
      if (
        messages.some((row) => row.role === "user" && row.content === message) &&
        body.tools?.some((tool) => tool.function?.name === "DelegateWork")
      ) {
        return {
          toolCall: {
            id: "mimi-stable-call",
            toolName: "DelegateWork",
            args: { workspace_id: "no-workspace", objective, estimated_minutes: 12 },
          },
        };
      }
      if (!hasManager && messages.some((row) => row.role === "user" && row.content === followUp)) {
        appended.resolve();
        return { text: "Two fixture pages." };
      }
      if (
        messages.some(
          (row) =>
            row.role === "user" &&
            typeof row.content === "string" &&
            row.content.startsWith("[Delegated by Mimi]") &&
            row.content.includes(objective),
        ) &&
        !body.tools?.some((tool) => tool.function?.name === "DelegateWork")
      ) {
        workRequests++;
        workEntered.resolve();
        await releaseWork.promise;
      }
      return { text: "Local fixture finished." };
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
  const fixture = await prepareConfinedElectronFixture({ appDir, isolated, origin: model.origin });
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: {
      ...fixture.env,
      ...(process.platform === "darwin" ? { CODESHELL_E2E_MOCK_KEYCHAIN: "1" } : {}),
    },
    mainEntry: fixture.mainEntry,
  });
  const win = await findCodeShellWindow(app);
  // Every Mimi window, the main one included, is sent each row written to her chat.
  await win.evaluate(() => {
    window.__mimiChatLines = [];
    window.codeshell.pet.onChatEvent((event) => {
      if (event.kind === "chat-lines") window.__mimiChatLines.push(...event.lines);
    });
  });
  const dispatch = () =>
    win.evaluate(
      ({ message, clientMessageId }) =>
        window.codeshell.pet.dispatch({ type: "chat", message, clientMessageId }),
      { message, clientMessageId },
    );
  const manager = dispatch();
  await fixture.assertWorker(app);
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Error("No immediate delegation observed before manager response")),
      30000,
    );
  });
  const raw = await Promise.race([
    toolResult.promise,
    deadline,
    manager.then((response) => {
      throw Error("Manager settled before tool receipt: " + JSON.stringify(response).slice(-1500));
    }),
  ]);
  const receipt = JSON.parse(raw);
  assert.equal(receipt.status, "accepted", raw);
  assert.ok(receipt.work?.selector, raw);
  await Promise.race([workEntered.promise, deadline]);
  const taskFile = join(isolated.userDataDir, "pet", "long-tasks.json");
  const readRows = async () =>
    JSON.parse(await readFile(taskFile, "utf8")).tasks.filter(
      (task) => task.requestClientMessageId === clientMessageId,
    );
  const [task] = await readRows();
  assert.equal(task?.id, receipt.work.taskId);
  assert.equal(task.sessionId, receipt.work.sessionId);
  assert.equal(task.status, "running");
  assert.equal(task.estimatedMinutes, 12);
  releaseManager.resolve();
  const appendRaw = await Promise.race([appendReceipt.promise, deadline]);
  assert.equal(JSON.parse(appendRaw).status, "queued", appendRaw);
  const managerReply = await manager;
  assert.equal(managerReply.delegation?.taskId, task.id);
  // Mimi's shared Session has no owning window; its Run must still finalize.
  assert.equal(managerReply.result?.reason, "completed", JSON.stringify(managerReply).slice(-1500));
  assert.equal((await dispatch()).delegation?.taskId, task.id);
  assert.equal(workRequests, 1);
  assert.equal((await readRows()).length, 1);
  const later = win.evaluate(
    (message) =>
      window.codeshell.pet.dispatch({
        type: "chat",
        message,
        clientMessageId: "mi7-new-manager-input",
      }),
    nextMessage,
  );
  const state = await Promise.race([
    inspected.promise,
    deadline,
    later.then(() => {
      throw Error("Manager returned before inspecting the original task");
    }),
  ]);
  assert.equal(state.status, "unchanged", JSON.stringify(state));
  assert.ok(state.allowedActions.includes("cancel"), JSON.stringify(state));
  const laterReply = await later;
  assert.equal(laterReply.result?.reason, "completed", JSON.stringify(laterReply).slice(-1500));
  releaseWork.resolve();
  await Promise.race([appended.promise, deadline]);
  // The finished work's closure is one row of Mimi's chat: the window is sent
  // it as it is written, and a later read finds it in the same place.
  const closureLine = await waitFor(
    async () =>
      (await win.evaluate(() => window.__mimiChatLines)).find(
        (line) => line.op === "add" && line.entry.id.startsWith(`closure:${task.id}:`),
      ),
    60_000,
    async () =>
      "Mimi's closure never reached the window; rows sent: " +
      JSON.stringify(
        (await win.evaluate(() => window.__mimiChatLines)).map((line) => line.entry?.id ?? line.id),
      ),
  );
  const closure = closureLine.entry;
  assert.equal(closure.who, "mimi");
  assert.equal(closure.kind, "text");
  assert.equal(closure.text, closureText);
  assert.equal(closure.answers, clientMessageId);
  assert.equal(closure.work?.taskId, task.id);
  assert.equal(closure.work?.sessionId, task.sessionId);
  const page = await win.evaluate(() => window.codeshell.pet.readChat());
  const stored = page.entries.find((entry) => entry.id === closure.id);
  assert.equal(stored?.text, closureText, JSON.stringify(page.entries.map((entry) => entry.id)));
  assert.equal(stored.seq, closureLine.seq);
  // It answers the owner's message, which the same chat holds once, before it.
  const asked = page.entries.filter((entry) => entry.id === clientMessageId);
  assert.equal(asked.length, 1, JSON.stringify(page.entries.map((entry) => entry.id)));
  assert.equal(asked[0].who, "you");
  assert.ok(asked[0].seq < stored.seq);
  console.log(
    "PASS: real Work Session began before Mimi's reply; retry recovered the original task, a new manager turn inspected it, its queued follow-up reached the same session, and her closure reached the window as a chat row answering the owner's message.",
  );
} catch (error) {
  console.error(
    "Local task ledger",
    await readFile(join(isolated.userDataDir, "pet", "long-tasks.json"), "utf8").catch(
      () => "(empty)",
    ),
  );
  throw error;
} finally {
  clearTimeout(timer);
  releaseManager.resolve();
  releaseWork.resolve();
  try {
    await app?.close();
  } finally {
    await model?.close();
    await isolated.cleanup();
  }
}

/** Polls `probe` until it returns a value; `failure` explains a timeout. */
async function waitFor(probe, ms, failure) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw Error(await failure());
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
