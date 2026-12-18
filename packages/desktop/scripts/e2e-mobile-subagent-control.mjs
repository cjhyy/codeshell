/* global window */
import { createWorkbenchDraft } from "./workbench-session-fixture.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, writeFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-mobile-child-");
const projectId = "library";
let application, socket, provider;
const firstChild = Promise.withResolvers();
const directed = Promise.withResolvers();
const releases = [Promise.withResolvers(), Promise.withResolvers()];
let phase = "starting Electron";
async function deadline(work) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out " + phase)), 20000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
try {
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  const path = join(isolated.home, "library");
  await mkdir(path);
  const cwd = await realpath(path);
  const chapter = join(cwd, "chapter.txt");
  await writeFile(chapter, "The reading club meets on Saturday.");
  let started = false;
  provider = await startMockProviderServer({
    async scriptResponse(body) {
      const content = JSON.stringify(body.messages);
      if (content.includes("GROUP_PARENT_READING")) {
        if (!started) {
          started = true;
          return {
            toolCall: {
              id: "call_reader",
              toolName: "Agent",
              args: {
                description: "Read a chapter",
                prompt: "CHILD_BOOK_REPORT",
                run_in_background: true,
              },
            },
          };
        }
        return { text: "The reading group has its notes." };
      }
      if (content.includes("PHONE_DIRECTION_INDEX")) {
        directed.resolve();
        await releases[1].promise;
        return { text: "The index is ready." };
      }
      if (content.includes("CHILD_BOOK_REPORT")) {
        firstChild.resolve();
        await releases[0].promise;
        return { toolCall: { id: "read_chapter", toolName: "Read", args: { file_path: chapter } } };
      }
      return { text: "Reading notes" };
    },
  });
  await mkdir(join(isolated.codeShellHome, "desktop"), { recursive: true });
  await writeFile(
    join(isolated.codeShellHome, "desktop", "projects.json"),
    JSON.stringify({
      version: 2,
      projects: [
        {
          id: projectId,
          name: "Reading room",
          primaryRootId: "root",
          roots: [{ id: "root", name: "Library", path: cwd, canonicalIdentity: cwd, addedAt: 1 }],
          createdAt: 1,
          updatedAt: 1,
          lastOpenedAt: 1,
          revision: 1,
        },
      ],
    }),
  );
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      credentials: [
        { id: "local-key", catalogId: "deepseek", apiKey: "synthetic", baseUrl: provider.baseUrl },
      ],
      modelConnections: [
        {
          id: "reading",
          catalogId: "deepseek",
          tag: "text",
          model: "deepseek-v4-flash",
          credentialId: "local-key",
        },
      ],
      defaults: { text: "reading" },
    }),
    { mode: 0o600 },
  );
  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: provider.origin,
  });
  const bootstrap = join(isolated.home, "loopback.cjs");
  await writeFile(
    bootstrap,
    'require("node:os").networkInterfaces = () => ({}); require("node:module").syncBuiltinESMExports();',
  );
  application = await launchCodeShellElectron({
    ...isolated,
    appDir,
    mainEntry: fixture.mainEntry,
    env: { ...fixture.env, CODESHELL_E2E_MOCK_KEYCHAIN: "1" },
    mainBootstrap: bootstrap,
  });
  const page = await findCodeShellWindow(application);
  await page.evaluate(() =>
    window.codeshell.onDesktopHostStatus((state) => {
      window.childFixtureHost = state;
    }),
  );
  await page.waitForFunction(() => window.childFixtureHost === "ready");
  const url = new URL(
    (await page.evaluate(() => window.codeshell.mobileRemote.start({ mode: "lan" }))).pairingUrl,
  );
  assert.equal(url.hostname, "127.0.0.1");
  socket = new WebSocket(`ws://${url.host}/ws`);
  const messages = [];
  socket.addEventListener("message", ({ data }) => messages.push(JSON.parse(data)));
  const send = (event) => socket.send(JSON.stringify(event));
  const receive = async (type, requestId) => {
    for (let i = 0; i < 400; i++) {
      const index = messages.findIndex(
        (event) => event.type === type && (!requestId || event.requestId === requestId),
      );
      if (index >= 0) return messages.splice(index, 1)[0];
      await delay(25);
    }
    throw Error(
      `Missing ${type} (${requestId ?? ""}) during ${phase}: ${messages
        .map((m) => m.type)
        .slice(-15)
        .join(",")}`,
    );
  };
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  send({
    type: "pair.complete",
    name: "Reading phone",
    token: url.searchParams.get("pairing"),
    secretHash: "synthetic-reading-device",
  });
  await receive("pair.ok");
  phase = "starting the live reader";
  const parent = await createWorkbenchDraft(page, projectId);
  await page.evaluate(
    ({ parent, projectId, cwd }) => {
      window.childFixtureRun = window.codeshell.run("GROUP_PARENT_READING", {
        sessionId: parent,
        projectId,
        cwd,
        clientMessageId: "reading-turn",
      });
    },
    { parent, projectId, cwd },
  );
  await fixture.assertWorker(application);
  await deadline(firstChild.promise);
  send({ type: "session.select", sessionId: parent });
  phase = "looking up the live reader";
  let child, control;
  for (let i = 0; i < 40 && !control; i++) {
    const requestId = "children-" + i;
    send({ type: "session.subagents", sessionId: parent, requestId });
    const list = await receive("session.subagents.ok", requestId);
    child = list.agents[0]?.sessionId;
    if (child) {
      send({
        type: "session.subagentTranscript",
        parentSessionId: parent,
        sessionId: child,
        requestId,
      });
      control = (await receive("session.subagentTranscript.ok", requestId)).control;
    }
    if (!control) await delay(100);
  }
  assert.ok(child && control?.canGuide, "The selected parent must expose the actual live child");
  const command = (action, requestId, attempt, extra = {}) => {
    send({
      type: "session.subagentControl",
      parentSessionId: parent,
      sessionId: child,
      requestId,
      attempt,
      action,
      ...extra,
    });
    return receive("session.subagentControl.ok", requestId);
  };
  phase = "delivering one direction";
  assert.equal(
    (await command("guide", "guide", control.attempt, { prompt: "PHONE_DIRECTION_INDEX" })).status,
    "queued",
  );
  assert.equal(
    (await command("guide", "duplicate", control.attempt, { prompt: "PHONE_DIRECTION_INDEX" }))
      .status,
    "stale",
  );
  releases[0].resolve();
  await deadline(directed.promise);
  phase = "stopping the same reader";
  send({
    type: "session.subagentTranscript",
    parentSessionId: parent,
    sessionId: child,
    requestId: "inspect",
  });
  const refreshed = await receive("session.subagentTranscript.ok", "inspect");
  assert.ok(refreshed.control);
  assert.equal((await command("stop", "stop", refreshed.control.attempt)).status, "stopping");
  releases[1].resolve();
  const final = await deadline(page.evaluate(() => window.childFixtureRun));
  assert.equal(final.reason, "completed");
  send({
    type: "session.subagentTranscript",
    parentSessionId: parent,
    sessionId: child,
    requestId: "finished",
  });
  assert.equal((await receive("session.subagentTranscript.ok", "finished")).control, undefined);
  console.log(
    "PASS: a paired phone guided the live child once, the provider received the direction, and stopping that child let its parent finish.",
  );
} finally {
  releases.forEach((gate) => gate.resolve());
  socket?.close();
  try {
    await application?.close();
  } finally {
    await provider?.close();
    await isolated.cleanup();
  }
}
