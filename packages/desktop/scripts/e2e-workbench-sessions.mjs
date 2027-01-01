import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import { registerFixtureSessions, seedFixtureProjects } from "./workbench-directory-fixture.mjs";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";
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
// Optional arguments: a new evidence directory, then one of the orders listed at the end.
const evidence = process.argv[2]
  ? resolve(process.argv[2])
  : join(await mkdtemp(join(tmpdir(), "codeshell-workbench-sessions-")), "evidence");
await mkdir(evidence);
const submit = "session-v2/sessions/submitInput",
  lookup = "session-v2/sessions/getInputReceipt";
const open = "session-v2/sessions/open";

// A simulated local post failure must precede the first Host reservation.
function holdFirstSend({ contextBridge, ipcRenderer }) {
  const expose = contextBridge.exposeInMainWorld;
  contextBridge.exposeInMainWorld = function (name, api) {
    if (name !== "codeshell") return expose.apply(this, arguments);
    const run = api.run;
    return expose.call(this, name, {
      ...api,
      run: async (...args) => {
        if (await ipcRenderer.invoke("fixture:beforeRun", args[1]?.clientMessageId))
          throw new Error("Session input could not be posted to the Host");
        return run(...args);
      },
    });
  };
}

// Queued sends do not cross the renderer port. Observe the target ids and pin update
// at the real Host-to-worker boundary, leaving the fixture guard in place.
function observeWorker(children, syncBuiltinESMExports, record) {
  const spawn = children.spawn;
  children.spawn = function (command, args) {
    const child = spawn.apply(this, arguments);
    if (!args?.some(arg => arg.includes("agent-server-stdio")) || !child.stdin) return child;
    const write = child.stdin.write;
    child.stdin.write = function (chunk) {
      const line = String(chunk);
      if (line.includes("agent/run")) {
        const request = JSON.parse(line);
        if (request.method === "agent/run")
          record({
            session: request.params.sessionId,
            targets: request.params.sessionMessageTargets?.map(t => t.sessionId),
            updated: request.params.sessionMessageTargets?.some(t => t.title === "Updated peer"),
          });
      }
      return write.apply(this, arguments);
    };
    return child;
  };
  syncBuiltinESMExports();
}

// Install before the first document. Forward both directions verbatim. Retain
// only public addressing and receipt fields, never message or credential data.
function observePorts({ app, MessageChannelMain, session, ipcMain, utilityProcess }, preload) {
  const fork = utilityProcess.fork;
  utilityProcess.fork = function (...args) {
    const child = fork.apply(this, args);
    if (args[2]?.serviceName === "CodeShell Desktop Host") globalThis.workbenchHost = child;
    return child;
  };
  let firstRef;
  app.whenReady().then(() => session.defaultSession.setPreloads([preload]));
  const gate = (globalThis.draftGate = { armed: false, hit: false });
  const hold = new Promise((resolve) => {
    gate.release = resolve;
  });
  ipcMain.handle("fixture:beforeRun", async (_, id) => {
    if (!gate.armed) return false;
    gate.hit = true;
    gate.inputId = id;
    await hold;
    return gate.fail;
  });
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
      // A second controller on this fixture port. Its replies must not be
      // passed to the workbench, which should learn edits from the Host.
      let sequence = 0;
      const edits = new Map();
      globalThis.fixtureRequest = (method, params) => new Promise((resolve, reject) => {
        const id = "fixture-request-" + ++sequence;
        const timer = setTimeout(() => reject(Error("No fixture reply for " + method)), 10000);
        edits.set(id, reply => {
          clearTimeout(timer);
          if (reply.error) reject(Error(JSON.stringify(reply.error)));
          else resolve(reply.result);
        });
        host.postMessage({ jsonrpc: "2.0", id, method, params });
      });
      client.on("message", ({ data, ports }) => {
        const { method, id, params: p } = data;
        if (
          id != null &&
          (method === "initialize" || method === "agent/run" || method?.startsWith("session-v2/"))
        ) {
          const call = {
            method,
            ...(method === "session-v2/sessions/openQuickChat" && {
              reattaching: !!firstRef && p.ref === firstRef,
            }),
            ...(method === "session-v2/sessions/subscribe" && { since: p.since }),
            ...(method === "session-v2/sessions/queue" && { action: p.action.kind }),
            versions: p.sessionVersions,
            hostId: p.hostId,
            projectId: p.projectId,
            sessionId: p.sessionId,
            inputId: p.inputId ?? p.clientMessageId,
            channel: p.channel,
            operationId: p.operationId,
            targetIds: p.input?.sessionMessageTargets?.map(target => target.sessionId),
            handoffStart: p.input?.initialContext?.match(/USER: Question (\d+)/)?.[1],
            model: p.model ?? p.input?.model,
          };
          calls.push(call);
          pending.set(id, call);
        }
        host.postMessage(data, ports);
      });
      host.on("message", ({ data, ports }) => {
        if (data.method === "host/workSessionRegistered")
          calls.push({ method: data.method, sessionId: data.params.sessionId });
        if (edits.has(data.id)) {
          edits.get(data.id)(data);
          edits.delete(data.id);
          return;
        }
        const call = pending.get(data.id);
        if (call) {
          const r = data.result;
          if (r?.kind === "open" && r.childSessionId) {
            firstRef ??= r.ref;
            call.sameRef = !!firstRef && r.ref === firstRef;
            call.child = r.childSessionId;
          }
          call.settled = true;
          call.error = data.error?.code;
          if (data.error?.code === -32012)
            call.snapshotChanged = data.error.message === "首屏已变化，请重试";
          call.host = r?.hostId ?? r?.session?.hostId;
          call.version = r?.sessionVersion;
          if (r?.watermark !== undefined) call.watermark = r.watermark;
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
  const handoffRetry = order === "queue-handoff" || order === "queue-handoff-reload";
  const title = handoffRetry ? "Handoff history" : "归档记录",
    reply = handoffRetry ? "Handoff fixture answer" : "Archived fixture answer";
  const inputs = ["First workbench turn", "Second workbench turn"];
  const answers = ["First local answer", "Second local answer"];
  const privateQuestions = ["First private question", "Second private question"];
  const privateAnswers = ["First private answer", "Second private answer"];
  const privateCalls = [];
  const delivered = [];
  const report = { order, delivered, privateCalls, bindings: [] };
  const projectRetry = order === "queue-retry" || order === "queue-retry-reload";
  const retryQueue = projectRetry || order === "queue-retry-unassigned";
  const peer = "retry-peer";
  const output = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let model, app, win;
  const shot = (name) => win.screenshot({ path: join(evidence, order + "-" + name + ".png") });
  try {
    model = await startMockProviderServer({
      scriptResponse: async (body) => {
        if (!body.stream) return { text: "Local conversation" };
        const messages = JSON.stringify(body.messages);
        // A cold first turn may end with a separate Goal reminder in the user role.
        const user = body.messages.findLast(
          ({ role, content }) =>
            role === "user" &&
            !(typeof content === "string" && content.startsWith("<system-reminder>")),
        );
        const side = privateQuestions.findIndex((text) =>
          JSON.stringify(user ?? null).includes(text),
        );
        if (side !== -1) {
          privateCalls.push({
            turn: side,
            model: body.model,
            inherited: [...answers, ...privateAnswers.slice(0, side)].every((text) =>
              messages.includes(text),
            ),
          });
          return { text: privateAnswers[side] };
        }
        const i = inputs.findLastIndex((text) => messages.includes(text));
        delivered.push({ turn: i, model: body.model });
        if (!i)
          return {
            textChunks: ["First", " local", " answer"],
            afterChunk: (index) =>
              index === 0 ? output.promise : index === 1 ? finish.promise : undefined,
          };
        return { text: answers[i] ?? "Unexpected request" };
      },
    });
    const probe = join(isolated.home, "observe-worker.mjs");
    const launchesFile = join(isolated.home, "launches.jsonl");
    if (projectRetry)
      await writeFile(probe, [
        'import children from "node:child_process";',
        'import { syncBuiltinESMExports } from "node:module";',
        'import { appendFileSync } from "node:fs";',
        '(' + observeWorker.toString() + ')(children, syncBuiltinESMExports, entry => ' +
          'appendFileSync(' + JSON.stringify(launchesFile) + ', JSON.stringify(entry) + "\\n"));',
      ].join("\n"));
    const fixture = await prepareConfinedElectronFixture({
      ...(projectRetry && { hostProbeModule: pathToFileURL(probe).href }),
      appDir,
      isolated,
      origin: model.origin,
    });
    const mainBootstrap = join(isolated.home, "watch.cjs");
    const gatePreload = join(isolated.home, "before-run.cjs");
    await writeFile(gatePreload, `(${holdFirstSend.toString()})(require("electron"));`);
    await writeFile(
      mainBootstrap,
      `(${observePorts.toString()})(require("electron"), ${JSON.stringify(gatePreload)});`,
    );
    await seedOfflinePluginBootstrap(isolated.codeShellHome);
    const cli = handoffRetry ? await installExternalCliFixture(join(isolated.home, "fake-cli")) : null;
    if (cli) await cli.script([{ text: answers[1], expectedInput: inputs[1] }]);
    await seedHistory(
      isolated, "history-proof", title, cli ? "History fixture input" : "Archived fixture input", reply,
      cli ? { archived: false, settings: { model: "claude-code/sonnet" } } : undefined,
    );
    if (projectRetry) {
      const path = join(isolated.home, "retry-project");
      await mkdir(path);
      const [project] = await seedFixtureProjects(isolated, [{ name: "Retry", path }]);
      await writeFile(
        join(isolated.codeShellHome, "desktop/trust.json"),
        JSON.stringify({ [path]: "trusted", [join(isolated.codeShellHome, "no-repo")]: "untrusted" }),
        { mode: 0o600, flag: "wx" },
      );
      await registerFixtureSessions(isolated.codeShellHome, [{ id: peer, title: "Peer" }], project);
      report.projectId = project.id;
    } else await seedViewOnlyWorkbench(isolated);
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
      env: cli ? {
        ...fixture.env,
        PATH: cli.bin + delimiter + fixture.env.PATH,
        CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
        ...(process.platform !== "linux" && { CODESHELL_E2E_MOCK_KEYCHAIN: "1" }),
      } : fixture.env,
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
    const feed = chat.locator("[data-session-feed]");
    const turns = feed.locator("[data-turn-id]");
    const subscribe = "session-v2/sessions/subscribe";
    const turnIds = [];
    // The receipt and last stream event can arrive in either order.
    const acceptedTurn = async (turnId) => {
      const launch = await waitForAsyncFunction(
        app,
        (_, { method, turn }) =>
          globalThis.workbenchPorts
            .flatMap((port) => port.calls)
            .find((c) => c.method === method && c.settled && c.turnId === turn),
        { method: submit, turn: turnId },
        { timeout: 10000 },
      );
      assert.equal(launch.status, "accepted");
      assert.equal(launch.receipt, launch.inputId);
      assert.ok(launch.sessionId && !launch.error);
      return launch;
    };
    async function openPrivatePanel() {
      await win.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
      const palette = win.getByRole("dialog", { name: "命令面板", exact: true });
      await palette.getByRole("combobox").fill("快聊");
      await palette.getByRole("option", { name: "打开 快聊", exact: true }).click();
      return win.locator('[data-chat-variant="quickChat"]');
    }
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
    // A click only starts the Host capability check. Clicking elsewhere
    // before it settles dismisses the chooser and cancels the pending pick.
    async function selectModel(key) {
      await chat.locator("button[data-active-model]:visible").first().click();
      await win.locator(`[data-model-key="${key}"]`).first().click();
      await win.locator(`[data-model-key="${key}"]:visible`).first().waitFor({ state: "hidden" });
      await chat.locator(`button[data-active-model="${key}"]:visible`).first().waitFor();
    }
    const queue = async (action) => {
      const hostId = (await ports()).at(-1).calls.find(c => c.method === "initialize" && c.host)?.host;
      assert.ok(hostId && report.sessionId);
      return app.evaluate(
        (_, params) => globalThis.fixtureRequest("session-v2/sessions/queue", params),
        { hostId, sessionId: report.sessionId, action },
      );
    };
    const queuedReceipt = async (turnId) => {
      const hostId = (await ports()).at(-1).calls.find(c => c.method === "initialize" && c.host)?.host;
      const key = {
        hostId, sessionId: report.sessionId, projectId: report.projectId ?? "session-v2:unassigned",
        inputId: report.nextInput, operationId: report.nextInput,
      };
      const receipt = await app.evaluate(
        (_, { method, params }) => globalThis.fixtureRequest(method, params),
        { method: lookup, params: key },
      );
      assert.equal(receipt.inputId, key.inputId);
      assert.equal(receipt.operationId, key.operationId);
      assert.equal(receipt.status, turnId ? "accepted" : "missing");
      if (turnId) assert.equal(receipt.turnId, turnId);
      // No renderer can submit this input, including on user-initiated retry.
      assert.equal((await ports()).flatMap(p => p.calls)
        .filter(c => c.method === submit && c.inputId === key.inputId).length, 0);
      report.queuedReceipt = receipt.status;
      return key;
    };
    // Fail the actual Host reservation, after the durable claim, before any
    // Worker/CLI invocation. Only the isolated fixture database is touched.
    const blockReservation = (block) => {
      const db = new DatabaseSync(join(isolated.codeShellHome, "session-v2", "directory.sqlite"),
        { timeout: 5000 });
      try {
        assert.match(report.nextInput, /^[a-zA-Z0-9_-]+$/);
        db.exec(block ? `CREATE TRIGGER fixture_drop BEFORE INSERT ON session_inputs
          WHEN NEW.inputId = '${report.nextInput}'
          BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END` : "DROP TRIGGER fixture_drop");
      } finally {
        db.close();
      }
    };
    const queueFence = ({ generation, version }) => ({ generation, expected: version });
    async function send(i) {
      if (i) {
        await chat.getByText(answers[0], { exact: true }).first().waitFor();
        await chat.getByText(inputs[0], { exact: true }).first().waitFor();
      }
      if (!i || switchModel) await selectModel(expected[i]);
      await box.fill(inputs[i]);
      if (!i)
        await app.evaluate((_, fail) => {
          Object.assign(globalThis.draftGate, { armed: true, fail });
        }, switchModel);
      await button(chat, "发送").click();
      if (!i) {
        await waitForAsyncFunction(app, () => globalThis.draftGate.hit, null, { timeout: 10000 });
        assert.equal(await box.inputValue(), "");
        assert.equal(await chat.getAttribute("data-mode"), "active");
        const own = chat.getByText(inputs[i], { exact: true });
        await own.waitFor();
        assert.equal(
          (await ports())[0].calls.some((c) => c.method === "agent/run" || c.method === submit),
          false,
        );
        await shot("gate");
        await app.evaluate(() => globalThis.draftGate.release());
        if (switchModel) {
          const resend = button(chat, "重新发送");
          await resend.waitFor();
          assert.equal(await own.count(), 1);
          assert.equal(await box.inputValue(), "");
          const id = await chat.locator('[data-optimistic="unsent"]').getAttribute("data-input-id");
          assert.ok(id);
          assert.equal(id, await app.evaluate(() => globalThis.draftGate.inputId));
          report.retry = id;
          await shot("unsent");
          await app.evaluate(() => {
            globalThis.draftGate.armed = false;
          });
          await resend.focus();
          await win.keyboard.press("Enter");
        }
        report.guarded = (await fixture.assertWorker(app)).workerCreated;
        const running = feed.locator('[data-turn-status="inProgress"]');
        const prose = running.locator('[data-item-type="agentMessage"]');
        await prose.getByText("First", { exact: true }).first().waitFor({ timeout: 23000 });
        const first = await running.getAttribute("data-turn-id");
        const item = await prose.getAttribute("data-item-id");
        assert.ok(first && item);
        report.streaming = { first, item };
        assert.equal(await own.count(), 1);
        // The first visible delta can also come from sessions/open. Check
        // the first port's subscription once its own response has arrived.
        const subscription = await waitForAsyncFunction(
          app,
          (_, method) => globalThis.workbenchPorts[0].calls.find(c => c.method === method && c.settled),
          subscribe,
          { timeout: 10000 },
        );
        assert.ok(!subscription.error);
        assert.equal(subscription.sessionId, (await acceptedTurn(first)).sessionId);
        await shot("stream-start");
        output.resolve();
        await prose.getByText("First local", { exact: true }).first().waitFor({ timeout: 23000 });
        assert.equal(await running.getAttribute("data-turn-id"), first);
        assert.equal(await prose.getAttribute("data-item-id"), item);
        await shot("stream-next");
        if (order === "queue-restart" || retryQueue) {
          report.sessionId = (await acceptedTurn(first)).sessionId;
          const initial = await queue({ kind: "read" });
          assert.equal(initial.items.length, 0);
          await queue({ kind: "pause", ...queueFence(initial) });
          await chat.getByText(/正在读取此会话的模型/).waitFor({ state: "hidden" });
          await box.fill(inputs[1]);
          await box.press("Enter");
          assert.equal(await box.inputValue(), "");
          await win.locator('[data-chat-variant="main"][data-queued-input="true"]').waitFor();
          const saved = await queue({ kind: "read" });
          assert.equal(saved.paused, true);
          assert.equal(saved.items.length, 1);
          assert.equal(saved.items[0].text, inputs[1]);
          report.nextInput = saved.items[0].inputId;
        }
        finish.resolve();
      }
      const completed = feed.locator('[data-turn-status="completed"]').nth(i);
      await completed
        .locator('[data-item-type="agentMessage"]')
        .getByText(answers[i], { exact: true })
        .first()
        .waitFor({ timeout: 23000 });
      await completed
        .locator('[data-item-type="userMessage"]')
        .getByText(inputs[i], { exact: true })
        .waitFor();
      assert.equal(await turns.count(), i + 1);
      assert.equal(await feed.locator("[data-optimistic]").count(), 0);
      const turnId = await completed.getAttribute("data-turn-id");
      assert.ok(turnId && !turnIds.includes(turnId));
      turnIds.push(turnId);
      const launch = await acceptedTurn(turnId);
      report.sessionId ??= launch.sessionId;
      assert.equal(launch.sessionId, report.sessionId);
      if (!i) assert.equal(turnId, report.streaming.first);
      if (!i && report.retry) assert.equal(report.retry, launch.inputId);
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
    // Fail after claim, then change the visible history page. The Host must
    // reconstruct the same handoff on retry regardless of the view.
    if (handoffRetry) {
      const reload = order === "queue-handoff-reload";
      report.sessionId = "history-proof";
      report.nextInput = randomUUID();
      const selectHistory = async () => {
        await win.locator("aside").getByText(title, { exact: true }).first().click();
        await feed.getByText(reply, { exact: true }).waitFor();
        await feed.locator('[data-page="older"]').waitFor();
        assert.equal(await turns.count(), 10);
        await chat.locator('button[data-active-model="claude-code/sonnet"]').waitFor();
        await chat.getByText(/正在读取此会话的模型/).waitFor({ state: "hidden" });
      };
      const older = async () => {
        await feed.locator('[data-page="older"]').click();
        await feed.getByText("Question 1", { exact: true }).waitFor();
        assert.equal(await turns.count(), 12);
      };
      await selectHistory();
      if (reload) await older();
      const { generation } = await queue({ kind: "read" });
      blockReservation(true);
      await queue({
        kind: "enqueue", generation,
        item: { id: report.nextInput, inputId: report.nextInput, text: inputs[1] },
      });
      const retry = win.locator('[data-queued-unconfirmed="true"] button');
      await retry.waitFor();
      blockReservation(false);
      assert.equal((await queue({ kind: "read" })).items[0]?.retryable, true);
      await queuedReceipt();
      if (reload) {
        await win.reload();
        await selectHistory();
        assert.ok((await ports()).length > 1);
      } else await older();
      await retry.waitFor();
      await queuedReceipt();
      assert.equal((await cli.invocations()).length, 0);
      await retry.click();
      await feed.getByText(answers[1], { exact: true }).first().waitFor({ timeout: 23000 });
      const turnId = await turns.last().getAttribute("data-turn-id");
      await queuedReceipt(turnId);
      const executions = await cli.invocations();
      assert.equal(executions.length, 1);
      assert.equal(executions[0].expectedInputOccurrences, 1);
      // Host context comes from the latest ten committed turns, independent
      // of how many pages this particular window has loaded.
      assert.equal(executions[0].prompt.match(/USER: Question (\d+)/)?.[1], "3");
      assert.match(executions[0].prompt, /USER: Question 3[\s\S]*ASSISTANT: Result 3[\s\S]*USER: Question 4/);
      report.externalExecutions = executions.length;
      await fixture.assertWorker(app, { requireWorker: false });
      assert.deepEqual((await queue({ kind: "read" })).items, []);
      assert.deepEqual(delivered, []);
      console.log("PASS", order);
      return;
    }
    if (order.startsWith("draft-")) {
      // Exercise both an explicit choice and a fresh profile lookup.
      const pick = order === "draft-picked" || order === "draft-reconnect";
      const restart = order === "draft-reconnect" || order === "draft-discard";
      if (pick) await selectModel(conn.id);
      const panel = await openPrivatePanel();
      await panel.locator("textarea:visible").last().fill(privateQuestions[0]);
      const isOpen = (call) => call.method === "session-v2/sessions/openQuickChat";
      if (restart) {
        await box.fill(inputs[0]);
        await waitForAsyncFunction(
          app,
          () => globalThis.workbenchPorts[0].calls.some((c) => c.child && c.sameRef),
          null,
          { timeout: 10000 },
        );
        const [before] = await ports();
        const original = before.calls.find(isOpen);
        assert.ok(original?.child && original.sameRef);
        const selected = () =>
          win.evaluate(() =>
            globalThis.localStorage.getItem(
              "codeshell.selectedSession." + globalThis.codeshell.workbenchSlot,
            ),
          );
        assert.equal(await selected(), original.sessionId);
        await fixture.assertWorker(app, { requireWorker: false });
        // Only the utility process forked by this isolated app. Keep the
        // document, SDK, draft and private panel mounted throughout recovery.
        const pid = await app.evaluate(() => {
          const child = globalThis.workbenchHost;
          const id = child?.pid;
          if (!id || !child.kill()) throw Error("Could not stop fixture Host");
          return id;
        });
        await waitForAsyncFunction(
          app,
          (_, previous) =>
            globalThis.workbenchHost?.pid !== previous &&
            globalThis.workbenchPorts.length > 1 &&
            globalThis.workbenchPorts
              .at(-1)
              .calls.some((c) => c.method === "session-v2/sessions/list" && c.settled && !c.error),
          pid,
          { timeout: 23000 },
        );
        await box.waitFor();
        const after = (await ports()).at(-1);
        assert.equal(after.generation, before.generation);
        assert.equal(await selected(), original.sessionId);
        assert.equal(await box.inputValue(), inputs[0]);
        assert.equal(
          await panel.locator("textarea:visible").last().inputValue(),
          privateQuestions[0],
        );
        const restored = after.calls.filter(isOpen);
        assert.equal(restored.length, 1);
        assert.equal(restored[0].sessionId, original.sessionId);
        assert.equal(restored[0].child, original.child);
        assert.ok(restored[0].reattaching && restored[0].sameRef);
        assert.ok(![...before.calls, ...after.calls].some((c) => c.method === submit));
        await shot("recovered");
      }
      await button(panel, "发送").click();
      report.guarded = (await fixture.assertWorker(app)).workerCreated;
      const turn = panel.locator('[data-turn-status="completed"]').first();
      await turn.getByText(privateAnswers[0], { exact: true }).waitFor({ timeout: 23000 });
      const receipt = await acceptedTurn(await turn.getAttribute("data-turn-id"));
      const calls = (await ports()).flatMap((port) => port.calls);
      const parent = calls.find(isOpen);
      assert.equal(receipt.sessionId, parent?.child);
      assert.ok(parent?.sessionId && parent.sessionId !== receipt.sessionId);
      assert.equal(calls.filter((call) => call.method === submit).length, 1);
      assert.equal(
        calls.some((call) => call.method === "agent/run"),
        false,
      );
      assert.deepEqual(delivered, []);
      assert.deepEqual(privateCalls, [
        { turn: 0, model: pick ? "deepseek-v4-flash" : "deepseek-v4-pro", inherited: false },
      ]);
      assert.equal(await turns.count(), 0);
      await shot("quick-chat");
      if (order === "draft-reconnect") {
        output.resolve();
        finish.resolve();
        await button(chat, "发送").click();
        const main = feed.locator('[data-turn-status="completed"]').first();
        await main.getByText(answers[0], { exact: true }).waitFor({ timeout: 23000 });
        const accepted = await acceptedTurn(await main.getAttribute("data-turn-id"));
        assert.equal(accepted.sessionId, parent.sessionId);
        assert.deepEqual(delivered, [{ turn: 0, model: "deepseek-v4-flash" }]);
        assert.equal(
          (await ports()).flatMap((p) => p.calls).filter((c) => c.method === submit).length,
          2,
        );
      } else if (order === "draft-discard") {
        await win.locator('aside li button[aria-current="page"]').click({ button: "right" });
        await win.getByText("删除", { exact: true }).last().click();
        await button(win, "删除").click();
        await panel.waitFor({ state: "hidden" });
        const discards = (await ports())
          .at(-1)
          .calls.filter((c) => c.method === "session-v2/sessions/discardDraft");
        assert.equal(discards.length, 1);
        assert.equal(discards[0].sessionId, parent.sessionId);
        assert.ok(discards[0].settled && !discards[0].error);
        await assert.rejects(
          readFile(join(isolated.codeShellHome, "sessions", receipt.sessionId, "state.json")),
          { code: "ENOENT" },
        );
        assert.deepEqual(delivered, []);
      }
      console.log("PASS", order);
      return;
    }
    if (order === "history-first") {
      await visit(false);
      await button(history, "新会话").click();
      await history.waitFor({ state: "hidden" });
    }
    if (projectRetry) {
      await button(win, "在 Retry 中开始新对话").click();
      await box.waitFor();
    }
    await send(0);
    if (retryQueue) {
      const saved = await queue({ kind: "read" });
      assert.equal(saved.paused, true);
      blockReservation(true);
      await queue({ kind: "resume", ...queueFence(saved) });
      const retry = win.locator('[data-queued-unconfirmed="true"] button');
      await retry.waitFor();
      blockReservation(false);
      const pending = await queue({ kind: "read" });
      assert.equal(pending.items[0]?.retryable, true);
      const lost = await queuedReceipt();
      if (projectRetry) {
        assert.equal(lost.projectId, report.projectId);
        await app.evaluate(
          (_, params) => globalThis.fixtureRequest("session-v2/sessions/updateMeta", params),
          { hostId: lost.hostId, sessionId: peer, operationId: randomUUID(), pinned: true, customTitle: "Updated peer" },
        );
        const updated = win.locator("aside").getByText("Updated peer", { exact: true });
        await updated.waitFor();
        if (order === "queue-retry-reload") {
          await win.reload();
          await updated.waitFor();
          await retry.waitFor();
          assert.ok((await ports()).length > 1);
        }
      }
      await queuedReceipt();
      assert.deepEqual(delivered.map(d => d.turn), [0]);
      await retry.click();
      await feed.getByText(answers[1], { exact: true }).first().waitFor({ timeout: 23000 });
      const next = await turns.last().getAttribute("data-turn-id");
      await queuedReceipt(next);
      if (projectRetry) {
        const launches = (await readFile(launchesFile, "utf8")).trim().split("\n").map(l => JSON.parse(l));
        const sent = launches.filter(l => l.session === report.sessionId);
        assert.equal(sent.length, 2);
        // The new draft was appended to the initial peer list. On retry the
        // Host must see the peer's new title and pin, even after a reload.
        assert.deepEqual(sent[0].targets.slice().sort(), [peer, report.sessionId].sort());
        assert.equal(sent[0].updated, false);
        assert.deepEqual(sent[1].targets, [peer, report.sessionId]);
        assert.equal(sent[1].updated, true);
      }
      assert.deepEqual(delivered.map(d => d.turn), [0, 1]);
      assert.deepEqual((await queue({ kind: "read" })).items, []);
      await shot("retried");
      console.log("PASS", order);
      return;
    }
    if (order === "queue-restart") {
      const before = await fixture.assertWorker(app);
      const pid = await app.evaluate(() => {
        const child = globalThis.workbenchHost;
        const id = child?.pid;
        if (!id || !child.kill()) throw Error("Could not stop fixture Host");
        return id;
      });
      await waitForAsyncFunction(app, (_, previous) =>
        globalThis.workbenchHost?.pid !== previous && globalThis.workbenchPorts.length > 1 &&
        globalThis.workbenchPorts.at(-1).calls.some(c => c.method === "session-v2/sessions/queue" && c.settled && !c.error),
        pid, { timeout: 23000 });
      await chat.getByText(inputs[1], { exact: true }).first().waitFor();
      const restored = await queue({ kind: "read" });
      assert.equal(restored.paused, true);
      assert.equal(restored.items[0]?.inputId, report.nextInput);
      const launches = async () => (await ports()).flatMap(p => p.calls).filter(c => c.method === submit);
      assert.equal((await launches()).length, 1);
      await queue({ kind: "resume", ...queueFence(restored) });
      // The new utility process starts its own worker. Check its isolation
      // receipt before allowing that worker to receive any protocol input.
      await fixture.assertWorker(app, { minimumWorkers: before.spawned.length + 1 });
      await feed.getByText(answers[1], { exact: true }).first().waitFor({ timeout: 23000 });
      const next = await turns.last().getAttribute("data-turn-id");
      await queuedReceipt(next);
      assert.equal((await launches()).length, 1);
      assert.deepEqual(delivered.map(d => d.turn), [0, 1]);
      assert.deepEqual((await queue({ kind: "read" })).items, []);
      await shot("resumed");
      console.log("PASS", order);
      return;
    }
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
      [[4, 3]],
    );
    assert.ok(report.guarded);
    assert.equal(hello[0].version, 4);
    assert.ok(all("session-v2/sessions/list").some((c) => c.host === hello[0].host));
    assert.ok(all(open).some((c) => c.session === "history-proof" && c.host === hello[0].host));
    assert.ok(hello[0].host);
    assert.equal(all("agent/run").length, 0);
    const prepared = only("session-v2/sessions/prepareDraft");
    assert.equal(prepared.session, report.sessionId);
    const launches = all(submit);
    assert.equal(launches.length, 2);
    assert.ok(all("session-v2/sessions/runtimeCapabilities").length > 0);
    assert.deepEqual(launches.map(call => call.channel), ["work", "work"]);
    const [create, next] = launches;
    assert.deepEqual(
      launches.map((c) => c.turnId),
      turnIds,
    );
    assert.ok(create.inputId && next.inputId && next.inputId !== create.inputId);
    const checks = all(lookup);
    assert.equal(checks.length, launches.length);
    assert.ok(calls.indexOf(prepared) < calls.indexOf(checks[0]));
    assert.ok(
      calls
        .slice(0, calls.indexOf(checks[1]))
        .some((c) => c.method === open && c.session === report.sessionId),
    );
    for (const [turn, launch] of launches.entries()) {
      const check = checks[turn];
      assert.ok(calls.indexOf(check) < calls.indexOf(launch));
      assert.equal(check.status, "missing");
      assert.equal(launch.model, expected[turn]);
      for (const c of [check, launch]) {
        assert.equal(c.hostId, hello[0].host);
        assert.equal(c.projectId, "session-v2:unassigned");
        assert.equal(c.sessionId, report.sessionId);
        assert.equal(c.inputId, launch.inputId);
        assert.equal(c.operationId, launch.inputId);
      }
    }
    const edits = all("session-v2/sessions/updateSettings");
    assert.deepEqual(
      edits.map((c) => c.model),
      switchModel ? ["control"] : [],
    );
    if (switchModel) assert.ok(calls.indexOf(edits[0]) < calls.indexOf(checks[1]));
    assert.ok(all(subscribe).length);
    assert.ok(
      all(subscribe).every(
        (c) => c.sessionId === report.sessionId && c.hostId === hello[0].host && !c.error,
      ),
    );
    const registered = only("host/workSessionRegistered");
    assert.equal(registered.sessionId, report.sessionId);
    // An accepted receipt can trigger a read before the registration notice
    // arrives. Both must follow the first submission to this session.
    assert.ok(calls.indexOf(registered) > calls.indexOf(create));
    assert.ok(
      all(open)
        .filter((c) => c.sessionId === report.sessionId)
        .every((c) => calls.indexOf(c) > calls.indexOf(create) && (!c.error || c.error === -32012)),
    );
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
    if (order === "chat-first") {
      // B-01: the Host's terminal receipt alone does not prove that a reply was painted.
      const panel = await openPrivatePanel();
      const privateFeed = panel.locator("[data-session-feed]");
      let child;
      for (const [i, question] of privateQuestions.entries()) {
        await panel.locator("textarea:visible").last().fill(question);
        await button(panel, "发送").click();
        const completed = privateFeed.locator('[data-turn-status="completed"]').nth(i);
        await completed
          .locator('[data-item-type="agentMessage"]')
          .getByText(privateAnswers[i], { exact: true })
          .waitFor({ timeout: 23000 });
        await completed
          .locator('[data-item-type="userMessage"]')
          .getByText(question, { exact: true })
          .waitFor();
        const receipt = await acceptedTurn(await completed.getAttribute("data-turn-id"));
        child ??= receipt.sessionId;
        assert.notEqual(child, report.sessionId);
        assert.equal(receipt.sessionId, child);
        assert.equal(await privateFeed.locator("[data-turn-id]").count(), i + 1);
        assert.equal(await privateFeed.locator("[data-optimistic]").count(), 0);
      }
      const submissions = (await ports())[0].calls.filter((call) => call.method === submit);
      assert.equal(submissions.length, inputs.length + privateQuestions.length);
      assert.deepEqual(
        privateCalls,
        privateQuestions.map((_, turn) => ({
          turn,
          model: delivered[1].model,
          inherited: true,
        })),
      );
      for (const text of [...privateQuestions, ...privateAnswers]) {
        assert.equal(await privateFeed.getByText(text, { exact: true }).count(), 1);
        assert.equal(await chat.getByText(text, { exact: true }).count(), 0);
      }
      for (const text of [...inputs, ...answers])
        assert.equal(await privateFeed.getByText(text, { exact: true }).count(), 0);
      assert.equal(await turns.count(), 2);
      await shot("quick-chat");
    }
    console.log("PASS", order);
  } catch (e) {
    if (win) await shot("failure").catch(() => {});
    throw e;
  } finally {
    output.resolve();
    finish.resolve();
    if (app)
      await app
        .evaluate(() => {
          globalThis.draftGate.armed = false;
          globalThis.draftGate.release();
        })
        .catch(() => {});
    if (app) report.ports = await app.evaluate(() => globalThis.workbenchPorts).catch(() => []);
    await writeFile(join(evidence, order + ".json"), JSON.stringify(report, null, 2));
    await app?.close();
    await model?.close();
    await isolated.cleanup();
  }
}
const failures = [];
const orders = [
  "queue-restart",
  "queue-retry",
  "queue-retry-reload",
  "queue-retry-unassigned",
  "queue-handoff",
  "queue-handoff-reload",
  "draft-reconnect",
  "draft-discard",
  "draft-picked",
  "draft-default",
  "chat-first",
  "history-first",
];
if (process.argv[3]) assert.ok(orders.includes(process.argv[3]));
for (const order of process.argv[3] ? [process.argv[3]] : orders)
  await exercise(order).catch((e) => {
    console.error(order, e);
    failures.push(e);
  });
assert.equal(failures.length, 0);
