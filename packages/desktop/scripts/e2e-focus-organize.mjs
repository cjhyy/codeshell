/*
 * Focus in the real app: Main's orchestration, the Host's session list, the
 * history worker's excerpts, the storage thread's log, and the Focus tab in
 * the Mimi workbench.
 *
 * Default: the owner opens the workbench's Focus tab and clicks 整理; an API
 * model (a loopback provider) organizes CodeShell, Claude Code and Codex
 * sessions. The owner sees the Focuses and the day report, then moves, renames,
 * leaves out and merges through the tab. The move survives a second run, and
 * every correction survives a cold start. What the retired Focus summary
 * left behind is gone after the start.
 *
 * --external: Mimi runs on the scripted Claude Code stand-in, which answers
 * through a hidden Session that leaves nothing behind. Opt-in, like the other
 * suites that use the CLI stand-ins: always in mock-keychain acceptance mode.
 * The window's own API drives it.
 */
/* global window */
import assert from "node:assert/strict";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  ACCEPTANCE_MOCK_KEYCHAIN_ENV,
  expandSidebar,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  seedViewOnlyWorkbench,
} from "./electron-harness.mjs";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const workbenchDefault = process.argv.includes("--workbench-default");
const malformedFocus = process.argv.includes("--malformed-model");
const invalidFocus = process.argv.includes("--unavailable-model") || malformedFocus;
const external = process.argv.includes("--external") || workbenchDefault || invalidFocus;
const orchard = "external-runtime/codex-app-server/orchard/orchard-spark";
if (external) process.env[ACCEPTANCE_MOCK_KEYCHAIN_ENV] = "1";

const RELEASE = "0.12 发版";
const RENAMED = "0.12 正式版";
const PHONE = "手机 App";
const NATIVE = "focus-fixture-native";
const CLAUDE = "11111111-1111-4111-8111-111111111111";
const CODEX = "22222222-2222-4222-8222-222222222222";
const HIDDEN = "33333333-3333-4333-8333-333333333333";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const lines = (...records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
const two = (value) => String(value).padStart(2, "0");
/** The local calendar day, as the app cuts it. */
function dayOf(at) {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

const isolated = await makeIsolatedElectronHome("codeshell-focus-organize-");
isolated.home = await realpath(isolated.home);
isolated.codeShellHome = join(isolated.home, ".code-shell");
isolated.userDataDir = join(isolated.home, "electron-user-data");
const sessionsDir = join(isolated.codeShellHome, "sessions");
const nativeTranscript = join(sessionsDir, NATIVE, "transcript.jsonl");
const claudeTranscript = join(isolated.home, ".claude", "projects", "-work-app", `${CLAUDE}.jsonl`);
const codexRollout = (id) =>
  join(
    isolated.home,
    ".codex",
    "sessions",
    "2026",
    "12",
    "08",
    `rollout-2026-12-08T10-00-00-${id}.jsonl`,
  );

const nativeExchange = (at, ask, answer) =>
  lines(
    {
      id: `u${at}`,
      type: "message",
      timestamp: at,
      turnNumber: 1,
      data: { role: "user", content: ask },
    },
    {
      id: `a${at}`,
      type: "message",
      timestamp: at + 1000,
      turnNumber: 1,
      data: { role: "assistant", content: answer },
    },
  );
const claudeExchange = (at, ask, answer) => {
  const row = { cwd: "/work/app", sessionId: CLAUDE, entrypoint: "cli" };
  return lines(
    {
      ...row,
      type: "user",
      timestamp: new Date(at).toISOString(),
      message: { role: "user", content: ask },
    },
    {
      ...row,
      type: "assistant",
      timestamp: new Date(at + 1000).toISOString(),
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: answer }],
      },
    },
  );
};
const codexExchange = (at, ask, answer) =>
  lines(
    {
      type: "response_item",
      timestamp: new Date(at).toISOString(),
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: ask }] },
    },
    {
      type: "response_item",
      timestamp: new Date(at + 1000).toISOString(),
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: answer }],
      },
    },
  );

async function seedNative(at, ask, answer) {
  await mkdir(join(sessionsDir, NATIVE), { recursive: true });
  await writeFile(
    join(sessionsDir, NATIVE, "state.json"),
    JSON.stringify({
      sessionId: NATIVE,
      parentSessionId: null,
      title: "发版检查",
      cwd: isolated.home,
      startedAt: at,
      origin: "desktop",
      status: "completed",
      messages: [],
    }),
  );
  await writeFile(nativeTranscript, nativeExchange(at, ask, answer));
}
async function seedClaude(at) {
  await mkdir(join(claudeTranscript, ".."), { recursive: true });
  await writeFile(
    claudeTranscript,
    claudeExchange(at, "写 0.12 发版说明", "发版说明初稿写好了，token=abcdefgh12345678"),
  );
}
async function seedCodex(id, originator, at, ask, answer) {
  await mkdir(join(codexRollout(id), ".."), { recursive: true });
  await writeFile(
    codexRollout(id),
    lines({
      type: "session_meta",
      payload: { id, cwd: "/work/phone", originator, source: "cli" },
    }) + codexExchange(at, ask, answer),
  );
}

let app;
async function launch(env, mainEntry) {
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env,
    ...(mainEntry ? { mainEntry } : {}),
  });
  const win = await findCodeShellWindow(app);
  await win.evaluate(() => {
    window.focusChanges = 0;
    window.codeshell.taskInbox.onFocusChanged(() => (window.focusChanges += 1));
  });
  return win;
}
const read = (win, query) =>
  win.evaluate((query) => window.codeshell.taskInbox.focusRead(query), query);
/** Start a run, by the window's API or by a click, and wait for its result. */
async function organize(
  win,
  start = () => win.evaluate(() => window.codeshell.taskInbox.focusOrganize("start")),
) {
  const started = Date.now();
  await start();
  for (const deadline = started + 60_000; ; await sleep(150)) {
    const status = await win.evaluate(() => window.codeshell.taskInbox.focusOrganize("status"));
    if (status.state === "idle" && status.last && status.last.at >= started) return status.last;
    assert(Date.now() < deadline, `Focus organize did not finish: ${JSON.stringify(status)}`);
  }
}

/** The Focus tab, the way the owner gets there: the sidebar's Mimi, then the work rail. */
async function openFocusTab(win) {
  // Wide enough for the workbench's two columns: a narrow page folds the work rail away.
  await win.setViewportSize({ width: 1600, height: 1000 });
  await expandSidebar(win);
  await win
    .locator("#codeshell-sidebar-navigation")
    .getByRole("button", { name: /^Mimi：/ })
    .click();
  await win.locator('[data-pet-rail-view="focus"]').click();
  const pane = win.locator('[data-focus-pane="true"]');
  await pane.waitFor();
  return pane;
}
/** Click 整理 in the tab and wait for the run it started. */
const organizeInTab = (win, pane) =>
  organize(win, () => pane.locator('[data-focus-organize="true"]').click());
/** The tab's line about the last run. */
const statusLine = (pane, text) =>
  pane.locator("[data-focus-status]").getByText(text, { exact: true }).waitFor();
/** One of the tab's Focuses, by id; "other" is 其他. */
const focusRow = (pane, id) => pane.locator(`[data-focus-item="${id}"]`);
/**
 * A row's session count. Its day reads 今天 against the window's clock, and 昨天
 * once a run crosses local midnight, while the records keep the day they were stamped.
 */
const sessionCount = (count) => new RegExp(` · ${count} 个会话$`);
/** Which rows the list shows, top to bottom. */
const focusRows = (pane) =>
  pane
    .locator("[data-focus-item]")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-focus-item")));

/** What the app logged about organize runs: one line of counts per batch and per result. */
async function organizeLog() {
  const dir = join(isolated.codeShellHome, "logs", "desktop");
  const files = (await readdir(dir)).filter((name) => name.startsWith("desktop-")).sort();
  const text = (await Promise.all(files.map((name) => readFile(join(dir, name), "utf8")))).join("");
  return text
    .split("\n")
    .filter((line) => line.includes('"focus.organize.'))
    .map((line) => JSON.parse(line));
}

async function apiModel() {
  const questions = [];
  const problems = [];
  const model = await startMockProviderServer({
    scriptResponse(body) {
      const system = body.messages.find((message) => message.role === "system")?.content;
      if (typeof system !== "string" || !system.includes("帮主人整理工作记录")) return;
      if (body.tools?.length) problems.push("an organize question carried tools");
      if (body.max_tokens !== 16_000)
        problems.push("an organize question did not cap its output at 16,000 tokens");
      const input = JSON.parse(
        body.messages.findLast((message) => message.role === "user").content,
      );
      questions.push(input);
      const release = input.items.find((item) => item.title === RELEASE)?.id;
      return {
        text: JSON.stringify({
          newItems: release ? [] : [{ key: "n1", title: RELEASE }],
          records: input.segments.map((segment) => ({
            ref: segment.ref,
            // Ignores fixedItem on purpose: keeping the owner's correction is the app's job.
            item: segment.prompts.some((prompt) => prompt.includes("发版"))
              ? (release ?? "n1")
              : null,
            text: `第 ${questions.length} 次：${segment.prompts.at(-1)}`,
          })),
          days: [...new Set(input.segments.map((segment) => segment.day))].map((day) => ({
            day,
            text: `第 ${questions.length} 次整理了 ${input.segments.length} 段。`,
          })),
        }),
      };
    },
  });
  try {
    await seedOfflinePluginBootstrap(isolated.codeShellHome);
    await writeFile(
      join(isolated.codeShellHome, "settings.json"),
      JSON.stringify({
        autoUpdates: false,
        credentials: [
          { id: "offline", catalogId: "deepseek", apiKey: "fixture", baseUrl: model.baseUrl },
        ],
        modelConnections: [
          {
            id: "offline",
            catalogId: "deepseek",
            model: "deepseek-v4-flash",
            tag: "text",
            credentialId: "offline",
          },
        ],
        defaults: { text: "offline" },
        pet: { externalSessions: { visible: { "claude-code": true, codex: true } }, },
      }),
      { mode: 0o600 },
    );
    // Every line below is stamped from `at`, not from the clock when it is written:
    // the scenario stays inside one local day even when a run crosses midnight.
    let at = Date.now() - 10_000;
    if (dayOf(at) !== dayOf(at + 10_000)) at -= 10_000;
    const today = dayOf(at);
    await seedNative(at, "核对 0.12 发版清单", "清单核对完，只差 Windows 签名。");
    await seedClaude(at);
    await seedCodex(CODEX, "codex_cli_rs", at, "手机端附件上传失败后重试", "加了三次重试。");
    // Written by an automation: never part of what the owner is following.
    await seedCodex(HIDDEN, "codex_exec", at, "自动化跑的任务", "跑完了。");
    // Left by the retired Focus summary: its cache, and a usage receipt the ledger now refuses.
    const retired = [
      join(sessionsDir, ".focus-summary-v1.json"),
      join(sessionsDir, ".usage-ledger", "sessions", "focus-analysis", `${"a".repeat(64)}.json`),
    ];
    for (const file of retired) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "{}");
    }
    // A notice reply's hidden question Session from an earlier run, holding what it was asked.
    const leftover = join(sessionsDir, "pet-reply-44444444-4444-4444-8444-444444444444");
    await mkdir(leftover, { recursive: true });
    await writeFile(join(leftover, "transcript.jsonl"), "{}\n");
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    await utimes(leftover, hourAgo, hourAgo);
    retired.push(leftover);
    // The first window asks whether to trust its folder; that answer is not what this tests.
    await seedViewOnlyWorkbench(isolated);
    const fixture = await prepareConfinedElectronFixture({
      appDir,
      isolated,
      origin: model.origin,
    });
    let win = await launch(fixture.env, fixture.mainEntry);
    for (const deadline = Date.now() + 15_000; ; await sleep(150)) {
      const kept = [];
      for (const file of retired) if (await stat(file).catch(() => null)) kept.push(file);
      if (!kept.length) break;
      assert(Date.now() < deadline, `The start did not remove ${kept.join(", ")}`);
    }

    let pane = await openFocusTab(win);
    await pane.getByText(/^还没有整理过/).waitFor();
    const first = await organizeInTab(win, pane);
    assert.deepEqual(
      { ...first, at: 0 },
      {
        status: "done",
        at: 0,
        trigger: "manual",
        sessions: 3,
        records: 3,
        newItems: 1,
        items: 1,
        left: 0,
      },
    );
    await statusLine(pane, "已整理 3 个会话，归入 1 个 Focus");
    assert.equal(questions.length, 1);
    assert.deepEqual(
      questions[0].segments.map((segment) => [segment.source, segment.day, segment.prompts]).sort(),
      [
        ["claude", today, ["写 0.12 发版说明"]],
        ["codeshell", today, ["核对 0.12 发版清单"]],
        ["codex", today, ["手机端附件上传失败后重试"]],
      ],
    );
    assert(
      !JSON.stringify(questions).includes("abcdefgh12345678"),
      "Secrets are removed before an excerpt leaves the machine",
    );
    let overview = await read(win, { view: "overview" });
    assert.deepEqual(
      [overview.status.trigger, overview.status.by, overview.status.left],
      ["manual", "api", 0],
    );
    const release = overview.items.find((item) => item.title === RELEASE)?.id;
    assert(release, `No Focus named ${RELEASE}: ${JSON.stringify(overview.items)}`);
    // The list: the new Focus with two sessions, the Codex session in 其他.
    await focusRow(pane, release).getByText(`${RELEASE}`, { exact: true }).waitFor();
    await focusRow(pane, release).getByText(sessionCount(2)).waitFor();
    await focusRow(pane, "other").getByText(sessionCount(1)).waitFor();
    assert.deepEqual(await focusRows(pane), [release, "other"]);
    // The day report: the model's line for the day, and all three records.
    await pane.locator('[data-focus-view="days"]').click();
    let report = pane.locator(`[data-focus-day="${today}"]`);
    await report.getByText("第 1 次整理了 3 段。", { exact: true }).waitFor();
    assert.equal(await report.locator("[data-focus-record]").count(), 3);
    await pane.locator('[data-focus-view="items"]').click();

    // Move: a new Focus, and the Codex session out of 其他 into it.
    await pane.locator('[data-focus-create="true"]').click();
    await pane.locator('[data-focus-create-input="true"]').fill(PHONE);
    await pane.locator('[data-focus-create-save="true"]').click();
    // A row is read by what it shows: its name, count and latest record.
    await pane.locator("[data-focus-item]").getByText(PHONE, { exact: true }).waitFor();
    overview = await read(win, { view: "overview" });
    const phone = overview.items.find((item) => item.title === PHONE).id;
    const codexRecord = `codex:${CODEX}|${today}`;
    await focusRow(pane, "other").click();
    await pane.locator(`[data-focus-record-menu="${codexRecord}"]`).click();
    await pane.locator('[data-focus-record-action="move"]').click();
    await pane.locator(`[data-focus-pick="${phone}"]`).click();
    await win.getByText(`已移到「${PHONE}」`, { exact: true }).waitFor();
    await pane.getByText("这里还没有记录", { exact: true }).waitFor();
    await pane.locator('[data-focus-back="true"]').click();
    await focusRow(pane, phone).getByText(sessionCount(1)).waitFor();
    // Same last activity, so their order is not part of this.
    assert.deepEqual((await focusRows(pane)).sort(), [phone, release].sort());

    const later = at + 5_000;
    await appendFile(
      codexRollout(CODEX),
      codexExchange(later, "重试还是失败，再看看", "原因是超时太短。"),
    );
    await appendFile(
      nativeTranscript,
      nativeExchange(later, "发版清单还差哪几项", "只差 Windows 签名。"),
    );
    const second = await organizeInTab(win, pane);
    assert.deepEqual([second.status, second.sessions, second.records], ["done", 2, 2]);
    assert.equal(questions.length, 2);
    const asked = questions[1].segments.find((segment) => segment.source === "codex");
    assert.equal(asked.already, "第 1 次：手机端附件上传失败后重试");
    assert.equal(questions[1].items.find((item) => item.id === asked.fixedItem).title, PHONE);
    // The model answered "no Focus" for it; the owner's choice stands.
    await focusRow(pane, phone).click();
    await pane
      .locator(`[data-focus-record="${codexRecord}"]`)
      .getByText("第 2 次：重试还是失败，再看看")
      .waitFor();
    await pane.locator('[data-focus-back="true"]').click();
    assert.deepEqual((await focusRows(pane)).sort(), [phone, release].sort());

    assert.equal((await organizeInTab(win, pane)).status, "empty");
    await statusLine(pane, "没有新内容");
    assert.equal(questions.length, 2, "Nothing new never reaches a model");

    // Rename, then leave the Claude Code session out of later runs.
    await focusRow(pane, release).click();
    await pane.locator('[data-focus-detail-action="rename"]').click();
    await pane.locator('[data-focus-rename-input="true"]').fill(RENAMED);
    await pane.locator('[data-focus-rename-save="true"]').click();
    await pane
      .locator(`[data-focus-detail="${release}"] h3`)
      .getByText(RENAMED, { exact: true })
      .waitFor();
    await pane.locator(`[data-focus-record-menu="claude:${CLAUDE}|${today}"]`).click();
    await pane.locator('[data-focus-record-action="ignore"]').click();
    await win.getByText("这个会话以后不再整理，可以在「最近会话」里恢复计入").waitFor();
    await pane.locator('[data-focus-back="true"]').click();
    // Merge: the phone Focus into the renamed one, which then opens with all three sessions.
    await focusRow(pane, phone).click();
    await pane.locator('[data-focus-detail-action="more"]').click();
    await pane.locator('[data-focus-detail-action="merge"]').click();
    await pane.locator(`[data-focus-pick="${release}"]`).click();
    await pane.locator('[data-focus-confirm-yes="merge"]').click();
    await pane.locator(`[data-focus-detail="${release}"]`).waitFor();
    await pane.locator(`[data-focus-record="${codexRecord}"]`).waitFor();
    assert(
      (await win.evaluate(() => window.focusChanges)) >= 4,
      "Runs and edits tell the window to read again",
    );
    assert.deepEqual(problems, []);

    await app.close();
    app = undefined;
    const logged = await organizeLog();
    assert.deepEqual(
      logged
        .filter((line) => line.msg === "focus.organize.batch")
        .map((line) => [line.channel, line.segments, line.questions, line.answers, line.records]),
      [
        ["api", 3, 1, 1, 3],
        ["api", 2, 1, 1, 2],
      ],
    );
    assert.deepEqual(
      logged.filter((line) => line.msg === "focus.organize.finished").map((line) => line.status),
      ["done", "done", "empty"],
    );
    assert(
      !logged.some((line) => JSON.stringify(line).includes("发版")),
      "The log carries counts, never session text",
    );

    // A cold start: every correction is still there.
    win = await launch(fixture.env, fixture.mainEntry);
    pane = await openFocusTab(win);
    await focusRow(pane, release).getByText(RENAMED, { exact: true }).waitFor();
    await focusRow(pane, release).getByText(sessionCount(3)).waitFor();
    assert.deepEqual(await focusRows(pane), [release]);
    await pane.locator('[data-focus-view="days"]').click();
    report = pane.locator(`[data-focus-day="${today}"]`);
    await report.getByText("第 2 次整理了 2 段。", { exact: true }).waitFor();
    assert.equal(await report.locator("[data-focus-record]").count(), 3);
    await win.locator('[data-pet-rail-view="recent"]').click();
    await win.locator(`[data-pet-recent-ignored="claude:${CLAUDE}"]`).waitFor();
    // The left-out session's new work is never read again.
    await appendFile(claudeTranscript, claudeExchange(at + 8_000, "发版说明再改一版", "改好了。"));
    await win.locator('[data-pet-rail-view="focus"]').click();
    assert.equal((await organizeInTab(win, pane)).status, "empty");
    assert.equal(questions.length, 2, "A session left out is not read again");
    const log = (await readFile(join(sessionsDir, ".focus-log-v2.jsonl"), "utf8"))
      .trim()
      .split("\n");
    assert.deepEqual(
      log.map((line) => JSON.parse(line).kind),
      // The organize runs that found nothing new are stored all the same.
      ["run", "edit", "edit", "run", "run", "edit", "edit", "edit", "run"],
    );
    assert(!(await readdir(sessionsDir)).includes(".focus-organize-lease.json"));
    console.log(
      "PASS: in the workbench's Focus tab, an API model organized CodeShell, Claude Code and Codex sessions into Focuses and a day report; the owner's move survived the next run, and the rename, merge and left-out session survived a cold start",
    );
  } finally {
    await app?.close();
    await model.close();
  }
}

async function externalModel() {
  await mkdir(isolated.codeShellHome, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  const organizeAnswer = {
    newItems: [{ key: "n1", title: RELEASE }],
    records: [{ ref: "s1", item: "n1", text: "核对了发版清单，只差 Windows 签名" }],
    days: [{ day: dayOf(Date.now() - 3000), text: "主要在收尾 0.12 发版。" }],
  };
  const native = workbenchDefault || malformedFocus
    ? await startMockProviderServer({ scriptResponse: () => ({ text: JSON.stringify(organizeAnswer) }) })
    : undefined;
  const settingsPath = join(isolated.codeShellHome, "settings.json");
  await writeFile(
    settingsPath,
    JSON.stringify({
      autoUpdates: false,
      ...(native ? {
        credentials: [{ id: "offline", catalogId: "deepseek", apiKey: "fixture", baseUrl: native.baseUrl }],
        modelConnections: [{ id: "offline", catalogId: "deepseek", model: "deepseek-v4-flash", tag: "text", credentialId: "offline" }],
        defaults: { text: "offline" },
      } : {}),
      ...(workbenchDefault ? { sessionDefaults: { model: orchard } } : { pet: {
        chatModelKey: "claude-code/sonnet",
        ...(invalidFocus ? { focus: { organize: { modelKey: malformedFocus ? orchard + " " : orchard } } } : {}),
      } }),
    }),
    { mode: 0o600 },
  );
  // One exchange inside one local day, so the scripted answer names the only segment.
  if (dayOf(Date.now() - 5000) !== dayOf(Date.now())) await sleep(6000);
  const at = Date.now() - 3000;
  await seedNative(at, "核对 0.12 发版清单", "清单核对完，只差 Windows 签名。");
  const cli = await installExternalCliFixture(join(isolated.home, "cli"));
  await cli.script([
    {
      inspectTools: true,
      text: JSON.stringify({
        newItems: [{ key: "n1", title: RELEASE }],
        records: [{ ref: "s1", item: "n1", text: "核对了发版清单，只差 Windows 签名" }],
        days: [{ day: dayOf(at), text: "主要在收尾 0.12 发版。" }],
      }),
    },
  ]);
  const environment = { [ACCEPTANCE_MOCK_KEYCHAIN_ENV]: "1", ...cli.environment };
  if (malformedFocus) await seedViewOnlyWorkbench(isolated);
  try {
    const win = await launch(environment);
    if (malformedFocus) {
      const assertRejected = async (window, pane, phase) => {
        const result = await organizeInTab(window, pane);
        const claude = await cli.invocations();
        const codex = await cli.codexEvents();
        console.log("Focus malformed organize", JSON.stringify({
          phase, result, claude, codex, http: native.requests.length,
        }));
        assert.equal(result.status, "failed");
        assert.equal(result.code, "model-unavailable");
        await pane.locator("[data-focus-status]").getByText(/重新选择|Choose another/).waitFor();
        assert.deepEqual(claude, []);
        assert.deepEqual(codex, []);
        assert.equal(native.requests.length, 0);
        assert.deepEqual((await read(window, { view: "overview" })).items, []);
      };
      await assertRejected(win, await openFocusTab(win), "loaded");
      const savedFocus = async () =>
        JSON.parse(await readFile(settingsPath, "utf8")).pet.focus.organize;
      await win.evaluate(() => window.codeshell.updateSettings("user", {
        pet: { focus: { organize: { time: "19:15" } } },
      }));
      assert.deepEqual(await savedFocus(), { modelKey: orchard + " ", time: "19:15" });
      const pid = app.process().pid;
      await app.close();
      const reopened = await launch(environment);
      assert.notEqual(app.process().pid, pid, "Focus reopened in a new Desktop process");
      const pane = await openFocusTab(reopened);
      await assertRejected(reopened, pane, "reopened after unrelated save");

      const select = (modelKey) => reopened.evaluate((key) => window.codeshell.updateSettings("user", {
        pet: { focus: { organize: { modelKey: key } } },
      }), modelKey);
      await select("offline");
      const explicit = await organizeInTab(reopened, pane);
      assert.equal(explicit.status, "done");
      assert.equal(explicit.records, 1);
      assert.equal(native.requests.length, 1);
      assert.match(JSON.stringify(native.requests[0].body.messages), /核对 0.12 发版清单/);
      assert.deepEqual(await cli.invocations(), []);
      await select(null);
      assert.deepEqual(await savedFocus(), { time: "19:15" });

      await appendFile(nativeTranscript, nativeExchange(at + 1500, "DK14 clear Focus fresh excerpt", "合成答复。"));
      await cli.script([{ text: JSON.stringify({
        newItems: [], records: [{ ref: "s1", item: null, text: "清除覆盖后的摘录。" }], days: [],
      }), expectedInput: "DK14 clear Focus fresh excerpt" }]);
      const inherited = await organizeInTab(reopened, pane);
      assert.equal(inherited.status, "done", JSON.stringify(inherited));
      const turns = await cli.invocations();
      assert.deepEqual(turns.map(({ expectedInputOccurrences }) => expectedInputOccurrences), [1]);
      assert.equal(native.requests.length, 1);
      assert.deepEqual(await cli.codexEvents(), []);
      console.log("PASS Focus malformed, reopened, native reselection and clear", JSON.stringify({
        nativeAfterReselection: 1,
        inheritedClaudeAfterClear: turns.length,
      }));
      return;
    }
    if (workbenchDefault || invalidFocus) {
      const result = await organize(win);
      if (invalidFocus) {
        assert.equal(result.status, "failed");
        assert.equal(result.code, "model-unavailable");
      } else {
        assert.equal(result.status, "done");
        assert.equal(result.records, 1);
        assert.equal((await read(win, { view: "overview" })).status.by, "api");
        assert.equal(native.requests.length, 1);
      }
      assert.deepEqual(await cli.invocations(), []);
      assert.deepEqual(await cli.codexEvents(), []);
      console.log("PASS Focus model policy", JSON.stringify(result));
      return;
    }
    // The external runtime service comes up shortly after the window does.
    let result;
    for (const deadline = Date.now() + 30_000; ; await sleep(500)) {
      result = await organize(win);
      if (result.status !== "failed" || result.code !== "provider" || Date.now() > deadline) break;
    }
    assert.deepEqual(
      { ...result, at: 0 },
      {
        status: "done",
        at: 0,
        trigger: "manual",
        sessions: 1,
        records: 1,
        newItems: 1,
        items: 1,
        left: 0,
      },
    );
    const overview = await read(win, { view: "overview" });
    assert.deepEqual(
      [overview.items.map((item) => item.title), overview.status.by],
      [[RELEASE], "external"],
    );
    const turns = await cli.invocations();
    assert.equal(turns.length, 1, "One hidden question was asked");
    assert(turns[0].prompt.includes("segments"), "The question carried the session excerpts");
    assert.deepEqual(turns[0].advertisedTools, [], "The hidden question had no Host tools");
    assert.equal(turns[0].hostGuidance, false, "The hidden question received Host tool guidance");
    assert(turns[0].instructionBytes > 0 && turns[0].instructionBytes < 5_000,
      "The hidden question must receive only its task instructions");
    console.log(`Hidden Focus question instructions: ${turns[0].instructionBytes} bytes; tools: 0`);
    assert.deepEqual(
      (await readdir(sessionsDir)).filter((name) => name.startsWith("pet-focus-")),
      [],
      "The hidden question Session is removed once its runtime has stopped",
    );
    await app.close();
    app = undefined;
    const recovered = await launch(environment);
    const restored = await read(recovered, { view: "overview" });
    assert.deepEqual(restored.items.map((item) => item.title), [RELEASE]);
    assert.equal((await cli.invocations()).length, 1, "The recovered result must not ask the CLI again");
    console.log("PASS: Focus recovered the saved hidden question result without another CLI input");
  } finally {
    await app?.close();
    await native?.close();
  }
}

try {
  await (external ? externalModel() : apiModel());
} finally {
  await isolated.cleanup();
}
