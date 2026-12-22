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
  const scenes = { live, waiting, resumed: [...waiting, ...next] };
  window.codeshell = {};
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
          <SessionMessages client={f.client} />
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
      for (const scene of ["live", "waiting", "resumed"]) {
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
            "[data-process-time], [data-operations-count], [data-goal-round]",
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
          for (const node of document.querySelectorAll("[data-tool-card]")) {
            const feed = document.querySelector("[data-session-feed]").getBoundingClientRect();
            const box = node.getBoundingClientRect();
            if (box.width && (box.left < feed.left + 12 || box.right > feed.right - 12))
              found.push("tool card touches the edge");
          }
          return [...new Set(found)];
        });
        failures.push(...problems.map((problem) => name + ": " + problem));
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
