/* The v3 chat process at real widths: labels stay on one line, frames are never empty. */
/* global document, window, getComputedStyle */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const desktop = fileURLToPath(new URL("../../../..", import.meta.url));
const renderer = path.join(desktop, "src/renderer");
const require = createRequire(path.join(desktop, "package.json"));
const tailwindRequire = createRequire(require.resolve("@tailwindcss/vite"));
const { compile } = tailwindRequire("@tailwindcss/node");
const { Scanner } = tailwindRequire("@tailwindcss/oxide");
const output = process.env.CODESHELL_VISUAL_OUTPUT || "/tmp/codeshell-session-process-qa";
await mkdir(output, { recursive: true });

const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { SessionMessages } from "./messages/session/SessionMessages";
  import { shrink } from "./messages/session/useHistoryAttachment";
  import { I18nProvider } from "./i18n/I18nProvider";
  import { saveUILanguage } from "./uiLanguage";
  import { fixture, user, delta, done, tool, result } from "../../scripts/session-items-fixture";
  const long = "cd '/fixture/a-long-project-directory/.worktrees/session-write-side' && D=packages/desktop/src/main/desktop-host && bun test \\"$D\\"";
  const goal = (round, extra = {}) => ({ type: "goal_progress", goalId: "goal", status: "not_met", round, ...extra });
  const command = (id) => [
    tool(id, "commandExecution", { command: long + " # " + id, ...(id.endsWith("1") ? {} : { description: "运行桌面端测试 " + id }) }),
    result(id, "ok", { sandbox: { backend: "off" } }),
  ];
  const live = [
    user("继续修复，然后运行检查"),
    delta("先核对每组测试的数量和修改范围。"),
    ...Array.from({ length: 5 }, (_, i) => command("before-" + i)).flat(),
    { type: "thinking_delta", text: "" },
    goal(5),
    goal(5, { gaps: "外部运行器尚未声明目标完成，继续处理。" }),
    { type: "stream_request_start" },
    delta("首轮修复已完成，完整检查正在运行，结果返回后继续。"),
    tool("goal", "toolCall", {}), result("goal", "ok"),
    ...Array.from({ length: 3 }, (_, i) => command("after-" + i)).flat(),
    tool("running", "commandExecution", { command: long, description: "核对修改范围并运行完整检查" }),
  ];
  const waiting = [
    ...live.slice(0, -1),
    goal(6, { waiting: { sinceMs: Date.now() - 849000, tasks: [{ kind: "shell", label: long }] } }),
    done("", { durationMs: 849000, completionKind: "background_wait" }),
  ];
  const next = [
    { ...user("后台任务完成", "wake"), runId: "wake" },
    ...command("woken").map((frame) => ({ ...frame, runId: "wake" })),
    { ...done("**检查全部通过。**", { durationMs: 12000 }), runId: "wake" },
  ];
  const objective = "交接文档写好了，提交在本地分支。里面有当前状态、每一步从哪些代码下手、完成标准、不能破坏的约定。\\n\\n  怎么交给下一位\\n\\n  先读说明，再继续全部做完剩下的内容。\\n".repeat(3);
  const change = (revision, paused, text = objective) => ({ type: "goal_updated", goalId: "g", revision, objective: text, paused });
  const goals = [
    user("开始这个目标"),
    { type: "goal_set", goalId: "g", revision: 1, objective, replaced: false },
    delta("先核对现状。"),
    change(2, true), change(3, false),
    delta("继续处理。"),
    change(4, false, "范围缩小：" + objective),
    done("完成。", { durationMs: 12000 }),
  ];
  const launch = (id, description) => ({ type: "background_work_started", workId: id, toolCallId: "call-" + id, workKind: "cc", description, background: true, cli: "claude", cwd: "/fixture", timestamp: Date.now() - 713000 });
  const agents = [
    user("让 cc 修复一下"),
    ...command("agents-1"),
    tool("watch", "commandExecution", { command: "watch-ci", description: "等检查全部通过后再继续" }),
    { type: "background_work_started", workId: "sh-1", toolCallId: "watch", workKind: "shell", description: "等检查全部通过后再继续", background: true, timestamp: Date.now() - 713000 },
    { type: "background_agent_completed", agentId: "sh-1", workKind: "shell", description: "等检查全部通过后再继续", status: "failed", exitCode: 6, error: "exit 6", enqueuedAt: Date.now() },
    launch("cc-1", "修复手机发送、设置误报、步骤跳动与文件预览"),
    launch("cc-2", "复核上一步的改动"),
    { type: "background_agent_completed", agentId: "cc-2", workKind: "cc", description: "复核上一步的改动", status: "completed", finalText: "## 结论\\n通过，没有阻塞问题。", enqueuedAt: Date.now() },
    done("已交给 Claude Code 后台修复，完成后我会复审。", { durationMs: 90000, completionKind: "background_wait" }),
  ];
  // Real pictures at real sizes: a phone screenshot, a wide one, and one that cannot be read.
  const picture = (n, width, height) => ({ attachmentId: "att_" + String(n).padStart(16, "0") + "_0000000" + n + "-0000-4000-8000-000000000000", leaf: String(n).padStart(16, "0") + "-leaf", sha256: String(n).padStart(16, "0") + "e".repeat(48), name: "IMG_617" + n + ".jpg", mime: "image/jpeg", size: 138866, width, height });
  const images = [
    { ...user("为什么全是bug"), historyAttachments: { text: "为什么全是bug", files: [picture(1, 1170, 2532), picture(2, 2532, 1170), picture(3, 1170, 2532)] } },
    done("我先看这几张截图。"),
  ];
  async function thumbnail({ attachment }, tile) {
    if (attachment.name.includes("6173")) return;
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: attachment.width, height: attachment.height });
    const context = canvas.getContext("2d");
    context.fillStyle = "#3b5bdb"; context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#ffd43b"; context.fillRect(canvas.width / 4, canvas.height / 4, canvas.width / 2, canvas.height / 2);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg"));
    return shrink("image/jpeg", new Uint8Array(await blob.arrayBuffer()), tile);
  }
  // Commands the user approved, and a to-do list that was worked through.
  const approved = (id, action) => [
    tool(id, "commandExecution", { command: long + " # " + id }),
    { type: "approval_requested", requestId: "gate-" + id, toolCallId: id, toolName: "Bash", action, risk: "medium" },
    { type: "approval_resolved", requestId: "gate-" + id, decision: "approved", decidedBy: { kind: "user", surface: "desktop" } },
    result(id, "ok"),
  ];
  const plan = ["盘点依赖、入口和架构约束", "交叉审查实际链路", "给出架构决策"];
  const list = (at) => plan.map((subject, i) => ({ id: String(i), subject, status: i < at ? "completed" : i === at ? "in_progress" : "pending" }));
  const planned = [
    user("审查一下架构"),
    { type: "task_update", tasks: list(0) },
    ...command("plan-1"), ...command("plan-2"),
    delta("入口已经理清，接着核对实际链路。"),
    { type: "task_update", tasks: list(1) },
    ...approved("gate-1", "Run shell command"),
    ...approved("gate-2", "隔离 HOME 运行提交、回执、恢复和切换测试"),
    ...approved("gate-3", "区分手机端对桌面类型和运行时代码的依赖"),
  ];
  const reviewed = [
    ...planned,
    { type: "task_update", tasks: [], finished: list(3) },
    done("**结论**：方向正确，可以继续。", { durationMs: 212000 }),
  ];
  const scenes = { planned, reviewed, images, agents, goals, live, waiting, resumed: [...waiting, ...next] };
  // A stopped command, and one still running with live output.
  agents.splice(-1, 0,
    tool("stopped", "commandExecution", { command: "gh pr checks 1 --watch", description: "跟踪原生构建和所有合并检查" }),
    { type: "background_work_started", workId: "sh-2", toolCallId: "stopped", workKind: "shell", description: "", background: true, timestamp: Date.now() - 713000 },
    { type: "background_agent_completed", agentId: "sh-2", workKind: "shell", description: "", status: "cancelled", enqueuedAt: Date.now() - 520000 },
    tool("live", "commandExecution", { command: "cd /fixture && bun test ./src", description: "运行完整测试" }),
    { type: "background_work_started", workId: "sh-3", toolCallId: "live", workKind: "shell", description: "", background: true, timestamp: Date.now() - 93000 },
  );
  window.codeshell = {
    backgroundShellTail: async (_session, id) =>
      id === "sh-3"
        ? { text: Array.from({ length: 40 }, (_, i) => "(pass) case " + (i + 1)).join("\\n") + "\\n", truncated: true }
        : { text: "tests\\tfail\\t2m\\nexit 6\\n", truncated: false },
  };
  const root = createRoot(document.getElementById("root"));
  let generation = 0;
  window.renderFixture = async ({ scene, lang, dark }) => {
    saveUILanguage(lang);
    document.documentElement.classList.toggle("dark", dark);
    const f = await fixture(scenes[scene]);
    root.render(
      <I18nProvider key={++generation}>
        <main data-theme-surface="chat" data-chat-variant="main" className="fixed inset-0 flex min-h-0 flex-col text-foreground"
          style={{ background: "linear-gradient(120deg,#c4c8cc,#e9ddd2)" }}>
          <SessionMessages client={f.client} actions={{ onAttachment() {}, thumbnail }} />
        </main>
      </I18nProvider>,
    );
    await f.client.open("s");
  };
`;
const bundle = await build({
  stdin: { contents: source, resolveDir: renderer, loader: "tsx" },
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  tsconfig: path.join(desktop, "tsconfig.json"),
  define: { "process.env.NODE_ENV": '"development"' },
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "dataurl", ".webp": "dataurl" },
});
const cssPath = path.join(renderer, "styles/tailwind.css");
const compiled = await compile(await readFile(cssPath, "utf8"), {
  base: path.dirname(cssPath),
  from: cssPath,
  onDependency() {},
});
const scanner = new Scanner({
  sources: [{ base: renderer, pattern: "**/*.{ts,tsx,html}", negated: false }],
});
const css = compiled.build([
  ...scanner.scan(),
  ...scanner.scanFiles([{ content: source, extension: "tsx" }]),
]);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CODESHELL_TEST_CHROMIUM || undefined,
});
const failures = [];
try {
  const page = await browser.newPage({ viewport: { width: 920, height: 900 } });
  page.on("pageerror", (error) => failures.push("page error: " + error.message));
  // A real origin gives the page the storage its language setting needs.
  await page.route("**/*", (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><html><body><div id="root"></div></body></html>',
        })
      : route.abort(),
  );
  await page.goto("http://fixture.test/");
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  for (const width of [920, 480])
    for (const lang of ["zh", "en"])
      for (const scene of [
        "planned",
        "reviewed",
        "live",
        "waiting",
        "resumed",
        "goals",
        "images",
        "agents",
      ]) {
        const dark = lang === "en";
        const name = [scene, lang, width].join("-");
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate((options) => window.renderFixture(options), { scene, lang, dark });
        await page.locator("[data-turn-id]").first().waitFor();
        await page.waitForTimeout(80);
        await page.screenshot({ path: path.join(output, name + ".png") });
        const problems = await page.evaluate(() => {
          const found = [];
          const lines = (node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
          };
          for (const node of document.querySelectorAll(
            "[data-process-time], [data-operations-count], [data-goal-round], [data-goal-change]",
          ))
            if (node.getClientRects().length && lines(node) > 1)
              found.push("wrapped label: " + node.textContent);
          for (const node of document.querySelectorAll(".cs-process-surface"))
            if (node.getClientRects().length && node.getBoundingClientRect().height < 12)
              found.push("empty process frame");
          for (const head of document.querySelectorAll("[data-process]")) {
            const [first, second] = [...head.children].map((c) => c.getBoundingClientRect());
            const label = head.querySelector("[data-process-time]").getBoundingClientRect();
            if (second && label.right > second.left + 1) found.push("overlapping process header");
            if (!first.width) found.push("collapsed process label");
          }
          // Standalone cards share the left and right edge of the task list below.
          const list = document
            .querySelector("[data-background-tasks] > *")
            ?.getBoundingClientRect();
          for (const node of document.querySelectorAll(
            '[data-turn-id] > [data-item-type="commandExecution"] > *, [data-turn-id] > [data-item-type="subAgent"] > section',
          )) {
            const box = node.getBoundingClientRect();
            if (
              list &&
              box.width &&
              (Math.abs(box.left - list.left) > 1 || Math.abs(box.right - list.right) > 1)
            )
              found.push("misaligned card: " + [box.left, box.right, list.left, list.right]);
          }
          for (const node of document.querySelectorAll("[data-tool-card]")) {
            const feed = document.querySelector("[data-session-feed]").getBoundingClientRect();
            const box = node.getBoundingClientRect();
            if (box.width && (box.left < feed.left + 12 || box.right > feed.right - 12))
              found.push("tool card touches the edge");
          }
          return [...new Set(found)];
        });
        failures.push(...problems.map((problem) => name + ": " + problem));
        if (scene === "images") {
          await page.locator('[data-attachment-tile="ready"]').nth(1).waitFor();
          const sizes = await page
            .locator("[data-attachment-tile] img")
            .evaluateAll((nodes) =>
              nodes.map((node) => [node.naturalWidth, node.naturalHeight, node.clientHeight]),
            );
          if (
            sizes.length !== 2 ||
            sizes.some(([w, h, shown]) => w > 500 || h > 500 || shown < 100)
          )
            failures.push(name + ": thumbnail sizes " + JSON.stringify(sizes));
          await page.screenshot({ path: path.join(output, name + ".png") });
        }
        if (scene === "reviewed") {
          await page.locator("[data-process]").click();
          await page.screenshot({ path: path.join(output, name + "-open.png") });
        }
        if (scene !== "agents") continue;
        const rows = page.locator('[data-disclosure="backgroundTask"]');
        await rows.filter({ hasText: "运行完整测试" }).click();
        await rows.filter({ hasText: "等检查全部通过后再继续" }).click();
        await page.locator("[data-shell-tail] pre").nth(1).waitFor();
        const pinned = await page
          .locator('[data-shell-tail="sh-3"] pre')
          .evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight < 2);
        if (!pinned) failures.push(name + ": live output does not show its newest line");
        await page.locator("[data-background-tasks]").screenshot({
          path: path.join(output, name + "-open.png"),
        });
        await page.locator("[data-background-toggle]").click();
        await page.locator("[data-background-tasks]").screenshot({
          path: path.join(output, name + "-folded.png"),
        });
        await page.locator("[data-background-toggle]").click();
      }
  // Keyboard focus on the transcript is visible without drawing a bar across the chat.
  await page.locator("[data-session-feed]").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  const outline = await page
    .locator("[data-session-feed]")
    .evaluate((node) => getComputedStyle(node).outlineWidth);
  if (parseFloat(outline) > 1) failures.push("heavy transcript focus outline: " + outline);
} finally {
  await browser.close();
}
assert.deepEqual(failures, []);
console.log("session process layout passed");
