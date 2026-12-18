/* global window */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import { seedHistory } from "./history-page-acceptance.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";
import {
  chooseViewOnlyIfPrompted,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
  waitForAsyncFunction,
} from "./electron-harness.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use run-isolated-node-smoke.mjs");
const appDir = join(import.meta.dirname, "..");
assert.ok(process.argv[2], "Supply a new evidence directory");
const evidence = resolve(process.argv[2]);
await mkdir(evidence);
const submit = "session-v2/sessions/submitInput",
  lookup = "session-v2/sessions/getInputReceipt";
const open = "session-v2/sessions/open";

// Install before the first document. Forward both directions verbatim. Retain
// only public addressing and receipt fields, never message or credential data.
function observePorts({ app, MessageChannelMain }) {
  const ports = (globalThis.workbenchPorts = []);
  app.once("browser-window-created", (_, win) => {
    const proto = Object.getPrototypeOf(win.webContents.mainFrame);
    const post = proto.postMessage;
    proto.postMessage = function (channel, generation, transfer) {
      if (channel !== "desktop-host:port" || this !== win.webContents.mainFrame)
        return post.apply(this, arguments);
      const [host] = transfer;
      const { port1: client, port2: page } = new MessageChannelMain();
      const calls = [];
      ports.push({ generation, calls });
      const pending = new Map();
      client.on("message", ({ data, ports }) => {
        const { method, id, params: p } = data;
        if (
          id != null &&
          (method === "initialize" || method === "agent/run" || method?.startsWith("session-v2/"))
        ) {
          const call = {
            method,
            versions: p.sessionVersions,
            hostId: p.hostId,
            projectId: p.projectId,
            sessionId: p.sessionId,
            inputId: p.inputId ?? p.clientMessageId,
            operationId: p.operationId,
            model: p.model ?? p.input?.model,
          };
          calls.push(call);
          pending.set(id, call);
        }
        host.postMessage(data, ports);
      });
      host.on("message", ({ data, ports }) => {
        const call = pending.get(data.id);
        if (call) {
          const r = data.result;
          call.error = data.error?.code;
          call.host = r?.hostId ?? r?.session?.hostId;
          call.version = r?.sessionVersion;
          call.selected = r?.session?.settings.model;
          call.effective = r?.session?.effective.model;
          call.status = r?.receipt?.status ?? r?.status;
          call.receipt = r?.receipt?.inputId;
          call.turnId = r?.receipt?.turnId;
          call.session = r?.session?.sessionId ?? r?.sessionId;
          pending.delete(data.id);
        }
        client.postMessage(data, ports);
      });
      host.once("close", () => client.close());
      client.once("close", () => host.close());
      host.start();
      client.start();
      return post.call(this, channel, generation, [page]);
    };
  });
}

async function exercise(order) {
  const isolated = await makeIsolatedElectronHome("workbench-sessions-");
  const title = "归档记录",
    reply = "Archived fixture answer";
  const inputs = ["First workbench turn", "Second workbench turn"];
  const answers = ["First local answer", "Second local answer"];
  const delivered = [];
  const report = { order, delivered, bindings: [] };
  let model, app, win;
  const shot = (name) => win.screenshot({ path: join(evidence, order + "-" + name + ".png") });
  try {
    model = await startMockProviderServer({
      scriptResponse: async (body) => {
        if (!body.stream) return { text: "Local conversation" };
        const messages = JSON.stringify(body.messages);
        const i = inputs.findLastIndex((text) => messages.includes(text));
        delivered.push({ turn: i, model: body.model });
        return { text: answers[i] ?? "Unexpected request" };
      },
    });
    const fixture = await prepareConfinedElectronFixture({
      appDir,
      isolated,
      origin: model.origin,
    });
    const mainBootstrap = join(isolated.home, "watch.cjs");
    await writeFile(mainBootstrap, `(${observePorts.toString()})(require("electron"));`);
    await seedOfflinePluginBootstrap(isolated.codeShellHome);
    await seedViewOnlyWorkbench(isolated);
    await seedHistory(isolated, "history-proof", title, "Archived fixture input", reply);
    const conn = { id: "local-mock", catalogId: "deepseek" };
    const switchModel = order === "history-first";
    const expected = [conn.id, switchModel ? "control" : conn.id];
    await writeFile(
      join(isolated.codeShellHome, "settings.json"),
      JSON.stringify({
        autoUpdates: false,
        credentials: [{ ...conn, apiKey: randomUUID(), baseUrl: model.baseUrl }],
        modelConnections: [
          { ...conn, tag: "text", model: "deepseek-v4-flash", credentialId: conn.id },
          { ...conn, id: "control", tag: "text", model: "deepseek-v4-pro", credentialId: conn.id },
        ],
        defaults: { text: "control" },
      }),
      { mode: 0o600 },
    );
    app = await launchCodeShellElectron({
      appDir,
      ...isolated,
      env: fixture.env,
      mainEntry: fixture.mainEntry,
      mainBootstrap,
    });
    win = await findCodeShellWindow(app);
    win.setDefaultTimeout(10000);
    await win.setViewportSize({ width: 1280, height: 820 });
    await chooseViewOnlyIfPrompted(win);
    await win.bringToFront();
    const chat = win.locator('[data-chat-variant="main"]');
    const box = chat.locator("textarea:visible").last();
    const history = win.locator("[data-sessions-page]");
    const ports = () => app.evaluate(() => globalThis.workbenchPorts);
    const button = (root, name) => root.getByRole("button", { name, exact: true });
    await box.waitFor();
    await win.evaluate(() => {
      window.completed = [];
      window.codeshell.onStreamEvent(({ sessionId, event }) => {
        if (event.type === "turn_complete") window.completed.push(sessionId);
      });
    });
    async function visit(created) {
      await win.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
      const palette = win.getByRole("dialog", { name: "命令面板", exact: true });
      await palette.getByRole("combobox").fill("会话管理");
      await palette.getByRole("option", { name: "会话管理", exact: true }).click();
      const row = history
        .getByRole("listitem")
        .filter({ has: win.getByRole("heading", { name: title, exact: true }) });
      await row.waitFor();
      if (created) await history.getByText(report.sessionId, { exact: true }).waitFor();
      await shot(created ? "list" : "seed");
      await button(row, "查看记录").click();
      await win.getByText(reply, { exact: true }).waitFor();
      assert.equal(await box.count(), 0);
      await shot(created ? "detail" : "seed-detail");
      await button(win, "返回会话历史").click();
      await row.waitFor();
    }
    async function send(i) {
      if (i) {
        await chat.getByText(answers[0], { exact: true }).first().waitFor();
        await chat.getByText(inputs[0], { exact: true }).first().waitFor();
      }
      if (!i || switchModel) {
        await chat.locator("button[data-active-model]:visible").first().click();
        await win.locator(`[data-model-key="${expected[i]}"]`).first().click();
      }
      await box.fill(inputs[i]);
      await button(chat, "发送").click();
      if (!i) report.guarded = (await fixture.assertWorker(app)).workerCreated;
      await chat.getByText(answers[i], { exact: true }).first().waitFor({ timeout: 23000 });
      await win.waitForFunction((n) => window.completed.length >= n, i + 1);
      const ids = await win.evaluate(() => window.completed);
      assert.equal(ids.length, i + 1);
      report.sessionId ??= ids[0];
      assert.equal(ids[i], report.sessionId);
      const state = JSON.parse(
        await readFile(
          join(isolated.codeShellHome, "sessions", report.sessionId, "state.json"),
          "utf8",
        ),
      );
      report.bindings.push(state.modelConnectionId ?? null);
      if (state.modelConnectionId !== undefined) assert.equal(state.modelConnectionId, expected[i]);
      assert.equal(state.turnSeq, i + 1);
      await shot("turn-" + i);
    }
    if (order === "history-first") {
      await visit(false);
      await button(history, "新会话").click();
      await history.waitFor({ state: "hidden" });
    }
    await send(0);
    if (order === "chat-first") {
      await visit(true);
      await button(history, "新会话").click();
      await history.waitFor({ state: "hidden" });
      await box.waitFor();
      await chat.getByText(answers[0], { exact: true }).waitFor({ state: "hidden" });
      await win
        .getByText("Local conversation", { exact: true })
        .filter({ visible: true })
        .last()
        .click();
    }
    await send(1);
    for (const text of [...inputs, ...answers])
      assert.equal(await chat.getByText(text, { exact: true }).count(), 1);
    if (order === "history-first") await visit(true);
    assert.deepEqual(
      delivered,
      expected.map((id, turn) => ({
        turn,
        model: id === conn.id ? "deepseek-v4-flash" : "deepseek-v4-pro",
      })),
    );
    // The last stream event can precede the RPC response. Wait for that
    // response, including an error, without issuing another request.
    await waitForAsyncFunction(
      app,
      (_, method) =>
        globalThis.workbenchPorts.some((port) =>
          port.calls.some(
            (call) =>
              call.method === method && (call.status !== undefined || call.error !== undefined),
          ),
        ),
      submit,
      { timeout: 10000 },
    );
    const wires = await ports();
    assert.equal(wires.length, 1);
    const { calls, generation } = wires[0];
    assert.ok(Number.isSafeInteger(generation) && generation > 0);
    const all = (m) => calls.filter((c) => c.method === m);
    const only = (m) => {
      const rows = all(m);
      assert.equal(rows.length, 1, m);
      return rows[0];
    };
    const hello = all("initialize").filter((c) => c.versions);
    assert.deepEqual(
      hello.map((c) => c.versions),
      [[3]],
    );
    assert.ok(report.guarded);
    assert.equal(hello[0].version, 3);
    assert.ok(all("session-v2/sessions/list").some((c) => c.host === hello[0].host));
    assert.ok(all(open).some((c) => c.session === "history-proof" && c.host === hello[0].host));
    assert.ok(hello[0].host);
    assert.equal(all("session-v2/resolve").length, 0);
    const create = only("agent/run"),
      next = only(submit),
      check = only(lookup);
    assert.ok(create.inputId && next.inputId && next.inputId !== create.inputId);
    assert.ok(
      calls
        .slice(0, calls.indexOf(check))
        .some((c) => c.method === open && c.session === report.sessionId),
    );
    for (const [turn, c] of [create, next].entries()) {
      assert.equal(c.sessionId, report.sessionId);
      assert.equal(c.model, expected[turn]);
    }
    const edits = all("session-v2/sessions/updateSettings");
    assert.deepEqual(
      edits.map((c) => c.model),
      switchModel ? ["control"] : [],
    );
    if (switchModel) assert.ok(calls.indexOf(edits[0]) < calls.indexOf(check));
    for (const c of [check, next]) {
      assert.equal(c.hostId, hello[0].host);
      assert.equal(c.projectId, "session-v2:unassigned");
      assert.equal(c.inputId, next.inputId);
      assert.equal(c.operationId, next.inputId);
    }
    assert.equal(check.status, "missing");
    assert.equal(next.status, "accepted");
    assert.equal(next.receipt, next.inputId);
    assert.ok(next.turnId);
    // v3 records the explicit connection and the Host's effective choice
    // in its directory. state.json is the legacy model projection.
    const rows = all(open).filter((c) => c.session === report.sessionId);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      const index = switchModel && calls.indexOf(row) > calls.indexOf(edits[0]) ? 1 : 0;
      assert.equal(row.selected, expected[index]);
      assert.equal(row.effective, expected[index]);
      assert.equal(row.host, hello[0].host);
    }
    assert.ok(calls.every((c) => !c.hostId || c.hostId === hello[0].host));
    console.log("PASS", order);
  } catch (e) {
    if (win) await shot("failure").catch(() => {});
    throw e;
  } finally {
    if (app) report.ports = await app.evaluate(() => globalThis.workbenchPorts).catch(() => []);
    await writeFile(join(evidence, order + ".json"), JSON.stringify(report, null, 2));
    await app?.close();
    await model?.close();
    await isolated.cleanup();
  }
}
const failures = [];
for (const order of ["chat-first", "history-first"])
  await exercise(order).catch((e) => {
    console.error(order, e);
    failures.push(e);
  });
assert.equal(failures.length, 0);
