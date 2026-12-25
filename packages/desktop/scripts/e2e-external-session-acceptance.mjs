/*
 * Real Electron acceptance for external-runtime (Claude Code) sessions: the
 * project browser partition, the panel tab listed and driven by id without a
 * grant, Goal question banner, Goal pause truthfulness across a restart, and
 * orphaned partition cleanup.
 *
 * Opt-in (not part of `test:e2e`). Never needs OS key storage, so it always
 * runs in the harness's mock-keychain acceptance mode; `claude` and `codex`
 * are scripted stand-ins with a fixture login shell. --background-queue
 * also verifies the Main and Host process guards before sending any input.
 * Screenshots are written when
 * CODESHELL_ACCEPTANCE_SCREENSHOT_DIR is set. Pass --browser-only to run the
 * browser scenarios without starting the independent Goal and worker scenarios.
 * --input-priority, --codex-input-priority and --native-input-priority run the
 * focused guest input and global stop checks through the selected runtime.
 * --codex-interactions covers handoff, questions, shell exits and Chrome recovery.
 */
/* global document, window */
import { createServer } from "node:http";
import { SessionManager } from "@cjhyy/code-shell-core";
import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCEPTANCE_MOCK_KEYCHAIN_ENV,
  assert,
  captureRendererErrors,
  expandSidebar,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
  waitForAsyncFunction,
} from "./electron-harness.mjs";
import { nativeBrowserInputFixture } from "./native-browser-input-fixture.mjs";
import { installComputerUseStandIn } from "./computer-use-stand-in.mjs";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";

process.env[ACCEPTANCE_MOCK_KEYCHAIN_ENV] = "1";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isolated = await makeIsolatedElectronHome("codeshell-external-acceptance-");
const screenshotDir = process.env.CODESHELL_ACCEPTANCE_SCREENSHOT_DIR ?? process.argv.find(arg => arg.startsWith("--screenshots="))?.slice("--screenshots=".length);
const projectPath = join(isolated.home, "acceptance-project");
const partitions = join(isolated.userDataDir, "Partitions");
const orphan = "browser%3Ap%3Aexternal-runtime%3Aacceptance-orphan";
const kept = ["browser%3Ap%3Aacceptance-kept-project", "acceptance-unrelated"];
const interactions = process.argv.includes("--codex-interactions");
const codexPriority = process.argv.includes("--codex-input-priority") || interactions;
const nativePriority = process.argv.includes("--native-input-priority");
const backgroundQueue = process.argv.includes("--background-queue");
const inputPriority = process.argv.includes("--input-priority") || codexPriority || nativePriority;
const modelKey = nativePriority
  ? "local-mock"
  : codexPriority ? "codex/gpt-5.6-sol" : "claude-code/sonnet";
let app, win, cli, page, identityProvider, native, computer;

async function screenshot(name) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await win.screenshot({ path: join(screenshotDir, name), animations: "disabled" });
}

async function launch() {
  const guard = backgroundQueue
    ? await prepareConfinedElectronFixture({
        appDir,
        isolated,
        origin: "http://127.0.0.1:" + page.address().port,
        guardModule: new URL("./external-queue-process-guard.mjs", import.meta.url).href,
      })
    : undefined;
  app = await launchCodeShellElectron({
    appDir,
    mainEntry: guard?.mainEntry,
    // Records receipts and status frames; every frame is forwarded unchanged.
    ...(backgroundQueue && {
      mainBootstrap: fileURLToPath(new URL("./external-queue-port-observer.cjs", import.meta.url)),
    }),
    home: isolated.home,
    userDataDir: isolated.userDataDir,
    // This suite includes a real 60-second permit timeout, interactive goal and recovery.
    runtimeTimeoutMs: 300_000,
    env: {
      ...guard?.env,
      ...(guard && { CODESHELL_QUEUE_CLI_IDENTITY: cli.identity }),
      // A real login shell can prepend installed runtimes ahead of the fixtures.
      ...cli.environment,
      CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
      ...(computer && { CODESHELL_E2E_COMPUTER_USE_BUNDLE: computer.bundle }),
      ...(inputPriority && {CODESHELL_E2E_STOP_SHORTCUT:"virtual"}),
    },
  });
  win = await findCodeShellWindow(app);
  if (guard) await guard.assertWorker(app, { requireWorker: false });
  await win.setViewportSize({ width: 1360, height: 860 });
  return captureRendererErrors(win);
}

async function dismissTrust() {
  const trust = win.getByRole("button", { name: /信任并继续|Trust and continue/i });
  if (
    await trust
      .waitFor({ timeout: 5000 })
      .then(() => true)
      .catch(() => false)
  )
    await trust.click();
}

async function registerProject() {
  await app.evaluate(({ dialog }, path) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [path] };
    };
  }, projectPath);
  await expandSidebar(win);
  await win
    .locator("aside")
    .getByRole("button", { name: /^(新项目|New project)$/ })
    .first()
    .click();
  const chooser = win.getByRole("dialog", { name: /^(新项目|New project)$/ });
  await chooser.getByRole("button", { name: /^(此计算机|This computer)$/ }).click();
  await waitForAsyncFunction(
    win,
    async (path) =>
      (await window.codeshell.projectRegistry.list()).some((entry) =>
        entry.roots.some((root) => root.path === path),
      ),
    projectPath,
  );
  return win.evaluate(
    async (path) =>
      (await window.codeshell.projectRegistry.list()).find((entry) =>
        entry.roots.some((root) => root.path === path),
      ),
    projectPath,
  );
}

async function selectModel() {
  const pill = win.locator("button[data-active-model]");
  await pill.waitFor({ state: "visible", timeout: 20_000 });
  if ((await pill.getAttribute("data-active-model")) === modelKey) return;
  await pill.click();
  await win.locator(`[data-model-key="${modelKey}"]`).click();
  await win.waitForFunction(
    (key) =>
      document.querySelector("button[data-active-model]")?.getAttribute("data-active-model") ===
      key,
    modelKey,
  );
}

async function send(text) {
  const composer = win.locator("textarea:visible").last();
  await composer.fill(text);
  await composer.press("Enter");
}

const providerParents = new Set();
async function verifyExternalParent(record) {
  if (providerParents.has(record.ppid)) return;
  const row = await app.evaluate(
    ({ app }, parent) => app.getAppMetrics().find((p) => p.pid === parent),
    record.ppid,
  );
  assert(
    row?.type === "Utility" && row.name === "CodeShell Desktop Host",
    `Expected an actual Desktop Host parent for provider pid ${record.pid}, got ${JSON.stringify(row)}`,
  );
  providerParents.add(record.ppid);
}
/** Wait for the scripted CLI's `count`th turn, approving each Host tool call once. */
async function waitForTurns(count, { timeout = 40_000, until, approve = true } = {}) {
  const once = win.getByRole("button", { name: /^(仅本次批准|Approve once)$/ });
  const deadline = Date.now() + timeout;
  while ((await cli.invocations()).length < count) {
    assert(Date.now() < deadline, `Timed out waiting for scripted turn ${count}`);
    if (await until?.()) return undefined;
    if (approve && (await once.first().isVisible())) await once.first().click();
    await new Promise((done) => setTimeout(done, 100));
  }
  const record = (await cli.invocations())[count - 1];
  if (!nativePriority) await verifyExternalParent(record);
  return record;
}

/** Structured frames recorded by external-queue-port-observer.cjs in Main. */
const frames = () => app.evaluate(() => globalThis.externalQueueFrames.map((row) => ({ ...row })));
async function waitForFrame(predicate, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = (await frames()).find(predicate);
    if (found) return found;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await new Promise((done) => setTimeout(done, 50));
  }
}
async function waitForPath(path, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (!(await readdir(dirname(path))).includes(path.slice(dirname(path).length + 1))) {
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await new Promise((done) => setTimeout(done, 50));
  }
}

/**
 * The first turn leaves one Claude local agent running. Its only snapshot is
 * sent after the workbench holds a live subscription (immediate), then the
 * workbench leaves and reopens the session (late subscription). A second input
 * waits in the queue, is admitted once the agent finishes, and starts exactly
 * one resumed CLI turn of its own.
 */
async function backgroundQueueScenario(errors) {
  const receipts = async () =>
    (await readFile(join(isolated.home, "queue-launches.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const { main, host } = await app.evaluate(({ app }) => ({
    main: process.pid,
    host: app.getAppMetrics().find((row) => row.name === "CodeShell Desktop Host")?.pid,
  }));
  const ready = new Set((await receipts()).map((row) => row.ready));
  assert(main && host && ready.has(main) && ready.has(host), "Missing Main or Host process guard");
  await writeFile(join(isolated.home, "queue-permit.json"), JSON.stringify({ main, host }), {
    flag: "wx",
    mode: 0o600,
  });
  const gate = join(isolated.home, "release-claude-subagent");
  await cli.script([
    { backgroundGate: gate, subscribedGate: true, text: "original agent completed" },
    { text: "follow-up delivered" },
  ]);
  const inputs = ["start the original fixture", "follow up while the original agent runs"];
  const answers = ["original agent completed", "follow-up delivered"];
  const feed = win.locator("[data-session-feed]");
  const turnRows = feed.locator("article[data-turn-id]");
  const running = feed.locator('article[data-turn-status="inProgress"]');
  const exact = (root, zh, en) =>
    root.getByText(zh, { exact: true }).or(root.getByText(en, { exact: true }));
  // The Session lists its background work once, after its turns. The whole page
  // is checked when it must be absent, so a missing running turn cannot pass.
  const taskLists = win.locator("[data-background-tasks]");
  const anyTaskLabel = exact(win, "1 个子代理", "Subagents · 1");
  const badge = exact(feed.locator("[data-background-tasks]"), "1 个子代理", "Subagents · 1");
  const noTaskShown = async (message) => {
    assert((await taskLists.count()) === 0 && (await anyTaskLabel.count()) === 0, message);
  };
  const taskFrames = (rows, subscriptionId) =>
    rows.filter(
      (row) =>
        row.method === "session-v2/session/status" &&
        (!subscriptionId || row.subscriptionId === subscriptionId),
    );

  await send(inputs[0]);
  const live = await waitForFrame(
    (row) => row.method === "session-v2/session/status" && row.runState === "running",
    "a running status on a live subscription",
  );
  const sessionId = live.sessionId;
  assert(sessionId, "The running status names no session");
  assert(
    taskFrames(await frames()).every((row) => !row.tasks?.length),
    "A task was reported before the producer sent one",
  );
  await writeFile(gate + ".subscribed", "ready", { flag: "wx" });
  await waitForPath(gate + ".pid", "the background task snapshot");
  // Immediate: the existing subscription receives the one snapshot.
  const immediate = await waitForFrame(
    (row) =>
      row.method === "session-v2/session/status" &&
      row.subscriptionId === live.subscriptionId &&
      row.tasks?.join() === "subagent",
    "the task on the existing subscription",
  );
  await badge.waitFor();
  assert((await running.count()) === 1, "Expected one running turn");
  const firstId = await running.getAttribute("data-turn-id");
  assert(firstId && !firstId.startsWith("pre:"), "The input started in a synthetic turn");
  assert(
    (await running
      .locator('[data-item-type="userMessage"]')
      .getByText(inputs[0], { exact: true })
      .count()) === 1,
    "The admitted input is not in its own turn",
  );
  await screenshot("background-immediate.png");

  await send(inputs[1]);
  await win
    .locator("[data-queued-input-card]")
    .getByText(inputs[1], { exact: true })
    .first()
    .waitFor();
  const pid = Number(await readFile(gate + ".pid", "utf8"));
  assert(Number.isInteger(pid) && pid > 1, "Expected a live CLI process");
  assert(
    (await receipts()).some((row) => row.pid === pid && row.parent === host),
    "Missing background fixture launch receipt",
  );
  process.kill(pid, 0);
  assert(
    (await cli.invocations()).length === 0,
    "Second user input must wait for the original CLI",
  );
  assert(
    (await frames()).filter((row) => row.method === "session-v2/sessions/submitInput").length === 1,
    "The queued input was submitted before the original turn ended",
  );
  // Late: leave the session, so its last subscription ends, then reopen it.
  const row = win.locator('aside button[aria-current="page"]');
  await row.waitFor();
  const title = (await row.innerText()).trim();
  assert(title, "The running session has no sidebar row");
  await expandSidebar(win);
  await win
    .locator("aside")
    .getByRole("button", { name: "新对话", exact: true })
    .or(win.locator("aside").getByRole("button", { name: "New chat", exact: true }))
    .first()
    .click();
  await waitForFrame(
    (row) =>
      row.method === "session-v2/sessions/unsubscribe" &&
      row.subscriptionId === live.subscriptionId,
    "release of the first subscription",
  );
  await noTaskShown("A new conversation showed another session's task");
  await expandSidebar(win);
  const back = win.locator("aside button").filter({ hasText: title });
  if (
    !(await back
      .first()
      .waitFor({ timeout: 10_000 })
      .then(
        () => true,
        () => false,
      ))
  )
    throw new Error(
      "Session row missing: " +
        JSON.stringify(
          await win.locator("aside button").evaluateAll((rows) => rows.map((r) => r.innerText)),
        ),
    );
  await back.first().click();
  const late = await waitForFrame(
    (row) =>
      row.method === "session-v2/session/status" &&
      row.sessionId === sessionId &&
      row.subscriptionId !== live.subscriptionId &&
      row.tasks?.join() === "subagent",
    "the retained task on a later subscription",
  );
  await badge.waitFor();
  assert((await running.getAttribute("data-turn-id")) === firstId, "The reopened turn changed");
  await win
    .locator("[data-queued-input-card]")
    .getByText(inputs[1], { exact: true })
    .first()
    .waitFor();
  await screenshot("background-late.png");

  await writeFile(gate, "continue");
  await waitForTurns(2, { approve: false });
  const completed = feed.locator('article[data-turn-status="completed"]');
  await completed.nth(1).getByText(answers[1], { exact: true }).waitFor();
  await waitForFrame(
    (row) =>
      row.method === "session-v2/session/status" &&
      row.subscriptionId === late.subscriptionId &&
      row.runState === "idle" &&
      !row.tasks?.length,
    "the cleared task",
  );
  assert((await completed.count()) === 2, "The finished session is not shown");
  await noTaskShown("The finished task is still shown");

  const turns = await cli.invocations();
  const launches = await receipts();
  assert(
    turns.every((turn) => launches.some((row) => row.pid === turn.pid && row.parent === host)),
    "Both turns must come from the verified fixture executable",
  );
  assert(
    turns.length === 2 &&
      turns[0].pid === pid &&
      turns[1].pid !== pid &&
      turns[0].prompt.includes(inputs[0]) &&
      turns[1].prompt.includes(inputs[1]) &&
      !turns[0].resumed &&
      turns[1].resumed,
    "Expected two ordered turns of the same Claude conversation",
  );
  assert((await turnRows.count()) === 2 && (await completed.count()) === 2, "Expected two turns");
  assert((await feed.locator('[data-turn-id^="pre:"]').count()) === 0, "A synthetic turn remains");
  assert((await feed.locator("[data-optimistic]").count()) === 0, "An unconfirmed input remains");
  assert((await completed.first().getAttribute("data-turn-id")) === firstId, "First turn changed");
  const recorded = await frames();
  const submits = recorded.filter((row) => row.method === "session-v2/sessions/submitInput");
  assert(
    submits.length === 2 && new Set(submits.map((row) => row.inputId)).size === 2,
    "Expected two distinct inputs",
  );
  for (const [index, call] of submits.entries()) {
    const turn = completed.nth(index);
    assert(
      call.status === "accepted" &&
        call.receipt === call.inputId &&
        call.sessionId === sessionId &&
        call.turnId === (await turn.getAttribute("data-turn-id")),
      "Receipt " +
        index +
        " does not name its turn: " +
        JSON.stringify({ call, turn: await turn.getAttribute("data-turn-id"), sessionId }),
    );
    const users = turn.locator('[data-item-type="userMessage"]');
    assert(
      (await users.count()) === 1 &&
        (await users.getByText(inputs[index], { exact: true }).count()) === 1,
      "Input " + index + " is not the only user message of its turn",
    );
    assert(
      (await turn
        .locator('[data-item-type="agentMessage"]')
        .getByText(answers[index], { exact: true })
        .count()) === 1,
      "Reply " + index + " is not in its turn",
    );
  }
  // The task count rose once per subscription and fell once, never from text.
  const counts = taskFrames(recorded)
    .filter((row) => row.sessionId === sessionId)
    .map((row) => [
      row.subscriptionId === late.subscriptionId
        ? "late"
        : row.subscriptionId === live.subscriptionId
          ? "live"
          : "other",
      row.tasks?.length ?? 0,
    ]);
  assert(
    counts
      .filter(([, n]) => n === 1)
      .map(([sub]) => sub)
      .join() === "live,late" &&
      counts.at(-1)?.join() === "late,0" &&
      immediate.subscriptionId === live.subscriptionId,
    "Unexpected task counts " + JSON.stringify(counts),
  );
  assert(!errors.length, "Renderer reported an error");
  await screenshot("background-done.png");
  const gitQueries = launches.filter((row) => row.query === "git-common-dir");
  assert(
    gitQueries.every((row) => row.caller === host || row.caller === main),
    "A Git query ran outside Main or Host",
  );
  console.log(
    "acceptance: background queue " +
      JSON.stringify({ counts, turns: turns.length, gitQueries: gitQueries.length }),
  );
  console.log(
    "acceptance: real workbench queued a second message through the Claude subagent result; one resumed turn",
  );
}

async function codexInteractions(errors) {
  const target = { pid: 1, window_id: 5569, delivery_mode: "background" };
  const read = {
    name: "get_window_state",
    arguments: { pid: 1, window_id: 5569, browser_tab_search: "Fixture" },
  };
  async function waitForReply(text) {
    await win
      .locator('article[data-turn-status="completed"]')
      .getByText(text, { exact: true })
      .first()
      .waitFor({ timeout: 12_000 });
    await win
      .getByRole("button", { name: /^(发送|Send)$/ })
      .last()
      .waitFor({ timeout: 8_000 });
  }
  const url = `http://127.0.0.1:${page.address().port}/`;
  await cli.script([
    {
      tools: [
        { name: "browser_navigate", arguments: { url, show: "hidden" } },
        { name: "browser_act", arguments: { action: "request_takeover", reason: "other" } },
        { name: "browser_act", arguments: { action: "list_tabs" } },
      ],
      text: "Please finish in the browser.",
    },
    { text: "Browser returned once." },
    {
      questions: [{ title: "Pick a fixture color", options: ["Indigo", "Amber"] }],
      text: "Independent check complete.",
    },
    { text: "Received fixture answer." },
    {
      tools: [
        {
          name: "Bash",
          arguments: {
            command: "exit 1",
            run_in_background: true,
            background_behavior: "continue",
          },
        },
        { name: "BashOutput", arguments: {}, shellFrom: 0 },
      ],
      text: "Handled exit code.",
    },
    {
      text: "Final marker.",
      computer: [
        read,
        {
          name: "run_steps",
          arguments: {
            ...target,
            steps: [{ tool: "click", args: { element_token: "s12345678:1" } }],
          },
        },
        read,
        { name: "invoke_menu", arguments: { ...target, path: ["Tab"] } },
        { name: "invoke_menu", arguments: { ...target, path: ["Tab", "Fixture"] } },
        read,
      ],
    },
  ]);
  await send("Hand me the local fixture page");
  const first = await waitForTurns(1);
  assert(first.tools[1].body.includes("Browser handoff:"), "No real browser receipt");
  assert(
    first.tools[2].body.includes("Tab inventory is unavailable") &&
      !first.tools[2].body.includes("no open browser tabs"),
    "Handoff masqueraded as no tabs",
  );
  const card = win.locator('[data-browser-handoff="waiting"]');
  await card.waitFor({ timeout: 10_000 });
  await screenshot("01-browser-handoff.png");
  await card.getByRole("button", { name: /完成，交还|Done, return control/ }).click();
  await card.waitFor({ state: "detached" });
  const resume = await waitForTurns(2);
  assert(resume.prompt.includes("The user returned the browser"), "Wrong return continuation");
  await waitForReply("Browser returned once.");
  console.log("acceptance: actual handoff, withheld tabs and one return");
  await send("Ask me for a color");
  await waitForTurns(3);
  const question = win.locator("[data-question-request]");
  await question.getByRole("button", { name: "Amber" }).waitFor({ timeout: 10_000 });
  assert((await question.count()) === 1, "Replayed question produced two prompts");
  assert(
    (await win.getByText("question text fallback", { exact: true }).count()) === 0 &&
      (await win.getByText("Amber ·", { exact: true }).count()) === 0,
    "Async input leaked its fallback message or a missing option description",
  );
  await screenshot("02-async-question.png");
  await question.getByRole("button", { name: "Amber" }).click();
  await question.getByRole("button", { name: /发送回答|Send answer/ }).click();
  const reply = await waitForTurns(4);
  assert(reply.prompt.includes("Amber") && !reply.prompt.includes("Indigo"), "Wrong answer sent");
  await question.waitFor({ state: "detached" });
  await waitForReply("Received fixture answer.");
  console.log("acceptance: one structured question, answer delivered after provider completion");
  await send("Read the failed command");
  const handled = await waitForTurns(5);
  assert(handled.tools[1].body.includes("exit=1"), "Failed shell was not read");
  await waitForReply("Handled exit code.");
  await send("End interactions fixture");
  const last = await waitForTurns(6);
  assert(
    last.prompt.includes("End interactions fixture") &&
      !last.prompt.includes("background-agents-completed"),
    "Already observed exit produced another wake or was folded into the next prompt",
  );
  console.log("acceptance: handled exit did not trigger another turn");
  const [initial, refused, recovered, menu, , verified] = last.computer.map(
    (call) => call.result?.structuredContent,
  );
  assert(initial?.tabs?.[0]?.element_token === "s12345678:1", "Missing original tab");
  assert(
    refused?.recovery_hint?.includes("invoke_menu") &&
      recovered?.selection_hint?.includes("invoke_menu") &&
      !recovered.tabs[0].element_token,
    "Unsafe tab token after refusal",
  );
  assert(
    menu?.items?.length === 1 && verified?.tabs[0].selected,
    "Selection was not verified after recovery",
  );
  const calls = await computer.driverCalls();
  assert(
    calls.filter((call) => call.driver === "run_steps").length === 1 &&
      calls.every((call) => call.arguments.window_id === 5569),
    "Retried a click or delivered to a different window",
  );
  await waitForReply("Final marker.");
  await screenshot("03-recovery.png");
  assert(
    (await cli.invocations()).length === 6 && !errors.length,
    "Unexpected wake or renderer error in Codex interactions",
  );
  console.log(
    "acceptance: covered Chrome refused one click, menu selection verified on the same window",
  );
}

async function runScenarios() {
  if (interactions) computer = await installComputerUseStandIn(join(isolated.home, "computer"));
  const fixture = await installExternalCliFixture(join(isolated.home, "external-cli"));
  cli = codexPriority ? {
    ...fixture,
    script: fixture.scriptCodex,
    invocations: async () => (await fixture.codexEvents()).filter(row => row.event === "scripted-turn"),
  } : fixture;
  if (nativePriority) {
    native = await nativeBrowserInputFixture();
    cli = {...cli,script:native.script,invocations:native.invocations};
  }
  await mkdir(projectPath, { recursive: true });
  await mkdir(isolated.codeShellHome, { recursive: true });
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({ autoUpdates:false,featureFlags:{computer_use_cua_global:interactions},
      ...(nativePriority && {
        credentials:[{id:"local-mock",catalogId:"deepseek",apiKey:"synthetic",baseUrl:native.model.baseUrl}],
        modelConnections:[{id:"local-mock",catalogId:"deepseek",tag:"text",model:"deepseek-v4-flash",credentialId:"local-mock"}],
        defaults:{text:"local-mock"},
      }),
    }),
  );
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  for (const name of [orphan, ...kept]) {
    await mkdir(join(partitions, name), { recursive: true });
    await writeFile(join(partitions, name, "marker"), name);
  }
  identityProvider = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<script>if (window.opener) {
      window.opener.postMessage("fixture-account-42", "http://127.0.0.1:${page.address().port}");
      window.close();
    }</script>`);
  });
  identityProvider.listen(0, "127.0.0.1");
  await once(identityProvider, "listening");
  const providerOrigin = "http://127.0.0.1:" + identityProvider.address().port;
  const panelReady = Promise.withResolvers();
  page = createServer((request, response) => {
    if (inputPriority && request.url === "/wait-for-panel-focus") {
      void panelReady.promise.then(() => response.writeHead(204).end());
      return;
    }
    if (request.url === "/report.txt") {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="report.txt"',
      });
      response.end("Recorded draft");
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      `<!doctype html><title>Acceptance page</title><h1>Acceptance page</h1>
      <button id="login">Sign in with fixture provider</button><p id="account"></p>
      <script>let loginWindow;
      document.getElementById('login').onclick=()=>{loginWindow=window.open('${providerOrigin}', 'fixtureLogin', 'popup,width=500,height=600')};
      window.addEventListener('message',e=>{
        if(e.origin==='${providerOrigin}' && e.source===loginWindow && e.data==='fixture-account-42')
          document.getElementById('account').textContent='Signed in as '+e.data;
      });</script>
      <button id="filter" onclick="this.hidden=true; document.querySelector('#record').hidden=false; document.querySelector('#state').textContent='Filter removed'">Remove filter</button>
      <button hidden id="record" onclick="document.querySelector('#details').hidden=false; document.querySelector('#state').textContent+='; record expanded'">Expand first record</button>
      <section hidden id="details"><h2>First record title</h2><label>Draft ID <input oninput="document.querySelector('output').textContent=this.value"></label></section>
      <script>window.submitCount=0</script><output></output><p id="state">Filtered</p><button onclick="document.querySelector('#submits').textContent='Submissions: '+(++window.submitCount)">Submit draft</button>
      <label>Attach report<input type="file" onchange="this.files[0].text().then(value => document.querySelector('#received').textContent=this.files[0].name + ' contains ' + value)"></label><p id="received"></p>
      <a href="/report.txt" download>Download report</a><p id="submits">Submissions: 0</p>`,
    );
  });
  page.listen(0, "127.0.0.1");
  await once(page, "listening");

  // The queue scenario starts from a fresh no-repo workbench; others keep their setup.
  if (backgroundQueue || interactions) await seedViewOnlyWorkbench(isolated);
  const errors = await launch();
  const downloads = join(isolated.home, "Downloads");
  await mkdir(downloads, { recursive: true });
  await app.evaluate(({ app }, directory) => app.setPath("downloads", directory), downloads);
  await dismissTrust();

  // Orphaned partition cleanup runs once at startup, before any window opens.
  const deadline = Date.now() + 10_000;
  while ((await readdir(partitions)).includes(orphan) && Date.now() < deadline)
    await new Promise((done) => setTimeout(done, 100));
  const remaining = await readdir(partitions);
  assert(!remaining.includes(orphan), "The orphaned external-runtime partition was not removed");
  assert(
    kept.every((name) => remaining.includes(name)),
    `Startup cleanup removed an unrelated partition: ${remaining.join(", ")}`,
  );
  console.log("acceptance: orphaned external-runtime partition removed; others kept");

  const project = await registerProject();
  await dismissTrust();
  await screenshot("01-project-registered.png");
  await selectModel();

  if (interactions) return codexInteractions(errors);
  if (backgroundQueue) {
    await backgroundQueueScenario(errors);
    return;
  }

  // --- Browser: the user opens a page in the panel of a brand-new conversation,
  // before its first message. The tab lives in the project's partition.
  const pageUrl = `http://127.0.0.1:${page.address().port}/`;
  const toggle = win.locator('[data-panel-action="toggle"]');
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  await win.locator('[data-panel-action="new-tab"]:visible').click();
  await win.locator('[data-panel-menu-kind="browser"]').click();
  const slot = win.locator('[data-panel-id="browser"][data-panel-active="true"]');
  const address = slot.locator('input[placeholder*="URL"]');
  await address.fill(pageUrl);
  await address.press("Enter");
  // The src attribute updates before Electron attaches its guest to this panel.
  // Drive the first turn after the actual page is available to the user.
  await win.waitForFunction((url) => {
    const guest = document.querySelector(
      '[data-panel-id="browser"][data-panel-active="true"] webview',
    );
    try {
      return guest?.getURL().startsWith(url) && !guest.isLoadingMainFrame();
    } catch {
      return false;
    }
  }, pageUrl);
  const partition = await slot.locator("webview").getAttribute("partition");
  assert(
    partition === `persist:browser:p:${project.id}`,
    `External session tab uses partition ${partition}, not the project's`,
  );
  const storage = await app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((contents) => contents.getType() === "webview")
      .map((contents) => contents.session.storagePath),
  );
  assert(
    storage.length > 0 &&
      storage.every((path) => path?.endsWith(encodeURIComponent(`browser:p:${project.id}`))),
    `Unexpected panel storage: ${storage.join(", ")}`,
  );
  console.log(`acceptance: external session panel tab uses ${partition}`);

  // The tab was attached before the Session existed. The first turn already
  // finds it: a tab is registered with its conversation, not with a Session.
  const listTabs = { name: "browser_act", arguments: { action: "list_tabs" } };
  await cli.script([{ tools: [listTabs], text: "fixture: first reply" }]);
  await send("hello fixture");
  const first = await waitForTurns(1);
  assert(
    first.tools[0].body.includes(pageUrl) && /\(panel/.test(first.tools[0].body),
    `A tab opened before the first message is not listed: ${first.tools[0].body.slice(0, 300)}`,
  );
  await win.getByText("fixture: first reply").first().waitFor({ timeout: 15_000 });
  await screenshot("02-first-external-turn.png");
  console.log(
    "acceptance: a panel tab opened before the first message is listed in the first turn",
  );

  // --- The panel tab is one of this conversation's tabs: it is listed next to
  // the agent's own background tab and driven by id, with no grant and no
  // prompt in the panel.
  const prompt = win.getByRole("status", { name: /请求操作此标签页|asks to use this tab/ });
  const [panelTabId] = await app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((contents) => contents.getType() === "webview")
      .map((contents) => String(contents.id)),
  );
  await cli.script([
    {
      tools: [
        listTabs,
        { name: "browser_act", arguments: { action: "switch_tab", tabId: panelTabId } },
        { name: "browser_observe", arguments: {} },
        listTabs,
      ],
      text: "fixture: panel tab used directly",
    },
  ]);
  await send("read the page I have open in the browser panel");
  // Even in the default permission mode, ordinary browser actions do not ask.
  let approveOnce = win.getByRole("button", { name: /^(仅本次批准|Approve once)$/ });
  const direct = await waitForTurns(2, {
    approve: false,
    until: () => approveOnce.first().isVisible(),
  });
  assert(direct, "An ordinary browser action asked for approval");
  assert(
    direct.tools[0].body.includes(pageUrl) && /\(panel/.test(direct.tools[0].body),
    `The panel tab is not listed among this conversation's tabs: ${direct.tools[0].body.slice(0, 300)}`,
  );
  assert(/hidden, yours/.test(direct.tools[0].body), "The agent's own tab is not listed");
  assert(
    !/Error: /.test(direct.tools[1].body),
    `Switching to the panel tab failed: ${direct.tools[1].body.slice(0, 300)}`,
  );
  assert(/Acceptance page/.test(direct.tools[2].body), "Observation did not read the panel tab");
  assert(
    direct.tools[3].body.includes(`[${panelTabId}] (active)`),
    "The panel tab is not the driven tab after switching to it",
  );
  assert(!(await prompt.isVisible()), "Using a panel tab still showed an access prompt");
  await win.getByText("fixture: panel tab used directly").first().waitFor({ timeout: 15_000 });
  await screenshot("04-panel-tab-used-directly.png");
  assert(
    !(await readdir(partitions)).some((name) => name.includes("external-runtime")),
    "An external-runtime partition was created",
  );
  console.log("acceptance: panel tab listed and driven by id, without a grant or a prompt");

  if (inputPriority) {
    const click = [
      { name: "browser_observe", arguments: {} },
      {
        name: "browser_act",
        arguments: { action: "click" },
        refFrom: { call: 0, name: "Submit draft" },
      },
    ];
    const panel = (source) =>
      app.evaluate(
        ({ webContents }, { id, source }) => webContents.fromId(id).executeJavaScript(source),
        { id: Number(panelTabId), source },
      );
    await app.evaluate(({ powerMonitor }) => {
      globalThis.fixtureIdleSeconds = 0;
      powerMonitor.getSystemIdleTime = () => globalThis.fixtureIdleSeconds;
    });
    async function waitForBrowserShortcut() {
      const deadline = Date.now() + 15_000;
      while (
        !(await app.evaluate(() => typeof globalThis.__codeshellE2eStopShortcut === "function"))
      ) {
        if (Date.now() > deadline) throw new Error("Browser never registered its input shortcut");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    await cli.script([{ waitFor: new URL("/wait-for-panel-focus", pageUrl).href, tools: click, text: "first input complete" }]);
    await send("click the submit button in the selected panel tab");
    await app.evaluate(({ app, BrowserWindow }) => {
      app.focus({ steal: true });
      BrowserWindow.getAllWindows().find(window => window.isVisible() && !window.isDestroyed())?.focus();
    });
    await win
      .locator("webview")
      .first()
      .evaluate((view) => view.focus());
    await app.evaluate(({ webContents }, id) => webContents.fromId(id).focus(), Number(panelTabId));
    await app.evaluate(async ({ webContents }, id) => {
      const guest = webContents.fromId(id);
      await guest.executeJavaScript(
        'const field=document.createElement("input");field.id="human-note";document.body.prepend(field);field.focus()',
      );
      if (!guest.isFocused()) throw new Error("The fixture panel did not receive keyboard focus");
      guest.sendInputEvent({ type: "char", keyCode: "h" });
    }, Number(panelTabId));
    panelReady.resolve();
    await waitForBrowserShortcut();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert(
      (await panel('document.querySelector("#human-note").value')) === "h",
      "Target did not receive user typing",
    );
    assert(
      (await panel('document.querySelector("#submits").textContent')) === "Submissions: 0",
      "Browser interrupted the user's focused panel input",
    );
    await app.evaluate(() => {
      globalThis.fixtureIdleSeconds = 5;
    });
    await waitForTurns(3, { approve: false });
    assert(
      (await panel('document.querySelector("#submits").textContent')) === "Submissions: 1",
      "Input did not resume in the same tab",
    );
    await win.getByText("first input complete", { exact: true }).first().waitFor();

    await panel(
      'window.submitCount=0;document.querySelector("#submits").textContent="Submissions: 0";Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Submit draft").disabled=true',
    );
    await cli.script([{ tools: click, text: "stopped input returned" }]);
    await send("click the disabled submit button when it is ready");
    await waitForBrowserShortcut();
    await app.evaluate(() => globalThis.__codeshellE2eStopShortcut());
    await panel(
      'Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Submit draft").disabled=false',
    );
    const interrupted = await waitForTurns(4, { approve: false });
    assert(
      interrupted.tools.at(-1).body.includes("BLOCKED") ||
        /stopped/i.test(interrupted.tools.at(-1).body),
      "CLI did not receive an explicit stop",
    );
    assert(
      (await panel('document.querySelector("#submits").textContent')) === "Submissions: 0",
      "A stopped click executed after enabling the button",
    );
    assert(!errors.length, "Renderer failed during browser input arbitration");
    console.log(`acceptance: ${modelKey} focused panel yielded to user input; global stop cancelled the waiting click`);
    return;
  }

  // --- "Allow for this session" on a Host tool is remembered for the session.
  // Developer inspection is a Host tool that still asks.
  const forSession = win.getByRole("button", {
    name: /^(本会话一直允许|Always allow this session)$/,
  });
  const inspectDom = { name: "browser_inspect", arguments: { mode: "dom" } };
  let turns = (await cli.invocations()).length;
  await cli.script([
    { tools: [inspectDom, inspectDom], text: "fixture: allowed for the session" },
    { tools: [inspectDom], text: "fixture: still allowed" },
  ]);
  await send("inspect the page twice");
  await forSession.first().waitFor({ timeout: 20_000 });
  assert(
    (await win.getByRole("button", { name: /^(选择批准范围|Select approval scope)$/ }).count()) ===
      0,
    "An external session offers an approval scope it cannot honor",
  );
  await screenshot("04b-allow-for-session-offered.png");
  await forSession.first().click();
  // The second call of the same tool in this turn, and the next turn's, never ask.
  const sameTurn = await waitForTurns(turns + 1, {
    approve: false,
    until: () => approveOnce.first().isVisible(),
  });
  assert(
    sameTurn?.tools.length === 2 && sameTurn.tools.every((tool) => !/Error: /.test(tool.body)),
    "The same tool asked again after it was allowed for the session",
  );
  await send("inspect it once more");
  const nextTurn = await waitForTurns(turns + 2, {
    approve: false,
    until: () => approveOnce.first().isVisible(),
  });
  assert(
    nextTurn?.tools.length === 1 && !/Error: /.test(nextTurn.tools[0].body),
    "A later turn asked again for the tool allowed for the session",
  );
  await win.getByText("fixture: still allowed").first().waitFor({ timeout: 15_000 });
  // Another tool still asks: the DriveAgent launch below waits for its own card.
  console.log("acceptance: allow-for-session kept for the same tool across turns");
  turns = (await cli.invocations()).length;

  const observe = { name: "browser_observe", arguments: {} };
  const readPage = { name: "browser_observe", arguments: { mode: "read" } };
  const actOn = (call, name, action, extra = {}) => ({
    name: "browser_act",
    arguments: { action, ...extra },
    refFrom: { call, name },
  });
  const upload = join(projectPath, "attachment.txt");
  await writeFile(upload, "attachment payload");
  for (const show of ["panel", "hidden"]) {
    await app.evaluate(({ dialog }, path) => {
      const original = dialog.showOpenDialog;
      let selected = false;
      dialog.showOpenDialog = async () => {
        if (selected) {
          dialog.showOpenDialog = original;
          return { canceled: true, filePaths: [] };
        }
        selected = true;
        return { canceled: false, filePaths: [path] };
      };
    }, upload);
    const setup =
      show === "hidden" ? [{ name: "browser_navigate", arguments: { url: pageUrl, show } }] : [];
    const start = setup.length;
    const done = "fixture: draft saved in " + show;
    const tools = [
      ...setup,
      observe,
      actOn(start, "Remove filter", "click"),
      observe,
      actOn(start + 2, "Expand first record", "click"),
      observe,
      actOn(start + 4, "Draft ID", "type", { text: "123456789012345" }),
      readPage,
      actOn(start + 4, "Download report", "download"),
      actOn(start + 4, "Attach report", "upload"),
      actOn(start + 4, "Attach report", "upload"),
      readPage,
    ];
    await cli.script([{ tools, text: done }]);
    await send("Remove the filter, expand the first record and fill the ID. Leave it as a draft.");
    const turn = await waitForTurns(++turns, {
      approve: false,
      until: () => approveOnce.first().isVisible(),
    });
    assert(turn, "The draft task requested an approval in the " + show + " tab");
    assert(
      turn.tools.length === tools.length &&
        turn.tools.every(
          (tool, index) =>
            tool.status === 200 &&
            (index === tools.length - 2 || !JSON.parse(tool.body).result.isError),
        ),
      "A browser tool failed during the " + show + " draft task",
    );
    assert(
      /File selection cancelled/.test(turn.tools.at(-2).body),
      "Cancellation was not delivered",
    );
    const receipt = JSON.parse(turn.tools.at(-4).body).result.content[0].text;
    const path = receipt.match(/^Downloaded to (.+)$/)?.[1];
    assert(path?.startsWith(downloads + "/CodeShell-"), "Unexpected download receipt: " + receipt);
    assert((await readFile(path, "utf8")) === "Recorded draft", "Wrong download contents");
    const finalPage = turn.tools.at(-1).body;
    assert(
      /attachment.txt contains attachment payload/.test(finalPage),
      "Wrong attachment after cancellation: " + finalPage,
    );
    assert(
      /Filter removed; record expanded/.test(finalPage) &&
        /First record title/.test(finalPage) &&
        /123456789012345/.test(finalPage) &&
        /Submissions: 0/.test(finalPage),
      "Draft state mismatch in " + show + ": " + finalPage,
    );
    await win.getByText(done).first().waitFor({ timeout: 15_000 });
    console.log("acceptance: " + show + " draft filled without confirmation or submission");
    const loggedIn = "fixture: login callback in " + show;
    await cli.script([
      {
        tools: [
          observe,
          actOn(0, "Sign in with fixture provider", "click"),
          {
            name: "browser_act",
            arguments: {
              action: "wait",
              text: "Signed in as fixture-account-42",
              timeout_ms: 8000,
            },
          },
          readPage,
        ],
        text: loggedIn,
      },
    ]);
    await send("Sign in to the fixture site and report the account on the original page.");
    const login = await waitForTurns(++turns, {
      approve: false,
      until: () => approveOnce.first().isVisible(),
    });
    assert(
      login?.tools.length === 4 &&
        login.tools.at(-1).body.includes("Signed in as fixture-account-42"),
      "Missing cross-origin popup callback on " + show + ": " + login?.tools.at(-1)?.body,
    );
    await win.getByText(loggedIn).first().waitFor({ timeout: 15000 });
    console.log("acceptance: cross-origin popup returned to the " + show + " opener");
  }

  if (process.argv.includes("--browser-only")) {
    assert(errors.length === 0, `Renderer errors: ${errors.map((e) => e.message).join("; ")}`);
    console.log("CodeShell external session browser acceptance: passed");
    return;
  }

  // --- Goal questions: one banner above the composer, answered three ways.
  const ask = (args, text) => ({
    tools: [{ name: "wait_for_user", goal: true, arguments: args }],
    text,
  });
  const choice = (id, header, question, labels) => ({
    level: "preference",
    questions: [
      {
        id,
        header,
        question,
        options: labels.map((label) => ({ label, description: `${label} option` })),
      },
    ],
  });
  const banner = win.locator("[data-goal-reply]");
  const bar = () => win.locator("[data-goal-state]");
  await win.locator("button[aria-pressed]").filter({ hasText: "Goal" }).click();
  // A first request opens the question while the Goal continues. Its next
  // turn has no independent work, so it asks the same question and parks.
  const scriptedQuestions = [
    choice("layout", "Layout", "Which layout should the page use?", ["Compact", "Roomy"]),
    choice("theme", "Theme", "Which theme should the page use?", ["Light", "Dark"]),
    { level: "consent", question: "Publish the page to production now?" },
  ];
  const waitForQuestion = async (count) => {
    await waitForTurns(count);
    await win.locator('[data-goal-state="waiting"]').waitFor({ timeout: 20_000 });
  };
  await cli.script(scriptedQuestions.flatMap((question) => [ask(question, ""), ask(question, "")]));
  await send("Polish the acceptance page until it is ready to publish");
  await waitForQuestion(turns + 2);
  await banner.waitFor({ timeout: 20_000 });
  assert((await banner.count()) === 1, "More than one Goal question banner is shown");
  assert(
    (await banner.getAttribute("data-goal-reply-level")) === "preference" &&
      (await banner.getByRole("radio").count()) === 2 &&
      (await banner.locator("textarea, input").count()) === 0,
    "The Goal question banner is not two option cards without an input of its own",
  );
  await screenshot("05-goal-question-banner.png");
  await banner.getByRole("radio", { name: /Roomy/ }).click();
  const picked = await waitForTurns(turns + 3);
  assert(picked.prompt.includes("Roomy"), "Clicking an option did not answer the question");

  await waitForQuestion(turns + 4);
  await banner.getByRole("radio", { name: /Dark/ }).waitFor({ timeout: 20_000 });
  await send("Use the dark theme, typed in the composer");
  const typed = await waitForTurns(turns + 5);
  assert(typed.prompt.includes("typed in the composer"), "A typed message did not answer");

  await waitForQuestion(turns + 6);
  await win.locator('[data-goal-reply-level="consent"]').waitFor({ timeout: 20_000 });
  const consent = await banner.locator('[data-goal-reply-choice="option"]').allTextContents();
  assert(
    consent.join("|") === "同意|不同意" || consent.join("|") === "Agree|Disagree",
    `A consent question shows ${consent.join(" / ")}`,
  );
  assert((await banner.getByRole("radio").count()) === 0, "A consent question shows option cards");
  await screenshot("06-goal-consent-banner.png");

  // --- Goal state: three turns without progress stop it, with the reason shown.
  await banner.getByRole("button", { name: /^(同意|Agree)$/ }).click();
  const agreed = await waitForTurns(turns + 7);
  assert(/同意|Agree/.test(agreed.prompt), "The consent answer did not reach the runtime");
  const blocked = () => win.locator('[data-goal-state="paused"][data-goal-pause="no_progress"]');
  await blocked().waitFor({ timeout: 60_000 });
  assert(
    /目标卡住了|Goal blocked/.test(await blocked().innerText()),
    "The stopped Goal does not say why it stopped",
  );
  await screenshot("07-goal-stopped-no-progress.png");
  console.log(
    `acceptance: Goal questions answered; stopped after ${(await cli.invocations()).length} turns`,
  );

  // The reason survives an app restart on the same profile.
  await app.close();
  errors.push(...(await launch()));
  await dismissTrust();
  if (
    !(await bar()
      .isVisible()
      .catch(() => false))
  )
    await win.locator("aside").getByText("hello fixture").first().click();
  await blocked().waitFor({ timeout: 30_000 });
  assert(
    /目标卡住了|Goal blocked/.test(await blocked().innerText()),
    "After a restart the stopped Goal lost its reason",
  );
  await screenshot("08-goal-stopped-after-restart.png");

  if (process.argv.includes("--question-history")) {
    turns = (await cli.invocations()).length;
    await selectModel();
    await cli.script([
      ask(scriptedQuestions[0], "checking an earlier preference"),
      ask(scriptedQuestions[2], "checking earlier consent"),
    ]);
    await send("Recheck the decisions from before this restart");
    for (const count of [turns + 1, turns + 2]) {
      const repeated = await waitForTurns(count);
      assert(
        repeated.tools[0]?.body.includes("Do not ask it again"),
        "A previously answered question reopened after restart",
      );
    }
    assert(
      !(await win.locator("[data-goal-reply]").isVisible()),
      "Rechecking an answered question displayed its banner",
    );
    console.log(
      "acceptance: restarted external Goal retained both the earlier preference and consent question receipts",
    );
    return;
  }

  // A message resumes a Goal that a limit stopped; the bar shows it running.
  turns = (await cli.invocations()).length;
  await selectModel();
  await cli.script([
    {
      delayMs: 4000,
      ...ask(choice("next", "Next", "What should happen next?", ["Review", "Ship"]), ""),
    },
  ]);
  await send("Keep going with the goal");
  await win
    .locator('[data-goal-state="running"], [data-goal-state="active"]')
    .waitFor({ timeout: 20_000 });
  await screenshot("09-goal-resumed-by-message.png");
  await waitForTurns(turns + 1);
  await win.locator('[data-goal-state="waiting"]').waitFor({ timeout: 20_000 });

  // A pause the user chose is theirs: a later message does not resume the Goal.
  await bar()
    .getByRole("button", { name: /^(暂停目标|Pause goal)$/ })
    .click();
  const paused = win.locator('[data-goal-state="paused"][data-goal-pause="user"]');
  await paused.waitFor({ timeout: 20_000 });
  turns = (await cli.invocations()).length;
  await cli.script([{ text: "fixture: ordinary turn while paused" }]);
  await send("A note that is not about the goal");
  await waitForTurns(turns + 1);
  await win.getByText("fixture: ordinary turn while paused").first().waitFor({ timeout: 15_000 });
  await new Promise((done) => setTimeout(done, 4000));
  assert(
    (await cli.invocations()).length === turns + 1,
    "A user-paused Goal continued on its own after a message",
  );
  assert(await paused.isVisible(), "A user-paused Goal was resumed by a message");
  await screenshot("10-goal-user-pause-kept.png");
  console.log("acceptance: stop reason survived restart; message resumed it; user pause kept");

  // --- DriveAgent: a background Codex worker that needs an approval.
  turns = (await cli.invocations()).length;
  await cli.script([
    {
      tools: [
        {
          name: "DriveAgent",
          arguments: {
            title: "Acceptance worker task",
            prompt: "Commit the acceptance change",
            cli: "codex",
            permissionMode: "default",
          },
        },
      ],
      text: "fixture: worker launched",
    },
  ]);
  // Back to the default permission mode, so the worker's request is asked.
  await win.getByRole("button", { name: /完全访问权限|Full access/ }).click();
  await win.getByRole("option", { name: /默认权限|Default/ }).click();
  await send("Hand the commit to a Codex worker");
  // The window was replaced by the restart above.
  approveOnce = win.getByRole("button", { name: /^(仅本次批准|Approve once)$/ });
  await approveOnce.first().click();
  const launched = await waitForTurns(turns + 1, { approve: false });
  assert(!/"isError":true/.test(launched.tools[0].body), "DriveAgent did not launch the worker");
  // The worker's own request arrives in this session, named after its task.
  const workerApproval = win.getByText(/Requested by background task «Acceptance worker task»/);
  await workerApproval.waitFor({ timeout: 20_000 });
  await win
    .getByText(/^(执行过程|Process)$/)
    .last()
    .click();
  await win
    .getByRole("button", { name: /查看 .*进度|View .* progress/ })
    .first()
    .click();
  const task = win.getByRole("region", { name: /任务进度|Task progress/ });
  const awaiting = task.locator('[data-drive-agent-permission="awaiting"]');
  await awaiting.waitFor({ timeout: 20_000 });
  assert(
    (await task.getByText("Acceptance worker task", { exact: true }).count()) > 0 &&
      /等待你在原会话里审批|Waiting for your approval/.test(await awaiting.innerText()) &&
      (await task.locator("[data-drive-agent-status]").getAttribute("data-drive-agent-status")) ===
        "running",
    "The worker task view does not show its title and the pending approval",
  );
  await screenshot("11-worker-awaiting-approval.png");

  // Cancelling the worker withdraws its approval card from the parent session.
  await task.getByRole("button", { name: /^(停止|Stop)$/ }).click();
  await workerApproval.waitFor({ state: "hidden", timeout: 20_000 });
  await task
    .locator('[data-drive-agent-status="cancelled"]')
    .waitFor({ timeout: 20_000 })
    .catch(() => undefined);
  const workerEvents = await cli.codexEvents();
  const worker = workerEvents.map(
    (event) => event.event + (event.answer ? `=${event.answer.decision}` : ""),
  );
  assert(
    !worker.includes("approval=accept") && (await approveOnce.count()) === 0,
    `A cancelled worker left its approval behind (${worker.join(", ")})`,
  );
  // The worker's inline row in the parent session follows it to the end state.
  const row = win.locator("[data-drive-agent-progress]");
  await row
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => undefined);
  const rowDeadline = Date.now() + 10_000;
  const rowStatus = () => row.first().getAttribute("data-drive-agent-progress");
  while ((await rowStatus()) !== "cancelled" && Date.now() < rowDeadline)
    await new Promise((done) => setTimeout(done, 200));
  assert(
    (await rowStatus()) === "cancelled" && /已取消|Cancelled/i.test(await row.first().innerText()),
    `The parent session's worker row still reads ${await row.first().innerText()}`,
  );
  await screenshot("12-worker-cancelled-approval-gone.png");
  console.log(
    `acceptance: worker task showed its title and pending approval; cancel withdrew the card (${worker.join(", ")})`,
  );

  await cli.scriptCodex([{ text: "foreground hosted Codex" }]);
  const sessionId = await win.evaluate(() => window.crypto.randomUUID());
  async function sendHostedCodex(prompt) {
    const result = await win.evaluate(
      async ({ cwd, sessionId, prompt }) => {
        const api = window.codeshell.externalRuntime;
        await api.start({ sessionId, cwd, modelKey: "codex/gpt-6-astra" });
        return api.send({ sessionId, text: prompt, clientMessageId: window.crypto.randomUUID() });
      },
      { cwd: projectPath, sessionId, prompt },
    );
    assert(result.ok, "Foreground Codex should accept the synthetic turn");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const record = (await cli.codexEvents()).findLast(
        (event) => event.event === "scripted-turn" && event.prompt.includes(prompt),
      );
      if (record) {
        if (!nativePriority) await verifyExternalParent(record);
        return record;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw Error("Missing foreground Codex invocation");
  }
  const before = await sendHostedCodex("Synthetic foreground provider custody");
  await app.evaluate(({ app }, pid) => {
    const host = app.getAppMetrics().find((entry) => entry.pid === pid);
    if (host?.type !== "Utility" || host.name !== "CodeShell Desktop Host")
      throw Error("Unexpected fixture Host PID");
    process.kill(pid, "SIGKILL");
  }, before.ppid);
  const restartDeadline = Date.now() + 20_000;
  let successor;
  while (Date.now() < restartDeadline) {
    successor = await app.evaluate(
      ({ app }, previous) =>
        app
          .getAppMetrics()
          .find(
            (entry) =>
              entry.pid !== previous &&
              entry.type === "Utility" &&
              entry.name === "CodeShell Desktop Host",
          )?.pid,
      before.ppid,
    );
    let oldChildAlive = true;
    try {
      process.kill(before.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") oldChildAlive = false;
      else throw error;
    }
    if (successor && !oldChildAlive) break;
    successor = undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(successor, "Host did not recover or the retired Host left its provider alive");
  // The document's Host port has to reconnect before the new provider can be used.
  await waitForAsyncFunction(win, async () => {
    try {
      await window.codeshell.projectRegistry.list();
      return true;
    } catch {
      return false;
    }
  });
  await cli.scriptCodex([{ text: "recovered hosted Codex" }]);
  const after = await sendHostedCodex("Synthetic recovered foreground provider");
  assert(after.ppid === successor, "Recovered provider used the wrong Host generation");
  await win.evaluate((id) => window.codeshell.externalRuntime.stop(id), sessionId);
  console.log(
    "acceptance: foreground Claude and Codex belonged to Desktop Host; Host retirement released the child and the same session reopened on its successor",
  );
  // A paused provider Session on disk has no live task, worker turn or renderer binding.
  const coldId = "fixture-cold-external-resume";
  const manager = new SessionManager(join(isolated.codeShellHome, "sessions"));
  const { state } = manager.create(projectPath, modelKey, "claude-code", coldId);
  state.origin = "desktop";
  state.parentSessionId = null;
  state.activeGoal = {
    objective: "Restore the saved acceptance fixture",
    goalId: "cold-goal",
    revision: 2,
    paused: true,
    setAtMs: 1,
  };
  assert(manager.saveState(state), "Cold external fixture was saved");
  await cli.script([ask({ level: "preference", question: "Which fixture should continue?" }, "")]);
  await waitForAsyncFunction(
    win,
    async (id) => {
      try {
        return (await window.codeshell.goalGet(id)).goalId === "cold-goal";
      } catch {
        return false;
      }
    },
    coldId,
    { timeout: 15_000 },
  );
  const beforeResume = (await cli.invocations()).length;
  const resumed = await win.evaluate(async (sessionId) => {
    const old = await window.codeshell.goalGet(sessionId);
    const stale = await window.codeshell.goalUpdate(sessionId, {
      paused: false,
      expectedGoalId: old.goalId,
      expectedRevision: old.revision + 1,
    });
    const current = await window.codeshell.goalUpdate(sessionId, {
      paused: false,
      expectedGoalId: old.goalId,
      expectedRevision: old.revision,
    });
    return { stale: stale.updated, current: current.updated };
  }, coldId);
  assert(!resumed.stale && resumed.current, "Only the current cold Goal revision resumed");
  await waitForTurns(beforeResume + 1, { approve: false });
  console.log(
    "acceptance: the stored external Goal resumed through its owning window and a fresh provider",
  );
  assert(errors.length === 0, `Renderer errors: ${errors.map((e) => e.message).join("; ")}`);
  console.log("CodeShell external session acceptance: passed");
}

try {
  await runScenarios();
} catch (error) {
  await screenshot("failure.png").catch(() => undefined);
  if (backgroundQueue && app) {
    console.error(JSON.stringify(await frames().catch(() => [])).slice(0, 8000));
    const rows = win?.locator("[data-session-feed] article[data-turn-id]");
    const turns = await rows
      ?.evaluateAll((list) =>
        list.map((row) => [
          row.dataset.turnId,
          row.dataset.turnStatus,
          Array.from(row.querySelectorAll("[data-item-type]"), (item) => item.dataset.itemType),
        ]),
      )
      .catch(() => []);
    console.error(JSON.stringify(turns));
  }
  // The failing turn is among the latest ones.
  if (cli) {
    const recent = (await cli.invocations().catch(() => [])).slice(-3);
    console.error(JSON.stringify(recent).slice(0, 8000));
  }
  throw error;
} finally {
  await app?.close().catch(() => undefined);
  await native?.model.close();
  await new Promise((done) => (page ? page.close(done) : done()));
  if (identityProvider) await new Promise((done) => identityProvider.close(done));
  await isolated.cleanup();
}
