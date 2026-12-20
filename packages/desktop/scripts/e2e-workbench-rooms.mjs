/* global window */
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadReaderDocument } from "./workbench-session-fixture.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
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
  await loadReaderDocument(win);
  await win.evaluate(() =>
    window.codeshell.onDesktopHostStatus((status) => {
      window.__roomsHostStatus = status;
      if (status === "reconnecting") window.__roomsHostRestarted = true;
    }),
  );
  await win.waitForFunction(() => window.__roomsHostStatus === "ready");
  // First exercise an editable target. Once linked below, its observe-only
  // mode deliberately has no permission escalation dialog.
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
      const denied = await ccRoom.respondApproval(id, "missing-turn", "absent", {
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
  assert.ok(dialogs[0].title.includes("全放行"));
  assert.ok(dialogs[0].detail.includes(sessionId));
  assert.ok(result.rejectedModeChange.includes("全放行未获批准"));
  assert.equal(result.observed.status, "observing");
  assert.ok(result.rejectedTakeover.includes("linked session transcript was not found"));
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
      return ccRoom.openLinkedSession(sessionId, cwd, "codex");
    },
    { cwd, sessionId },
  );
  assert.equal(linked.status, "observing");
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
          id: "observed-reply",
          role: "assistant",
          content: [{ type: "output_text", text: suffix }],
        },
      },
      { type: "event_msg", payload: { type: "task_complete" } },
    ]
      .map((item) => JSON.stringify(item) + "\n")
      .join(""),
  );
  await win.waitForFunction(() => window.__roomsHostStatus === "ready");
  await win.evaluate(
    ({ sessionId, cwd }) => window.codeshell.ccRoom.openLinkedSession(sessionId, cwd, "codex"),
    { sessionId, cwd },
  );
  await win.evaluate(
    () =>
      new Promise((resolve, reject) => {
        window.__stopReader = window.codeshell.sessionV3.listen(async (event) => {
          if (event.type !== "ready") return;
          const hello = await event.request("initialize", {
            sessionVersions: [3],
            inputReceipts: true,
            ordinaryInput: true,
          });
          if (!hello.ok) return reject(Error(String(hello.code)));
          window.__readRoom = (sessionId) =>
            event.request("session-v2/items/list", { hostId: hello.result.hostId, sessionId });
          resolve();
        });
      }),
  );
  const restored = await win.waitForFunction(
    async ({ sessionId, suffix }) => {
      const page = await window.__readRoom(sessionId);
      if (!page.ok) return false;
      const matches = page.result.data.filter(
        (item) => item.type === "agentMessage" && item.text.text === suffix,
      );
      return matches.some((item) => item.final) && matches.map((item) => item.itemId);
    },
    { sessionId: "room-" + linked.roomId, suffix },
  );
  assert.deepEqual(await restored.jsonValue(), ["observed-reply"]);
  await win.evaluate(async (roomId) => {
    window.__stopReader();
    await window.codeshell.ccRoom.closeSession(roomId);
  }, linked.roomId);
  const replacement = await app.evaluate(
    ({ app }) =>
      app
        .getAppMetrics()
        .find((entry) => entry.type === "Utility" && entry.name === "CodeShell Desktop Host")?.pid,
  );
  assert.ok(replacement && replacement !== originalHost);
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
