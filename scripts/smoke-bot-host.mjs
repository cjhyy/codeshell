/* global document, innerWidth, navigator */
/** Run through scripts/run-isolated-node-smoke.mjs. Uses a compiled Hub and a
 * real browser plus a fixture-owned loopback model and two Session workers. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createWebHostOperationsFixture } from "./fixtures/web-host-operations.mjs";
import { installLocalNetworkGuard } from "./runtime-cost-smoke-isolation.mjs";
import { finishWebHostOperations } from "./fixtures/web-host-process-custody.mjs";

const people = { lead: "项目经理", web: "前端工程师", qa: "测试工程师", design: "交互设计师" };
const briefs = {
  lead: "拆解需求，协调团队，跟进上线",
  web: "页面开发与交互细节",
  qa: "覆盖异常场景，验证修复",
  design: "界面设计与体验评审",
};
const issue = "注册页验证码错误后，怎样避免重复填表？";
const assignment = "请检查验证码输入和表单保留逻辑。";
const report = "手机号和昵称保留，只清空失效的验证码。";
const answer = "注册页保留已填信息，错误提示放在验证码下方。";
const review = "只检查输入框的错误提示，给我一版修改建议。";
const summary = "在验证码框下方说明原因，焦点回到输入框。";
const workflowGoal = "请按检查流程复核注册表单。";
const verification = "请验证重试是否保留手机号和昵称。";
const verified = "重试验证通过，已保留两项输入。";
const reviewed = "前端检查和测试复核都已完成。";
const calls = [];
let workflowTurn = 0;
const textModels = { lead: "gpt-4o", web: "gpt-4.1-mini", qa: "gpt-4o-mini" };
const models = [];
let teamFile, duplicateContact, renameContact, retireContact;
const scripted = {
  textModels,
  async seed(home) {
    const team = join(home, "digital-human-teams", "review");
    await mkdir(team, { recursive: true });
    teamFile = join(team, "team.json");
    retireContact = (name) => rename(join(home, "profiles", name), join(home, "retired-" + name));
    renameContact = async (name, label) => {
      const path = join(home, "profiles", name, "profile.json");
      const current = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...current, label }));
    };
    duplicateContact = async () => {
      const path = join(home, "profiles", "retest");
      await mkdir(path, { recursive: true });
      const base = JSON.parse(await readFile(join(home, "profiles", "qa", "profile.json"), "utf8"));
      await writeFile(join(path, "profile.json"), JSON.stringify({ ...base, name: "retest" }));
    };
    await writeFile(
      teamFile,
      JSON.stringify({
        id: "review",
        name: "注册上线检查",
        mode: "auto",
        lead: "lead",
        members: ["lead", "web", "qa"],
        workflow: [
          { members: ["web"], task: "检查注册表单实现。" },
          { members: ["qa"], task: "复核表单重试。" },
        ],
      }),
    );
    for (const [name, label] of Object.entries(people)) {
      const path = join(home, "profiles", name);
      await mkdir(path, { recursive: true });
      await writeFile(
        join(path, "profile.json"),
        JSON.stringify({
          name,
          label,
          description: briefs[name],
          basePreset: "general",
          ...(textModels[name] && { runtime: { id: "native", model: name } }),
          ...(name === "design" && { runtime: { id: "codex" } }),
          mainInstruction: "role-fixture-" + name + "。",
          plugins: [],
          skills: [],
          mcp: [],
          agents: [],
          portableMemory: false,
        }),
      );
    }
  },
  respond(body) {
    if (body.stream !== true) {
      const system = body.messages.find((message) => message.role === "system")?.content;
      if (
        system?.includes("Generate a very brief (under 40 chars) summary of what these tools did")
      )
        return { marker: "tool-summary", text: "已分配检查任务" };
      assert(system?.includes("You generate a very short title"));
      return { marker: "title", text: "注册页体验" };
    }
    const all = JSON.stringify(body.messages);
    const role = /role-fixture-(\w+)/.exec(all)?.[1];
    calls.push(role);
    models.push(body.model);
    if (role === "web" && all.includes(issue)) return { marker: "direct", text: answer };
    if (role === "web" && all.includes(assignment)) return { marker: "member", text: report };
    if (role === "qa" && all.includes(verification)) return { marker: "verified", text: verified };
    if (role === "lead" && all.includes(workflowGoal)) {
      const turn = workflowTurn++;
      const tool = (name, args) => ({ marker: name, call: { id: "review_" + turn, name, args } });
      if (turn === 0) return tool("ToolSearch", { query: "select:SendMessageToSession" });
      if (turn === 1 || (all.includes(report) && !all.includes(verification))) {
        const actor = turn === 1 ? "web" : "qa";
        const id = new RegExp(
          people[actor] + " — Session id " + String.fromCharCode(96) + "([a-zA-Z0-9_.-]+)",
        ).exec(all)?.[1];
        assert(id, "Workflow lead is bound to its member");
        return tool("CallTool", {
          name: "SendMessageToSession",
          args: { target_session_id: id, message: actor === "web" ? assignment : verification },
        });
      }
      return { marker: "review", text: all.includes(verified) ? reviewed : "等待检查结果。" };
    }
    if (role === "lead" && all.includes("再确认一次"))
      return { marker: "follow-up", text: "已核对，原有表单信息会保留。" };
    if (role === "lead") {
      const turn = calls.filter((r) => r === "lead").length;
      const tool = (name, args) => ({ marker: name, call: { id: "call_" + turn, name, args } });
      if (turn === 1) return tool("ToolSearch", { query: "select:SendMessageToSession" });
      if (turn === 2) {
        const id = /前端工程师 — Session id \x60([\w.-]+)\x60/.exec(all)?.[1];
        assert(id, "Group lead has the Host-issued peer address");
        return tool("CallTool", {
          name: "SendMessageToSession",
          args: { target_session_id: id, message: assignment },
        });
      }
      return {
        marker: "lead",
        text: all.includes(report) ? summary : "已分配给前端工程师，等待回复。",
      };
    }
    throw Error("Unexpected request for " + role);
  },
};
const fixture = await createWebHostOperationsFixture({ scripted });
console.log("Evidence", fixture.evidence);
const { chromium } = createRequire(join(fixture.repository, "packages/desktop/package.json"))(
  "playwright",
);
let browser, page;
const errors = [],
  blocked = [],
  inputs = [],
  events = [];
try {
  browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.CODESHELL_TEST_CHROMIUM ||
      (process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : undefined),
  });
  installLocalNetworkGuard(fixture.url);
  const context = await browser.newContext({
    viewport: { width: 1290, height: 800 },
    serviceWorkers: "block",
    locale: "zh-CN",
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === fixture.url) return route.continue();
    blocked.push(url.origin);
    return route.abort();
  });
  await context.routeWebSocket("**/*", (route) => {
    const url = new URL(route.url());
    if (url.origin === fixture.url.replace("http:", "ws:") && url.pathname === "/ws")
      return route.connectToServer();
    blocked.push(url.origin);
    return route.close();
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.params?.input?.bot) inputs.push(message.params.input.bot);
      if (message.method?.includes("/bots")) events.push(message.params.kind);
    });
    socket.on("framereceived", ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.error) events.push(message.error.message);
      if (message.result?.receipt) events.push(message.result.receipt.status);
    });
  });
  const shot = (name) =>
    page.screenshot({ path: join(fixture.evidence, name + ".png"), animations: "disabled" });
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(fixture.url + "/#setup=" + fixture.token);
  await page.getByLabel("用户名", { exact: true }).fill("owned-admin");
  await page.getByLabel("密码", { exact: true }).fill("owned-web-host-password-12345");
  await button("创建并进入").click();
  await page.locator(".connection-pill .dot.open").waitFor();
  await button("Bot").click();
  const direct = page.locator('[data-bot-row="direct:web"]');
  const desktopOnly = page.locator('[data-bot-row="direct:design"]');
  await desktopOnly.getByText("请在桌面端发起单聊").waitFor();
  assert(await desktopOnly.isDisabled());
  await direct.click();
  const box = page.locator(".composer textarea:visible");
  await box.fill(issue);
  const qa = page.locator('[data-bot-row="direct:qa"]');
  await qa.click();
  assert.equal(await box.inputValue(), "");
  await box.fill("验证第一条消息的草稿");
  await direct.click();
  assert.equal(await box.inputValue(), issue);
  await qa.click();
  assert.equal(await box.inputValue(), "验证第一条消息的草稿");
  await box.fill("");
  await direct.click();
  assert.equal(await box.inputValue(), issue);
  await button("Session").click();
  assert.equal(await box.inputValue(), issue);
  await button("Bot").click();
  assert.equal(await box.inputValue(), issue);
  await shot("draft");
  await button("发送").click();
  await page.locator(".messages").getByText(answer, { exact: false }).first().waitFor();
  await button("停止").waitFor({ state: "hidden" });
  await shot("direct");
  await button("发起群聊").click();
  const sheet = page.locator("dialog.bc-sheet");
  await sheet.locator("input").first().fill("注册体验优化");
  assert.equal(await sheet.getByText(people.design, { exact: true }).count(), 0);
  for (const name of ["lead", "web", "qa"])
    await sheet.getByText(people[name], { exact: true }).click();
  await shot("new-group");
  await button("开始群聊").click();
  await box.fill("@");
  const choices = page.locator("[data-bot-options]");
  await choices.getByText("@web", { exact: true }).waitFor();
  assert.equal(await choices.getByRole("option").count(), 2);
  const firstChoice = await choices.getByRole("option", { selected: true }).innerText();
  await box.press("ArrowDown");
  assert.notEqual(await choices.getByRole("option", { selected: true }).innerText(), firstChoice);
  await shot("inline-members");
  await box.press("Escape");
  await choices.waitFor({ state: "hidden" });
  assert.equal(await box.inputValue(), "@");
  await box.fill("请复核");
  await box.press("ArrowLeft");
  await box.press("ArrowLeft");
  await page.keyboard.insertText("@we");
  await choices.getByText("@web", { exact: true }).waitFor();
  await box.press("Enter");
  await choices.waitFor({ state: "hidden" });
  assert.equal(await box.inputValue(), "请 @前端工程师 复核");
  await page.keyboard.insertText("尽快");
  assert.equal(await box.inputValue(), "请 @前端工程师 尽快复核");
  await box.fill("");
  await button("选择回复成员").click();
  await sheet.getByText(people.web, { exact: true }).click();
  await shot("mention");
  await button("完成").click();
  assert.equal(await box.inputValue(), "@" + people.web + " ");
  await box.press("End");
  await page.keyboard.insertText(review);
  await button("发送").click();
  await page
    .locator(".messages")
    .getByText(summary, { exact: false })
    .first()
    .waitFor({ timeout: 40000 });
  await button("停止").waitFor({ state: "hidden" });
  await page.locator('.bc-exchange[data-kind="reply"]').first().waitFor();
  await shot("group");
  await page.reload();
  await page.locator('.bc-exchange[data-kind="reply"]').first().waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  await shot("phone");
  await box.fill("@前端工程师 再确认一次");
  await button("发送").click();
  await page
    .locator(".messages")
    .getByText("已核对，原有表单信息会保留。", { exact: false })
    .first()
    .waitFor();
  await button("停止").waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("small-dark");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 390, height: 820 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator(".bc-title").click();
  await shot("members");
  await page.keyboard.press("Escape");
  await page.locator('[aria-controls="workbench-sidebar"]').first().click();
  await shot("contacts");
  await direct.click();
  await page.locator(".messages").getByText(answer, { exact: false }).first().waitFor();
  await shot("private");
  assert.equal(calls.filter((role) => role === "web").length, 2);
  assert(!calls.includes("qa"));
  await page.setViewportSize({ width: 1100, height: 800 });
  await button("发起群聊").click();
  await button("我的团队").click();
  await shot("templates");
  await sheet.getByText("注册上线检查", { exact: true }).click();
  await box.fill(workflowGoal);
  assert.equal(await button("选择回复成员").count(), 0);
  const saved = await readFile(teamFile, "utf8");
  const changed = JSON.parse(saved);
  changed.workflow[0].task = "计划有变。";
  await writeFile(teamFile, JSON.stringify(changed));
  await button("刷新联系人").click();
  const warning = page.locator(".bc-recover");
  const recheck = warning.getByRole("button", { name: "刷新", exact: true });
  await warning.getByText("成员或团队配置已变化").waitFor();
  await warning.waitFor();
  assert.equal(await box.inputValue(), workflowGoal);
  assert(await button("发送").isDisabled());
  assert.equal(await page.locator(".bc-title b").innerText(), "注册上线检查");
  await shot("draft-changed");
  // Leave the invalid draft, then re-open it from a narrow layout. The
  // original intent must not become an ordinary Session on either path.
  await direct.click();
  const paused = page.locator(".bc-row").filter({ hasText: "暂不可发送" });
  await paused.getByText("注册上线检查", { exact: true }).waitFor();
  await page.setViewportSize({ width: 375, height: 700 });
  await page.locator('[aria-controls="workbench-sidebar"]').first().click();
  await paused.click();
  await warning.waitFor();
  assert.equal(await box.inputValue(), workflowGoal);
  assert(await button("发送").isDisabled());
  await warning.getByRole("button", { name: "复制草稿" }).waitFor();
  await shot("draft-recovered");
  await page.setViewportSize({ width: 1100, height: 800 });
  await button("Session").click();
  await warning.waitFor();
  assert(await button("发送").isDisabled());
  await button("Bot").click();
  await writeFile(teamFile, saved);
  await recheck.click();
  await warning.waitFor({ state: "hidden" });
  assert.equal(await box.inputValue(), workflowGoal);
  await button("发送").click();
  await page
    .locator(".messages")
    .getByText(reviewed, { exact: false })
    .first()
    .waitFor({ timeout: 40000 });
  await button("停止").waitFor({ state: "hidden" });
  await page.locator(".bc-title").click();
  await sheet.locator(".bc-steps").waitFor();
  assert.deepEqual(await sheet.locator(".bc-steps li").allTextContents(), [
    "1前端工程师",
    "2测试工程师",
  ]);
  assert.equal(await sheet.locator("[data-bot-task]").count(), 2);
  // The record follows the messages by a moment.
  await sheet
    .locator("[data-team-progress]")
    .getByText("回报收齐，团长已回复 · 步骤 2/2 · 回报 2/2", { exact: true })
    .waitFor();
  assert.equal(await sheet.locator(".bc-steps li[data-done]").count(), 2);
  await shot("workflow");
  await sheet.locator('[data-bot-task="qa"]').click();
  await page.locator(".messages").getByText(verified, { exact: false }).first().waitFor();
  await shot("task");
  await page.getByRole("button", { name: /返回群聊/ }).click();
  await page.locator(".messages").getByText(reviewed, { exact: false }).first().waitFor();
  await page.locator(".bc-title").click();
  await sheet.getByRole("button", { name: "单聊 · 前端工程师", exact: true }).click();
  await page.locator(".messages").getByText(answer, { exact: false }).first().waitFor();
  // A fresh draft for a contact with an existing conversation must be
  // reachable after changing chats. Keep both drafts and the Host history.
  const firstNote = "能否在失焦时显示提示？";
  const secondNote = "还要核对键盘遮挡。";
  for (const note of [firstNote, secondNote]) {
    await page.locator(".bc-title").click();
    await button("新开对话").click();
    await box.fill(note);
  }
  await qa.click();
  await direct.getByText(/草稿/).waitFor();
  assert((await direct.innerText()).includes(secondNote));
  await direct.click();
  assert.equal(await box.inputValue(), secondNote);
  await page.locator(".bc-title").click();
  await sheet.getByText("继续编辑", { exact: true }).waitFor();
  assert((await sheet.innerText()).includes(firstNote));
  assert(!(await sheet.innerText()).includes(secondNote));
  await shot("draft-history");
  await sheet.getByText("继续编辑", { exact: true }).click();
  assert.equal(await box.inputValue(), firstNote);
  await page.locator(".bc-title").click();
  await sheet.locator(".bc-scroll button.bc-row").last().click();
  await page.locator(".messages").getByText(answer, { exact: false }).first().waitFor();
  // Add a namesake while the browser stays connected. The picker resolves
  // the old token in place, without appending a second ambiguous mention.
  await duplicateContact();
  await button("刷新联系人").click();
  await page.locator('[data-bot-row="direct:retest"]').waitFor();
  await button("发起群聊").click();
  await sheet.locator("input").first().fill("交叉复测");
  for (const name of [people.lead, "测试工程师 · qa", "测试工程师 · retest"])
    await sheet.getByText(name, { exact: true }).click();
  await button("开始群聊").click();
  await box.fill("请 @测试工程师，验证表单。");
  const ambiguous = page.getByText(/有成员重名/);
  await ambiguous.waitFor();
  assert(await button("发送").isDisabled());
  await shot("ambiguous");
  await button("选择回复成员").click();
  await sheet.getByText("@qa", { exact: true }).click();
  await button("完成").click();
  await ambiguous.waitFor({ state: "hidden" });
  assert.equal(await box.inputValue(), "请 @测试工程师·qa，验证表单。");
  assert(await button("发送").isEnabled());
  await shot("disambiguated");
  await renameContact("qa", "测试主管");
  await button("刷新联系人").click();
  await warning.waitFor();
  assert(await button("发送").isDisabled());
  assert.equal(await box.inputValue(), "请 @测试工程师·qa，验证表单。");
  await renameContact("qa", "测试工程师");
  await recheck.click();
  await warning.waitFor({ state: "hidden" });
  // The warning clears while reloading. Keep input blocked until the new
  // catalog is verified, then check actionability without posting a turn.
  await button("发送").click({ trial: true });
  assert(await button("发送").isEnabled());
  const removedNote = "再检查一次失焦反馈。";
  await page.locator('[data-bot-row="direct:retest"]').click();
  await box.fill(removedNote);
  await qa.click();
  await retireContact("retest");
  await button("刷新联系人").click();
  const retired = paused.filter({ hasText: removedNote });
  await retired.waitFor();
  await shot("removed-contact");
  await retired.click();
  await warning.getByText("联系人暂不可用").waitFor();
  assert.equal(await box.inputValue(), removedNote);
  assert(await button("发送").isDisabled());
  await box.press("Enter");
  assert.equal(await box.inputValue(), removedNote);
  await shot("removed-draft");
  // Exercise the recovery control without touching the machine's clipboard.
  await page.evaluate(() => {
    let copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          copied = text;
        },
        readText: async () => copied,
      },
    });
  });
  await warning.getByRole("button", { name: "复制草稿" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), removedNote);
  await page.evaluate(() => delete navigator.clipboard);
  assert.equal(await box.inputValue(), removedNote);
  assert.deepEqual(
    calls.filter((role) => role !== "lead"),
    ["web", "web", "web", "qa"],
  );
  assert.deepEqual(
    models,
    calls.map((role) => textModels[role]),
  );
  assert.deepEqual(
    inputs.map((i) => i.kind),
    ["direct", "group", "reply", "team"],
  );
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(fixture.faults, []);
  console.log("PASS personal and group conversations across viewport and reload");
} catch (error) {
  console.error("Provider", calls, models, fixture.faults, "events", events, errors);
  console.error(fixture.safeLogs().slice(-1800));
  if (page) await page.screenshot({ path: join(fixture.evidence, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await finishWebHostOperations({
    closeBrowser: () => browser?.close(),
    closeFixture: () => fixture.close(),
    report: async () => {},
  });
}
