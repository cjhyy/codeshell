/** Isolated browser-only fixture. An evidence directory and a Chromium executable may be given. */
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { build } from "esbuild";

const [
  out = mkdtempSync(join(tmpdir(), "codeshell-session-evidence-")),
  executablePath = process.env.CODESHELL_TEST_CHROMIUM,
] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const desktop = join(import.meta.dirname, "..");
const capture = join(out, "host.json");
execFileSync("bun", [join(desktop, "scripts/item-details-host.mjs"), capture], {
  stdio: "inherit",
});
const replay = JSON.parse(readFileSync(capture, "utf8"));
const script = await build({
  entryPoints: [join(desktop, "scripts/item-details.browser.tsx")],
  bundle: true,
  outdir: out,
  format: "esm",
  platform: "browser",
  write: false,
  tsconfig: join(desktop, "tsconfig.json"),
  define: { "process.env.NODE_ENV": '"development"' },
});
const browser = await chromium.launch({
  executablePath,
  args: ["--use-mock-keychain", "--password-store=basic"],
});
try {
  const page = await browser.newPage({ viewport: { width: 920, height: 650 } });
  const errors = [];
  page.on("pageerror", (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  page.on("console", (m) => {
    if (m.type() === "error") {
      errors.push(m.text());
      console.error(m.text().slice(0, 250));
    }
  });
  await page.route("**/*", (r) => r.abort());
  await page.setContent(
    '<!doctype html><html lang="zh-CN"><body><main style="height:100vh" id="mount"></main></body></html>',
  );
  const assets = join(desktop, "out/renderer/assets");
  for (const file of readdirSync(assets))
    if (file.startsWith("main-") && file.endsWith(".css"))
      await page.addStyleTag({ path: join(assets, file) });
  for (const file of script.outputFiles)
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
  await page.evaluate(
    async (js) => {
      globalThis.exercise = await import(
        URL.createObjectURL(new globalThis.Blob([js], { type: "text/javascript" }))
      );
    },
    script.outputFiles.find((f) => f.path.endsWith(".js")).text,
  );
  const evaluate = (method, arg) =>
    page.evaluate(([key, value]) => globalThis.exercise[key](value), [method, arg]);
  const range = (field) => page.locator('[data-range="' + field + '"]');
  const marked = (id, field) =>
    page.locator('[data-item-id="' + id + '"] [data-range="' + field + '"]');
  const waitText = (s) => page.getByText(s, { exact: false }).first().waitFor();
  const save = (name) => page.screenshot({ path: join(out, name + ".png") });
  async function once(text) {
    await waitText(text);
    assert.equal((await page.locator("main").textContent()).split(text).length, 2, text);
  }
  // Where a line's text starts. The floating "back to bottom" button can cover its middle.
  const clickLine = (line) => line.click({ position: { x: 12, y: 8 } });
  // Neighbouring steps fold behind one line each.
  const group = page.locator('[data-process][aria-expanded="false"]');
  async function openGroups() {
    while (await group.count()) await clickLine(group.first());
  }
  await evaluate("mount", replay);
  await openGroups();
  await clickLine(page.locator('[data-disclosure="commandExecution"]'));
  await waitText("工具已展开");
  console.log("progress", await evaluate("advance", 0));
  await openGroups();
  await once("是否发布？");
  assert.deepEqual(await evaluate("reads"), []);
  console.log("completion", await evaluate("advance", 1));
  // A question that was answered folds into one line.
  const folded = page.locator('[data-item-type="goal"] details:not([open]) > summary');
  async function verify() {
    await openGroups();
    while (await folded.count()) await folded.first().click();
    for (const text of [
      "选择direct？",
      "选择later？",
      "是否发布？",
      "用户原文",
      "保留的部分内容",
      "第二段回复",
      "模型拒绝了这次请求。",
      "模型提供方过滤了这次回复。",
    ])
      await once(text);
    assert.equal(await page.locator('[data-turn-status="completed"]').count(), 2);
    assert.equal(await page.locator("[data-model-stop]").count(), 2);
    assert.equal(await page.locator("[data-file]").count(), 1);
  }
  await verify();
  await waitText("工具已展开");
  await clickLine(page.locator('[data-disclosure="diff"]'));
  await clickLine(range("diff"));
  await waitText("+kept");
  await page.locator('[data-model-stop="filtered"]').scrollIntoViewIfNeeded();
  await save("terminal");
  await evaluate("pause");
  await range("gaps").click();
  assert.equal((await evaluate("reads")).length, 2);
  await evaluate("select", "other");
  await waitText("另一会话");
  await evaluate("select", "history");
  await verify();
  await evaluate("release");
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve())),
      ),
  );
  assert.ok(!(await page.locator("main").textContent()).includes("差距末段"));
  await range("gaps").waitFor();
  await range("objective").click();
  await page.waitForFunction(
    () =>
      globalThis.exercise.reads().length === 3 &&
      !globalThis.document.querySelector('[data-range="objective"]')?.disabled,
  );
  await range("objective").click();
  await once("🍊目标末段");
  assert.deepEqual(
    (await evaluate("reads")).slice(-2).map((r) => r[2]),
    [0, 262143],
  );
  const previous = page.getByRole("button", { name: "上一段" });
  await previous.scrollIntoViewIfNeeded();
  await save("objective");
  await previous.click();
  await range("objective").click();
  await once("🍊目标末段");
  assert.deepEqual(
    (await evaluate("reads")).slice(-2).map((r) => r[2]),
    [0, 262143],
  );
  for (const [field, tail] of [
    ["openQuestion", "开放末段"],
    ["waitingForUser", "等待末段"],
    ["gaps", "差距末段"],
    ["transferSummary", "交接末段"],
  ]) {
    await range(field).click();
    await once("🍊" + tail);
  }
  for (const [id, tail] of [
    ["direct", "同步末段"],
    ["later", "异步末段"],
  ]) {
    await marked(id, "answer").click();
    await once("🍊" + tail);
  }
  await verify();
  assert.equal(await page.locator("[data-range]").count(), 0);
  assert.equal(await page.locator('[role="alert"]').count(), 0);
  const text = await page.locator("main").textContent();
  assert.ok(text.indexOf("交接末段") < text.indexOf("先检查"));
  await page.locator('[data-item-id="reply"]').scrollIntoViewIfNeeded();
  await save("reply");
  assert.deepEqual(errors, []);
  console.log(
    "one of each question, user original, two distinct stops; no DOM errors",
    await evaluate("reads"),
  );
} finally {
  await browser.close();
}
