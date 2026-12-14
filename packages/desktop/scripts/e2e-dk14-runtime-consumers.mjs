/* Real Desktop workbench, Settings and Host/CLI contract with an isolated home. */
/* global document, Event, localStorage, window */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCEPTANCE_MOCK_KEYCHAIN_ENV,
  expandSidebar,
  findCodeShellWindow,
  captureRendererErrors,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  navigateSettingsMenu,
  seedOfflinePluginBootstrap,
  waitForAsyncFunction,
} from "./electron-harness.mjs";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const scenario = process.argv.find((arg) => arg.startsWith("--case="))?.slice(7);
const revisit = scenario === "workbench-revisit";
const queueReselection = scenario === "queue-reselection";
const queueOriginal = "DK14 queue original input";
const queueBackground = "DK14 queue B input";
const queuedPdfInput = "DK14 queued PDF input";
const replacementDraft = "DK14 replacement draft";
const nativeRestart = revisit || scenario === "native-connected" || scenario === "native-legacy";
const legacyModel = process.argv.find((arg) => arg.startsWith("--legacy-model="))?.slice(15);
const cachedRuntime = process.argv.includes("--cached-runtime");
const appDir = fileURLToPath(new URL("..", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-dk14-");
const project = join(isolated.home, "runtime-project");
let app;
let win;
let cli;
let native;
let rendererErrors = [];
let stage = "fixture";
let mainStderr = "";

async function seedDescriptor(source, config, approved) {
  const file = join(isolated.codeShellHome, "external-runtimes", source);
  const bytes = JSON.stringify(config);
  await writeFile(file, bytes, { mode: 0o600 });
  if (!approved) return;
  const { dev, ino, mtimeNs, ctimeNs } = await stat(file, { bigint: true });
  await writeFile(
    join(isolated.codeShellHome, "external-runtime-approvals", source),
    JSON.stringify({
      source,
      id: config.id,
      digest: createHash("sha256").update(bytes).digest("hex"),
      identity: `${dev}:${ino}:${mtimeNs}:${ctimeNs}`,
      nonce: randomUUID(),
    }),
    { mode: 0o600 },
  );
}

async function trust(win, path) {
  const decision = win.getByRole("dialog").filter({
    has: win.getByText(path, { exact: true }),
  });
  const allow = decision.getByRole("button", { name: /^(信任并继续|Trust and continue)$/i });
  const ready = await waitForAsyncFunction(
    win,
    async (root) => {
      for (const dialog of document.querySelectorAll('[role="dialog"]')) {
        if (
          dialog.textContent.includes(root) &&
          [...dialog.querySelectorAll("button")].some((button) =>
            /^(信任并继续|Trust and continue)$/i.test(button.textContent.trim()),
          )
        )
          return "confirm";
      }
      return (await window.codeshell.getTrust(root)) === "trusted" ? "trusted" : false;
    },
    path,
  );
  if (ready === "confirm") await allow.click();
  await waitForAsyncFunction(
    win,
    async (root) => (await window.codeshell.getTrust(root)) === "trusted",
    path,
  );
  await decision.waitFor({ state: "hidden" });
  console.log("Workspace trust confirmed", path);
}

async function chooseProject(win) {
  await app.evaluate(({ dialog }, path) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [path] };
    };
  }, project);
  await expandSidebar(win);
  await win
    .locator("aside")
    .getByRole("button", { name: /^(新项目|New project)$/ })
    .first()
    .click();
  await win
    .getByRole("dialog", { name: /^(新项目|New project)$/ })
    .getByRole("button", { name: /^(此计算机|This computer)$/ })
    .click();
  await waitForAsyncFunction(
    win,
    async (path) =>
      (await window.codeshell.projectRegistry.list()).some((row) =>
        row.roots.some((root) => root.path === path),
      ),
    project,
  );
  await trust(win, project);
}

async function launchWorkbench() {
  app = await launchCodeShellElectron({
    appDir,
    home: isolated.home,
    userDataDir: isolated.userDataDir,
    env: { [ACCEPTANCE_MOCK_KEYCHAIN_ENV]: "1", ...cli.environment },
  });
  app.process().stderr?.on("data", (data) => {
    mainStderr = (mainStderr + data).slice(-6000);
  });
  win = await findCodeShellWindow(app);
  if (revisit || queueReselection)
    assert.equal(fileURLToPath(win.url()), join(appDir, "out", "renderer", "index.html"));
  rendererErrors = captureRendererErrors(win);
  await win.setViewportSize({ width: 1360, height: 860 });
}

async function restartWorkbench() {
  const pid = app.process().pid;
  await app.close();
  await launchWorkbench();
  assert.notEqual(app.process().pid, pid, "The whole Desktop process restarted");
}

async function selectedModel(key) {
  await win.locator("button[data-active-model]:visible").first().click();
  await win.locator(`[data-model-key="${key}"]`).click();
}

async function onlyDiskSession(model) {
  await waitForAsyncFunction(
    win,
    async (model) =>
      (await window.codeshell.listDiskSessions({ limit: 10 })).sessions.some(
        (row) => row.model === model,
      ),
    model,
  );
  const sessions = await win.evaluate(() => window.codeshell.listDiskSessions({ limit: 10 }));
  return sessions.sessions.find((row) => row.model === model);
}

async function sendComposer(win, text) {
  const chat = win.locator('[data-chat-variant="main"]');
  const composer = chat.locator("textarea:visible").last();
  const send = chat.getByRole("button", { name: /^(发送|Send)$/ });
  // Project navigation may replace the composer while its initial draft is restored.
  // Trial clicks wait for the live draft without reissuing a submitted message.
  for (const deadline = Date.now() + 10_000; ; ) {
    await composer.fill(text);
    try {
      await send.click({ trial: true, timeout: 750 });
      break;
    } catch (error) {
      if (error.name !== "TimeoutError" || Date.now() >= deadline) throw error;
    }
  }
  await send.click();
}

const localKey = "external-runtime/codex-app-server/orchard/orchard-spark";
const capabilityless = "external-runtime/codex-app-server/paper/";
const keys = [
  ["codex/fixture-model", "Codex · Fixture Model", false],
  ["claude-code/sonnet", "Claude Code · Sonnet", true],
  [localKey, "Orchard Workshop · Spark", true],
  [capabilityless, "Paper Workshop", false],
];

function nativeUserInputs(body) {
  return (body.messages ?? [])
    .filter(({ role }) => role === "user")
    .flatMap(({ content }) =>
      Array.isArray(content) ? content.map(({ text }) => text) : [content],
    );
}

async function assertNativeRestart() {
  const row = await onlyDiskSession(localKey);
  assert.equal(row.provider, "openai");
  const statePath = join(isolated.codeShellHome, "sessions", row.id, "state.json");
  if (legacyModel) {
    await win.evaluate(({ cachedRuntime, sessionId }) => {
      const key = "codeshell.overrides.model";
      if (!cachedRuntime) localStorage.removeItem(key);
      else {
        const overrides = JSON.parse(localStorage.getItem(key) ?? "{}");
        const bucket = Object.keys(overrides).find((key) => key.endsWith(`::${sessionId}`));
        if (!bucket) throw new Error("Expected a cached model for the fixture session");
        overrides[bucket] = cachedRuntime;
        localStorage.setItem(key, JSON.stringify(overrides));
      }
    }, { cachedRuntime: cachedRuntime ? localKey : null, sessionId: row.id });
  }
  await app.close();
  // Model selection was only written by some native run paths. Exercise both
  // persisted forms with the same real transcript and the same external-shaped name.
  const state = JSON.parse(await readFile(statePath, "utf8"));
  if (scenario === "native-connected") state.modelConnectionId = "dk14-native";
  else delete state.modelConnectionId;
  if (legacyModel) {
    if (legacyModel === "missing") delete state.model;
    else if (legacyModel === "empty") state.model = "";
    else throw new Error(`Unknown legacy fixture model: ${legacyModel}`);
    const settingsPath = join(isolated.codeShellHome, "settings.json");
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    settings.sessionDefaults = { model: localKey };
    await writeFile(settingsPath, JSON.stringify(settings));
  }
  await writeFile(statePath, JSON.stringify(state));
  await launchWorkbench();
  await win.locator("p").filter({ hasText: /^DK14 native workbench response$/ }).waitFor();

  await cli.scriptCodex([{ text: "DK14 external received native input" }]);
  const followUp = "DK14 native restart follow-up";
  const nativeReply = win.locator("p").filter({ hasText: /^DK14 native second response$/ });
  const misrouted = win.getByText("DK14 external received native input", { exact: true });
  const reselect = win.getByText(/Select a model again|请重新选择模型/);
  if (legacyModel) {
    const savedTarget = scenario === "native-connected" ? "dk14-native" : localKey;
    await reselect.first().or(win.locator(`button[data-active-model="${savedTarget}"]`)).first().waitFor();
  }
  await sendComposer(win, followUp);
  await nativeReply.or(misrouted).or(reselect.first()).first().waitFor({ timeout: 30_000 });
  const rejectedTurns = (await cli.codexEvents()).filter((event) => event.event === "scripted-turn");
  console.log("Cold send before any reselection", JSON.stringify({
    legacyModel,
    cache: cachedRuntime,
    cli: rejectedTurns,
    http: native.requests.filter(({ body }) => nativeUserInputs(body).includes(followUp)).length,
  }));
  assert.deepEqual(await cli.codexEvents(), [], "Native history or input reached an external CLI");
  if (scenario === "native-legacy") {
    assert.equal(await reselect.first().count(), 1, "The unbound native session asks to reselect");
    assert.equal(
      native.requests.filter(({ body }) => nativeUserInputs(body).includes(followUp)).length,
      0,
      "No native default was silently selected",
    );
    const draft = win.locator('[data-chat-variant="main"] textarea:visible').last();
    assert.equal(await draft.inputValue(), followUp, "The blocked draft stays in the composer");
    await selectedModel("dk14-native");
    await win
      .locator('[data-chat-variant="main"]')
      .getByRole("button", { name: /^(发送|Send)$/ })
      .click();
  }
  await nativeReply.waitFor();
  const requests = native.requests.filter(({ body }) => nativeUserInputs(body).includes(followUp));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, localKey);
  assert(nativeUserInputs(requests[0].body).includes("DK14 native workbench input"));
  assert.equal((await onlyDiskSession(localKey)).provider, "openai");
  assert.equal((await cli.codexEvents()).filter((row) => row.event === "scripted-turn").length, 0);
  console.log(`PASS ${scenario}: native history and follow-up stayed on the loopback connection`);
}

async function assertWorkbenchRevisit() {
  const named = process.argv.includes("--named");
  const hold = !process.argv.includes("--control");
  const row = await onlyDiskSession(localKey);
  const statePath = join(isolated.codeShellHome, "sessions", row.id, "state.json");
  await win.evaluate(() => localStorage.removeItem("codeshell.overrides.model"));
  await app.close();
  const state = JSON.parse(await readFile(statePath, "utf8"));
  delete state.modelConnectionId;
  await writeFile(statePath, JSON.stringify({ ...state, provider: "codex", model: localKey }));
  const settingsPath = join(isolated.codeShellHome, "settings.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  settings.sessionDefaults = { model: localKey };
  await writeFile(settingsPath, JSON.stringify(settings));
  await launchWorkbench();

  // Keep the original Host reply and invoke the original receiver on explicit
  // release. The test can do a real click while that reply is still in transit.
  const driver = join(isolated.home, "defer-model.cjs");
  await writeFile(driver, `
    const original = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (request, ...rest) {
      const trace = document.documentElement?.dataset;
      if (trace?.dk14Armed === "1" && request?.method === "sessions/listDisk" &&
          request.params?.sessionId === ${JSON.stringify(row.id)} && request.params.limit === 1) {
        trace.dk14Armed = "0";
        const receiver = this.onmessage;
        if (!receiver) throw new Error("Missing fixture receiver");
        this.onmessage = (event) => {
          if (event.data?.id !== request.id) return receiver.call(this, event);
          this.onmessage = receiver;
          const row = event.data.result?.sessions?.[0];
          trace.dk14ModelReply = JSON.stringify({
            id: row?.id, provider: row?.provider, model: row?.model,
            modelConnectionId: row?.modelConnectionId,
          });
          const release = () => {
            trace.dk14Released = "1";
            receiver.call(this, event);
          };
          if (${hold}) document.addEventListener("dk14-release-model", release, { once: true });
          else release();
        };
      }
      return original.call(this, request, ...rest);
    };
    window.addEventListener("DOMContentLoaded", () => {
      document.documentElement.dataset.dk14ModelDriver = "1";
    });
  `);
  await app.evaluate(({ session }, filePath) =>
    session.defaultSession.registerPreloadScript({ type: "frame", filePath }), driver);
  await win.reload();
  await win.locator("html[data-dk14-model-driver]").waitFor({ state: "attached" });
  const chat = win.locator('[data-chat-variant="main"]');
  const originalReply = chat.locator("p").filter({ hasText: /^DK14 native workbench response$/ });
  await originalReply.waitFor();
  await chat.locator(`button[data-active-model="${localKey}"]`).waitFor();

  await expandSidebar(win);
  const sidebar = win.locator("aside");
  await sidebar.getByRole("button", { name: /runtime-project.*(新对话|new)/i }).first().click();
  await originalReply.waitFor({ state: "hidden" });
  await selectedModel("dk14-native");
  await sendComposer(win, "DK14 revisit B input");
  await win.getByText("DK14 revisit B reply", { exact: true }).waitFor();

  const model = named ? localKey : "";
  await writeFile(statePath + ".fixture", JSON.stringify({ ...state, provider: "openai", model }));
  await rename(statePath + ".fixture", statePath);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(isolated.codeShellHome, ".codeshell-state",
    createHash("sha256").update("sessions").digest("hex"), "current", "state.sqlite"));
  try {
    const metadata = JSON.parse(db.prepare("SELECT metadata_json FROM sessions WHERE id = ?")
      .get(row.id).metadata_json);
    Object.assign(metadata, { provider: "openai", model });
    delete metadata.modelConnectionId;
    db.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
      .run(JSON.stringify(metadata), row.id);
  } finally {
    db.close();
  }
  const identity = { id: row.id, provider: "openai", model };
  const observed = await win.evaluate(async (id) => {
    const { sessions } = await window.codeshell.listDiskSessions({ sessionId: id, limit: 10 });
    const { provider, model, modelConnectionId } = sessions.find((row) => row.id === id) ?? {};
    return { id, provider, model, ...(modelConnectionId ? { modelConnectionId } : {}) };
  }, row.id);
  assert.deepEqual(observed, identity);
  await cli.scriptCodex([{ text: "DK14 wrong target replied" }]);
  const before = (await cli.codexEvents()).length;
  await win.evaluate(() => { document.documentElement.dataset.dk14Armed = "1"; });
  await sidebar.getByRole("button", { name: /DK14 native workbench (input|response)/ }).last().click();
  const trace = win.locator("html[data-dk14-model-reply]");
  await trace.waitFor({ state: "attached" });
  assert.deepEqual(JSON.parse(await trace.getAttribute("data-dk14-model-reply")), identity);
  assert.equal(await trace.getAttribute("data-dk14-released"), hold ? null : "1");
  await originalReply.waitFor();

  const reselect = chat.getByText(/Select a model again|请重新选择模型/);
  const reading = chat.getByText(/Reading this session’s model|正在读取此会话的模型/);
  const wrongReply = chat.getByText("DK14 wrong target replied", { exact: true });
  const input = "DK14 private revisit input";
  if (!hold) await reselect.waitFor();
  const field = chat.locator("textarea:visible").last();
  await field.fill(input);
  const submit = chat.getByRole("button", { name: /^(发送|Send)$/ });
  await submit.click();
  if (hold) await reading.or(wrongReply).waitFor();

  const counts = async () => {
    const events = (await cli.codexEvents()).slice(before);
    const turns = events.filter(({ event }) => event === "scripted-turn");
    return {
      cliProcesses: events.filter(({ event }) => event === "spawn").length,
      starts: events.filter(({ event }) => event === "thread/start").length,
      resumes: events.filter(({ event }) => event === "thread/resume").length,
      turns: turns.length,
      history: turns.filter(({ prompt }) =>
        prompt.includes("DK14 native workbench input") &&
        prompt.includes("DK14 native workbench response")).length,
      input: turns.filter(({ prompt }) => prompt.includes(input)).length,
      http: native.requests.filter(({ body }) => nativeUserInputs(body).includes(input)).length,
    };
  };
  const blocked = await counts();
  console.log("Revisit before release", JSON.stringify({ named, hold, identity, ...blocked }));
  assert.deepEqual(blocked, {
    cliProcesses: 0, starts: 0, resumes: 0, turns: 0, history: 0, input: 0, http: 0,
  });
  assert.equal(await field.inputValue(), input);
  if (hold) {
    assert.equal(await trace.getAttribute("data-dk14-released"), null);
    await win.evaluate(() => document.dispatchEvent(new Event("dk14-release-model")));
    await reselect.waitFor();
    assert.deepEqual(await counts(), blocked);
    assert.equal(await field.inputValue(), input);
  }
  await selectedModel("dk14-native");
  await submit.click();
  await chat.getByText("DK14 revisit A reply", { exact: true }).waitFor();
  const requests = native.requests.filter(({ body }) => nativeUserInputs(body).includes(input));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, localKey);
  assert(nativeUserInputs(requests[0].body).includes("DK14 native workbench input"));
  const delivered = await counts();
  assert.deepEqual(delivered, { ...blocked, http: 1 });
  const draft = await field.inputValue();
  assert.equal(draft, "");
  console.log("Revisit after explicit selection", JSON.stringify({
    ...delivered,
    connection: "dk14-native",
    httpModel: requests[0].body.model,
    draft,
  }));
}

async function assertOrchardRestart() {
  await cli.scriptCodex([
    { text: "DK14 Orchard first reply" },
    { text: "DK14 Orchard cold reply" },
  ]);
  await selectedModel(localKey);
  await sendComposer(win, "DK14 Orchard first input");
  await win.locator("p").filter({ hasText: /^DK14 Orchard first reply$/ }).waitFor();
  const row = await onlyDiskSession(localKey);
  const before = await cli.codexEvents();
  await restartWorkbench();
  await win.locator("p").filter({ hasText: /^DK14 Orchard first reply$/ }).waitFor();
  const pill = win.locator(`button[data-active-model="${localKey}"]`);
  await pill.filter({ hasText: "Orchard Workshop · Spark" }).waitFor();
  const chat = win.locator('[data-chat-variant="main"]');
  assert.equal(await chat.getByRole("button", { name: /Goal/ }).count(), 0);
  assert.deepEqual(await cli.codexEvents(), before, "Cold presentation did not start a CLI");
  const permission = chat.getByRole("button", { name: /当前对话权限|Conversation permission/ });
  await permission.click();
  const permissions = win.getByRole("listbox").getByRole("option");
  assert.equal(await permissions.count(), 2, "Orchard permits plan and default only");
  await win.keyboard.press("Escape");
  await sendComposer(win, "DK14 Orchard cold input");
  await win.locator("p").filter({ hasText: /^DK14 Orchard cold reply$/ }).waitFor();
  assert.equal((await onlyDiskSession(localKey)).id, row.id);
  const events = await cli.codexEvents();
  assert.equal(events.filter((event) => event.event === "thread/resume").length, 1);
  assert.equal(
    events.filter((event) => event.prompt?.includes("DK14 Orchard cold input")).length,
    1,
  );
  console.log("PASS Orchard full restart resumed the same business session");
}

async function assertQueueReselection() {
  stage = "queue setup";
  const sameModel = process.argv.includes("--same");
  const immediate = process.argv.includes("--immediate");
  const chosen = sameModel ? localKey : "dk14-native";
  await cli.scriptCodex([
    { text: "DK14 queue original reply" },
    { text: "DK14 queued PDF reply" },
    { text: "DK14 replacement reply" },
  ]);
  await selectedModel(localKey);
  await sendComposer(win, queueOriginal);
  const reply = (text) => win.locator('[data-chat-variant="main"]').getByText(text, { exact: true });
  await reply("DK14 queue original reply").waitFor();
  const row = await onlyDiskSession(localKey);
  await restartWorkbench();
  const driver = join(isolated.home, "queue-start.cjs");
  await writeFile(driver, `
    const { ipcRenderer } = require("electron");
    const append = (name, value) => {
      const data = document.documentElement?.dataset;
      if (data) data[name] = JSON.stringify([...JSON.parse(data[name] ?? "[]"), value]);
    };
    const send = ipcRenderer.send;
    ipcRenderer.send = function (name, payload, ...rest) {
      if (name === "desktop:log" && payload?.msg === "send")
        append("dk14Attempts", payload.data);
      return send.call(this, name, payload, ...rest);
    };
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (request, ...rest) {
      const data = document.documentElement?.dataset;
      if (["session-v2/sessions/submitInput", "agent/run", "external/send"].includes(request?.method)) {
        const args = request.params.input ?? request.params;
        append("dk14Submissions", { id: request.params.sessionId, text: args.task ?? args.text,
          client: args.clientMessageId, attachments: args.attachments ?? [] });
      }
      if (data?.dk14Arm === "1" && request?.method === "external/start" &&
          request.params?.sessionId === ${JSON.stringify(row.id)}) {
        data.dk14Arm = "0";
        const receiver = this.onmessage;
        this.onmessage = (event) => {
          if (event.data?.id !== request.id) return receiver.call(this, event);
          this.onmessage = receiver;
          data.dk14StartReply = event.data?.result?.kind ?? "failed";
          document.addEventListener("dk14-release-start", () => receiver.call(this, event), { once: true });
        };
      }
      return post.call(this, request, ...rest);
    };
    window.addEventListener("DOMContentLoaded", () => {
      document.documentElement.dataset.dk14QueueDriver = "1";
    });
  `);
  await app.evaluate(({ session }, filePath) =>
    session.defaultSession.registerPreloadScript({ type: "frame", filePath }), driver);
  await win.reload();
  await win.locator("html[data-dk14-queue-driver]").waitFor({ state: "attached" });
  await reply("DK14 queue original reply").waitFor();
  await expandSidebar(win);
  const sidebar = win.locator("aside");
  await sidebar.getByRole("button", { name: /runtime-project.*(新对话|new)/i }).first().click();
  await selectedModel("dk14-native");
  await sendComposer(win, queueBackground);
  await reply("DK14 queue B reply").waitFor();
  const selectSession = (label) => sidebar.getByRole("button", { name: label }).last().click();
  const selectA = () => selectSession(/DK14 queue original (input|reply)/);
  const selectB = () => selectSession(/DK14 (queue B (input|reply)|native workbench response)/);
  await selectA();
  await reply("DK14 queue original reply").waitFor();
  const chat = win.locator('[data-chat-variant="main"]');
  const field = chat.locator("textarea:visible").last();
  const pill = (key) => chat.locator(`button[data-active-model="${key}"]`);
  await pill(localKey).waitFor();
  const pdf = join(project, "owner-A.pdf");
  const bytes = Buffer.from("%PDF-1.4\n% DK14 synthetic turn attachment\n%%EOF\n");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await writeFile(pdf, bytes);
  await chat.locator('input[type=file]').first().setInputFiles(pdf);
  await chat.locator(`[title="${pdf}"]`).waitFor();
  const httpStart = native.requests.length;
  const cliStart = (await cli.codexEvents()).length;
  const attempts = () => win.evaluate(() => JSON.parse(document.documentElement.dataset.dk14Attempts ?? "[]"));
  const bridge = async () => (await win.evaluate(() =>
    JSON.parse(document.documentElement.dataset.dk14Submissions ?? "[]")))
    .filter(({ text }) => text?.includes(queuedPdfInput) || text?.includes(replacementDraft));
  const physical = async () => ({
    cli: (await cli.codexEvents()).slice(cliStart).filter(({ event }) => event === "scripted-turn"),
    http: native.requests.slice(httpStart).filter(({ body }) =>
      nativeUserInputs(body).some((text) => text?.includes(queuedPdfInput) || text?.includes(replacementDraft))),
  });

  stage = "queue pending start and revisit";
  await win.evaluate(() => { document.documentElement.dataset.dk14Arm = "1"; });
  await field.fill(queuedPdfInput);
  await field.press("Enter");
  await win.locator('html[data-dk14-start-reply="codex"]').waitFor({ state: "attached" });
  const originalId = (await attempts()).at(-1)?.clientMessageId;
  assert.ok(originalId);
  await selectB();
  await reply("DK14 queue B reply").waitFor();
  assert.equal(await field.inputValue(), "");
  await selectA();
  await pill(localKey).waitFor();
  await field.fill(replacementDraft);
  await win.evaluate(() => document.dispatchEvent(new Event("dk14-release-start")));
  const waiting = chat.locator("[data-queued-input-card]").filter({ hasText: queuedPdfInput });
  await waiting.waitFor();
  assert.match(await waiting.innerText(), /owner-A.pdf/);
  assert.equal(await field.inputValue(), replacementDraft);
  const blocked = await physical();
  assert.deepEqual(blocked, { cli: [], http: [] });
  assert.deepEqual(await bridge(), []);
  console.log("Queue blocked", JSON.stringify({ originalId, sessionId: row.id, cli: 0, http: 0,
    draft: await field.inputValue(), sha256 }));

  stage = "queue explicit reselection";
  const retained = reply("DK14 queued PDF reply");
  await selectedModel(chosen);
  if (immediate) {
    await field.press("Enter");
    await field.press("Enter");
  }
  await retained.waitFor({ timeout: 12_000 });
  if (!immediate) {
    assert.equal(await field.inputValue(), replacementDraft);
    const first = await physical();
    assert.equal(first.cli.length, sameModel ? 1 : 0);
    assert.equal(first.http.length, sameModel ? 0 : 1);
    assert.equal((await bridge()).length, 1);
    await field.press("Enter");
  }
  await reply("DK14 replacement reply").waitFor();
  await chat.locator("[data-queued-input-card]").first().waitFor({ state: "hidden" });
  const sent = await bridge();
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, new RegExp(queuedPdfInput));
  assert.equal(sent[1].text, replacementDraft);
  assert.equal(sent[0].id, row.id);
  assert.equal(sent[1].id, row.id);
  assert.equal(sent[0].client, originalId);
  assert.ok(sent[1].client && sent[1].client !== originalId);
  assert.deepEqual(sent[1].attachments, []);
  assert.equal(sent[0].attachments.length, 1);
  const attachment = sent[0].attachments[0];
  assert.equal(attachment.sessionId, row.id);
  assert.equal(attachment.absPath, pdf);
  assert.equal(attachment.origin, "picker");
  assert.equal(attachment.relPath, "owner-A.pdf");
  // Picker PDFs travel as workspace references. Check the actual bytes at
  // the path carried by the submission rather than ascribing a blob hash to it.
  const deliveredBytes = await readFile(attachment.absPath);
  assert.deepEqual(deliveredBytes, bytes);
  assert.equal(createHash("sha256").update(deliveredBytes).digest("hex"), sha256);
  const delivered = await physical();
  assert.equal(delivered.cli.length, sameModel ? 2 : 0);
  assert.equal(delivered.http.length, sameModel ? 0 : 2);
  const text = sameModel
    ? delivered.cli.map(({ prompt }) => prompt)
    : delivered.http.map(({ body }) => nativeUserInputs(body).filter((value) => value?.includes(queuedPdfInput) || value?.includes(replacementDraft)).at(-1));
  assert.ok(text[0].includes(queuedPdfInput) && text[0].includes("owner-A.pdf"));
  assert.ok(text[1].includes(replacementDraft) && !text[1].includes("owner-A.pdf"));
  assert.equal(await field.inputValue(), "");
  console.log("Queue FIFO", JSON.stringify({ sameModel, immediate, chosen, sent, sha256, bytes: bytes.length,
    cli: delivered.cli.length, http: delivered.http.length, text }));
}

async function assertFirstInput(key, useDefault = false) {
  const prompt = "DK14 virgin draft input";
  await cli.scriptCodex([{ text: "DK14 virgin scripted reply" }]);
  if (useDefault) {
    await win.locator(`button[data-active-model="${key}"]`).waitFor();
  } else {
    await selectedModel(key);
  }
  await sendComposer(win, prompt);
  const reply = () => win.locator("p").filter({ hasText: /^DK14 virgin scripted reply$/ });
  const unsupported = () => win.getByText(/does not support instructions/).first();
  await reply().or(unsupported()).first().waitFor();
  assert.equal(await reply().count(), 1, "A blank workbench must launch without handoff instructions");
  const before = await cli.codexEvents();
  const turns = before.filter((row) => row.event === "scripted-turn");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].prompt.split(prompt).length - 1, 1, "Current input must be delivered once");
  if (key === capabilityless) {
    await onlyDiskSession(key);
    await restartWorkbench();
    await reply().waitFor();
    await win.locator(`button[data-active-model="${key}"]`).waitFor();
    await sendComposer(win, "DK14 Paper restart with actual history");
    await unsupported().waitFor();
    assert.deepEqual(await cli.codexEvents(), before, "Genuine handoff requires instructions before launch");
  }
  console.log(`PASS ${scenario}: first input delivered once and required context preserved`);
}

async function openMimi() {
  await expandSidebar(win);
  const open = win.locator("#codeshell-sidebar-navigation").getByRole("button", { name: /^Mimi/ });
  const composer = win.locator("[data-pet-composer]");
  if (!(await composer.isVisible())) await open.click();
  await composer.waitFor();
  return composer;
}

function isNativeTitleRequest(body) {
  return body.messages?.some(({ role, content }) =>
    role === "system" && typeof content === "string" &&
    content.startsWith("You generate a very short title"),
  );
}

async function assertMalformedMimi(composer) {
  const prompt = "DK14 malformed Mimi must stay private";
  await cli.script([{ text: "DK14 inherited Claude unexpectedly answered", expectedInput: prompt }]);
  const attempt = async (phase, field) => {
    const reply = win.getByText("DK14 inherited Claude unexpectedly answered", { exact: true });
    const reselect = win.getByRole("status").filter({ hasText: /请重新选择模型|Choose another model/ });
    await reselect.or(win.locator('button[data-active-model="claude-code/sonnet"]')).first().waitFor();
    await field.fill(prompt);
    await field.press("Enter");
    await reselect.or(reply).first().waitFor();
    const turns = await cli.invocations();
    console.log("Mimi malformed send", JSON.stringify({ phase, claude: turns, codex: await cli.codexEvents(), http: native.requests.length }));
    assert.equal(turns.length, 0, "Malformed configuration must not dispatch to inherited Claude");
    assert.deepEqual(await cli.codexEvents(), []);
    assert.equal(native.requests.length, 0);
    assert.equal(await field.inputValue(), prompt);
  };

  await attempt("loaded", composer);
  const staleSubmissions = await win.evaluate(async () => {
    return Promise.all(["claude-code/sonnet", "dk14-native"].map((model) =>
      window.codeshell.pet.dispatch({
        type: "chat",
        message: `DK14 stale renderer target ${model}`,
        clientMessageId: `dk14-stale-${model}`,
        model,
      }),
    ));
  });
  for (const result of staleSubmissions) {
    assert.equal(result.ok, false);
    assert.match(result.message, /请重新选择模型/);
  }
  assert.deepEqual(await cli.invocations(), []);
  assert.deepEqual(await cli.codexEvents(), []);
  assert.equal(native.requests.length, 0);
  console.log("Mimi stale renderer dispatches rejected with zero provider calls");

  await win.evaluate(() => window.codeshell.updateSettings("user", { pet: { memoryAutoExtract: false } }));
  const settingsPath = join(isolated.codeShellHome, "settings.json");
  const savedPet = async () => JSON.parse(await readFile(settingsPath, "utf8")).pet;
  assert.equal((await savedPet()).chatModelKey, localKey + " ");
  assert.equal((await savedPet()).memoryAutoExtract, false);
  await restartWorkbench();
  composer = await openMimi();
  await attempt("reopened after unrelated save", composer);

  await selectedModel("dk14-native");
  await win.locator('button[data-active-model="dk14-native"]').waitFor();
  assert.equal((await savedPet()).chatModelKey, "dk14-native");
  await composer.press("Enter");
  await win.getByText("DK14 native workbench response", { exact: true }).waitFor();
  // The first native manager turn also generates a Session title. Wait for
  // that actual request before clearing the model so it cannot race the count.
  const deadline = Date.now() + 30_000;
  while (!native.requests.some(({ body }) => isNativeTitleRequest(body))) {
    assert(Date.now() < deadline, "The native title request did not arrive");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const titleRequests = native.requests.filter(({ body }) => isNativeTitleRequest(body));
  const managerRequests = native.requests.filter(({ body }) => !isNativeTitleRequest(body));
  assert.equal(titleRequests.length, 1);
  assert.equal(managerRequests.length, 1);
  assert.equal(nativeUserInputs(managerRequests[0].body).filter((input) => input.includes(prompt)).length, 1);
  assert(native.requests.every(({ body }) => body.model === "deepseek-v4-flash"));
  assert.deepEqual(await cli.invocations(), []);

  await win.evaluate(async () => {
    await window.codeshell.updateSettings("user", { pet: { chatModelKey: null } });
    window.dispatchEvent(new Event("codeshell:settings-changed"));
  });
  await win.locator('button[data-active-model="claude-code/sonnet"]').waitFor();
  assert.equal((await savedPet()).chatModelKey, undefined);
  assert.equal((await savedPet()).memoryAutoExtract, false);
  const inherited = "DK14 Mimi inherits after clear";
  await cli.script([{ text: "DK14 Mimi cleared response", expectedInput: inherited }]);
  await composer.fill(inherited);
  await composer.press("Enter");
  await win.getByText("DK14 Mimi cleared response", { exact: true }).waitFor();
  const turns = await cli.invocations();
  assert.deepEqual(turns.map((turn) => turn.expectedInputOccurrences), [1]);
  assert.equal(native.requests.length, 2, "Clearing must send no additional HTTP requests");
  assert.equal((await cli.codexEvents()).filter(({ event }) => event === "scripted-turn").length, 0);
  console.log("PASS Mimi malformed, reopened, native reselection and clear", JSON.stringify({
    nativeManagerAfterReselection: managerRequests.length,
    nativeTitleAfterReselection: titleRequests.length,
    inheritedClaudeAfterClear: turns.length,
  }));
}

async function assertMimiModel() {
  const composer = await openMimi();
  if (scenario === "mimi-malformed") return assertMalformedMimi(composer);
  if (scenario === "mimi-existing") {
    await win.getByRole("status").filter({ hasText: /请重新选择模型|Choose another model/ }).waitFor();
    await composer.fill("DK14 unsupported Mimi input");
    await composer.press("Enter");
    assert.equal(await composer.inputValue(), "DK14 unsupported Mimi input");
    assert.deepEqual(await cli.codexEvents(), []);
  }
  await win.locator("button[data-active-model]:visible").first().click();
  await win.locator('[data-model-key="codex/fixture-model"]').waitFor();
  assert.equal(await win.locator(`[data-model-key="${localKey}"]`).count(), 0);
  await win.locator('[data-model-key="claude-code/sonnet"]').click();
  await waitForAsyncFunction(win, async () => (await window.codeshell.getSettings("user")).pet?.chatModelKey === "claude-code/sonnet");
  await win.evaluate(async (key) => {
    for (const pet of [{ chatModelKey: key }, { focus: { organize: { modelKey: key } } }]) {
      let error;
      try { await window.codeshell.updateSettings("user", { pet }); }
      catch (cause) { error = String(cause); }
      if (!error?.includes("Choose a model supported")) throw new Error("Unsupported model was saved");
    }
  }, localKey);
  await cli.script([{ text: "DK14 supported Mimi response", expectedInput: "DK14 supported Mimi input" }]);
  await composer.fill("DK14 supported Mimi input");
  await composer.press("Enter");
  await win.getByText("DK14 supported Mimi response", { exact: true }).waitFor();
  const turns = await cli.invocations();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].expectedInputOccurrences, 1);
  assert.equal((await cli.codexEvents()).filter((row) => row.event === "scripted-turn").length, 0);
  console.log(`PASS ${scenario}: Orchard filtered, save rejected, Claude replied in Mimi`);
}

async function run() {
  await Promise.all([
    mkdir(project),
    mkdir(join(isolated.codeShellHome, "external-runtimes"), { recursive: true }),
    mkdir(join(isolated.codeShellHome, "external-runtime-approvals"), { recursive: true }),
  ]);
  execFileSync("git", ["init", "--quiet", "--template="], { cwd: project });
  await writeFile(join(project, "fixture.txt"), "dk14 fixture file contents\n");
  native = await startMockProviderServer({
    scriptResponse: (body) => ({
      text: queueReselection && nativeUserInputs(body).includes(replacementDraft)
        ? "DK14 replacement reply"
        : queueReselection && nativeUserInputs(body).some((text) => text?.includes(queuedPdfInput))
          ? "DK14 queued PDF reply"
          : queueReselection && nativeUserInputs(body).includes(queueBackground)
            ? "DK14 queue B reply"
            : revisit && nativeUserInputs(body).includes("DK14 revisit B input")
        ? "DK14 revisit B reply"
        : revisit && nativeUserInputs(body).includes("DK14 private revisit input")
          ? "DK14 revisit A reply"
          : scenario === "mimi-malformed" && isNativeTitleRequest(body)
        ? "DK14 Mimi title"
        : nativeRestart && JSON.stringify(body.messages).includes("DK14 native restart follow-up")
          ? "DK14 native second response"
          : "DK14 native workbench response",
    }),
  });
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      credentials: [
        {
          id: "dk14-native",
          catalogId: "deepseek",
          apiKey: "fixture-only",
          baseUrl: native.baseUrl,
        },
      ],
      modelConnections: [
        {
          id: "dk14-native",
          catalogId: "deepseek",
          credentialId: "dk14-native",
          tag: "text",
          model: nativeRestart ? localKey : "deepseek-v4-flash",
        },
      ],
      defaults: { text: "dk14-native" },
      ...(scenario?.startsWith("mimi") || scenario === "orchard-default"
        ? { sessionDefaults: { model: scenario === "mimi-malformed" ? "claude-code/sonnet" : localKey } }
        : {}),
      ...(scenario === "mimi-existing" ? { pet: { chatModelKey: localKey } } : {}),
      ...(scenario === "mimi-malformed" ? { pet: { chatModelKey: localKey + " " } } : {}),
      featureFlags: {
        external_agent_runtime: true,
        external_host_tools: true,
        computer_use_cua_global: false,
      },
    }),
    { mode: 0o600 },
  );
  await seedOfflinePluginBootstrap(isolated.codeShellHome);

  cli = await installExternalCliFixture(join(isolated.home, "cli"), {
    codex: [{ model: "fixture-model", displayName: "Fixture Model", isDefault: true }],
    "fixture-orchard": [
      {
        model: "orchard-spark",
        displayName: "Spark",
        isDefault: true,
        inputModalities: ["text", "image"],
      },
    ],
  });
  await copyFile(join(cli.bin, "codex"), join(cli.bin, "fixture-orchard"));
  const descriptor = {
    protocol: "codex-app-server",
    launch: { command: "fixture-orchard", args: ["app-server"] },
  };
  await seedDescriptor(
    "orchard.json",
    {
      ...descriptor,
      id: "orchard",
      displayName: "Orchard Workshop",
      options: ["model", "plan", "resume", "instructions"],
      modelSource: "runtime",
      capabilities: { steer: true, toolResultImages: true },
    },
    true,
  );
  await seedDescriptor(
    "paper.json",
    {
      ...descriptor,
      id: "paper",
      displayName: "Paper Workshop",
      options: [],
    },
    true,
  );
  await seedDescriptor(
    "pending.json",
    {
      ...descriptor,
      id: "pending-fixture",
      displayName: "Pending Workshop",
      modelSource: "runtime",
      options: ["model"],
    },
    false,
  );

  await launchWorkbench();
  stage = "startup workspace trust";
  const noRepo = await win.evaluate(() => window.codeshell.noRepoCwd());
  assert.equal(noRepo, join(isolated.codeShellHome, "no-repo"));
  await trust(win, noRepo);
  stage = "registered project trust";
  await chooseProject(win);
  if (scenario === "trust") {
    assert.deepEqual(await cli.codexEvents(), []);
    console.log("PASS both fresh workspace trust decisions persisted without starting a CLI");
    return;
  }
  if (queueReselection) return assertQueueReselection();
  if (scenario === "orchard-restart") return assertOrchardRestart();
  if (scenario === "paper") return assertFirstInput(capabilityless);
  if (scenario === "orchard") return assertFirstInput(localKey);
  if (scenario === "orchard-default") return assertFirstInput(localKey, true);
  if (scenario === "builtin") return assertFirstInput("codex/fixture-model");
  if (scenario?.startsWith("mimi")) return assertMimiModel();
  const queries = async () => (await cli.codexEvents()).filter((row) => row.event === "model/list");
  assert.deepEqual(await queries(), [], "Opening Desktop did not probe any models");

  stage = "native workbench turn";
  const pill = win.locator("button[data-active-model]");
  await win.locator('button[data-active-model="dk14-native"]').waitFor();
  await sendComposer(win, "DK14 native workbench input");
  await win
    .locator("p")
    .filter({ hasText: /^DK14 native workbench response$/ })
    .waitFor({ timeout: 30_000 });
  const nativeRequests = native.requests.filter(({ body }) =>
    body.messages?.some(
      ({ role, content }) =>
        role === "user" &&
        (content === "DK14 native workbench input" ||
          (Array.isArray(content) &&
            content.some(({ text }) => text === "DK14 native workbench input"))),
    ),
  );
  assert.equal(nativeRequests.length, 1);
  assert.equal(nativeRequests[0].body.model, nativeRestart ? localKey : "deepseek-v4-flash");
  if (revisit) return assertWorkbenchRevisit();
  if (nativeRestart) return assertNativeRestart();
  assert.deepEqual(await queries(), [], "A native send did not probe any CLI");

  stage = "workbench models";
  await pill.click();
  for (const [key, label, vision] of keys) {
    const row = win.locator(`[data-model-key="${key}"]`);
    await row.waitFor();
    assert((await row.innerText()).includes(label));
    assert.equal((await row.locator("svg.lucide-image").count()) > 0, vision);
  }
  assert.equal(await win.getByText("Pending Workshop", { exact: true }).count(), 0);
  await win.locator('[data-model-key="claude-code/sonnet"]').click();
  const discovered = await queries();
  assert.deepEqual(discovered.map(({ command }) => command).sort(), ["codex", "fixture-orchard"]);

  stage = "settings models";
  await navigateSettingsMenu(win, /^(设置|Settings)$/);
  await win
    .getByRole("navigation", { name: /设置导航|Settings navigation/ })
    .getByRole("button", { name: /^(配置|Config)$/ })
    .click();
  const section = win.locator("[data-session-default-model]");
  await section
    .getByRole("combobox", { name: /新会话默认模型|Default model for new chats/ })
    .click();
  for (const [, label] of keys)
    await win.getByRole("option", { name: label, exact: true }).waitFor();
  await win.getByRole("option", { name: "Orchard Workshop · Spark", exact: true }).click();
  await waitForAsyncFunction(
    win,
    async (key) => JSON.stringify(await window.codeshell.getSettings("user")).includes(key),
    localKey,
  );
  assert.deepEqual(await queries(), discovered, "Settings reused both Host discovery results");
  await win.locator("[data-settings-back]:visible").click();

  // Drive the ordinary composer over the actual Desktop Host and loopback MCP bridge.
  stage = "Claude tool turn";
  await cli.script([
    {
      inspectTools: true,
      expectedInput: "DK14 workbench tool request",
      tools: [{ name: "Read", arguments: { file_path: join(project, "fixture.txt") } }],
      text: "DK14 tool response",
    },
  ]);
  await pill.click();
  await win.locator('[data-model-key="claude-code/sonnet"]').click();
  await sendComposer(win, "DK14 workbench tool request");
  const approve = win.getByRole("button", { name: /^(仅本次批准|Approve once)$/ });
  if (
    await approve.waitFor({ timeout: 4_000 }).then(
      () => true,
      () => false,
    )
  )
    await approve.click();
  await win.getByText("DK14 tool response", { exact: true }).waitFor({ timeout: 30_000 });
  const turns = await cli.invocations();
  assert.equal(turns.length, 1);
  const [tool] = turns;
  assert.equal(tool.expectedInputOccurrences, 1);
  assert(tool.prompt.includes("DK14 native workbench input"));
  assert(tool.advertisedTools.includes("Read") && tool.hostGuidance);
  assert(tool.tools[0].body.includes("dk14 fixture file contents"), JSON.stringify(tool.tools[0]));

  stage = "built-in Codex turn";
  await cli.scriptCodex([{ text: "DK14 built-in Codex response" }]);
  const originalCodex = await win.evaluate(async (cwd) => {
    const api = window.codeshell.externalRuntime;
    const sessionId = window.crypto.randomUUID();
    await api.start({ sessionId, cwd, modelKey: "codex/fixture-model" });
    try {
      return await api.send({
        sessionId,
        clientMessageId: "dk14-builtin",
        text: "DK14 built-in Codex input",
      });
    } finally {
      await api.stop(sessionId);
    }
  }, project);
  assert.equal(originalCodex.text, "DK14 built-in Codex response");
  assert.equal(originalCodex.receipt?.operationId, "dk14-builtin");

  // Exercise owned workbench start/send/stop with the real preload and stable input IDs.
  stage = "local runtime input and recovery";
  const sessionId = randomUUID();
  await cli.scriptCodex([{ text: "DK14 local first" }, { text: "DK14 local resumed" }]);
  const results = await win.evaluate(
    async ({ cwd, modelKey, sessionId, capabilityless }) => {
      const api = window.codeshell.externalRuntime;
      const start = () => api.start({ sessionId, cwd, modelKey });
      const missing = await api
        .start({
          sessionId: window.crypto.randomUUID(),
          cwd,
          modelKey: capabilityless,
          planMode: true,
        })
        .then(
          () => "unexpected success",
          (error) => String(error),
        );
      await start();
      const first = await api.send({
        sessionId,
        clientMessageId: "dk14-first",
        text: "DK14 local first request",
      });
      await api.stop(sessionId);
      await start();
      const cold = await api.send({
        sessionId,
        clientMessageId: "dk14-first",
        text: "DK14 local first request",
      });
      const second = await api.send({
        sessionId,
        clientMessageId: "dk14-second",
        text: "DK14 local second request",
      });
      const replay = await api.send({
        sessionId,
        clientMessageId: "dk14-second",
        text: "DK14 local second request",
      });
      return { first, cold, second, replay, missing };
    },
    { cwd: project, modelKey: localKey, sessionId, capabilityless },
  );
  assert.match(results.missing, /does not support plan mode/);
  assert.deepEqual(results.cold.receipt, results.first.receipt);
  assert.equal(results.first.ok, true, JSON.stringify(results.first));
  assert.equal(results.second.ok, true, JSON.stringify(results.second));
  assert.equal(results.first.text, "DK14 local first");
  assert.equal(results.second.text, "DK14 local resumed");
  assert(results.second.receipt?.turnId);
  assert.deepEqual(results.replay.receipt, results.second.receipt);
  const events = await cli.codexEvents();
  assert.equal(
    events.filter((row) => row.event === "thread/resume" && row.command === "fixture-orchard")
      .length,
    1,
  );
  assert.equal(events.filter((row) => row.prompt?.includes("DK14 local second request")).length, 1);
  assert.deepEqual(
    await queries(),
    discovered,
    "Selecting and resuming the runtime reused its approved model list",
  );
  const identity = await app.evaluate(({ app }) => ({
    appPath: app.getAppPath(),
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    pid: process.pid,
    hostPid: app.getAppMetrics().find((row) => row.name === "CodeShell Desktop Host")?.pid,
  }));
  assert.equal(identity.hostPid, tool.ppid, "The Desktop Host owns the provider CLI");
  const state = await readFile(
    join(isolated.codeShellHome, "sessions", sessionId, "state.json"),
    "utf8",
  );
  assert.equal(JSON.parse(state).model, localKey);
  console.log(
    JSON.stringify(
      {
        identity,
        models: keys.map(([key, label, vision]) => ({ key, label, vision })),
        modelQueries: discovered.map(({ command }) => command).sort(),
        native: { model: nativeRequests[0].body.model, deliveries: nativeRequests.length },
        tool: { name: tool.tools[0].name, instructionBytes: tool.instructionBytes },
        receipts: {
          builtinCodex: originalCodex.receipt,
          first: results.first.receipt,
          cold: results.cold.receipt,
          second: results.second.receipt,
          replay: results.replay.receipt,
        },
      },
      null,
      2,
    ),
  );
  console.log(
    "PASS DK-14 workbench, settings, local discovery, tool turn, receipts and same-thread recovery",
  );
}

try {
  await run();
} catch (error) {
  console.error("Workbench options:", await win?.locator("[data-model-key]").allTextContents());
  console.error("CLI methods:", await cli?.codexEvents());
  console.error("Claude turns:", await cli?.invocations());
  console.error("Visible screen end:", (await win?.locator("body").innerText())?.slice(-3000));
  console.error(
    "Failed stage:",
    stage,
    "Renderer errors:",
    rendererErrors,
    "Main stderr:",
    mainStderr,
  );
  const logDir = join(isolated.codeShellHome, "logs", "desktop");
  for (const name of await readdir(logDir).catch(() => [])) {
    if (!/^desktop-.*\.log$/.test(name)) continue;
    const lines = (await readFile(join(logDir, name), "utf8")).split("\n");
    console.error(
      "Desktop log:",
      lines
        .filter((line) => !line.includes('"msg":"app.mount"'))
        .slice(-25)
        .join("\n"),
    );
  }
  throw error;
} finally {
  await app?.close();
  await native?.close();
  await isolated.cleanup();
}
