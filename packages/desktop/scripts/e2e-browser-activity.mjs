/** Isolated browser-only fixture. Pass a fresh evidence directory and the pinned Chromium executable. */
import { createInterface } from "node:readline";
import { once } from "node:events";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { writeFileSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { build } from "esbuild";

const [out, executablePath] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const desktop = join(import.meta.dirname, "..");
const script = await build({
  entryPoints: [join(desktop, "scripts/browser-activity.browser.tsx")],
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
const host = spawn("bun", [join(desktop, "scripts/browser-activity-host.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
const closed = once(host, "exit");
const imageReads = [];
let queue = Promise.resolve();
try {
  const page = await browser.newPage({ viewport: { width: 920, height: 650 } });
  await page.exposeFunction("hostRead", (method, params) => {
    const reply = queue.then(async () => {
      if (params.range?.imageIndex !== undefined)
        imageReads.push([params.itemIds[0], params.range.imageIndex]);
      host.stdin.write(JSON.stringify({ method, params }) + "\n");
      const line = await lines.next();
      assert.ok(!line.done, "History worker stopped");
      const answer = JSON.parse(line.value);
      return answer;
    });
    queue = reply.then(() => {});
    return reply;
  });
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
  await page.route("https://fixture.invalid/", (r) =>
    r.fulfill({ contentType: "text/html", body: "<html></html>" }),
  );
  await page.goto("https://fixture.invalid/");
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
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve())),
        ),
    );
  const log = () => evaluate("log");
  const card = (id) => page.locator(`[data-browser-card="${id}"]`);
  const button = (id) => card(id).locator("[data-browser-toggle]");
  const action = (id, key) => card(id).locator(`[data-handoff-action="${key}"]`);
  const previews = async () => (await log()).filter((row) => row[0] === "page");
  const status = (id, state) => card(id).locator(`[data-handoff="${state}"]`).waitFor();
  await evaluate("mount");
  const initial = await evaluate("publish", "seed");
  await status("one", "waiting");
  await status("two", "waiting");
  await status("history", "returned");
  await status("slow", "waiting");
  assert.deepEqual(
    await page
      .locator("[data-browser-card]")
      .evaluateAll((nodes) => nodes.map((n) => n.dataset.browserCard)),
    ["nav", "move", "one", "two", "lost", "foreign", "slow", "history", "revoke"],
  );
  assert.equal(await page.locator("[data-process]").count(), 1);
  assert.equal(await page.getByText("Report ready", { exact: true }).count(), 1);
  assert.match(await card("move").innerText(), /NO_PROGRESS/);
  assert.equal(await page.locator('[data-item-id="hidden"]').count(), 0);
  assert.equal(await action("foreign", "return").count(), 0);
  assert.equal(await action("lost", "open").count(), 0);
  assert.deepEqual(await previews(), []);
  const layouts = [];
  for (const [width, lang, dark] of [
    [360, "zh", false],
    [360, "en", true],
    [920, "en", false],
    [920, "zh", true],
  ]) {
    await page.setViewportSize({ width, height: 1050 });
    await evaluate("language", lang);
    await page.evaluate(
      (flag) => globalThis.document.documentElement.classList.toggle("dark", flag),
      dark,
    );
    await settle();
    const title = await button("nav").innerText();
    assert.ok(title.includes(lang === "zh" ? "浏览器活动" : "Browser activity"), title);
    const sizes = await page
      .locator("[data-browser-card]")
      .evaluateAll((nodes) => nodes.map((n) => [n.scrollWidth, n.clientWidth]));
    assert.ok(sizes.every(([a, b]) => a <= b + 1));
    await page.screenshot({ path: join(out, `${lang}-${width}.png`) });
    layouts.push({ width, lang, dark, sizes });
  }
  const completed = await evaluate("publish", "download");
  await card("move").getByText("下载完成", { exact: false }).waitFor();
  for (const id of ["one", "two", "history", "lost", "foreign"]) {
    await button(id).press("Enter");
    await settle();
    await button(id).press("Space");
  }
  assert.deepEqual(await previews(), []);
  await button("nav").press("Enter");
  const img = card("nav").locator("[data-browser-preview]");
  await img.waitFor();
  assert.equal(
    await img.evaluate(async (n) => {
      await n.decode();
      return n.naturalWidth;
    }),
    300,
  );
  assert.deepEqual(await previews(), [["page", "history", "nav", "look"]]);
  assert.deepEqual(imageReads, []);
  await card("nav").locator('[data-item-id="look"] [data-disclosure]').click();
  const evidence = card("nav").locator("[data-tool-images] img");
  await evidence.waitFor();
  assert.deepEqual(
    await evidence.evaluate(async (img) => {
      await img.decode();
      return [img.naturalWidth, img.naturalHeight];
    }),
    [4, 3],
  );
  assert.deepEqual(imageReads, [["look", 0]]);
  await page.screenshot({ path: join(out, "expanded.png") });
  await button("nav").press("Space");
  assert.equal(await img.count(), 0);
  assert.equal(await evidence.count(), 0);
  await action("one", "open").press("Enter");
  await settle();
  await evaluate("pause");
  await action("one", "cancel").press("Space");
  await action("one", "cancel").press("Enter");
  assert.equal((await log()).filter((c) => c[0] === "cancel").length, 1);
  await evaluate("release");
  await status("one", "cancelled");
  assert.ok(await button("one").evaluate((n) => n === globalThis.document.activeElement));
  await evaluate("pause");
  await action("two", "return").press("Enter");
  await action("two", "return").press("Space");
  assert.equal((await log()).filter((c) => c[0] === "return").length, 1);
  await evaluate("release");
  await status("two", "returned");
  assert.ok(await button("two").evaluate((n) => n === globalThis.document.activeElement));
  await button("two").click();
  assert.equal((await previews()).length, 1);
  await page.screenshot({ path: join(out, "settled.png") });
  await evaluate("pause");
  await action("slow", "open").click();
  const replaced = await evaluate("publish", "replace");
  await card("slow").waitFor({ state: "detached" });
  await evaluate("release");
  await settle();
  assert.equal(await page.locator("[data-handoff-action]").count(), 3);
  await evaluate("pause");
  await button("nav").click();
  await evaluate("select", "other");
  await evaluate("release");
  await settle();
  assert.equal(await page.locator("[data-browser-card]").count(), 0);
  await evaluate("select", "history");
  await status("two", "returned");
  await status("revoke", "waiting");
  await evaluate("revoke");
  await status("revoke", "inactive");
  await settle();
  assert.equal(await page.locator("[data-handoff-action]").count(), 0);
  const calls = await log();
  assert.ok(calls.every((c) => c[1] === "history"));
  assert.ok(calls.filter((c) => c[0] === "page").every((c) => c.slice(2).join(",") === "nav,look"));
  assert.deepEqual(
    calls.filter((c) => !["page", "status"].includes(c[0])),
    [
      ["open", "history", "1"],
      ["cancel", "history", "1"],
      ["return", "history", "2"],
      ["open", "history", "5"],
    ],
  );
  await evaluate("drop");
  await settle();
  assert.equal(await page.locator("[data-handoff-action]").count(), 0);
  await evaluate("detach");
  assert.deepEqual(errors, []);
  const report = {
    chromium: browser.version(),
    initial,
    completed,
    replaced,
    layouts,
    calls,
    imageReads,
  };
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  console.log(report);
} finally {
  host.stdin.end();
  await browser.close();
  assert.equal((await closed)[0], 0);
}
