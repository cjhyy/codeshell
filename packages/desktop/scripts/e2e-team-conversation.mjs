/** Offline, real Desktop -> Host -> native workers -> streamed team reports.
 * node scripts/run-isolated-node-smoke.mjs packages/desktop/scripts/e2e-team-conversation.mjs [new evidence dir]
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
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
import { seedFixtureProjects } from "./workbench-directory-fixture.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use run-isolated-node-smoke.mjs");
const appDir = join(import.meta.dirname, "..");
const evidence = process.argv[2]
  ? resolve(process.argv[2])
  : join(await mkdtemp(join(tmpdir(), "codeshell-team-")), "evidence");
await mkdir(evidence, { mode: 0o700 });
const isolated = await makeIsolatedElectronHome("codeshell-team-flow-");
const project = join(isolated.home, "release");
const roles = { lead: "产品经理", web: "前端工程师", qa: "测试工程师" };
const team = {
  id: "release-check",
  name: "上线评审",
  members: Object.keys(roles),
  mode: "auto",
  lead: "lead",
  workflow: [
    { members: ["web"], task: "检查注册表单，列出错误恢复路径。" },
    { members: ["qa"], task: "根据前端的发现独立复测，给出上线建议。" },
  ],
};
const goal = "请检查手机注册流程，今天能上线吗？";
const webTask = "检查注册表单的验证码重试，指出会阻断注册的问题。";
const webReport = "验证码输错后，提交按钮没有重新启用。";
const qaTask = "前端发现验证码错误后无法重新提交。请独立复测，记录复现步骤。";
const qaReport = "已复现。输错一次验证码，再输入正确的验证码，仍然无法提交。";
const decision = "建议暂缓上线。先修复验证码重试时的按钮状态，再由测试工程师复测。";
const gate = Promise.withResolvers();
const timeline = [];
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
    modelConnections: [{ ...conn, tag: "text", model: "deepseek-v4-flash", credentialId: conn.id }],
    defaults: { text: conn.id },
  });
  for (const [name, label] of Object.entries(roles)) {
    const dir = join(isolated.codeShellHome, "profiles", name);
    await mkdir(dir, { recursive: true });
    await save(join(dir, "profile.json"), {
      name,
      label,
      description: label + "负责本次上线评估。",
      basePreset: "general",
      mainInstruction: "团队评估角色 role-fixture-" + name + "。",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
  }
  const dir = join(isolated.codeShellHome, "digital-human-teams", team.id);
  await mkdir(dir, { recursive: true });
  await save(join(dir, "team.json"), team);
}

function scriptResponse(body) {
  if (!body.stream || !body.tools?.length) return { text: "注册体验" };
  const messages = JSON.stringify(body.messages);
  const role = Object.keys(roles).find((id) => messages.includes("role-fixture-" + id));
  const event = {
    role,
    model: body.model,
    goal: messages.includes(goal),
    web: messages.includes(webReport),
    qa: messages.includes(qaReport),
  };
  timeline.push(event);
  if (role === "web") {
    event.assigned = messages.includes(webTask);
    return {
      textChunks: ["正在检查提交按钮。", webReport],
      afterChunk: (i) => (i === 0 ? gate.promise : undefined),
    };
  }
  if (role === "qa") {
    event.assigned = messages.includes(qaTask);
    return { text: qaReport };
  }
  if (role !== "lead") return { text: "Unexpected or missing profile" };
  const turn = leadTurns++;
  if (turn === 0) {
    for (const id of ["web", "qa"]) {
      const found = new RegExp(roles[id] + " — Session id \\x60([\\w.-]+)\\x60").exec(messages);
      if (found) targets.set(id, found[1]);
    }
    event.reachable = [...targets.keys()];
  }
  const tool = (toolName, args) => ({ toolCall: { id: "call_" + turn, toolName, args } });
  if (turn === 0 || turn === 3) return tool("ToolSearch", { query: "select:SendMessageToSession" });
  if (turn === 1 || turn === 4) {
    const first = turn === 1;
    const id = first ? "web" : "qa";
    event.dispatch = id;
    if (!first && !event.web) return { text: "Missing first report" };
    return tool("CallTool", {
      name: "SendMessageToSession",
      args: { target_session_id: targets.get(id), message: first ? webTask : qaTask },
    });
  }
  event.receipt = messages.includes("session-message-");
  return {
    text: event.qa ? decision : turn === 2 ? "已交给前端工程师检查，等候回报。" : "已安排复测。",
  };
}

const shot = (name) => win.screenshot({ path: join(evidence, name + ".png") });
try {
  model = await startMockProviderServer({ scriptResponse });
  const fixture = await prepareConfinedElectronFixture({ appDir, isolated, origin: model.origin });
  await seed();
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
  const sidebar = win.locator("aside");
  await sidebar.getByRole("button", { name: "注册体验", exact: true }).click();
  await sidebar.getByRole("button", { name: /数字人|Digital humans/i }).click();
  await win.getByRole("tab", { name: /数字人团队|Teams/i }).click();
  await win
    .locator('[data-digital-human-team-card="release-check"]')
    .getByRole("button", { name: /^开始使用团队$|^Start using team$/i })
    .click();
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
  await showProject();
  await shot("welcome");
  await composer.fill(goal);
  await composer.press("Enter");
  await fixture.assertWorker(app);
  await group.locator('[data-team-exchange="sent"]').first().waitFor({ timeout: 45_000 });
  await composer.fill("我还想了解网络超时的情况。");
  const draft = await composer.inputValue();
  const running = group.locator('[data-team-count="running"]');
  await running.click();
  const inspection = win.locator("[data-team-inspection]");
  await inspection
    .getByText(/正在检查提交按钮/)
    .first()
    .waitFor();
  assert.equal(await inspection.getAttribute("data-team-inspection"), targets.get("web"));
  assert(!timeline.some((event) => event.role === "qa"), "review began before the first report");
  await group.locator('[data-team-progress="0/2"]').waitFor();
  await shot("running");
  gate.resolve();
  await group.getByText(decision).first().waitFor({ timeout: 30_000 });
  assert.equal(await composer.inputValue(), draft);
  assert.equal(await inspection.getAttribute("data-team-inspection"), targets.get("web"));
  await group.locator('[data-team-progress="2/2"]').waitFor();
  await shot("completed");
  await win
    .locator("[data-team-panel]")
    .getByRole("button", { name: /下一位成员|Next member/ })
    .click();
  await inspection.getByText(qaReport).first().waitFor();
  assert.equal(await inspection.getAttribute("data-team-inspection"), targets.get("qa"));
  await shot("reviewer");
  const viewFrom = async (exchange, role) => {
    const id = targets.get(role);
    await group.locator(`[data-team-exchange="${exchange}"] [data-team-preview="${id}"]`).click();
    await win.locator(`[data-team-inspection="${id}"]`).waitFor();
    assert.equal(await composer.inputValue(), draft);
  };
  await viewFrom("reply", "web");
  await viewFrom("sent", "qa");
  await group.locator('[data-team-progress="2/2"]').click();
  const steps = win.locator('[data-team-panel="workflow"] [data-team-step]');
  assert.equal(await steps.count(), 2);
  assert.equal(await steps.locator('[data-team-delivery="reply"]').count(), 2);
  await shot("workflow");
  await win
    .locator("[data-team-panel]")
    .getByRole("button", { name: /关闭成员视图|Close member view/ })
    .click();
  await shot("chat");
  assert.equal(await group.locator('[data-team-exchange="sent"]').count(), 2);
  assert.equal(await group.locator('[data-team-exchange="reply"]').count(), 2);
  assert.deepEqual(
    timeline.filter((e) => e.role !== "lead").map((e) => [e.role, e.assigned]),
    [
      ["web", true],
      ["qa", true],
    ],
  );
  await win.reload();
  await group.getByText(decision).first().waitFor({ timeout: 25_000 });
  await showProject();
  await group.locator("[data-team-members]").click();
  await win.locator("[data-team-member]").nth(2).waitFor();
  await group.locator('[data-team-progress="2/2"]').waitFor();
  for (const label of Object.values(roles)) {
    await win.locator("[data-team-member]").filter({ hasText: label }).first().waitFor();
  }
  await shot("restored");
  assert.equal(await group.locator('[data-team-exchange="reply"]').count(), 2);
  assert.deepEqual(rendererErrors, []);
  console.log("PASS: native team workflow, streamed preview, routing, reports, restoration");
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
  gate.resolve();
  await writeFile(join(evidence, "timeline.json"), JSON.stringify(timeline, null, 2));
  await app?.close();
  await model?.close();
  await isolated.cleanup();
}
