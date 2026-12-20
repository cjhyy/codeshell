/* global window */
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import { loadReaderDocument } from "./workbench-session-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
  waitForAsyncFunction,
} from "./electron-harness.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-workbench-rooms-");
const cwd = join(isolated.codeShellHome, "no-repo");
const root = join(isolated.userDataDir, "mobile-remote", "rooms");
const id = "room_fixture_observed";
const sessionId = "24681111-2222-4333-8444-555555555555";
let app;
try {
  await mkdir(cwd, { recursive: true });
  await mkdir(join(root, id), { recursive: true });
  const sessions = join(isolated.home, ".codex", "sessions", "2026", "07", "22");
  await mkdir(sessions, { recursive: true });
  const transcript = join(sessions, `rollout-2026-07-22T00-00-00-${sessionId}.jsonl`);
  await writeFile(
    transcript,
    JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd } }) + "\n",
  );
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedViewOnlyWorkbench(isolated);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({ autoUpdates: false }),
  );
  const now = Date.now();
  const meta = {
    id,
    name: "Observed history",
    cwd,
    kind: "codex",
    permissionMode: "default",
    linkedSessionMode: "observe-only",
    createdAt: now,
    lastActiveAt: now,
  };
  await writeFile(join(root, id, "room.json"), JSON.stringify(meta));
  const historyFile = join(root, id, "messages.jsonl");
  const lines =
    [1, 2, 3]
      .map((seq) =>
        JSON.stringify({ seq, ts: now + seq, from: "user", type: "text", text: "fixture " + seq }),
      )
      .join("\n") + "\n";
  await writeFile(historyFile, lines);

  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: "http://127.0.0.1:9",
  });
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: fixture.env,
    mainEntry: fixture.mainEntry,
  });
  const win = await findCodeShellWindow(app);
  // The room view reads the room Session through the one v3 reader a document
  // may hold; take it here instead of the workbench UI.
  await loadReaderDocument(win);
  await win.evaluate(() => {
    window.codeshell.onDesktopHostStatus((status) => {
      window.__roomsHostStatus = status;
      if (status === "reconnecting") window.__roomsHostRestarted = true;
    });
    window.codeshell.sessionV3.listen((event) => {
      // A restarted Host binds a new port: drop the old reader until it is ready.
      if (event.type !== "ready") return void (window.__roomSession = undefined);
      const hello = event.request("initialize", {
        sessionVersions: [3],
        inputReceipts: true,
        ordinaryInput: true,
      });
      window.__roomSession = { request: event.request, hello };
    });
    // Every agent message text of one room Session, read like the room view does.
    window.__roomSessionTexts = async (roomId) => {
      const { request, hello } = window.__roomSession;
      const greeting = await hello;
      if (!greeting.ok) throw Error("Session v3 initialize failed: " + greeting.code);
      const address = { hostId: greeting.result.hostId, sessionId: "room-" + roomId };
      const opened = await request("session-v2/sessions/open", address);
      if (!opened.ok) throw Error("Room Session open failed: " + opened.code);
      const texts = [];
      for (const { turnId } of opened.result.turns) {
        let cursor;
        do {
          const page = await request("session-v2/items/list", { ...address, turnId, cursor });
          if (!page.ok) throw Error("Room Session items failed: " + page.code);
          for (const item of page.result.data)
            if (item.type === "agentMessage") texts.push(item.text.text);
          cursor = page.result.nextCursor;
        } while (cursor);
      }
      return texts;
    };
  });
  await win.waitForFunction(() => window.__roomsHostStatus === "ready" && !!window.__roomSession);
  await app.evaluate(({ dialog }) => {
    globalThis.__roomDialogs = [];
    dialog.showMessageBox = async (owner, options) => {
      globalThis.__roomDialogs.push({
        owner: owner.webContents.id,
        title: options.title,
        detail: options.detail,
      });
      return { response: options.cancelId, checkboxChecked: false };
    };
  });
  const result = await win.evaluate(
    async ({ id, cwd, sessionId }) => {
      const { rooms, ccRoom } = window.codeshell;
      const rejectedModeChange = await ccRoom
        .openSession(sessionId, cwd, "bypassPermissions", "codex")
        .then(
          () => null,
          (error) => String(error),
        );
      const observed = await rooms.open(id);
      const rejectedTakeover = await ccRoom
        .takeOverLinkedSession(id, "missing-fixture-thread", cwd, "codex")
        .then(
          () => null,
          (error) => String(error),
        );
      const send = await rooms.send(id, "observe-only");
      const ccSend = await ccRoom.send(id, "observe-only");
      const denied = await ccRoom.respondApproval(id, "absent", {
        behavior: "deny",
        message: "fixture",
      });
      const settings = await ccRoom.settingsState(id);
      const created = await rooms.create({
        cwd,
        name: "Created in workbench",
        kind: "codex",
        permissionMode: "default",
      });
      await rooms.close(created.id);
      await ccRoom.closeSession(id);
      const list = await rooms.list();
      const reopened = await rooms.open(id);
      return {
        observed,
        rejectedModeChange,
        rejectedTakeover,
        send,
        ccSend,
        denied,
        settings,
        created,
        list,
        reopened,
      };
    },
    { id, cwd, sessionId },
  );
  const owner = (await app.browserWindow(win)).evaluate((window) => window.webContents.id);
  const dialogs = await app.evaluate(() => globalThis.__roomDialogs);
  assert.equal(dialogs.length, 1, result.rejectedModeChange);
  assert.equal(dialogs[0].owner, await owner);
  assert.match(dialogs[0].title, /全放行/);
  assert.ok(dialogs[0].detail.includes(sessionId));
  assert.match(result.rejectedModeChange, /全放行未获批准/);
  assert.equal(result.observed.status, "observing");
  assert.match(result.rejectedTakeover, /linked session transcript was not found/);
  assert.equal(result.send, false);
  assert.equal(result.ccSend, false);
  assert.equal(result.denied, false);
  assert.ok(
    result.settings.observing &&
      result.list.some((room) => room.id === id && room.observing && !room.open) &&
      result.list.some((room) => room.id === result.created.id && !room.open),
  );
  assert.equal(result.reopened.status, "observing");
  const persisted = JSON.parse(await readFile(join(root, result.created.id, "room.json"), "utf8"));
  assert.equal(persisted.name, "Created in workbench");
  assert.equal(persisted.cwd, cwd);
  assert.equal(await readFile(historyFile, "utf8"), lines);
  const linked = await win.evaluate(
    async ({ cwd, sessionId }) => {
      const { ccRoom } = window.codeshell;
      const linked = await ccRoom.openLinkedSession(sessionId, cwd, "codex");
      const subscription = await ccRoom.subscribeTranscript(
        linked.roomId,
        cwd,
        sessionId,
        "codex",
        50,
      );
      return { ...linked, subscription };
    },
    { cwd, sessionId },
  );
  assert.equal(linked.status, "observing");
  assert.equal(linked.subscription.active, true);
  const originalHost = await app.evaluate(({ app }) => {
    const hosts = app
      .getAppMetrics()
      .filter((entry) => entry.type === "Utility" && entry.name === "CodeShell Desktop Host");
    if (hosts.length !== 1) throw Error("Expected exactly one isolated Desktop Host");
    process.kill(hosts[0].pid, "SIGKILL");
    return hosts[0].pid;
  });
  await win.waitForFunction(() => window.__roomsHostRestarted);
  const suffix = "transcript message during Host restart";
  await appendFile(
    transcript,
    [
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: suffix }],
        },
      },
      { type: "event_msg", payload: { type: "task_complete" } },
    ]
      .map((item) => JSON.stringify(item) + "\n")
      .join(""),
  );
  // The preload re-follows the transcript on the new Host, which writes the
  // new record into the room Session the view reads.
  await waitForAsyncFunction(
    win,
    async ({ roomId, suffix }) =>
      !!window.__roomSession &&
      (await window.__roomSessionTexts(roomId).catch(() => [])).includes(suffix),
    { roomId: linked.roomId, suffix },
  );
  const replacement = await app.evaluate(
    ({ app }) =>
      app
        .getAppMetrics()
        .find((entry) => entry.type === "Utility" && entry.name === "CodeShell Desktop Host")?.pid,
  );
  assert.ok(replacement && replacement !== originalHost);
  const restored = await win.evaluate(async (roomId) => {
    const texts = await window.__roomSessionTexts(roomId);
    await window.codeshell.ccRoom.unsubscribeTranscript(roomId);
    return texts;
  }, linked.roomId);
  assert.deepEqual(
    restored.filter((text) => text === suffix),
    [suffix],
  );
  await fixture.assertWorker(app, { requireWorker: false });
  console.log(
    "PASS workbench Room routes and linked transcript recovery across a real Host restart",
  );
} finally {
  try {
    await app?.close();
  } finally {
    await isolated.cleanup();
  }
}
