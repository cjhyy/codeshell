/* Actual companion renderer → production chat IPC → actual Pet worker.
 * Replies come only from a local mock model. This does not certify CUA input
 * or compositor visibility. Build Desktop first, then use the isolated runner:
 * node scripts/run-isolated-node-smoke.mjs --private-keyring packages/desktop/scripts/e2e-mimi-companion-chat.mjs
 * --keep-open retains this owned application for manual native/CUA checks.
 */
/* global window, document */
import assert from "node:assert/strict";
import { access, appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  assertOfflinePluginBootstrapHeld,
  captureRendererErrors,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  waitForAsyncFunction,
} from "./electron-harness.mjs";
import { watchElectronTestProcess } from "./electron-test-watchdog.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

assert.equal(process.platform, "darwin", "The current desktop companion requires macOS");
assert.equal(
  process.env.CODE_SHELL_TEST_HOME,
  join(process.env.HOME, ".code-shell"),
  "Use scripts/run-isolated-node-smoke.mjs so the fixture never inherits provider credentials",
);
const args = process.argv.slice(2);
const flags = new Set();
const options = new Map();
for (let index = 0; index < args.length; index++) {
  const flag = args[index];
  if (["--keep-open", "--right-display"].includes(flag)) {
    assert.ok(!flags.has(flag), `Duplicate ${flag}`);
    flags.add(flag);
  } else {
    assert.ok(["--receipt", "--cua-driver"].includes(flag), `Unknown option ${flag}`);
    const value = args[++index];
    assert.ok(value && !value.startsWith("--") && !options.has(flag), `Missing value for ${flag}`);
    options.set(flag, resolve(value));
  }
}
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
for (const file of [
  "out/main/index.mjs",
  "out/preload/mimi-companion.cjs",
  "out/renderer/mimi-companion.html",
])
  await access(join(appDir, file)).catch(() => {
    throw Error(`Missing ${file}; build the workspace and Desktop before this acceptance run`);
  });
const isolated = await makeIsolatedElectronHome("codeshell-companion-chat-");
const receiptPath = options.get("--receipt") ?? join(appDir, "out", `mimi-chat-${Date.now()}.json`);
const receipt = {
  schemaVersion: 1,
  model: "local mock provider; no real model credentials",
  boundary:
    "Production app, companion, chat IPC and worker; scripted DOM interaction is not native hit testing or CUA/compositor acceptance",
  home: isolated.home,
  userData: isolated.userDataDir,
  passed: false,
  checks: [],
};
let model, app, monitor, guardTimer, stdin;
let main;
let mainStderr = "";
let guardRunning = false;
let guardFailure;
let verifiedWorkers = "";
let guardWork = Promise.resolve();
let stopKeepingOpen;
const rendererErrors = [];
const put = async (path, value) => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(value, null, 2), { mode: 0o600 });
};
const bounded = async (promise, ms, label) => {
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
};
const requestStop = () => stopKeepingOpen?.();
process.on("SIGINT", requestStop);
process.on("SIGTERM", requestStop);

try {
  const expiredAt = Date.now() - 15 * 60_000;
  const scheduledIds = [
    "rule-00000000-0000-4000-8000-000000000011",
    "rule-00000000-0000-4000-8000-000000000012",
  ];
  const ruleFile = join(isolated.userDataDir, "pet", "rules.json");
  await put(ruleFile, {
    version: 1,
    rules: scheduledIds.map((id, index) => ({
      id,
      version: 1,
      origin: "user",
      createdBy: "follow-up",
      when: { kind: "schedule", at: expiredAt, timezone: "UTC", missedPolicy: "skip" },
      then: {
        mode: "remind",
        title: "Synthetic expired reminder",
        text: "This private fixture must never deliver.",
      },
      wake:
        index === 0
          ? { occurrence: expiredAt, status: "scheduled" }
          : { occurrence: expiredAt, status: "claimed", claimedAt: expiredAt },
      attention: "always",
      channel: "desktop",
      target: { kind: "owner" },
      state: "active",
      createdAt: expiredAt - 1000,
      updatedAt: expiredAt,
    })),
    quarantine: [],
  });
  const recordedWakes = async () => {
    const state = JSON.parse(await readFile(ruleFile, "utf8"));
    return scheduledIds.map((id) => state.rules.find((rule) => rule.id === id)?.wake);
  };
  // Previous clients keep their pending receipts in the same userData file.
  const binding = {
    channel: "fixture",
    target: "synthetic-private-chat",
    senderId: "synthetic-owner",
  };
  // Older clients persist the brief day and the quota used by the heartbeat.
  const currentLocalDay = () => {
    const date = new Date();
    return Math.floor((date.getTime() - date.getTimezoneOffset() * 60_000) / 86_400_000);
  };
  const localDay = currentLocalDay();
  await put(join(isolated.userDataDir, "pet", "proactive.json"), {
    version: 1,
    briefs: { morning: { sentAt: expiredAt, day: localDay } },
    heartbeat: { day: localDay, lastAt: expiredAt, judged: 8, said: 4, seen: ["fixture"] },
  });
  const bellFile = join(isolated.userDataDir, "pet", "attention-receipts.json");
  const bellRows = async () => JSON.parse(await readFile(bellFile, "utf8"));
  const oldBell = "local-user\0old-work\0old-request\0pending";
  const freshBell = "local-user\0fresh-work\0fresh-request\0pending";
  await put(bellFile, [{ key: oldBell, state: "suppressed-active", at: 17 }]);
  const routesFile = join(isolated.userDataDir, "pet", "conversation-session-routes.json");
  const boundId = "synthetic-session-route";
  await put(routesFile, {
    version: 1,
    revision: 1,
    routes: [
      {
        schemaVersion: 1,
        id: boundId,
        routeKey: ["im:fixture", binding.target, binding.senderId].join(String.fromCharCode(0)),
        ...binding,
        sessionId: "mimi-follow-up-fixture",
        sessionTitle: "Fixture bound session",
        mode: "bound",
        origin: "enter",
        status: "active",
        revision: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 60 * 60_000,
      },
    ],
  });
  const storedBinding = async () =>
    JSON.parse(await readFile(routesFile, "utf8")).routes.find((row) => row.id === boundId);
  const noticeFile = join(isolated.userDataDir, "pet", "notices.json");
  const pendingId = "notice-00000000-0000-4000-8000-000000000099";
  await put(noticeFile, {
    version: 1,
    dedupe: [],
    quarantine: [],
    records: [
      {
        id: pendingId,
        kind: "session.done",
        priority: "P1",
        dedupeKey: "synthetic-expired:done",
        sessionId: "synthetic-expired",
        ruleIds: [],
        facts: { title: "Expired fixture" },
        createdAt: expiredAt,
        expiresAt: expiredAt,
        delivery: {
          status: "queued",
          key: "0".repeat(24),
          channel: "fixture-offline",
          attempts: 1,
          at: expiredAt,
        },
      },
    ],
  });
  const readExpiredReceipt = async () =>
    JSON.parse(await readFile(noticeFile, "utf8"))
      .records.filter((record) => record.id === pendingId)
      .map((row) => row.delivery);
  const followUpSession = "mimi-follow-up-fixture";
  const followUpDir = join(isolated.codeShellHome, "sessions", followUpSession);
  const followUpText = "Choose the synthetic fixture color";
  await put(join(followUpDir, "state.json"), {
    sessionId: followUpSession,
    parentSessionId: null,
    origin: "desktop",
    status: "completed",
    cwd: isolated.home,
    title: "Synthetic completed session",
  });
  // Transcript records are one JSON object per physical line.
  await writeFile(
    join(followUpDir, "transcript.jsonl"),
    JSON.stringify({
      type: "message",
      data: { role: "assistant", content: "Which synthetic fixture color should we choose?" },
    }) + "\n",
  );
  const summaryRequest = (body) =>
    body.messages?.some(
      (message) =>
        message.role === "system" && JSON.stringify(message.content).includes("FOLLOW_UP:"),
    );
  model = await startMockProviderServer({
    scriptResponse: (body) =>
      summaryRequest(body)
        ? { text: "FOLLOW_UP: " + followUpText }
        : body.messages?.some(
              (message) =>
                message.role === "system" && JSON.stringify(message.content).includes("事件档案"),
            )
          ? {
              text: JSON.stringify({
                title: "Synthetic topic",
                summary: "Two local test turns",
                memories: ["Mimi synthetic closure preference"],
              }),
            }
          : undefined,
  });
  const fixture = await prepareConfinedElectronFixture({ appDir, isolated, origin: model.origin });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  const externalId = "c1234567-0000-4000-8000-0123456789ab";
  const today = new Date().toISOString().slice(0, 10);
  const rollout = join(
    isolated.home, ".codex", "sessions", ...today.split("-"),
    `rollout-${today}T10-00-00-${externalId}.jsonl`,
  );
  await mkdir(dirname(rollout), { recursive: true });
  await writeFile(rollout, [
    { type: "session_meta", payload: { id: externalId, cwd: isolated.home, originator: "codex_cli_rs" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Summarize the fixture" }] } },
    { type: "event_msg", payload: { type: "task_started" } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  await put(join(isolated.codeShellHome, "settings.json"), {
    pet: { externalSessions: { visible: { codex: true } } },
    autoUpdates: false,
    featureFlags: { computer_use_cua_global: options.has("--cua-driver") },
    credentials: [
      { id: "local-mock", catalogId: "deepseek", apiKey: "synthetic", baseUrl: model.baseUrl },
    ],
    modelConnections: [
      {
        id: "local-mock",
        catalogId: "deepseek",
        tag: "text",
        model: "deepseek-v4-flash",
        credentialId: "local-mock",
      },
    ],
    defaults: { text: "local-mock" },
  });
  app = await launchCodeShellElectron(
    {
      appDir,
      home: isolated.home,
      userDataDir: isolated.userDataDir,
      mainEntry: fixture.mainEntry,
      env: {
        ...fixture.env,
        ...(options.has("--cua-driver")
          ? { CODESHELL_CUA_DRIVER_PATH: options.get("--cua-driver") }
          : {}),
      },
      runtimeTimeoutMs: flags.has("--keep-open") ? 31 * 60_000 : 180_000,
    },
    {
      watch: (child, settings) => (monitor = watchElectronTestProcess(child, settings)),
    },
  );
  receipt.mainPid = app.process().pid;
  app.process().stderr?.on("data", (data) => {
    mainStderr = (mainStderr + data.toString()).slice(-12_000);
  });
  await findCodeShellWindow(app);
  main = app.windows().find((page) => {
    const url = new URL(page.url());
    return url.pathname.endsWith("/renderer/index.html") && !url.searchParams.has("popout");
  });
  assert.ok(main, "Actual production workbench was not found");
  rendererErrors.push(captureRendererErrors(main));
  await main.waitForFunction(() => !!window.codeshell?.computerUse && !!window.codeshell?.pet);
  // A fresh profile may display the repository trust dialog. Dismiss through
  // its real read-only choice so focus is not trapped above the Mimi page.
  const trust = main.getByRole("button", { name: /仅查看|View only/i });
  if (
    await trust.waitFor({ state: "visible", timeout: 5_000 }).then(
      () => true,
      () => false,
    )
  )
    await trust.click();
  const followUp = await waitForAsyncFunction(
    main,
    async (id) => (await window.codeshell.pet.getSummaries()).find((row) => row.sessionId === id),
    followUpSession,
  );
  assert.equal(followUp.text, followUpText);
  const cached = JSON.parse(
    await readFile(join(isolated.userDataDir, "pet", "summaries.json"), "utf8"),
  );
  assert.equal(cached.version, 2);
  assert(
    cached.entries.some((row) => row.sessionId === followUpSession && row.text === followUpText),
  );
  assert.equal(model.requests.filter(({ body }) => summaryRequest(body)).length, 1);
  const readExternal = async ({ id, state }) => {
    const recent = await window.codeshell.pet.getRecentSessions({ sinceDays: 1 });
    const row = recent.sessions.find((session) => session.sessionId === id && session.source === "codex");
    if (state === "absent") return !recent.sources.codex.enabled && !row;
    return row && (state === "running" ? row.status === "running" : row.status === undefined);
  };
  assert(!(await main.evaluate(async (id) =>
    (await window.codeshell.pet.getSnapshot()).sessions.some((row) => row.agentSessionId === id),
    externalId,
  )), "External CLI history is only read on demand");
  await waitForAsyncFunction(main, readExternal, { id: externalId, state: "running" });
  await appendFile(
    rollout,
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n",
  );
  await waitForAsyncFunction(main, readExternal, { id: externalId, state: "idle" });
  await main.evaluate(() =>
    window.codeshell.updateSettings("user", { pet: { externalSessions: { visible: { codex: false } } } }),
  );
  await waitForAsyncFunction(main, readExternal, { id: externalId, state: "absent" });
  receipt.checks.push(
    "isolated Codex activity appears in on-demand recent history, reflects completion on refresh and disappears when disabled",
  );
  const dismissed = await main.evaluate(() =>
    window.codeshell.pet.updateDismissedWorkItemIds({ action: "add", ids: ["completed:fixture"] }),
  );
  assert.ok(dismissed.dismissedIds.includes("completed:fixture"));
  const added = await main.evaluate(() =>
    window.codeshell.pet.addMemory("Synthetic Mimi project preference"),
  );
  await main.evaluate(
    (id) => window.codeshell.pet.updateMemory(id, "Updated synthetic preference"),
    added.id,
  );
  const stored = JSON.parse(
    await readFile(join(isolated.userDataDir, "pet", "memories.json"), "utf8"),
  );
  assert(
    stored.entries.some(
      (row) => row.id === added.id && row.text === "Updated synthetic preference",
    ),
  );
  await main.evaluate(
    ({ id, sessionId }) => {
      window.__mimiRecordReads = [];
      let reading = false;
      window.__mimiRecordTimer = setInterval(async () => {
        if (reading) return;
        reading = true;
        const start = Date.now();
        try {
          const [rows, journal, work, segment, inbox, projection] = await Promise.all([
            window.codeshell.pet.listMemories(),
            window.codeshell.pet.listJournal(),
            window.codeshell.pet.getWorkMemory(),
            window.codeshell.pet.getSegmentMessages({ start: 0, end: 1 }),
            window.codeshell.pet.getDismissedWorkItemIds(),
            window.codeshell.pet.getSnapshot(),
          ]);
          if (
            rows.some((row) => row.id === id && row.text === "Updated synthetic preference") &&
            Array.isArray(journal) &&
            Array.isArray(work.segments) &&
            inbox.dismissedIds.includes("completed:fixture") &&
            projection.sessions.some(
              (row) => row.agentSessionId === sessionId && row.terminal?.status === "completed",
            ) &&
            Array.isArray(segment)
          )
            window.__mimiRecordReads.push({ start, end: Date.now() });
        } finally {
          reading = false;
        }
      }, 90);
    },
    { id: added.id, sessionId: followUpSession },
  );
  const hold = await app.evaluate(() => {
    const from = Date.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1800);
    return { from, to: Date.now() };
  });
  const reads = await main.evaluate(() => {
    clearInterval(window.__mimiRecordTimer);
    return window.__mimiRecordReads;
  });
  assert(
    reads.some((r) => r.start > hold.from && r.end < hold.to),
    "Mimi projection, memory and journal must resolve during the Main hold",
  );
  await main.evaluate((id) => window.codeshell.pet.removeMemory(id), added.id);
  assert(
    !(await main.evaluate(() => window.codeshell.pet.listMemories())).some(
      (row) => row.id === added.id,
    ),
  );
  console.log(
    "PASS: Mimi editable memory persists, and workbench memory and journal reads complete during Main stall",
  );
  receipt.guard = await fixture.assertWorker(app, { requireWorker: false });
  // A worker's stdin remains corked until this fixture verifies its bootstrap.
  // Keep doing that for replacement workers during the optional manual session.
  guardTimer = setInterval(() => {
    if (guardRunning) return;
    guardRunning = true;
    guardWork = (async () => {
      try {
        const workers = await readFile(join(isolated.home, "spawned-workers.jsonl"), "utf8").catch(
          (error) => {
            if (error.code === "ENOENT") return "";
            throw error;
          },
        );
        if (workers !== verifiedWorkers) {
          await fixture.assertWorker(app, { requireWorker: false });
          verifiedWorkers = workers;
        }
      } catch (error) {
        guardFailure = error;
        requestStop();
      } finally {
        guardRunning = false;
      }
    })();
  }, 1_000);
  receipt.display = await app.evaluate(({ BrowserWindow, screen }, right) => {
    const displays = screen.getAllDisplays();
    const selected = right
      ? displays.find(
          ({ bounds }) => bounds.x > 0 && bounds.width === 2560 && bounds.height === 1440,
        )
      : screen.getPrimaryDisplay();
    if (!selected) throw Error("The requested right-side 2560×1440 display is unavailable");
    const target = BrowserWindow.getAllWindows().find((win) => {
      const url = new URL(win.webContents.getURL());
      return url.pathname.endsWith("/renderer/index.html") && !url.searchParams.has("popout");
    });
    const area = selected.workArea;
    target.setBounds({
      x: area.x + 60,
      y: area.y + 50,
      width: Math.min(1100, area.width - 120),
      height: Math.min(900, area.height - 100),
    });
    target.setTitle("Mimi 完整应用验收 · 本地 mock 模型");
    return {
      id: selected.id,
      bounds: selected.bounds,
      workArea: area,
      scaleFactor: selected.scaleFactor,
    };
  }, flags.has("--right-display"));
  const initialPresence = await main.evaluate(() => window.codeshell.pet.getPresence());
  assert.equal(initialPresence.size, 200, "A new profile must use the smaller default");
  assert.equal(initialPresence.visible, false);
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.__mimiMutualExclusion = { samples: 0, violations: [] };
    globalThis.__mimiSampler = setInterval(() => {
      const visible = BrowserWindow.getAllWindows().filter((win) => {
        const url = win.webContents.getURL();
        return (
          win.isVisible() &&
          // The bubble is moving Mimi's chat, not a second Mimi.
          ((url.includes("popout=pet") && !url.includes("role=bubble")) ||
            url.endsWith("/mimi-companion.html"))
        );
      });
      globalThis.__mimiMutualExclusion.samples++;
      if (visible.length > 1)
        globalThis.__mimiMutualExclusion.violations.push(visible.map((win) => win.id));
    }, 5);
  });
  try {
    await main.evaluate(async () => {
      const pet = window.codeshell.pet;
      await pet.setPresence({ visible: true, mode: "docked" });
      await pet.setPresence({ mode: "moving" });
      await pet.setPresence({ mode: "docked" });
      // Interleave load/withdraw requests from the actual renderer and IPC.
      await Promise.all([
        pet.setPresence({ mode: "moving" }),
        pet.setPresence({ visible: false }),
        pet.setPresence({ visible: true, mode: "docked" }),
      ]);
      const pendingPreview = pet.previewPresence();
      await pet.setPresence({ visible: false });
      await pendingPreview;
    });
    const closed = await main.evaluate(() => window.codeshell.pet.getPresence());
    assert.equal(closed.visible, false);
    assert.equal(closed.shown, null);
  } finally {
    receipt.presence = await app.evaluate(() => {
      clearInterval(globalThis.__mimiSampler);
      return globalThis.__mimiMutualExclusion;
    });
  }
  assert.ok(receipt.presence.samples > 0);
  assert.deepEqual(receipt.presence.violations, [], "Both Mimi surfaces became visible together");
  receipt.checks.push(
    "default 200 DIP; real window switching, concurrent requests and preview-close stay mutually exclusive",
  );
  await main.evaluate(async () => {
    await window.codeshell.pet.setWidgetVisible(false);
    await window.codeshell.computerUse.setCompanion({ enabled: true, size: 240 });
  });
  let overlay;
  await bounded(
    (async () => {
      while (!overlay) {
        overlay = app
          .windows()
          .find((page) => new URL(page.url()).pathname.endsWith("/mimi-companion.html"));
        if (!overlay) await new Promise((done) => setTimeout(done, 100));
      }
    })(),
    15_000,
    "Companion window did not appear",
  );
  rendererErrors.push(captureRendererErrors(overlay));
  const body = overlay.getByRole("button", { name: "打开 Mimi 聊天，拖动可移动" });
  await body.waitFor({ state: "visible" });
  const { workArea } = receipt.display;
  const anchor = {
    x: Math.round(workArea.x + workArea.width * 0.76),
    y: Math.round(workArea.y + workArea.height * 0.45),
  };
  await overlay.evaluate((point) => {
    window.mimiCompanion.interaction("begin");
    window.mimiCompanion.move(point);
    window.mimiCompanion.interaction("end");
    window.mimiCompanion.interaction("leave");
  }, anchor);
  await overlay.waitForFunction(async (point) => {
    const state = await window.mimiCompanion.getState();
    return (
      Math.abs(state.windowOrigin.x + state.position.x - point.x) <= 1 &&
      Math.abs(state.windowOrigin.y + state.position.y - point.y) <= 1
    );
  }, anchor);
  receipt.checks.push("native host placement uses actual window origin on selected display");

  // Regression: leaving the body for its context menu suppressed pointerleave.
  // Dismissing outside must release the real host's human-interaction hold.
  await body.click({ button: "right" });
  await overlay.getByRole("menu").waitFor({ state: "visible" });
  await overlay.mouse.click(12, 12);
  await overlay.getByRole("menu").waitFor({ state: "hidden" });
  await overlay.waitForFunction(async () => !(await window.mimiCompanion.getState()).humanActive);
  await body.click({ button: "right" });
  await overlay.getByRole("menu").waitFor({ state: "visible" });
  await overlay.mouse.move(12, 12);
  await overlay.keyboard.press("Escape");
  await overlay.getByRole("menu").waitFor({ state: "hidden" });
  await overlay.waitForFunction(async () => !(await window.mimiCompanion.getState()).humanActive);
  receipt.checks.push("outside click and Escape release the production host interaction hold");

  // Clicking moving Mimi opens her chat beside her: the docked widget's chat,
  // not the full Mimi page.
  await body.click();
  let bubble;
  await bounded(
    (async () => {
      while (!bubble) {
        bubble = app.windows().find((page) => {
          const url = new URL(page.url());
          return (
            url.searchParams.get("popout") === "pet" && url.searchParams.get("role") === "bubble"
          );
        });
        if (!bubble) await new Promise((done) => setTimeout(done, 100));
      }
    })(),
    15_000,
    "Mimi bubble did not load",
  );
  rendererErrors.push(captureRendererErrors(bubble));
  const bubbleChat = '[data-pet-mini-panel-content="chat"]';
  await bubble.locator(bubbleChat).waitFor({ state: "visible" });
  const bubbleWindow = () =>
    app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((candidate) =>
        candidate.webContents.getURL().includes("role=bubble"),
      );
      return win && { id: win.id, visible: win.isVisible(), bounds: win.getBounds() };
    });
  const character = await overlay.evaluate(async () => {
    const state = await window.mimiCompanion.getState();
    return {
      x: state.windowOrigin.x + state.position.x,
      y: state.windowOrigin.y + state.position.y,
      width: Math.round(state.size * 0.7),
      height: state.size,
    };
  });
  let placed;
  await bounded(
    (async () => {
      while (!(placed = await bubbleWindow())?.visible)
        await new Promise((done) => setTimeout(done, 50));
    })(),
    10_000,
    "Mimi bubble window never became visible",
  );
  const { bounds } = placed;
  assert.ok(
    bounds.x >= character.x + character.width - 1 || bounds.x + bounds.width <= character.x + 1,
    `Bubble ${JSON.stringify(bounds)} is not beside Mimi ${JSON.stringify(character)}`,
  );
  assert.ok(
    bounds.y < character.y + character.height && bounds.y + bounds.height > character.y,
    `Bubble ${JSON.stringify(bounds)} is not level with Mimi ${JSON.stringify(character)}`,
  );
  receipt.bubble = { bounds, character };
  const composer = bubble.locator(`${bubbleChat} input`);
  await bubble.waitForFunction(
    (selector) => !document.querySelector(`${selector} input`)?.disabled,
    bubbleChat,
  );
  const firstStatus = await main.evaluate(() =>
    window.codeshell.pet.dispatch({ type: "get_global_status" }),
  );
  assert.equal(firstStatus.ok, true);
  assert.equal(firstStatus.type, "global_status");
  const inputs = [
    "COMPANION_CHAT_FIRST: hello from the local mock acceptance",
    "COMPANION_CHAT_SECOND: continue the same chat",
  ];
  for (let index = 0; index < inputs.length; index++) {
    await composer.fill(inputs[index]);
    await bubble.getByRole("button", { name: "发送", exact: true }).click();
    receipt.guard = await fixture.assertWorker(app);
    await bubble.waitForFunction(
      ([selector, expected]) => {
        const text = document.querySelector(selector)?.textContent ?? "";
        return text.split("The plain streaming smoke response completed.").length - 1 >= expected;
      },
      [bubbleChat, index + 1],
      { timeout: 30_000 },
    );
  }
  const secondStatus = await main.evaluate(() =>
    window.codeshell.pet.dispatch({ type: "get_global_status" }),
  );
  assert.equal(secondStatus.petSessionId, firstStatus.petSessionId);
  const continued = model.requests.filter(({ body }) =>
    JSON.stringify(body.messages).includes(inputs[1]),
  );
  assert.ok(continued.length > 0, "Second UI input never reached the local provider");
  assert.ok(
    continued.some(({ body }) => JSON.stringify(body.messages).includes(inputs[0])),
    "Conversation lost the first UI input",
  );
  assert.ok(
    continued.some(({ body }) =>
      body.tools?.some((tool) => tool.function?.name === "DelegateWork"),
    ),
    "Actual worker did not load the Pet capability",
  );
  const clear = await main.evaluate(() =>
    window.codeshell.pet.dispatch({
      type: "chat",
      message: "/clear",
      clientMessageId: window.crypto.randomUUID(),
    }),
  );
  assert.ok(clear.ok && clear.contextCleared, "Mimi should record a fresh topic boundary");
  const nextTopic = await main.evaluate(() =>
    window.codeshell.pet.dispatch({
      type: "chat",
      message: "COMPANION_NEW_TOPIC: begin fresh",
      clientMessageId: window.crypto.randomUUID(),
    }),
  );
  assert.ok(nextTopic.ok);
  const closedTopic = await waitForAsyncFunction(main, async () =>
    (await window.codeshell.pet.listJournal()).find((row) => row.title === "Synthetic topic"),
  );
  const segment = await main.evaluate(
    (range) => window.codeshell.pet.getSegmentMessages(range),
    closedTopic.range,
  );
  assert.ok(
    inputs.every((input) =>
      segment.some((message) => message.role === "user" && message.text.includes(input)),
    ),
    "Journal range should resolve both settled turns",
  );
  assert.ok(
    !segment.some((message) => message.text.includes("COMPANION_NEW_TOPIC")),
    "The new topic must not enter the archived range",
  );
  await waitForAsyncFunction(main, async () =>
    (await window.codeshell.pet.listMemories()).some(
      (row) => row.source === "auto" && row.text === "Mimi synthetic closure preference",
    ),
  );
  receipt.checks.push(
    "Host extracted the closed topic through the local model and committed the journal and automatic memory on the original range",
  );
  receipt.petSessionId = firstStatus.petSessionId;
  receipt.providerRequests = model.requests.length;
  receipt.checks.push(
    "companion click opens the shared chat bubble beside Mimi; two inputs reach the actual worker in one session",
  );
  // The chat holds foreground input but never silences the work it asked for.
  const held = async () => {
    const state = await window.mimiCompanion.getState();
    return state.control?.foregroundHeld === true && !state.humanActive;
  };
  await overlay.waitForFunction(held);
  const bubbleWindowId = placed.id;
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).hide(), bubbleWindowId);
  await overlay.waitForFunction(
    async () => (await window.mimiCompanion.getState()).control?.foregroundHeld === false,
    { timeout: 20_000 },
  );
  await app.evaluate(({ BrowserWindow }, id) => {
    const win = BrowserWindow.fromId(id);
    win.show();
    win.focus();
  }, bubbleWindowId);
  await overlay.waitForFunction(held);
  receipt.checks.push(
    "chat focus holds foreground input without silencing Mimi; switching away releases it",
  );

  // The bubble's work counts reach the badge over her head through production IPC.
  await bubble.evaluate(() =>
    window.codeshell.pet.reportBubbleAttention({ running: 0, needsAction: 1, unread: 2 }),
  );
  const badge = overlay.locator(".mimi-companion__badge");
  await badge.waitFor({ state: "visible" });
  assert.equal((await badge.textContent())?.trim(), "3");
  await bubble.evaluate(() =>
    window.codeshell.pet.reportBubbleAttention({ running: 0, needsAction: 0, unread: 0 }),
  );
  await badge.waitFor({ state: "detached" });
  receipt.checks.push("bubble work counts show as a badge over moving Mimi and clear at zero");

  // Clicking her again puts the chat away.
  await body.click();
  await bounded(
    (async () => {
      while ((await bubbleWindow())?.visible) await new Promise((done) => setTimeout(done, 50));
    })(),
    10_000,
    "Clicking Mimi again did not close the bubble",
  );
  receipt.checks.push("clicking Mimi again closes the bubble");
  const hostStarts = async () =>
    (await readFile(join(isolated.home, "spawned-hosts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const bindingSummary = async () => main.evaluate(async () => {
    const state = await window.codeshell.pet.getNoticesState();
    return state.rules.find((row) => row.source === "binding" && row.sessionId === "mimi-follow-up-fixture");
  });
  const originalBinding = await bindingSummary();
  assert.equal(originalBinding?.bindingMode, "bound");
  assert.deepEqual(originalBinding.actions, []);
  assert(!JSON.stringify(originalBinding).includes(binding.target));
  assert(!JSON.stringify(originalBinding).includes(binding.senderId));
  const chosenRule = await main.evaluate(async () => {
    const pet = window.codeshell.pet;
    await pet.setSystemNoticeRule({ state: "active", channel: "desktop", events: ["failed"] });
    const state = await pet.getNoticesState();
    return {
      rule: state.systemRule,
      version: state.rules.find((row) => row.id === "all-sessions").version,
    };
  });
  assert.deepEqual(chosenRule.rule, { state: "active", channel: "desktop", events: ["failed"] });
  const verifyQuota = async () => {
    const before = currentLocalDay();
    const quota = await main.evaluate(
      async () => (await window.codeshell.pet.getNoticesState()).proactive,
    );
    const after = currentLocalDay();
    assert.equal(
      quota.briefs.morning.lastSentDay,
      new Date(localDay * 86_400_000).toISOString().slice(0, 10),
    );
    // The UI legitimately starts a fresh day if this smoke crosses midnight.
    if (before === after) {
      assert.equal(quota.heartbeat.judgedToday, after === localDay ? 8 : 0);
      assert.equal(quota.heartbeat.saidToday, after === localDay ? 4 : 0);
      assert.equal(quota.heartbeat.atJudgeCap, after === localDay);
      assert.equal(quota.heartbeat.atSayCap, after === localDay);
    }
  };
  await verifyQuota();
  await main.evaluate(
    async (key) => window.codeshell.pet.markAttentionReceipt([key], "seen"),
    freshBell,
  );
  const beforeBell = await bellRows();
  assert.deepEqual(
    beforeBell.find((row) => row.key === oldBell),
    { key: oldBell, state: "suppressed-active", at: 17 },
  );
  assert.equal(beforeBell.find((row) => row.key === freshBell).state, "seen");
  const completedWakes = await recordedWakes();
  assert.deepEqual(
    completedWakes.map((wake) => wake?.status),
    ["failed", "unknown"],
  );
  const recoveredDelivery = await readExpiredReceipt();
  assert.equal(recoveredDelivery.length, 1);
  assert.equal(recoveredDelivery[0].status, "revoked");
  assert.equal(recoveredDelivery[0].error, "expired");
  const previousHost = (await hostStarts()).at(-1);
  const control = JSON.parse(
    await readFile(join(isolated.codeShellHome, "im-gateway", "desktop-control.json"), "utf8"),
  );
  const localControl = new URL(control.baseUrl);
  assert.equal(localControl.protocol, "http:");
  assert.equal(localControl.hostname, "127.0.0.1");
  assert.equal(control.pid, previousHost.pid, "The test talks only to its isolated local gateway");
  async function routeMessage(text, expectedPid) {
    const descriptor = JSON.parse(
      await readFile(join(isolated.codeShellHome, "im-gateway", "desktop-control.json"), "utf8"),
    );
    const url = new URL("/v1/session/route", descriptor.baseUrl);
    assert.equal(url.protocol, "http:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(descriptor.pid, expectedPid);
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + descriptor.token },
      body: JSON.stringify({
        ...binding,
        isDirectMessage: true,
        messageId: "route-fixture-" + text,
        text,
      }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  assert.deepEqual(await routeMessage("/session", previousHost.pid), {
    kind: "status",
    text: "当前在「Fixture bound session」中。发送 /mimi 可退出。",
  });
  assert.equal((await routeMessage("/mimi", previousHost.pid)).kind, "left");
  const afterLeave = await storedBinding();
  assert.equal(afterLeave.mode, "notify");
  const gatewayReply = await fetch(new URL("/v1/pet/chat", localControl), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + control.token },
    body: JSON.stringify({ message: "/clear" }),
  });
  assert.equal(gatewayReply.status, 200);
  const reply = await gatewayReply.json();
  assert.equal(reply.petSessionId, firstStatus.petSessionId);
  assert.ok(reply.text.length > 0);
  // What the gateway was answered is a row of Mimi's chat, after the message it answers.
  const readGatewayAnswer = () =>
    main.evaluate(async (text) => {
      const { entries } = await window.codeshell.pet.readChat();
      const answer = entries.findLast(
        (entry) => entry.who === "mimi" && entry.text === text && entry.answers,
      );
      const asked = answer && entries.find((entry) => entry.id === answer.answers);
      return answer && asked ? { answer, asked } : undefined;
    }, reply.text);
  const gatewayAnswer = await readGatewayAnswer();
  assert(gatewayAnswer, "Gateway response must be a row of Mimi's chat");
  assert.equal(gatewayAnswer.asked.who, "you");
  assert.equal(gatewayAnswer.asked.text, "/clear");
  assert.ok(gatewayAnswer.asked.seq < gatewayAnswer.answer.seq);
  receipt.checks.push(
    "a loopback gateway control turn records the Host-rendered response in Mimi's chat",
  );
  receipt.providerRequests = model.requests.length;
  const isOwned = await app.evaluate(
    ({ app }, host) =>
      host.ppid === process.pid &&
      app.getAppMetrics().some((row) => row.type === "Utility" && row.pid === host.pid),
    previousHost,
  );
  assert(isOwned, "Only restart the fixture's own Desktop Host");
  process.kill(previousHost.pid, "SIGKILL");
  const deadline = Date.now() + 15_000;
  while ((await hostStarts()).at(-1).pid === previousHost.pid && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.notEqual((await hostStarts()).at(-1).pid, previousHost.pid);
  await waitForAsyncFunction(
    main,
    async ({ sessionId, title }) => {
      try {
        const status = await window.codeshell.pet.dispatch({ type: "get_global_status" });
        const entries = await window.codeshell.pet.listJournal();
        return (
          status.ok &&
          status.petSessionId === sessionId &&
          entries.some((entry) => entry.title === title)
        );
      } catch {
        return false;
      }
    },
    { sessionId: firstStatus.petSessionId, title: closedTopic.title },
  );
  const restored = await main.evaluate(
    async (id) => (await window.codeshell.pet.getSummaries()).find((row) => row.sessionId === id),
    followUpSession,
  );
  assert.equal(restored.followUpId, followUp.followUpId);
  assert.equal(restored.text, followUpText);
  const restoredRule = await main.evaluate(async () => {
    const state = await window.codeshell.pet.getNoticesState();
    return {
      rule: state.systemRule,
      version: state.rules.find((row) => row.id === "all-sessions").version,
    };
  });
  assert.deepEqual(restoredRule, chosenRule);
  // The restarted Host reads the same rows back from disk.
  assert.deepEqual(await readGatewayAnswer(), gatewayAnswer);
  await main.evaluate(
    async (key) => window.codeshell.pet.markAttentionReceipt([key], "dismissed"),
    freshBell,
  );
  const afterBell = await bellRows();
  assert.deepEqual(
    afterBell.find((row) => row.key === oldBell),
    beforeBell.find((row) => row.key === oldBell),
  );
  assert.deepEqual(
    afterBell.filter((row) => row.key === freshBell).map((row) => row.state),
    ["dismissed"],
  );
  receipt.checks.push(
    "the replacement Host preserves legacy attention suppressions and updates the same bell receipt",
  );

  await verifyQuota();
  receipt.checks.push(
    "an existing brief day and exhausted heartbeat quotas survive Host replacement",
  );
  assert.deepEqual(await recordedWakes(), completedWakes);
  assert.deepEqual(await readExpiredReceipt(), recoveredDelivery);
  assert.deepEqual(await routeMessage("/session", (await hostStarts()).at(-1).pid), {
    kind: "not-bound",
  });
  assert.deepEqual(await storedBinding(), afterLeave);
  const recoveredBinding = await bindingSummary();
  assert.equal(recoveredBinding?.id, originalBinding.id);
  assert.equal(recoveredBinding?.bindingMode, "notify");
  receipt.checks.push("the rules list shows the linked session, its original-chat result subscription after leaving, and the same safe row after Host restart");
  receipt.checks.push(
    "a legacy private conversation leaves its bound session and stays unbound after Host replacement",
  );
  receipt.checks.push(
    "the Host expires a legacy queued receipt and preserves its exact outcome after replacement",
  );
  receipt.checks.push(
    "overdue and previously claimed reminders settle once and retain their outcomes through Host replacement",
  );

  receipt.checks.push(
    "owner notification rules preserve their events, channel and version across a Host restart",
  );
  assert.equal(model.requests.filter(({ body }) => summaryRequest(body)).length, 1);
  receipt.checks.push(
    "hosted follow-up from a completed Session survives a Host restart with no duplicate inference",
  );
  assert.equal(
    model.requests.length,
    receipt.providerRequests,
    "Restoring the manager must not replay a settled turn",
  );
  receipt.checks.push(
    "replacement Desktop Host restores the same Mimi Session and journal without replaying a model turn",
  );

  receipt.passed = true;
  await put(join(isolated.home, "companion-trial-state.json"), receipt);
  console.log(JSON.stringify({ phase: "companion-chat-passed", ...receipt }));

  if (flags.has("--keep-open")) {
    console.log(
      `Owned trial ready: PID ${receipt.mainPid}; HOME ${isolated.home}; state ${join(isolated.home, "companion-trial-state.json")}. Replies use a LOCAL MOCK MODEL. Type exit and Enter, close this app, or Ctrl-C to clean up. Maximum 30 minutes.`,
    );
    await new Promise((done) => {
      stopKeepingOpen = done;
      const timer = setTimeout(done, 30 * 60_000);
      timer.unref();
      app.once("close", done);
      stdin = createInterface({ input: process.stdin });
      stdin.on("line", (line) => {
        if (line.trim() === "exit") done();
      });
    });
    if (guardFailure) throw guardFailure;
  }
} catch (error) {
  receipt.passed = false;
  receipt.error = String(error);
  receipt.mainStderr = mainStderr;
  receipt.chatAtFailure = await main
    ?.locator('[data-pet-manager-chat="true"]')
    .innerText({ timeout: 1_000 })
    .catch(() => undefined);
  process.exitCode = 1;
  console.error(error);
} finally {
  clearInterval(guardTimer);
  await guardWork;
  stdin?.close();
  process.off("SIGINT", requestStop);
  process.off("SIGTERM", requestStop);
  if (app && app.process().exitCode === null && app.process().signalCode === null) {
    await bounded(app.close(), 5_000, "Owned app close timed out").catch(() =>
      monitor?.terminate(),
    );
  }
  const settlement = await monitor?.completed;
  receipt.cleanup = settlement ?? { status: "not-launched" };
  receipt.rendererErrors = rendererErrors.flat().map((error) => error.message);
  if (guardFailure) receipt.guardError = String(guardFailure);
  if (
    guardFailure ||
    receipt.rendererErrors.length ||
    (monitor && settlement?.status !== "cleaned")
  ) {
    receipt.passed = false;
    process.exitCode = 1;
  }
  await model?.close();
  await assertOfflinePluginBootstrapHeld(isolated.codeShellHome).catch((error) => {
    receipt.passed = false;
    receipt.bootstrapError = String(error);
    process.exitCode = 1;
  });
  if (!monitor || settlement?.status === "cleaned") {
    await isolated.cleanup();
    receipt.homeRemoved = true;
  } else receipt.homeRemoved = false;
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      phase: "companion-chat-finished",
      passed: receipt.passed,
      receipt: receiptPath,
      homeRemoved: receipt.homeRemoved,
    }),
  );
}
