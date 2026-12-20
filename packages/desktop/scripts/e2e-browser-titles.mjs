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
  await page.evaluate(() => {
    const api = globalThis.codeshell,
      takeover = api.browserTakeover;
    globalThis.titleReads = [];
    globalThis.late = Promise.withResolvers();
    let first = true;
    api.browserActivityTitle = async (session, ids) => {
      globalThis.titleReads.push([session, ...ids]);
      if (ids.includes("save") && first) {
        first = false;
        return globalThis.late.promise;
      }
      return ids.includes("nav") ? "Fixture guide" : null;
    };
    api.browserTakeover = async (...args) => {
      const result = await takeover(...args);
      return (
        result && {
          ...result,
          title: "Confirm " + args[1].slice(-2),
          url: "https://synthetic.fixture.invalid/",
        }
      );
    };
  });
  await evaluate("publish", "seed");
  await status("one", "waiting");
  await button("nav").getByText("Fixture guide", { exact: false }).waitFor();
  const body = () => page.locator("body").innerText();
  const reads = () => page.evaluate(() => globalThis.titleReads);
  assert.ok((await reads()).some((row) => row.includes("save")));
  await evaluate("select", "other");
  await page.evaluate(() => globalThis.late.resolve("Expired title"));
  await settle();
  assert.equal(await page.locator("[data-browser-card]").count(), 0);
  await evaluate("select", "history");
  await status("one", "waiting");
  await status("two", "waiting");
  await status("history", "returned");
  const layouts = [];
  for (const [width, lang, dark] of [
    [360, "zh", false],
    [360, "en", true],
    [920, "zh", true],
    [920, "en", false],
  ]) {
    await page.setViewportSize({ width, height: 1100 });
    await evaluate("language", lang);
    await page.evaluate(
      (flag) => globalThis.document.documentElement.classList.toggle("dark", flag),
      dark,
    );
    await settle();
    const text = await body();
    for (const unexpected of [
      "Expired title",
      "Confirm 04",
      "Confirm 06",
      "synthetic.fixture.invalid",
    ])
      assert.ok(!text.includes(unexpected));
    assert.ok((await button("nav").innerText()).includes("Fixture guide"));
    assert.ok((await button("one").innerText()).includes("Confirm 01"));
    const sizes = await page
      .locator("[data-browser-card]")
      .evaluateAll((nodes) => nodes.map((n) => [n.scrollWidth, n.clientWidth]));
    assert.ok(sizes.every(([a, b]) => a <= b + 1));
    await page.screenshot({ path: join(out, lang + "-" + width + ".png") });
    layouts.push({ width, lang, dark, sizes });
  }
  const focused = (locator) => locator.evaluate((el) => el === globalThis.document.activeElement);
  for (const [id, title, final] of [
    ["one", "Confirm 01", "returned"],
    ["two", "Confirm 02", "cancelled"],
  ]) {
    const height = () => card(id).evaluate((n) => n.clientHeight);
    const before = await height();
    await action(id, "open").press("Enter");
    await settle();
    await page.keyboard.press("Tab");
    assert.ok(await focused(action(id, "return")));
    if (final === "cancelled") {
      await page.keyboard.press("Tab");
      assert.ok(await focused(action(id, "cancel")));
    }
    await page.keyboard.press("Space");
    await status(id, final);
    assert.ok(await focused(button(id)));
    assert.ok((await height()) < before);
    assert.equal((await card(id).innerText()).split(title).length, 2);
    await button(id).press("Enter");
    await settle();
    assert.ok(!(await body()).includes("synthetic.fixture.invalid"));
    await button(id).press("Space");
  }
  await page.screenshot({ path: join(out, "settled.png") });
  await evaluate("pause");
  await action("slow", "open").click();
  await evaluate("publish", "replace");
  await card("slow").waitFor({ state: "detached" });
  await evaluate("release");
  await status("revoke", "waiting");
  await evaluate("revoke");
  await status("revoke", "inactive");
  const text = await body();
  assert.ok(!text.includes("Confirm 05") && !text.includes("Confirm 07"));
  assert.equal(await page.locator("[data-handoff-action]").count(), 0);
  const titles = await reads();
  assert.ok(
    titles.every(
      ([session, ...ids]) => session === "history" && ["nav,look", "save"].includes(ids.join(",")),
    ),
  );
  assert.deepEqual(await previews(), []);
  assert.deepEqual(imageReads, []);
  await button("nav").press("Enter");
  await card("nav").locator("[data-browser-preview]").waitFor();
  assert.deepEqual(await previews(), [["page", "history", "nav", "look"]]);
  const calls = await log();
  assert.deepEqual(
    calls.filter((row) => row[0] !== "status" && row[0] !== "page").map((row) => row[0]),
    ["open", "return", "open", "cancel", "open"],
  );
  await evaluate("detach");
  assert.deepEqual(errors, []);
  const report = { chromium: browser.version(), titles, layouts, calls, imageReads, errors };
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  console.log(report);
} finally {
  host.stdin.end();
  await browser.close();
  assert.equal((await closed)[0], 0);
}
