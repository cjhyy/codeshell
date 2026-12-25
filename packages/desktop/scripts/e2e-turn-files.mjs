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
execFileSync("bun", [join(desktop, "scripts/turn-files-host.mjs"), capture], { stdio: "inherit" });
const replay = JSON.parse(readFileSync(capture, "utf8"));
const script = await build({
  entryPoints: [join(desktop, "scripts/turn-files.browser.tsx")],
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
  const step = async (n) =>
    console.log("live vs reopen", await page.evaluate((i) => globalThis.exercise.advance(i), n));
  const detail = page.locator('[data-disclosure="diff"]'),
    read = page.locator('[data-range="diff"]');
  const next = page.locator('[data-capture-page="next"]');
  const previous = page.locator('[data-capture-page="previous"]');
  const evidence = page.locator('[data-disclosure="capture"]');
  const omission = page.locator("[data-omission]");
  const file = page.locator('[data-file="/sample/repo/src/a.ts"]');
  const assertStreaming = async () => {
    assert.equal(
      await page.locator('[data-turn-id="second"]').getAttribute("data-turn-status"),
      "inProgress",
    );
    await page.getByText("第二轮仍在进行", { exact: true }).waitFor();
  };
  console.log("initial", await page.evaluate((data) => globalThis.exercise.mount(data), replay));
  await file.waitFor();
  await assertStreaming();
  await detail.click();
  assert.equal(await page.evaluate(() => globalThis.exercise.reads()), 0);
  await read.click();
  await page.getByText("+first-value", { exact: true }).waitFor();
  await page.getByText("−400", { exact: true }).waitFor();
  await next.click();
  await previous.waitFor();
  if ((await evidence.getAttribute("aria-expanded")) === "false") await evidence.click();
  await page.getByText("/sample/repo/src/还原-139.ts", { exact: true }).waitFor();
  await page.getByText("topic", { exact: true }).waitFor();
  await page.screenshot({ path: join(out, "evidence.png") });
  await previous.click();
  await detail.click();
  await page.evaluate(() => globalThis.exercise.pause());
  await read.click();
  await page.waitForFunction(() => globalThis.exercise.reads() === 3);
  await step(1);
  await omission.waitFor();
  await page.evaluate(() => globalThis.exercise.resume());
  assert.ok((await omission.innerText()).includes("/sample/repo/src/omit.ts"));
  assert.ok((await omission.innerText()).includes("超出捕获范围"));
  await detail.click();
  await read.click();
  await page.getByText("+updated-value", { exact: true }).waitFor();
  await step(2);
  await assertStreaming();
  assert.equal(await file.count(), 1);
  assert.equal(await page.getByText("+first-value", { exact: true }).count(), 0);
  assert.ok((await file.innerText()).includes("+updated-value"));
  await page.screenshot({ path: join(out, "patch.png") });
  await page.evaluate(() => globalThis.exercise.select("other"));
  await page.getByText("另一会话", { exact: true }).waitFor();
  assert.equal(await file.count(), 0);
  await page.evaluate(() => globalThis.exercise.select("files"));
  await file.waitFor();
  await omission.waitFor();
  await step(3);
  await file.waitFor({ state: "detached" });
  await assertStreaming();
  assert.equal(await omission.count(), 0);
  assert.equal(await detail.count(), 0);
  assert.equal(await page.locator('[data-item-id="first:fileChange:turn"]').count(), 0);
  await page.screenshot({ path: join(out, "zero.png") });
  assert.deepEqual(errors, []);
  console.log(
    "Validated v3 Host and SessionClient: detail, page forward/back, late reply, live update, unknown/child, switch and zero net.",
  );
} finally {
  await browser.close();
}
