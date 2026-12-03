/* global window */
// Run after the workspace and Desktop builds via run-isolated-node-smoke.mjs --private-keyring.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";
import { watchElectronTestProcess } from "./electron-test-watchdog.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

assert.equal(process.env.CODE_SHELL_TEST_HOME, join(process.env.HOME, ".code-shell"));
const appDir = fileURLToPath(new URL("../", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-mimi-steer-windows-");
const leader = "WINDOW_FIXTURE first message";
const follower = "WINDOW_FIXTURE follow-up message";
function gate() {
  let open;
  const wait = new Promise((done) => {
    open = done;
  });
  return { open, wait };
}
const firstRequest = gate(),
  nextRequest = gate(),
  allowFirst = gate(),
  allowReply = gate();
let first = true;
const model = await startMockProviderServer({
  scriptResponse: async (body) => {
    if (!body.tools?.some((tool) => tool.function?.name === "DelegateWork")) return;
    const inputs = body.messages
      .filter((m) => m.role === "user")
      .map((m) => JSON.stringify(m.content));
    if (inputs.some((input) => input.includes(follower))) {
      nextRequest.open();
      await allowReply.wait;
      return { text: "Combined test response" };
    }
    if (first && inputs.some((input) => input.includes(leader))) {
      first = false;
      firstRequest.open();
      await allowFirst.wait;
      return { text: "Received first message" };
    }
  },
});
async function deadline(work, label, ms = 15000) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
let app, monitor;
try {
  await seedViewOnlyWorkbench(isolated);
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      credentials: [
        { id: "fixture-key", catalogId: "deepseek", apiKey: "synthetic", baseUrl: model.baseUrl },
      ],
      modelConnections: [
        {
          id: "fixture",
          tag: "text",
          catalogId: "deepseek",
          model: "deepseek-v4-flash",
          credentialId: "fixture-key",
        },
      ],
      defaults: { text: "fixture" },
    }),
    { mode: 0o600 },
  );
  const fixture = await prepareConfinedElectronFixture({ appDir, isolated, origin: model.origin });
  app = await launchCodeShellElectron(
    {
      appDir,
      home: isolated.home,
      userDataDir: isolated.userDataDir,
      mainEntry: fixture.mainEntry,
      env: {
        ...fixture.env,
        ...(process.platform === "darwin" ? { CODESHELL_E2E_MOCK_KEYCHAIN: "1" } : {}),
      },
      runtimeTimeoutMs: 120000,
    },
    { watch: (child, settings) => (monitor = watchElectronTestProcess(child, settings)) },
  );
  await findCodeShellWindow(app);
  const main = app
    .windows()
    .find(
      (page) =>
        new URL(page.url()).pathname.endsWith("/renderer/index.html") &&
        !new URL(page.url()).searchParams.has("popout"),
    );
  assert.ok(main);
  async function showMainChat() {
    const chat = main.locator('[data-pet-manager-chat="true"]');
    if (!(await chat.isVisible()))
      await main
        .locator("aside")
        .getByRole("button", { name: /Mimi/ })
        .first()
        .click({ timeout: 10000 });
    await chat.waitFor();
    return chat;
  }
  const mainChat = await showMainChat();
  await main.evaluate(() => {
    window.mimiTrialEvents = [];
    window.codeshell.onStreamEvent(({ event }) => {
      if (
        [
          "session_started",
          "session_user_message",
          "steer_injected",
          "turn_complete",
          "stream_request_start",
        ].includes(event.type)
      )
        window.mimiTrialEvents.push({
          type: event.type,
          runId: event.runId,
          clientMessageId: event.clientMessageId,
          id: event.id,
          sessionId: event.sessionId,
        });
    });
  });
  await main.evaluate(() => window.codeshell.pet.setPresence({ visible: true, mode: "docked" }));
  const docked = (page) => {
    const query = new URL(page.url()).searchParams;
    return query.get("popout") === "pet" && !query.has("role");
  };
  const pet =
    app.windows().find(docked) ??
    (await app.waitForEvent("window", { predicate: docked, timeout: 10000 }));
  async function showWidgetChat() {
    const chat = pet.locator('[data-pet-mini-panel-content="chat"]');
    if (!(await chat.isVisible())) await pet.locator('[data-pet-action="chat"]').press("Enter");
    await chat.waitFor();
    return chat;
  }
  const widget = await showWidgetChat();
  const editor = widget.locator("input");
  await editor.fill(leader);
  await widget.getByRole("button", { name: /^(发送|Send)$/ }).click({ timeout: 10000 });
  await widget.getByText(leader, { exact: true }).waitFor({ timeout: 10000 });
  await fixture.assertWorker(app);
  await deadline(firstRequest.wait, "Leader failed to reach the provider", 45000);
  await mainChat.getByRole("button", { name: /停止回复|Stop reply/i }).waitFor();
  const mainInput = mainChat.locator("textarea");
  await mainInput.fill(follower);
  await mainInput.press("Enter");
  await mainChat.getByText(/已排队|Queued to join/).waitFor();
  assert.equal(await widget.getByText(/已合并|Merged into/).count(), 0);
  await main.waitForFunction(
    async (text) =>
      (await window.codeshell.pet.dispatch({ type: "get_global_status" })).chatInputs?.some(
        (input) => input.message === text && input.pending,
      ),
    follower,
  );
  allowFirst.open();
  await deadline(nextRequest.wait, "Worker never consumed the follow-up");
  for (const [label, chat] of [
    ["main", mainChat],
    ["widget", widget],
  ]) {
    await chat.getByText(follower, { exact: true }).waitFor();
    console.log(
      label +
        " follower bubbles=" +
        (await chat.getByText(follower, { exact: true }).count()) +
        " merged labels=" +
        (await chat.getByText(/已合并|Merged into/).count()),
    );
  }
  const events = await main.evaluate(() => window.mimiTrialEvents);
  const start = events.find((e) => e.type === "session_started");
  const consumed = events.filter((e) => e.type === "steer_injected");
  assert.equal(consumed.length, 1);
  assert.ok(
    start && consumed[0].runId === start.runId && consumed[0].sessionId === start.sessionId,
  );
  assert.equal(consumed[0].id, consumed[0].clientMessageId);
  assert.notEqual(consumed[0].clientMessageId, start.clientMessageId);
  assert.ok(!events.some((e) => e.type === "turn_complete"));
  async function assertMerged(chat) {
    await chat.getByText(/已合并|Merged into/).waitFor({ timeout: 5000 });
    assert.equal(await chat.getByText(follower, { exact: true }).count(), 1);
    assert.equal(await chat.getByText(/已排队|Queued to join/).count(), 0);
  }
  await Promise.all([assertMerged(mainChat), assertMerged(widget)]);
  allowReply.open();
  await mainChat.getByText("Combined test response", { exact: true }).waitFor();
  await Promise.all([main.reload(), pet.reload()]);
  await Promise.all([assertMerged(await showMainChat()), assertMerged(await showWidgetChat())]);
  console.log("Both windows show one merged follow-up during the leader turn and after reload.");
} catch (error) {
  for (const page of app?.windows() ?? []) {
    const chat = page
      .locator('[data-pet-manager-chat="true"], [data-pet-mini-panel-content="chat"]')
      .first();
    if (await chat.count()) console.error((await chat.innerText().catch(() => "")).slice(-1100));
  }
  throw error;
} finally {
  allowFirst.open();
  allowReply.open();
  try {
    if (app) await deadline(app.close(), "app shutdown", 5000).catch(() => monitor?.terminate());
    if (monitor) assert.equal((await monitor.completed).status, "cleaned");
  } finally {
    model.server.closeAllConnections();
    await model.close();
    await isolated.cleanup();
  }
}
