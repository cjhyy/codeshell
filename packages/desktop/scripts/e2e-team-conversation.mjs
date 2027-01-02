/** Offline, real Desktop -> Host -> native workers -> streamed team reports.
 * node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs [new evidence dir] [parallel|revision|early|targeted|quick|namesakes|question|approval|cancel|queued|queued-mention|private-first] [repeat|restart|bot|lead|paired|paired-question|paired-lead|paired-approval|paired-reject]
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  chooseViewOnlyIfPrompted,
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
} from "./electron-harness.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";
import { discoveredFixtureCall } from "./operation-tool-discovery-fixture.mjs";
import { seedFixtureProjects } from "./workbench-directory-fixture.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use run-isolated-node-smoke.mjs");
const appDir = join(import.meta.dirname, "..");
const evidence = process.argv[2]
  ? resolve(process.argv[2])
  : join(await mkdtemp(join(tmpdir(), "codeshell-team-")), "evidence");
await mkdir(evidence, { mode: 0o700 });
const isolated = await makeIsolatedElectronHome("codeshell-team-flow-");
const project = join(isolated.home, "release");
const scenario = process.argv[3] ?? "sequential";
if (process.argv[4] === "restart") assert(["parallel", "quick"].includes(scenario));
const invitation = scenario === "invite" || scenario === "decline";
const parallel = scenario === "parallel";
const revision = scenario === "revision";
const early = scenario === "early";
const rejectApproval = process.argv[4] === "paired-reject";
const pairedLead = rejectApproval || ["paired-lead", "paired-approval"].includes(process.argv[4]);
const pairedQuestion = ["paired-question", "paired-lead"].includes(process.argv[4]);
const question = scenario === "question" || pairedQuestion;
// The user opens a member privately before the lead ever gives it an order.
const privateFirst = scenario === "private-first";
if (privateFirst) assert(["bot", "lead"].includes(process.argv[4]));
// Its own turn still waits for an approval when the lead's order arrives.
const privateApproval = privateFirst && process.argv[4] === "lead";
const approval =
  rejectApproval ||
  privateApproval ||
  scenario === "approval" ||
  process.argv[4] === "paired-approval";
const cancel = scenario === "cancel";
const queued = scenario === "queued";
const paired = process.argv[4] === "paired" || pairedQuestion || pairedLead;
const leadOnly = process.argv[4] === "lead";
const botMode = process.argv[4] === "bot" || paired || leadOnly;
const namesakes = scenario === "namesakes";
if (namesakes) assert.equal(process.argv[4], "bot");
const queuedMention = scenario === "queued-mention";
if (queuedMention) assert.equal(process.argv[4], "bot");
const quick =
  scenario === "quick" || namesakes || queuedMention || (privateFirst && !privateApproval);
const privatePrompt = "用户输错验证码时，界面上如何提示？";
const privateAnswer =
  "保留已填写的手机号，在验证码输入框下方提示「验证码不正确，请重新输入」。同时恢复提交按钮，方便用户重试。";
const followupPrompt = "如果连续失败三次呢？";
const followupAnswer =
  "按服务端返回的状态分两种情况处理。\n\n- 还可以重试时，把焦点放回验证码输入框。\n- 需要等待时，显示倒计时，结束后恢复「重新发送」。\n\n两种情况都保留手机号。";
const nextDraft = "倒计时结束后，按钮用什么文案？";
const targeted = scenario === "targeted" || (quick && !pairedLead);
const roles = { lead: "产品经理", web: "前端工程师", qa: "测试工程师" };
if (namesakes) roles.qa = roles.web = "工程师";
if (parallel) roles.review = "发布负责人";
const team = {
  id: "release-check",
  name: "上线评审",
  members: Object.keys(roles),
  mode: "auto",
  lead: "lead",
  workflow: parallel
    ? [
        { members: ["web", "qa"], task: "分别从实现和用户操作检查注册表单的重试流程。" },
        { members: ["review"], task: "收到两份评估后，判断是否阻断发布。" },
      ]
    : [
        { members: ["web"], task: "检查注册表单，列出错误恢复路径。" },
        { members: ["qa"], task: "根据前端的发现独立复测，给出上线建议。" },
      ],
};
if (revision) team.workflow.push({ members: ["web"], task: "根据测试回报调整修复方案。" });
const goal = "请检查手机注册流程，今天能上线吗？";
const webTask = "检查注册表单的验证码重试，指出会阻断注册的问题。";
const webReport =
  (rejectApproval ? "用户已拒绝写入验收记录。" : "") + "验证码输错后，提交按钮没有重新启用。";
const qaTask = parallel
  ? "独立测试验证码输入和重试，记录阻断注册的问题。"
  : "前端发现验证码错误后无法重新提交。请独立复测，记录复现步骤。";
const qaReport = "已复现。输错一次验证码，再输入正确的验证码，仍然无法提交。";
const revisionTask = "测试复现了输错后无法提交。请结合之前的分析给出修复方案。";
const revisionReport = "验证码校验失败时恢复提交按钮，保留手机号，允许重新输入。";
const reviewTask = "前端和测试都发现验证码重试时无法提交。请核对上线条件。";
const reviewReport = "注册主流程被阻断，修复并验证后再发布。";
const waitingForWeb = "已收到测试回报，还在等前端分析。";
const stopped = "前端检查已取消，暂不安排测试复核。";
const decision = rejectApproval
  ? "已按要求跳过写入。验证码重试仍有问题，建议暂缓上线。"
  : revision
    ? "建议暂缓上线。按前端方案恢复提交按钮并保留手机号，修复后由测试复测。"
    : "建议暂缓上线。先修复验证码重试时的按钮状态，再由测试工程师复测。";
const gate = Promise.withResolvers();
const directGate = Promise.withResolvers();
const directRequest = "请先单独总结上一个版本的改动。";
const directResult = "上一个版本只更新了颜色和图标。";
const qaGate = Promise.withResolvers();
const assignments = team.workflow.flatMap((step) => step.members);
if (targeted) delete team.workflow;
if (invitation) {
  assert(leadOnly);
  delete team.workflow;
  // Installed, but deliberately absent from the launch roster.
  roles.audit = "合规复核员";
}
const scopedReply = "前端已反馈按钮问题，本轮点名已完成。";
const secondGoal = "现在请按需安排一次独立复测。";
const scopeQuestion = "这轮要一起检查弱网重试吗？";
const scopeAnswer = "先检查验证码输入错误的情况。";
const marker = "registration-check-accepted.txt";
const approvedCommand = "touch " + marker;
const privateMarker = "previous-version-summary.txt";
const timeline = [];
const fixtureStart = Date.now();
const rendererErrors = [];
const targets = new Map();
let leadTurns = 0;
let model, app, win;

async function seed() {
  await mkdir(project);
  await mkdir(isolated.codeShellHome, { recursive: true });
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  await seedFixtureProjects(isolated, [{ name: "注册体验", path: project }]);
  const conn = { id: "local-mock", catalogId: "deepseek" };
  const save = (file, value) => writeFile(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  await save(join(isolated.codeShellHome, "desktop/trust.json"), {
    [project]: "trusted",
    [join(isolated.codeShellHome, "no-repo")]: "untrusted",
  });
  await save(join(isolated.codeShellHome, "settings.json"), {
    autoUpdates: false,
    credentials: [{ ...conn, apiKey: randomUUID(), baseUrl: model.baseUrl }],
    modelConnections: [
      { ...conn, tag: "text", model: "deepseek-v4-flash", credentialId: conn.id },
      { ...conn, id: "web-model", tag: "text", model: "deepseek-v4-pro", credentialId: conn.id },
    ],
    defaults: { text: conn.id },
  });
  for (const [name, label] of Object.entries(roles)) {
    const dir = join(isolated.codeShellHome, "profiles", name);
    await mkdir(dir, { recursive: true });
    await save(join(dir, "profile.json"), {
      name,
      label,
      description: {
        lead: "需求拆解、排期和团队协调",
        web: "页面交互、前端实现与体验优化",
        qa: "用例设计、问题复现与回归测试",
        review: "评估上线风险，核对发布条件",
      }[name],
      basePreset: "general",
      ...(name === "web" && { runtime: { id: "native", model: "web-model" } }),
      mainInstruction: "团队评估角色 role-fixture-" + name + "。",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
  }
  if (quick) return;
  const dir = join(isolated.codeShellHome, "digital-human-teams", team.id);
  await mkdir(dir, { recursive: true });
  await save(join(dir, "team.json"), team);
}

function scriptResponse(body) {
  if (!body.stream || !body.tools?.length) return { text: "注册体验" };
  const messages = JSON.stringify(body.messages);
  // A later handoff can quote a different role's name.
  const role = messages.match(/role-fixture-([a-z]+)/)?.[1];
  const event = {
    ms: Date.now() - fixtureStart,
    role,
    model: body.model,
    goal: messages.includes(goal),
    web: messages.includes(webReport),
    qa: messages.includes(qaReport),
  };
  timeline.push(event);
  if (invitation) {
    const step = timeline.filter((e) => e.role === role).length;
    const tool = (toolName, args) => ({ toolCall: { id: role + step, toolName, args } });
    const control = (args) => tool("CallTool", { name: "TeamControl", args });
    if (step === 1) return tool("ToolSearch", { query: "select:TeamControl" });
    if (role === "audit") {
      if (step === 2) return control({ action: "ask", message: "使用哪个验收编号？" });
      return { text: messages.includes("T-65") ? "已复核 T-65" : "缺少答复" };
    }
    if (step === 2) return control({ action: "candidates" });
    if (step === 3 && messages.includes("audit"))
      return control({ action: "invite", profile: "audit", message: "复核验收编号" });
    if (messages.includes("Invitation declined")) return { text: "已保留原团队" };
    if (messages.includes("已复核 T-65")) return { text: "已收齐复核结果" };
    const id = messages.match(/team-ask-[a-f0-9-]+\.session-message-[\w-]+/)?.[0];
    if (id && step < 8) return control({ action: "reply", request_id: id, message: "用 T-65" });
    return { text: "等待复核" };
  }
  if (pairedLead && pairedQuestion && role === "lead" && event.web) {
    event.questionReceipt = messages.includes("User questions answered: 1, unanswered: 0");
    event.rawAnswer = messages.includes(scopeAnswer);
  }
  if (pairedLead && approval && role === "lead" && event.web) {
    event.permissionReceipt = messages.includes(
      rejectApproval ? "User tool approvals: 0, denials: 1" : "User tool approvals: 1, denials: 0",
    );
    event.rawCommand = messages.includes(approvedCommand);
  }
  if (botMode && role === "web" && messages.includes(privatePrompt)) {
    event.direct = true;
    return { text: messages.includes(followupPrompt) ? followupAnswer : privateAnswer };
  }
  if (queued && role !== "web")
    event.sawDirect = messages.includes(directRequest) || messages.includes(directResult);
  if (role === "web") {
    event.assigned = messages.includes(webTask);
    if (revision && messages.includes(revisionTask)) {
      event.revising = true;
      return {
        textChunks: ["正在调整修复方案。", revisionReport],
        afterChunk: (i) => (i === 0 ? qaGate.promise : undefined),
      };
    }
    if (queued && !event.assigned && messages.includes(directRequest)) {
      event.direct = true;
      return {
        textChunks: ["正在查看上一个版本。", directResult],
        afterChunk: (i) => (i === 0 ? directGate.promise : undefined),
      };
    }
    const response = (id) => body.messages.find((m) => m.role === "tool" && m.tool_call_id === id);
    if (privateApproval && !event.assigned) {
      event.direct = true;
      if (response("private-call")) return { text: directResult };
      const command = "touch " + privateMarker;
      return {
        toolCall: discoveredFixtureCall(
          body.tools.map((tool) => tool.function.name),
          response("private-tools"),
          { id: "private-call", toolName: "Bash", args: { command } },
          "private-tools",
        ),
      };
    }
    if (question || approval) {
      if (!response("scope-question"))
        return {
          toolCall: discoveredFixtureCall(
            body.tools.map((tool) => tool.function.name),
            response("scope-tools"),
            approval
              ? {
                  id: "scope-question",
                  toolName: "Bash",
                  args: { command: approvedCommand },
                }
              : {
                  id: "scope-question",
                  toolName: "AskUserQuestion",
                  args: { question: scopeQuestion },
                },
            "scope-tools",
          ),
        };
      event.answered = approval ? true : messages.includes(scopeAnswer);
      return { text: event.answered ? webReport : "Missing participant answer" };
    }
    return {
      textChunks: ["正在检查提交按钮。", webReport],
      afterChunk: (i) => (i === 0 ? gate.promise : undefined),
    };
  }
  if (privateFirst && role === "qa" && !messages.includes(qaTask)) {
    event.direct = true;
    return { text: directResult };
  }
  if (role === "qa") {
    event.handoff = messages.includes("【交接背景】") && messages.includes(webReport);
    event.assigned = messages.includes(qaTask);
    return parallel
      ? {
          textChunks: ["正在复测。", qaReport],
          afterChunk: (i) => (i === 0 ? qaGate.promise : undefined),
        }
      : { text: qaReport };
  }
  if (role === "review") {
    event.assigned = messages.includes(reviewTask);
    return { text: reviewReport };
  }
  if (role !== "lead") return { text: "Unexpected or missing profile" };
  const attempt = leadTurns++;
  const turn = early && attempt > 2 ? attempt - 1 : attempt;
  if (turn === 0) {
    for (const id of assignments) {
      const found = new RegExp(roles[id] + " — Session id \\x60([\\w.-]+)\\x60").exec(messages);
      if (found) targets.set(id, found[1]);
    }
    event.reachable = [...targets.keys()];
  }
  const tool = (toolName, args) => ({ toolCall: { id: "call_" + attempt, toolName, args } });
  const search = () => tool("ToolSearch", { query: "select:SendMessageToSession" });
  const send = (id, message) => {
    event.dispatch = id;
    return tool("CallTool", {
      name: "SendMessageToSession",
      args: {
        target_session_id: targets.get(id),
        message,
        ...(id === "qa" && event.web && !parallel && { handoff: "前端工程师回报 · " + webReport }),
      },
    });
  };
  if (turn === 0) return search();
  if (targeted) {
    if (queuedMention && event.web && !messages.includes(secondGoal)) {
      return {
        textChunks: ["整理前端反馈。", scopedReply],
        afterChunk: (i) => (i === 0 ? qaGate.promise : undefined),
      };
    }
    if (queuedMention && messages.includes(secondGoal)) {
      // Reusing a known session ID must not bypass this input's @selection.
      if (turn === 5) return search();
      if (turn === 6) return send("web", "不应让前端再次执行。");
      if (turn === 7) return send("qa", qaTask);
      return { text: event.qa ? decision : "等待独立复测。" };
    }
    if (turn >= 9) {
      const cycle = Math.floor((turn - 9) / 4);
      switch ((turn - 9) % 4) {
        case 0:
          return search();
        case 1:
          return send(cycle % 2 === 0 ? "web" : "qa", cycle % 2 === 0 ? webTask : qaTask);
        case 2:
          return { text: "正在复核本轮结果。" };
        case 3:
          return { text: "复核完成 " + cycle };
      }
    }
    // Try another member of this team on purpose. A name in the standing
    // brief is insufficient to route the first input to this member.
    if (turn === 1) return send("qa", "请独立复测注册流程。");
    if (turn === 2) {
      event.rejected = /not in the host-authorized|not allowed|invalid.*target_session_id/i.test(
        messages,
      );
      return send("web", webTask);
    }
    if (!messages.includes(secondGoal)) return { text: event.web ? scopedReply : "等候前端回报。" };
    if (turn === 5) return search();
    if (turn === 6) return send("qa", qaTask);
    return { text: event.qa ? decision : "等待独立复测。" };
  }
  if (turn === 1) return send("web", webTask);
  if (leadOnly) {
    // A complete fixed step waits for its own reports. There must not be
    // extra model requests between dispatch and the first returned result.
    if (!event.web) return { text: "Missing first report" };
    if (turn === 2) return search();
    if (turn === 3) return send("qa", qaTask);
    return { text: event.qa ? decision : "Missing second report" };
  }
  if (early && attempt === 2) {
    event.early = true;
    return send("qa", "请提前安排复测。");
  }
  if (early && attempt === 3) event.refused = messages.includes("Step 1: send once");
  event.receipt = messages.includes("session-message-");
  if (cancel && turn > 2) {
    event.cancelled = /cancelled|canceled|取消/i.test(messages);
    return { text: stopped };
  }
  if (parallel) {
    if (turn === 2) return send("qa", qaTask);
    if (turn === 3) return { text: "前端和测试正在并行检查。" };
    if (!event.web && event.qa) return { text: waitingForWeb };
    if (!event.web || !event.qa) return { text: "Missing parallel reports" };
    if (turn === 5) return search();
    if (turn === 6) return send("review", reviewTask);
    return { text: messages.includes(reviewReport) ? decision : "已交发布负责人确认。" };
  }
  if (turn === 3) return search();
  if (turn === 4) return event.web ? send("qa", qaTask) : { text: "Missing first report" };
  if (revision && event.qa) {
    if (turn === 6) return search();
    if (turn === 7) return send("web", revisionTask);
    return {
      text: messages.includes(revisionReport) ? decision : "已请前端结合复测结果调整方案。",
    };
  }
  return {
    text: event.qa ? decision : turn === 2 ? "已交给前端工程师检查，等候回报。" : "已安排复测。",
  };
}

const shot = (name) =>
  win.screenshot({ path: join(evidence, name + ".png"), animations: "disabled" });
async function checkChatBar(kind, canMention = false) {
  const bar = win.locator(`[data-bot-composer="${kind}"]`);
  await bar.waitFor();
  const header = win.locator("[data-titlebar-identity]");
  assert.equal(
    await header.locator("[data-session-profile], [data-session-profile-none]").count(),
    0,
  );
  assert.deepEqual(
    await header
      .locator(":scope > span[title]")
      .evaluateAll((nodes) => nodes.map((node) => node.title)),
    ["注册体验"],
  );
  assert.equal(await bar.locator("textarea").count(), 1);
  assert.equal(await bar.locator("[data-team-choose]").count(), canMention ? 1 : 0);
  if (canMention) await bar.locator("[data-team-choose]").waitFor({ timeout: 5000 });
  await bar.getByRole("button", { name: /添加本地文件|Add local file/ }).waitFor();
  await bar.getByRole("button", { name: /语音输入|Voice input/ }).waitFor();
  assert.equal(
    await bar
      .locator(
        '[data-composer-control], [aria-label*="当前模型"], [aria-label*="对话权限"], [aria-label*="Goal"]',
      )
      .count(),
    0,
  );
  assert.equal(await bar.getByText("Goal", { exact: true }).count(), 0);
  const bounds = await bar.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const field = el.querySelector("textarea").getBoundingClientRect();
    return {
      width: field.width,
      height: box.height,
      overflow: el.scrollWidth - el.clientWidth,
      outside: Array.from(el.querySelectorAll("button")).some(
        (b) => b.getBoundingClientRect().right > box.right + 1,
      ),
    };
  });
  assert(bounds.width > 85 && bounds.overflow <= 1 && !bounds.outside, JSON.stringify(bounds));
  return bounds;
}

async function checkNamesakes({ group, composer }) {
  const send = group.locator(".cs-bot-send");
  await composer.fill("请 @工程师，独立复测。");
  await group
    .locator("[data-team-recipients]")
    .getByText(/重名|multiple members/i)
    .waitFor();
  assert(await send.isDisabled());
  await composer.press("Enter");
  assert.equal(await composer.inputValue(), "请 @工程师，独立复测。");
  await group.locator("[data-team-choose]").click();
  const picker = win.locator("[data-team-chooser]");
  await picker.getByRole("button", { name: /工程师·qa/ }).click();
  await shot("resolve-name");
  await picker.getByRole("button", { name: /更新草稿|Update draft/ }).click();
  await send.waitFor();
  assert.equal(await composer.inputValue(), "请 @工程师·qa，独立复测。");
  assert(await send.isEnabled());
  await group.locator('[data-bot-mentions="1"]').waitFor();
  await shot("resolved");
  assert.equal(timeline.length, 0);
}

async function checkTargeted({ group, composer, fixture }) {
  const chip = group.locator("[data-team-recipient]");
  const choose = group.locator("[data-team-choose]");
  const picker = win.locator("[data-team-chooser]");
  if (quick && botMode) {
    const initial = await checkChatBar("group", true);
    assert(initial.height <= 64);
    assert(await group.locator(".cs-bot-send").isDisabled());
    await win.setViewportSize({ width: 390, height: 790 });
    await checkChatBar("group", true);
    await composer.fill("请复核");
    await composer.press("ArrowLeft");
    await composer.press("ArrowLeft");
    await win.keyboard.insertText("@");
    const options = win.getByRole("listbox").getByRole("option");
    await options.filter({ hasText: "前端工程师" }).waitFor();
    assert.equal(await options.count(), 2);
    await shot("small-inline-members");
    await composer.press("ArrowDown");
    await composer.press("Enter");
    await win.keyboard.insertText("尽快");
    assert.equal(await composer.inputValue(), "请 @测试工程师 尽快复核");
    await composer.fill("");
    await choose.click();
    await picker.getByRole("button", { name: /前端工程师/ }).click();
    await picker.getByRole("button", { name: /测试工程师/ }).click();
    await shot("small-picker");
    await picker.getByRole("button", { name: /更新草稿|Update draft/ }).click();
    await group.locator("[data-bot-composer] textarea:focus").waitFor();
    await win.keyboard.insertText(goal);
    await choose.locator('[data-bot-mentions="2"]').waitFor();
    assert.equal(await chip.count(), 0);
    await checkChatBar("group", true);
    await shot("small-mentions");
    assert.equal(await composer.inputValue(), "@前端工程师 @测试工程师 " + goal);
    await win.setViewportSize({ width: 1392, height: 920 });
  } else if (quick) await composer.fill("@前端工程师 @测试工程师 " + goal);
  else {
    await choose.click();
    await picker.getByRole("button", { name: /测试工程师/ }).click();
    await picker.getByRole("button", { name: /前端工程师/ }).click();
    assert.equal(await composer.inputValue(), "");
    await shot("picker");
    await picker.getByRole("button", { name: /更新草稿|Update draft/ }).click();
    await group.locator('[data-theme-surface="composer"] textarea:focus').waitFor();
    await win.keyboard.insertText(goal);
    assert.equal(await composer.inputValue(), "@前端工程师 @测试工程师 " + goal);
    await choose.click();
    await picker.getByRole("button", { name: /清空点名|Clear picks/ }).click();
    await win.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    assert.equal(await composer.inputValue(), "@前端工程师 @测试工程师 " + goal);
  }
  if (botMode) await choose.locator('[data-bot-mentions="2"]').waitFor();
  else await chip.nth(1).waitFor();
  assert.equal(timeline.length, 0, "a mention started work before the first send");
  await shot("both");
  if (botMode) {
    await choose.click();
    await picker.getByRole("button", { name: /测试工程师/ }).click();
    await picker.getByRole("button", { name: /更新草稿|Update draft/ }).click();
    await choose.locator('[data-bot-mentions="1"]').waitFor();
  } else await chip.filter({ hasText: roles.qa }).click();
  assert.equal(await composer.inputValue(), "@前端工程师 " + goal);
  if (!botMode) assert.equal(await chip.count(), 1);
  await shot("targeted");
  if (botMode) await group.locator(".cs-bot-send").click();
  else await composer.press("Enter");
  await fixture.assertWorker(app);
  await group.locator('[data-team-exchange="running"]').first().waitFor({ timeout: 45_000 });
  await group.locator('[data-team-exchange="denied"]').first().waitFor();
  assert(timeline.some((event) => event.rejected));
  assert(!timeline.some((event) => event.role === "qa"));
  gate.resolve();
  if (queuedMention) {
    await group.getByText("整理前端反馈。", { exact: false }).first().waitFor();
    const task = "@" + roles.qa + " " + secondGoal;
    await composer.fill(task);
    await choose.locator('[data-bot-mentions="1"]').waitFor();
    await group.locator(".cs-bot-send").click();
    const queuedRow = group.locator("[data-queued-input-card]");
    await queuedRow.getByText(task).first().waitFor();
    await shot("queued-mention");
    qaGate.resolve();
    await group.getByText(decision).first().waitFor({ timeout: 45_000 });
    await queuedRow.waitFor({ state: "hidden" });
    assert.equal(await group.locator('[data-team-exchange="denied"]').count(), 2);
    assert.deepEqual(
      timeline.filter((e) => e.role !== "lead").map((e) => [e.role, e.assigned]),
      [
        ["web", true],
        ["qa", true],
      ],
    );
    await shot("delivered-mention");
    return;
  }
  await group.getByText(scopedReply).first().waitFor({ timeout: 30_000 });
  assert.deepEqual(
    timeline.filter((e) => e.role !== "lead").map((e) => e.role),
    ["web"],
  );
  assert.equal(await group.locator('[data-team-exchange="reply"]').count(), 1);
  assert.equal(await chip.count(), 0);
  assert.equal(await choose.locator("[data-bot-mentions]").count(), 0);
  await group.locator('[data-team-progress="1/1"]').waitFor();
  await shot("scoped");
  await choose.click();
  await picker.getByRole("button", { name: /测试工程师/ }).click();
  await shot("followup-picker");
  await win.keyboard.press("Escape");
  await picker.waitFor({ state: "hidden" });
  assert.equal(await composer.inputValue(), "");
  if (privateFirst) await openMemberFirst(group);
  // A new, untargeted user input can use the original authorized team.
  await group.getByRole("button", { name: /^(发送|Send)$/ }).waitFor();
  await composer.fill(secondGoal);
  await composer.press("Enter");
  await group.getByText(decision).first().waitFor({ timeout: 45_000 });
  assert.equal(await group.getByText(/已拒绝，未执行/).count(), 0);
  assert.deepEqual(
    timeline.filter((e) => e.role !== "lead" && !e.direct).map((e) => [e.role, e.assigned]),
    [
      ["web", true],
      ["qa", true],
    ],
  );
  assert.equal(await group.locator('[data-team-exchange="reply"]').count(), 2);
  await group.locator('[data-team-progress="1/1"]').waitFor();
  await shot("followup");
  // A member opened before shows its new reply as unread, not as idle.
  if (privateFirst) return;
  await group.locator("[data-team-members]").click();
  await win.locator('[data-team-member] [data-member-activity="idle"]').nth(2).waitFor();
  await win.locator('[data-team-lead-replied="true"]').waitFor();
  assert.equal(await group.locator("[data-background-tasks]").count(), 0);
  await shot("settled");
  assert.equal(await group.count(), 1);
  assert.equal(await win.locator("[data-team-member]").count(), 3);
  if (process.argv[4] === "repeat") {
    for (let cycle = 0; cycle < 6; cycle++) {
      const name = cycle % 2 === 0 ? roles.web : roles.qa;
      await composer.fill("@" + name + " 请再核对一次 " + cycle);
      await chip.filter({ hasText: name }).waitFor();
      await composer.press("Enter");
      await group
        .getByText("复核完成 " + cycle)
        .first()
        .waitFor({ timeout: 25_000 });
      await win.locator('[data-team-member] [data-member-activity="idle"]').nth(2).waitFor();
      assert.equal(await group.locator('[data-team-exchange="reply"]').count(), cycle + 3);
      await shot("repeated-" + cycle);
    }
  }
}

async function answerMember({ group, composer, draft }) {
  const waiting = group.locator('[data-team-count="waiting"]');
  await waiting.click({ timeout: 30_000 });
  const signal = botMode
    ? '[data-bot-row^="group:"] [data-bot-signal="waiting"]'
    : '[data-team-signal="waiting"]';
  await win.locator(signal).waitFor();
  const preview = win.locator("[data-team-inspection]");
  if (approval) {
    await win.locator('[data-member-activity="approval"]').waitFor();
    await preview
      .locator('[data-item-type="approval"]')
      .filter({ hasText: approvedCommand })
      .waitFor();
    assert(!(await readdir(project)).includes(marker));
    assert.equal(await win.getByRole("button", { name: /^仅本次批准$|^Approve once$/ }).count(), 0);
  } else await preview.getByText(scopeQuestion).first().waitFor();
  assert.equal(await preview.getAttribute("data-team-inspection"), targets.get("web"));
  assert.equal(
    await preview.locator("[data-approval], [data-question], input, textarea").count(),
    0,
  );
  assert(!timeline.some((e) => e.role === "qa"));
  await shot("waiting");
  await win.locator("[data-team-open-private]").click();
  const direct = win.locator('[data-team-conversation="private"]');
  if (botMode) await checkChatBar("direct");
  if (approval) {
    const allowOnce = direct.getByRole("button", { name: /^仅本次批准$|^Approve once$/ });
    await allowOnce.waitFor();
    await direct.getByText(approvedCommand, { exact: false }).first().waitFor();
    assert(!(await readdir(project)).includes(marker));
    await shot("approve");
    await allowOnce.click();
  } else {
    const answer = direct.locator("[data-question-request] input");
    await answer.fill(scopeAnswer);
    await shot("answer");
    await direct.getByRole("button", { name: /返回群聊|Back to team chat/i }).click();
    await waiting.waitFor();
    assert.equal(await composer.inputValue(), draft);
    assert.equal(await group.locator("[data-question-request] input").count(), 0);
    await waiting.click();
    await win.locator("[data-team-open-private]").click();
    await answer.waitFor();
    assert.equal(await answer.inputValue(), scopeAnswer);
    await answer.press("Enter");
  }
  await direct.getByText(webReport).first().waitFor();
  if (approval) assert((await readdir(project)).includes(marker));
  await direct.getByRole("button", { name: /返回群聊|Back to team chat/i }).click();
  await group.getByText(decision).first().waitFor({ timeout: 35_000 });
  assert.equal(await composer.inputValue(), draft);
  assert.equal(await waiting.count(), 0);
  assert.equal(await group.locator('[data-team-exchange="reply"]').count(), 2);
  assert(timeline.some((e) => e.role === "web" && e.answered));
  assert.equal(timeline.filter((e) => e.role === "qa").length, 1);
  await shot("resolved");
}

/** The lead's one order for this member was refused, so nothing ever bound it. */
async function openMemberFirst(group) {
  await group.locator("[data-team-members]").click();
  await win
    .locator("[data-team-member]")
    .filter({ hasText: roles.qa })
    .getByRole("button", { name: /打开.*单聊|Open direct chat/i })
    .click();
  const direct = win.locator('[data-team-conversation="private"]');
  const box = direct.locator('[data-theme-surface="composer"] textarea:visible').first();
  await box.fill(directRequest);
  // Waits until the chat that just opened can send.
  await direct.locator(".cs-bot-send").click();
  await direct.getByText(directResult).first().waitFor({ timeout: 35_000 });
  assert.equal(timeline.filter((e) => e.direct).length, 1);
  await shot("private-first");
  await direct.getByRole("button", { name: /返回群聊|Back to team chat/i }).click();
}

async function busyMember({ group, fixture }) {
  await group.locator("[data-team-members]").click();
  await win
    .locator("[data-team-member]")
    .filter({ hasText: roles.web })
    .getByRole("button", { name: /打开.*单聊|Open direct chat/i })
    .click();
  const direct = win.locator('[data-team-conversation="private"]');
  const box = direct.locator('[data-theme-surface="composer"] textarea:visible').first();
  await box.fill(directRequest);
  await box.press("Enter");
  await fixture.assertWorker(app);
  await direct.getByText("正在查看上一个版本。").first().waitFor({ timeout: 35_000 });
  await direct.getByRole("button", { name: /返回群聊|Back to team chat/i }).click();
  await group.locator('[data-team-count="running"]').waitFor();
}

async function checkInvitation(group) {
  const accept = scenario === "invite";
  const card = group.locator("[data-question-request]");
  await card
    .getByText(accept ? "邀请并派单" : "不邀请", { exact: true })
    .first()
    .click({ timeout: 45000 });
  await card
    .getByText(/^(发送|Send)$/)
    .first()
    .click();
  const answer = group
    .getByText(accept ? "已收齐复核结果" : "已保留原团队", { exact: true })
    .last();
  await answer.waitFor({ timeout: 45000 });
  assert.equal(
    timeline.some((event) => event.role === "audit"),
    accept,
  );
  assert.equal(await group.getByText("使用哪个验收编号？", { exact: true }).count(), 0);
  assert.equal(await group.locator("[data-team-exchange]").count(), 0);
  if (accept) {
    await group.locator("[data-team-activity]").click();
    const note = group.locator('[data-team-exchange="memberQuestion"]');
    await note.waitFor();
    assert((await note.innerText()).includes("使用哪个验收编号"));
    await group.locator('[data-team-exchange="leadAnswer"]').waitFor();
    await note.scrollIntoViewIfNeeded();
    await shot("coordination");
  }
  await win.reload();
  await answer.waitFor({ timeout: 25000 });
  await group.locator("[data-team-members]").click();
  const member = win.locator("[data-team-member]").filter({ hasText: roles.audit });
  if (accept) await member.first().waitFor({ timeout: 9000 });
  else assert.equal(await member.count(), 0);
  await shot("roster");
}

const allowOnce = (scope) => scope.getByRole("button", { name: /^仅本次批准$|^Approve once$/ });

/** The member's own turn asks first. The lead has no run yet, so nothing binds the member. */
async function askPrivately(group, fixture) {
  await group.locator("[data-team-members]").click();
  await win
    .locator("[data-team-member]")
    .filter({ hasText: roles.web })
    .getByRole("button", { name: /打开.*单聊|Open direct chat/i })
    .click();
  const direct = win.locator('[data-team-conversation="private"]');
  const box = direct.locator('[data-theme-surface="composer"] textarea:visible').first();
  await box.fill(directRequest);
  await box.press("Enter");
  await fixture.assertWorker(app);
  await allowOnce(direct).waitFor({ timeout: 45_000 });
  await direct.getByRole("button", { name: /返回群聊|Back to team chat/i }).click();
}

/** That request stays in the member's chat, and the lead's chat leads there. */
async function answerPrivately(group) {
  const chip = group.locator("[data-member-request]");
  await chip.waitFor({ timeout: 45_000 });
  // The order is sent, and waits for the member's own turn.
  for (let i = 0; i < 300 && !timeline.some((e) => e.dispatch === "web"); i++)
    await win.waitForTimeout(100);
  assert.equal(await chip.getAttribute("data-member-request"), targets.get("web"));
  assert.equal(await group.locator("[data-lead-request]").count(), 0);
  assert.equal(await allowOnce(group).count(), 0);
  await shot("private-request");
  await chip.click();
  const direct = win.locator('[data-team-conversation="private"]');
  await allowOnce(direct).waitFor();
  assert.equal((await readdir(project)).includes(privateMarker), false);
  assert(!timeline.some((event) => event.assigned));
  await allowOnce(direct).click();
  await direct.getByText(directResult).first().waitFor({ timeout: 35_000 });
  assert((await readdir(project)).includes(privateMarker));
  await direct.getByRole("button", { name: /返回群聊|Back to team chat/i }).click();
}

async function checkLeadRequest(group, composer) {
  if (privateApproval) await answerPrivately(group);
  const card = group.locator("[data-lead-request]");
  await card.waitFor({ timeout: 45_000 });
  await composer.fill("团长汇总后再发的追问");
  assert.equal(await group.locator("[data-team-exchange]").count(), 0);
  assert((await card.innerText()).includes(roles.web));
  assert(!timeline.some((event) => event.role === "qa"));
  await shot("relay");
  if (approval) {
    assert(!(await readdir(project)).includes(marker));
    assert((await card.innerText()).includes(approvedCommand));
    await card.getByRole("button", { name: /^仅本次批准$|^Approve once$/ }).click();
  } else {
    assert((await card.innerText()).includes(scopeQuestion));
    assert.match(await card.innerText(), /回答|Answer/i);
    await card.locator("input").fill(scopeAnswer);
    await win.locator('[data-bot-row="person:qa"]').click();
    await win.locator('[data-bot-direct="qa"]').waitFor();
    assert.equal(await win.locator("[data-lead-request]").count(), 0);
    await win.locator('[data-bot-row^="group:"]').first().click();
    await card.waitFor();
    assert.equal(await card.locator("input").inputValue(), scopeAnswer);
    assert.equal(await composer.inputValue(), "团长汇总后再发的追问");
    await card.locator("input").press("Enter");
  }
  await group.getByText(decision).first().waitFor({ timeout: 40_000 });
  if (approval) assert((await readdir(project)).includes(marker));
  assert.equal(await card.count(), 0);
  assert.equal(await group.locator("[data-team-exchange]").count(), 0);
  assert.equal(await composer.inputValue(), "团长汇总后再发的追问");
  assert.equal(timeline.filter((e) => e.role === "lead").length, 5);
  assert.equal(timeline.filter((e) => e.role === "qa" && e.handoff && e.assigned).length, 1);
  assert(timeline.some((e) => e.role === "web" && e.answered));
  await shot("leader");
  await group.locator("[data-team-activity]").click();
  await group.locator("[data-team-handoff] summary").click();
  assert((await group.locator("[data-team-handoff]").innerText()).includes(webReport));
  await shot("handoff");
  await group.locator("[data-team-members]").click();
  const members = group.locator("[data-team-panel=members]");
  await members.getByText(roles.web, { exact: true }).first().waitFor();
  assert.equal(
    await members.getByRole("button", { name: /打开.*单聊|Open direct chat/i }).count(),
    0,
  );
  await group.locator("[data-team-members]").click();
  await group.locator("[data-team-activity]").click();
  await win.reload();
  await group.locator('[data-team-activity][aria-expanded="false"]').waitFor();
  await group.getByText(decision).first().waitFor();
  assert.equal(await group.locator("[data-team-exchange]").count(), 0);
}

async function checkWorkflow({ group, composer, fixture, showProject }) {
  if (queued) {
    await busyMember({ group, fixture });
    // The direct chat is still running. Wait for the group composer to
    // rebind to its own Session before addressing it.
    await group.getByRole("button", { name: /^(发送|Send)$/ }).waitFor();
  }
  if (leadOnly) assert.match(await composer.getAttribute("placeholder"), /团长|lead/i);
  await composer.fill(goal);
  if (queued) await group.getByRole("button", { name: /^(发送|Send)$/ }).click();
  else {
    await composer.press("Enter");
    await fixture.assertWorker(app);
  }
  if (invitation) return checkInvitation(group);
  if (leadOnly) return checkLeadRequest(group, composer);
  const delivered = queued ? "queued" : "running";
  await group.locator(`[data-team-exchange="${delivered}"]`).first().waitFor({ timeout: 45_000 });
  await composer.fill("我还想了解网络超时的情况。");
  const draft = await composer.inputValue();
  if (question || approval) return answerMember({ group, composer, draft });
  const running = group.locator('[data-team-count="running"]');
  const progress = (count) =>
    group.locator(`[data-team-progress="${count}/${assignments.length}"]`);
  if (queued) {
    await progress(0).click();
    await win.locator('[data-team-step="1"] [data-team-delivery="queued"]').waitFor();
    assert(!timeline.some((e) => e.assigned || e.role === "qa"));
    await shot("queued");
    directGate.resolve();
  }
  if (parallel) {
    await running.filter({ hasText: "2" }).click({ timeout: 35_000 });
    await win.locator('[data-team-filter="running"]').waitFor();
    const peers = win.locator("[data-team-member]");
    assert.deepEqual(await peers.evaluateAll((rows) => rows.map((row) => row.dataset.teamMember)), [
      targets.get("web"),
      targets.get("qa"),
    ]);
    if (botMode) {
      const original = await composer.elementHandle();
      await win.locator('[data-navigation-mode="bot"]').click();
      await win.locator('[data-bot-chat="group"]').waitFor();
      assert(await original.evaluate((el) => el.isConnected));
      assert.equal(await composer.inputValue(), draft);
    }
    if (botMode) await checkChatBar("group");
    await shot("working-peers");
    await win
      .locator(`[data-team-member="${targets.get("web")}"] button`)
      .first()
      .click();
  } else await running.click();
  const inspection = win.locator("[data-team-inspection]");
  await inspection
    .getByText(/正在检查提交按钮/)
    .first()
    .waitFor();
  assert.equal(await inspection.getAttribute("data-team-inspection"), targets.get("web"));
  await inspection.locator("[data-host-message]").waitFor();
  assert.equal(await inspection.locator("[data-host-message]").count(), 1);
  if (early) {
    await group.getByText("已交给前端工程师检查，等候回报。").first().waitFor();
    assert(
      timeline.some((e) => e.refused),
      "the model did not see the step refusal",
    );
    assert.equal(await group.locator('[data-team-exchange="denied"]').count(), 1);
    assert.equal(await group.locator('[data-team-exchange="failed"]').count(), 0);
  }
  await progress(0).waitFor();
  await shot("running");
  const verifyOther =
    parallel && process.argv[4] === "restart" ? await observeTeamInNewWindow() : undefined;
  if (cancel) {
    const stop = { name: /^(停止|Stop)$/i };
    assert.equal(await inspection.getByRole("button", stop).count(), 0);
    await win.locator("[data-team-open-private]").click();
    const direct = win.locator('[data-team-conversation="private"]');
    const button = direct.getByRole("button", stop);
    if (botMode) {
      await checkChatBar("direct");
      const bar = direct.locator("[data-bot-composer]");
      const followup = "也请看一下重新发送按钮。";
      await bar.locator("textarea").fill(followup);
      await button.waitFor();
      await bar.locator(".cs-bot-send").click();
      const queue = direct.locator("[data-queued-input-card]");
      await queue.getByText(followup).first().waitFor();
      await shot("queued-bot");
      await queue.getByRole("button", { name: /删除第 1 条后续变更|Remove .*1/ }).click();
      await queue.waitFor({ state: "hidden" });
      assert.equal(await bar.locator("textarea").inputValue(), "");
    }
    await button.click();
    await button.waitFor({ state: "hidden" });
    gate.resolve();
    await direct.getByRole("button", { name: /返回群聊|Back to team chat/i }).click();
    await group.getByText(stopped).first().waitFor({ timeout: 35_000 });
    // The assignment and its report both say so.
    await group.locator('[data-team-exchange="cancelled"]').first().waitFor();
    await group.locator("[data-team-interrupted]").waitFor();
    await progress(0).click();
    await win.locator('[data-team-step="1"] [data-team-delivery="cancelled"]').waitFor();
    await win.locator('[data-team-step="2"] [data-team-delivery="notStarted"]').waitFor();
    assert.equal(await composer.inputValue(), draft);
    assert(timeline.some((event) => event.cancelled));
    assert(!timeline.some((event) => event.role === "qa" || event.dispatch === "qa"));
    assert.equal(await group.locator('[data-team-exchange="reply"]').count(), 0);
    await shot("cancelled");
    return;
  }
  if (parallel) {
    qaGate.resolve();
    await group.getByText(waitingForWeb).first().waitFor({ timeout: 30_000 });
    await progress(1).waitFor();
    assert.equal(await inspection.getAttribute("data-team-inspection"), targets.get("web"));
    assert.equal(await composer.inputValue(), draft);
    assert(!timeline.some((e) => e.role === "review" || e.dispatch === "review"));
    await shot("partial");
  } else {
    assert(!timeline.some((event) => event.role === "qa"), "review began before the first report");
  }
  gate.resolve();
  if (revision) {
    // The first reply must not satisfy a later request to the same Session.
    await inspection
      .getByText(/正在调整修复方案/)
      .first()
      .waitFor({ timeout: 45_000 });
    assert.equal(await inspection.locator("[data-host-message]").count(), 2);
    await progress(2).click();
    await win.locator('[data-team-step="1"] [data-team-delivery="responded"]').waitFor();
    await win.locator('[data-team-step="3"] [data-team-delivery="running"]').waitFor();
    await shot("revising");
    await win.locator('[data-team-step="3"] button').first().click();
    const revising = timeline.find((e) => e.revising);
    assert(revising?.web && revising.assigned, "second request lost the first round of work");
    qaGate.resolve();
  }
  await group.getByText(decision).first().waitFor({ timeout: 45_000 });
  assert.equal(await composer.inputValue(), draft);
  assert.equal(await inspection.getAttribute("data-team-inspection"), targets.get("web"));
  await progress(assignments.length).waitFor();
  // The member's private run and its assignment both ended while it was on show.
  if (queued) await running.waitFor({ state: "hidden" });
  await shot("completed");
  await verifyOther?.();
  await win
    .locator("[data-team-panel]")
    .getByRole("button", { name: /下一位成员|Next member/ })
    .click();
  await inspection.getByText(qaReport).first().waitFor();
  assert.equal(await inspection.getAttribute("data-team-inspection"), targets.get("qa"));
  await shot("reviewer");
  if (parallel) {
    await win.locator("[data-team-panel-back]").click();
    await win.locator('[data-team-filter="running"]').waitFor();
    await win.locator("[data-team-member]").first().waitFor({ state: "hidden" });
    await win.locator("[data-team-filter] button").click();
    assert.equal(await win.locator("[data-team-member]").count(), 4);
  }
  const viewFrom = async (exchange, role) => {
    const id = targets.get(role);
    await group
      .locator(`[data-team-exchange="${exchange}"] [data-team-preview="${id}"]`)
      .last()
      .click();
    await win.locator(`[data-team-inspection="${id}"]`).waitFor();
    assert.equal(await composer.inputValue(), draft);
  };
  await viewFrom("reply", "web");
  await viewFrom("responded", "qa");
  await progress(assignments.length).click();
  await win.locator('[data-team-lead-replied="true"]').waitFor();
  const steps = win.locator('[data-team-panel="workflow"] [data-team-step]');
  assert.equal(await steps.count(), team.workflow.length);
  assert.equal(await steps.locator('[data-team-delivery="responded"]').count(), assignments.length);
  await shot("workflow");
  await steps.first().locator("button").first().click();
  await win.locator(`[data-team-inspection="${targets.get("web")}"]`).waitFor();
  await win.locator("[data-team-panel-back]").click();
  await steps.first().waitFor();
  await win
    .locator("[data-team-panel]")
    .getByRole("button", { name: /关闭成员视图|Close member view/ })
    .click();
  await shot("chat");
  if (botMode) {
    await win.locator('[data-navigation-mode="session"]').click();
    await shot("session-group");
    await win.locator('[data-navigation-mode="bot"]').click();
    assert.equal(await composer.inputValue(), draft);
  }
  const assignment = group.locator('[data-team-anchor$="-task"]').first();
  const anchor = await assignment.getAttribute("data-team-anchor");
  const reply = group.locator('[data-team-anchor$="-report"]:focus');
  await assignment.locator('[data-team-jump="report"]').click();
  await reply.waitFor();
  assert.equal(await reply.getAttribute("data-team-anchor"), anchor.replace(/-task$/, "-report"));
  await shot("paired");
  await reply.locator('[data-team-jump="task"]').click();
  await group.locator(`[data-team-anchor="${anchor}"]:focus`).waitFor();
  assert.equal(await composer.inputValue(), draft);
  assert.equal(await group.locator("[data-background-tasks]").count(), 0);
  assert.equal(await group.locator('[data-team-exchange="responded"]').count(), assignments.length);
  if (queued) {
    assert.equal(timeline.filter((e) => e.direct).length, 1);
    assert(!timeline.some((e) => e.sawDirect), "direct text was forwarded outside the member");
    assert.equal(await group.getByText(directResult).count(), 0);
  }
  assert.equal(await group.locator('[data-team-exchange="reply"]').count(), assignments.length);
  assert.deepEqual(
    timeline.filter((e) => e.dispatch && !e.early).map((e) => e.dispatch),
    assignments,
  );
  for (const role of new Set(assignments)) {
    assert.deepEqual(
      timeline.filter((e) => e.role === role && !e.direct).map((e) => e.assigned),
      assignments.filter((id) => id === role).map(() => true),
    );
  }
  assert(timeline.some((e) => e.role === "lead" && e.web && e.qa));
  if (botMode && parallel) await checkBotMode(group, composer, draft);
  await win.reload();
  await group.getByText(decision).first().waitFor({ timeout: 25_000 });
  // The full parallel-mode tour explicitly switches back to Session.
  // The remaining Bot cases must restore their compact chat and sidebar.
  if (botMode && !parallel) {
    await win.locator('[data-navigation-mode="bot"][aria-pressed="true"]').waitFor();
    await win.locator('[data-bot-row^="group:"][aria-current="page"]').waitFor();
    await checkChatBar("group");
  } else await showProject();
  await group.locator("[data-team-members]").click();
  await win.locator("[data-team-member]").nth(2).waitFor();
  await progress(assignments.length).waitFor();
  await win.locator('[data-team-lead-replied="true"]').waitFor();
  for (const label of Object.values(roles)) {
    await win.locator("[data-team-member]").filter({ hasText: label }).first().waitFor();
  }
  await shot("restored");
  assert.equal(await group.locator('[data-team-exchange="reply"]').count(), assignments.length);
  if (queued) {
    await win
      .locator("[data-team-member]")
      .filter({ hasText: roles.web })
      .locator("button")
      .first()
      .click();
    await inspection.getByText(directResult, { exact: false }).first().waitFor();
    await inspection.getByText(webTask).first().waitFor();
    assert.equal(await inspection.locator("[data-host-message]").count(), 1);
    await shot("replayed-member");
  }
}

async function checkBotMode(group, composer, draft) {
  const toggle = (name) => win.locator('[data-navigation-mode="' + name + '"]').click();
  const botList = win.locator("[data-bot-list]");
  const groupButton = botList.locator('[data-bot-row^="group:"]');
  const contact = botList.locator('[data-bot-row="person:web"]');
  const box = win
    .locator('[data-chat-variant="main"] [data-theme-surface="composer"] textarea:visible')
    .first();
  await groupButton.waitFor();
  await botList.locator('[data-bot-filter="groups"]').click();
  assert.equal(await contact.count(), 0);
  await botList.locator('[data-bot-filter="all"]').click();
  const search = botList.locator("input");
  await search.fill("前端");
  await contact.waitFor();
  await shot("search");
  await search.press("Escape");
  await contact.click();
  await win.locator('[data-bot-direct="web"]').waitFor();
  const oneLine = await checkChatBar("direct");
  assert(oneLine.height <= 64);
  const bar = win.locator('[data-bot-composer="direct"]');
  assert(await bar.locator(".cs-bot-send").isDisabled());
  await box.fill("注册页有两个问题");
  await box.press("Shift+Enter");
  await box.press("Shift+Enter");
  await win.keyboard.insertText("验证码错误如何提示？");
  assert.equal(await box.inputValue(), "注册页有两个问题\n\n验证码错误如何提示？");
  const file = join(project, "注册反馈.txt");
  await writeFile(file, "表单反馈");
  const chooser = win.waitForEvent("filechooser");
  await bar.getByRole("button", { name: /添加本地文件|Add local file/ }).click();
  await (await chooser).setFiles(file);
  const chip = win.locator("[data-local-path-attachments]");
  await chip.getByText("注册反馈.txt", { exact: true }).waitFor();
  const multiline = await checkChatBar("direct");
  assert(multiline.height > oneLine.height + 45);
  await shot("attachment");
  await toggle("session");
  await chip.waitFor();
  assert.equal(await box.inputValue(), "注册页有两个问题\n\n验证码错误如何提示？");
  await toggle("bot");
  await chip.locator("button").click();
  await chip.waitFor({ state: "hidden" });
  await box.fill(privatePrompt);
  await bar.locator(".cs-bot-send").click();
  await win
    .locator("[data-actor-response]")
    .getByText(privateAnswer, { exact: false })
    .first()
    .waitFor({ timeout: 35000 });
  await win.locator("[data-actor-response]").first().waitFor();
  await win.mouse.move(780, 45);
  await win
    .locator('[data-bot-row="person:web"]')
    .getByText(/保留已填写/)
    .waitFor();
  await shot("direct-reply");
  await box.fill(followupPrompt);
  await box.press("Enter");
  await groupButton.waitFor();
  await win
    .locator("[data-actor-response]")
    .getByText(/两种情况都保留手机号/)
    .waitFor({ timeout: 35000 });
  await contact.getByText(/按服务端返回/).waitFor();
  await box.fill(nextDraft);
  const original = await box.elementHandle();
  const id = await win.locator("[data-session-feed]").first().getAttribute("data-session-id");
  assert(id && id !== targets.get("web"));
  await shot("direct");
  await toggle("session");
  assert.equal(await box.inputValue(), nextDraft);
  assert(await original.evaluate((el) => el.isConnected));
  const sessionBar = win.locator('[data-theme-surface="composer"]');
  assert.equal(await win.locator("[data-bot-composer]").count(), 0);
  await sessionBar.getByText("Goal", { exact: true }).waitFor();
  await sessionBar.locator('[aria-label*="当前模型"]').waitFor();
  await sessionBar.locator('[aria-label*="对话权限"]').waitFor();
  await sessionBar.locator('[data-composer-control="context-usage"]').waitFor();
  await win.locator("[data-titlebar-identity] [data-session-profile]").waitFor();
  await shot("session");
  await toggle("bot");
  await checkChatBar("direct");
  await win.locator('[data-bot-direct="web"] > button').click();
  await win.locator('[data-bot-dialog="profile"]').waitFor();
  await shot("profile");
  await win.keyboard.press("Escape");
  await win.locator("[data-bot-new]").click();
  await win.locator("[data-bot-welcome]").waitFor();
  await shot("new-direct");
  assert.equal(await box.inputValue(), "");
  await box.fill("还有一个关于网络中断的问题");
  await win.locator("[data-bot-switch]").click();
  await win.locator('[data-bot-dialog="history"]').waitFor();
  assert.equal(await win.locator("[data-bot-thread]").count(), 3);
  await shot("history");
  await win.locator('[data-bot-thread="' + id + '"]').click();
  await win.getByText(privateAnswer, { exact: false }).first().waitFor();
  assert.equal(await box.inputValue(), nextDraft);
  await groupButton.click();
  await group.getByText(decision).first().waitFor();
  assert.equal(await composer.inputValue(), draft);
  assert.equal(await group.getByText(followupPrompt).count(), 0);
  await group.locator('[data-team-progress="3/3"]').waitFor();
  await win.locator("html").evaluate((el) => el.classList.add("dark"));
  await shot("bot-dark");
  await win.locator("html").evaluate((el) => el.classList.remove("dark"));
  await win.setViewportSize({ width: 390, height: 790 });
  await win.locator('[data-sidebar-action="toggle"]').click();
  await contact.waitFor();
  await shot("bot-drawer");
  await contact.click();
  await win.locator('[data-bot-direct="web"]').waitFor();
  await win.getByText(privateAnswer, { exact: false }).first().waitFor();
  assert.equal(await box.inputValue(), nextDraft);
  await win
    .getByText(/两种情况都保留手机号/)
    .first()
    .waitFor();
  assert(
    await win
      .locator('[data-chat-variant="main"]')
      .first()
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
  await checkChatBar("direct");
  await shot("bot-small");
  await win.setViewportSize({ width: 1392, height: 920 });
  await groupButton.click();
  await group.getByText(decision).first().waitFor();
  await toggle("session");
}

async function launch(fixture) {
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    env: { ...fixture.env, CODESHELL_E2E_MOCK_KEYCHAIN: "1" },
    mainEntry: fixture.mainEntry,
  });
  win = await findCodeShellWindow(app);
  win.on("pageerror", (error) => rendererErrors.push(error.message));
  win.setDefaultTimeout(15_000);
  await win.setViewportSize({ width: 1392, height: 920 });
  await chooseViewOnlyIfPrompted(win);
  await win.bringToFront();
}

async function openRegisteredGroup(page) {
  const sidebar = page.locator("aside");
  // A session can have the project's name. Only the project button expands the list.
  const project = sidebar
    .getByRole("button", { name: "注册体验", exact: true })
    .and(sidebar.locator("button[aria-expanded]"));
  await project.waitFor();
  if ((await project.getAttribute("aria-expanded")) === "false") await project.click();
  await sidebar.locator('[data-sidebar-team="group"]').click({ timeout: 25_000 });
  return page.locator('[data-team-conversation="group"]');
}

async function observeTeamInNewWindow() {
  const opened = app.waitForEvent("window", { timeout: 15_000 });
  await win.evaluate(() => globalThis.window.codeshell.newWindow());
  const other = await opened;
  other.on("pageerror", (error) => rendererErrors.push(error.message));
  other.setDefaultTimeout(15_000);
  await other.setViewportSize({ width: 1320, height: 900 });
  await chooseViewOnlyIfPrompted(other);
  await other.bringToFront();
  const group = await openRegisteredGroup(other);
  await group.getByText(goal).first().waitFor();
  await group.locator("[data-team-members]").click();
  for (const id of ["web", "qa"])
    await other.locator(`[data-team-member="${targets.get(id)}"]`).waitFor();
  // The public workflow can account for the final reviewer before the
  // reviewer has any Session, link or inspectable history.
  assert.equal(await other.locator("[data-team-member]").count(), 3);
  await other.locator('[data-team-pending="review"]').waitFor();
  await group.locator('[data-team-progress="0/3"]').waitFor();
  const web = other.locator(`[data-team-member="${targets.get("web")}"]`);
  if (!(await web.innerText()).includes(roles.web)) {
    assert((await web.innerText()).includes("web"));
    await other
      .locator("[data-team-panel]")
      .getByText(/配置名|profile IDs/i)
      .waitFor();
  }
  await other.screenshot({ path: join(evidence, "second-window.png"), animations: "disabled" });
  await other
    .locator(`[data-team-member="${targets.get("web")}"] button`)
    .first()
    .click();
  const preview = other.locator("[data-team-inspection]");
  await preview
    .getByText(/正在检查提交按钮/)
    .first()
    .waitFor();
  await win.bringToFront();
  return async () => {
    await other.bringToFront();
    await group.getByText(decision).first().waitFor();
    await group.locator('[data-team-progress="3/3"]').waitFor();
    assert.equal(await preview.getAttribute("data-team-inspection"), targets.get("web"));
    await preview.getByText(webReport, { exact: false }).first().waitFor();
    await other.locator("[data-team-panel-back]").click();
    await other.locator(`[data-team-member="${targets.get("review")}"]`).waitFor();
    assert.equal(await other.locator("[data-team-member]").count(), 4);
    await other.locator('[data-team-lead-replied="true"]').waitFor();
    await other.screenshot({ path: join(evidence, "other-completed.png"), animations: "disabled" });
    await other.close();
    await win.bringToFront();
  };
}

/** A fresh Main, Host and renderer must find the same registered Sessions
 * without reading a template, replaying the task or creating more workers. */
async function checkRestart(fixture) {
  const before = app.process().pid;
  const calls = timeline.length;
  await app.close();
  app = undefined;
  win = undefined;
  await launch(fixture);
  assert.notEqual(app.process().pid, before);
  const group = await openRegisteredGroup(win);
  await group.getByText(decision).first().waitFor({ timeout: 25_000 });
  assert.equal(await group.locator('[data-team-exchange="reply"]').count(), assignments.length);
  await group.locator("[data-team-members]").click();
  for (const [role, id] of targets)
    await win.locator(`[data-team-member="${id}"]`).filter({ hasText: roles[role] }).waitFor();
  assert.equal(await win.locator("[data-team-member]").count(), targets.size + 1);
  // The Host restores a sealed ad hoc roster, including permission to
  // pick its members. A fixed workflow still owns its own recipients.
  const choose = group.locator("[data-team-choose]");
  assert.equal(await choose.count(), quick ? 1 : 0);
  if (quick) {
    await choose.click();
    const picker = win.locator("[data-team-chooser]");
    for (const name of [roles.web, roles.qa])
      await picker.getByRole("button", { name: new RegExp(name) }).waitFor();
    await win.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
  }
  await shot("cold-roster");
  const web = targets.get("web");
  await win.locator(`[data-team-member="${web}"] button`).first().click();
  await win
    .locator(`[data-team-inspection="${web}"]`)
    .getByText(webReport, { exact: false })
    .first()
    .waitFor();
  await shot("cold-history");
  await win.setViewportSize({ width: 700, height: 810 });
  const narrow = win.getByRole("dialog", { name: /团队协作|Team activity/i });
  await narrow.getByText(webReport, { exact: false }).first().waitFor();
  await win.locator("html").evaluate((el) => el.classList.add("dark"));
  assert(await narrow.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await shot("cold-narrow");
  await win.keyboard.press("Escape");
  await narrow.waitFor({ state: "hidden" });
  await group.getByText(decision).first().waitFor();
  await shot("cold-chat");
  assert.equal(timeline.length, calls, "opening saved history started model work");
}

try {
  model = await startMockProviderServer({ scriptResponse });
  const fixture = await prepareConfinedElectronFixture({
    appDir,
    isolated,
    origin: model.origin,
    loopbackOnly: paired,
  });
  await seed();
  await launch(fixture);
  const sidebar = win.locator("aside");
  await sidebar.getByRole("button", { name: "注册体验", exact: true }).click({ timeout: 45000 });
  if (paired) {
    assert(quick);
    const { checkPairedBots } = await import("./paired-bots.mjs");
    await checkPairedBots({
      win,
      evidence,
      roles,
      privatePrompt,
      privateAnswer,
      leadOnly: pairedLead,
      approvedCommand: approval ? approvedCommand : undefined,
      rejectApproval,
      memberQuestion: pairedQuestion ? { prompt: scopeQuestion, answer: scopeAnswer } : undefined,
      goal,
      scopedReply,
      secondGoal,
      decision,
      release: () => gate.resolve(),
      openRegisteredGroup,
      verify: () => fixture.assertWorker(app),
    });
    if (pairedLead) {
      assert.equal(timeline.filter((e) => e.role === "web" && e.answered).length, 1);
      if (pairedQuestion) {
        assert(
          timeline.some((e) => e.questionReceipt),
          "missing member question receipt",
        );
        assert(!timeline.some((e) => e.rawAnswer), "raw answer copied into coordinator history");
      }
      assert.equal(timeline.filter((e) => e.role === "qa" && e.handoff && e.assigned).length, 1);
      if (approval) {
        assert.equal((await readdir(project)).includes(marker), !rejectApproval);
        assert(
          timeline.some((e) => e.permissionReceipt),
          "missing tool approval outcome",
        );
        assert(!timeline.some((e) => e.rawCommand), "raw command copied into coordinator history");
      }
    } else assert(timeline.some((event) => event.rejected));
    if (pairedQuestion) assert(timeline.some((event) => event.role === "web" && event.answered));
    if (!pairedLead)
      assert.deepEqual(
        timeline.filter((row) => row.role !== "lead").map((row) => row.role),
        [
          "web",
          "web",
          ...(pairedQuestion ? ["web"] : []),
          "qa",
          ...(process.argv[5] ? ["web"] : []),
        ],
      );
  } else {
    if (botMode && quick) {
      await win.locator('[data-navigation-mode="bot"]').click();
      await win.locator('[data-bot-row="person:lead"]').waitFor();
      await win.locator('[data-bot-contact="web"]').waitFor();
      assert.equal(await win.locator("[data-bot-contact]").count(), 3);
      await shot("contacts");
      await win.locator("[data-bot-create]").click();
    } else {
      await sidebar.getByRole("button", { name: /数字人|Digital humans/i }).click();
    }
    if (quick) {
      if (!botMode) await win.locator("[data-start-group]").click();
      const editor = win.locator("[data-team-editor]");
      const submit = editor.locator('button[type="submit"]');
      await editor.locator('[data-team-option="lead"]').click();
      assert(await submit.isDisabled());
      await editor.locator('[data-team-option="web"]').click();
      await editor.locator('[data-team-option="qa"]').click();
      assert(await submit.isEnabled(), "group name should be optional");
      assert.equal(await editor.locator("[data-team-builder]").count(), 0);
      await editor.locator("#digital-human-team-name").fill(team.name);
      await shot("quick");
      await submit.click();
    } else {
      await win.getByRole("tab", { name: /数字人团队|Teams/i }).click();
      if (parallel) {
        const card = win.locator('[data-digital-human-team-card="release-check"]');
        await card.getByRole("button", { name: team.name, exact: true }).waitFor();
        await shot("library");
        await card.getByRole("button", { name: team.name, exact: true }).click();
        const detail = win.getByRole("dialog");
        await detail.locator("[data-team-coordinator]").waitFor();
        await shot("definition");
        await win.keyboard.press("Escape");
        await detail.waitFor({ state: "hidden" });
        await card
          .getByRole("button", { name: /上线评审/ })
          .last()
          .click();
        await win.getByRole("menuitem", { name: /编辑团队|Edit team/ }).click();
        await win.locator('[data-team-step-editor="2"]').waitFor();
        await shot("template");
        await win.keyboard.press("Escape");
        await win.locator("[data-team-editor]").waitFor({ state: "hidden" });
      }
      await win
        .locator('[data-digital-human-team-card="release-check"]')
        .getByRole("button", {
          name: leadOnly ? /^只和团长聊$|^Lead only$/i : /^开始使用团队$|^Start using team$/i,
        })
        .click();
    }
    const group = win.locator('[data-team-conversation="group"]');
    const showProject = async () => {
      const team = sidebar.locator('[data-sidebar-team="group"]');
      if (!(await team.isVisible()))
        await sidebar.getByRole("button", { name: "注册体验", exact: true }).click();
      await team.waitFor();
    };
    const composer = group.locator('[data-theme-surface="composer"] textarea:visible').first();
    await group.locator("[data-team-welcome]").waitFor();
    assert.equal(timeline.length, 0);
    if (quick && botMode) {
      await win.locator('[data-bot-row^="group:"]').waitFor();
      await win.locator('[data-bot-chat="group"]').waitFor();
    } else await showProject();
    await shot("welcome");
    const expand = sidebar.locator("[data-toggle-team]");
    const children = sidebar.locator('[data-sidebar-team="direct"]');
    assert.equal(await children.count(), 0);
    if (parallel) {
      await expand.click();
      assert.equal(await children.count(), 3);
      await win.mouse.move(720, 72);
      await shot("expanded");
      await win.keyboard.press("Control+2");
      const direct = win.locator('[data-team-conversation="private"]');
      await direct.locator("[data-team-sessions]").getByText(roles.web).waitFor();
      await expand.click();
      assert.equal(await children.count(), 1, "folding must keep the selected direct chat visible");
      await win.mouse.move(720, 72);
      await shot("active-direct");
      await win.keyboard.press("Control+1");
      await group.locator("[data-team-welcome]").waitFor();
      assert.equal(await children.count(), 0);
      assert.equal(timeline.length, 0);
    }
    if (botMode && !quick && !parallel) {
      if (privateApproval) await askPrivately(group, fixture);
      await win.locator('[data-navigation-mode="bot"]').click();
      await checkChatBar("group", targeted);
    }
    const page = { group, composer, fixture, showProject };
    if (namesakes) await checkNamesakes(page);
    else if (targeted) await checkTargeted(page);
    else await checkWorkflow(page);
    if (quick) {
      const files = await readdir(join(isolated.codeShellHome, "digital-human-teams"), {
        recursive: true,
      }).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      assert(!files.some((name) => name.endsWith("team.json")), "one-off group created a template");
    }
    if (process.argv[4] === "restart") await checkRestart(fixture);
    if (quick && botMode && !namesakes) {
      const before = timeline.length;
      await win.reload();
      await win.locator('[data-navigation-mode="bot"][aria-pressed="true"]').waitFor();
      await win.locator('[data-bot-row^="group:"]').waitFor();
      await group.locator('[data-team-exchange="reply"]').first().waitFor();
      await group.locator("[data-team-choose]").waitFor();
      await checkChatBar("group", true);
      await win.locator("[data-team-sessions]").getByText(team.name, { exact: true }).waitFor();
      await shot("restored-bot");
      assert.equal(timeline.length, before);
    }
  }
  for (const { role, model } of timeline)
    assert.equal(model, role === "web" ? "deepseek-v4-pro" : "deepseek-v4-flash", role);
  assert.deepEqual(rendererErrors, []);
  console.log("PASS: native team conversation", scenario, process.argv[4] ?? "");
} catch (error) {
  if (win) {
    await shot("failure").catch(() => {});
    console.log(
      (
        await win
          .locator("body")
          .innerText()
          .catch(() => "")
      ).slice(-1600),
    );
  }
  console.log(timeline);
  console.log("Renderer errors", rendererErrors);
  throw error;
} finally {
  directGate.resolve();
  gate.resolve();
  qaGate.resolve();
  await writeFile(join(evidence, "timeline.json"), JSON.stringify(timeline, null, 2));
  await app?.close();
  await model?.close();
  await isolated.cleanup();
}
