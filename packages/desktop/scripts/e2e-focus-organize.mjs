/*
 * Focus organize in the real app: Main's orchestration, the Host's session
 * list, the history worker's excerpts and the storage thread's log. The Focus
 * tab does not exist yet, so the window's own API drives it.
 *
 * Default: an API model (a loopback provider) organizes CodeShell, Claude Code
 * and Codex sessions; the owner's correction survives a second run, and the
 * log survives a cold start.
 *
 * --external: Mimi runs on the scripted Claude Code stand-in, which answers
 * through a hidden Session that leaves nothing behind. Opt-in, like the other
 * suites that use the CLI stand-ins: always in mock-keychain acceptance mode.
 */
/* global window */
import assert from "node:assert/strict";
import { appendFile, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  ACCEPTANCE_MOCK_KEYCHAIN_ENV,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const external = process.argv.includes("--external");
if (external) process.env[ACCEPTANCE_MOCK_KEYCHAIN_ENV] = "1";

const RELEASE = "0.12 发版";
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
  const dir = join(isolated.home, ".claude", "projects", "-work-app");
  await mkdir(dir, { recursive: true });
  const row = { cwd: "/work/app", sessionId: CLAUDE, entrypoint: "cli" };
  await writeFile(
    join(dir, `${CLAUDE}.jsonl`),
    lines(
      {
        ...row,
        type: "user",
        timestamp: new Date(at).toISOString(),
        message: { role: "user", content: "写 0.12 发版说明" },
      },
      {
        ...row,
        type: "assistant",
        timestamp: new Date(at + 1000).toISOString(),
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "发版说明初稿写好了，token=abcdefgh12345678" }],
        },
      },
    ),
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
const edit = (win, change) =>
  win.evaluate((change) => window.codeshell.taskInbox.focusEdit(change), change);
/** Start a run and wait for its result. */
async function organize(win) {
  const started = Date.now();
  await win.evaluate(() => window.codeshell.taskInbox.focusOrganize("start"));
  for (const deadline = started + 60_000; ; await sleep(150)) {
    const status = await win.evaluate(() => window.codeshell.taskInbox.focusOrganize("status"));
    if (status.state === "idle" && status.last && status.last.at >= started) return status.last;
    assert(Date.now() < deadline, `Focus organize did not finish: ${JSON.stringify(status)}`);
  }
}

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
        pet: { showExternalClaudeSessions: true, showExternalCodexSessions: true },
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
    const fixture = await prepareConfinedElectronFixture({
      appDir,
      isolated,
      origin: model.origin,
    });
    let win = await launch(fixture.env, fixture.mainEntry);

    const first = await organize(win);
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
      overview.items.map((item) => [item.title, item.sessions]),
      [[RELEASE, 2]],
    );
    assert.equal(overview.other.sessions, 1);
    assert.deepEqual(
      [overview.status.trigger, overview.status.by, overview.status.left],
      ["manual", "api", 0],
    );
    let days = await read(win, { view: "days" });
    assert.deepEqual(
      days.days.map((day) => [day.day, day.text, day.records.length]),
      [[today, "第 1 次整理了 3 段。", 3]],
    );

    const created = await edit(win, { op: "create", title: "手机 App" });
    assert.equal(created.status, "saved");
    const phone = created.item.id;
    assert.equal(
      (await edit(win, { op: "move", session: `codex:${CODEX}`, item: phone })).status,
      "saved",
    );
    overview = await read(win, { view: "overview" });
    assert.equal(overview.other.sessions, 0);
    assert.equal(overview.items.find((item) => item.id === phone).sessions, 1);

    const later = at + 5_000;
    await appendFile(
      codexRollout(CODEX),
      codexExchange(later, "重试还是失败，再看看", "原因是超时太短。"),
    );
    await appendFile(
      nativeTranscript,
      nativeExchange(later, "发版清单还差哪几项", "只差 Windows 签名。"),
    );
    const second = await organize(win);
    assert.deepEqual([second.status, second.sessions, second.records], ["done", 2, 2]);
    assert.equal(questions.length, 2);
    const asked = questions[1].segments.find((segment) => segment.source === "codex");
    assert.equal(asked.already, "第 1 次：手机端附件上传失败后重试");
    assert.equal(questions[1].items.find((item) => item.id === asked.fixedItem).title, "手机 App");
    // The model answered "no Focus" for it; the owner's choice stands.
    const kept = await read(win, { view: "item", item: phone });
    assert.deepEqual(
      kept.days.map((day) => day.records.map((record) => [record.session, record.text])),
      [[[`codex:${CODEX}`, "第 2 次：重试还是失败，再看看"]]],
    );
    assert.deepEqual((await read(win, { view: "item", item: null })).days, []);

    assert.equal((await organize(win)).status, "empty");
    assert.equal(questions.length, 2, "Nothing new never reaches a model");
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
    win = await launch(fixture.env, fixture.mainEntry);
    overview = await read(win, { view: "overview" });
    assert.deepEqual(overview.items.map((item) => [item.title, item.sessions]).sort(), [
      [RELEASE, 2],
      ["手机 App", 1],
    ]);
    days = await read(win, { view: "days" });
    assert.deepEqual([days.days[0].text, days.days[0].records.length], ["第 2 次整理了 2 段。", 3]);
    const log = (await readFile(join(sessionsDir, ".focus-log-v2.jsonl"), "utf8"))
      .trim()
      .split("\n");
    assert.deepEqual(
      log.map((line) => JSON.parse(line).kind),
      // The third organize found nothing new and is stored all the same.
      ["run", "edit", "edit", "run", "run"],
    );
    assert(!(await readdir(sessionsDir)).includes(".focus-organize-lease.json"));
    console.log(
      "PASS: Focus organized CodeShell, Claude Code and Codex sessions through an API model, kept the owner's correction on the next run, and kept its log across a cold start",
    );
  } finally {
    await app?.close();
    await model.close();
  }
}

async function externalModel() {
  await mkdir(isolated.codeShellHome, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await writeFile(
    join(isolated.codeShellHome, "settings.json"),
    JSON.stringify({
      autoUpdates: false,
      pet: { chatModelKey: "claude-code/sonnet" },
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
      text: JSON.stringify({
        newItems: [{ key: "n1", title: RELEASE }],
        records: [{ ref: "s1", item: "n1", text: "核对了发版清单，只差 Windows 签名" }],
        days: [{ day: dayOf(at), text: "主要在收尾 0.12 发版。" }],
      }),
    },
  ]);
  try {
    const win = await launch({
      [ACCEPTANCE_MOCK_KEYCHAIN_ENV]: "1",
      PATH: cli.bin + ":" + process.env.PATH,
      CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
    });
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
    // Which tools the hidden Session is given is held by external-runtime-tool-presets.test.ts
    // (`catalog: []`): the stand-in only records the calls its own script makes.
    assert.deepEqual(
      (await readdir(sessionsDir)).filter((name) => name.startsWith("pet-focus-")),
      [],
      "The hidden question Session is removed once its runtime has stopped",
    );
    console.log(
      "PASS: Focus organized through Mimi's external runtime; the hidden question Session left nothing behind",
    );
  } finally {
    await app?.close();
  }
}

try {
  await (external ? externalModel() : apiModel());
} finally {
  await isolated.cleanup();
}
