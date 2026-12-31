/** Isolated browser-only fixture. An evidence directory and a Chromium executable may be given. */
import { createInterface } from "node:readline";
import { once } from "node:events";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { writeFileSync, readdirSync, mkdirSync, mkdtempSync } from "node:fs";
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
const script = await build({
  entryPoints: [join(desktop, "scripts/tool-images.browser.tsx")],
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
const host = spawn("bun", [join(desktop, "scripts/tool-images-host.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
const closed = once(host, "exit");
const reads = [],
  pages = [];
let queue = Promise.resolve();
try {
  const page = await browser.newPage({ viewport: { width: 920, height: 650 } });
  await page.exposeFunction("hostRead", (method, params) => {
    const reply = queue.then(async () => {
      host.stdin.write(JSON.stringify({ method, params }) + "\n");
      const line = await lines.next();
      assert.ok(!line.done, "History worker stopped");
      const answer = JSON.parse(line.value);
      if (params.imagePage)
        pages.push([params.itemIds[0], params.imagePage.offset, answer.imagePage.images.length]);
      else if (method === "session-v2/items/read")
        reads.push([
          params.itemIds[0],
          params.range.imageIndex,
          params.range.offset,
          answer.range.text.length,
        ]);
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
  const card = (id) => page.locator('[data-item-id="' + id + '"] [data-disclosure]');
  const shot = card("shot1");
  const thumbs = page.locator("[data-tool-images] img");
  const zoom = page.locator('[role="dialog"] img');
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve())),
        ),
    );
  const decode = async (locator) =>
    locator.evaluateAll((nodes) =>
      Promise.all(
        nodes.map(async (img) => {
          await img.decode();
          return [img.naturalWidth, img.naturalHeight, img.src.split(";")[0]];
        }),
      ),
    );
  // Neighbouring steps fold behind one line each, and a Session opened again starts folded.
  const group = page.locator('[data-process][aria-expanded="false"]');
  const openGroups = async () => {
    await page.locator("[data-process]").first().waitFor();
    while (await group.count()) await group.first().click();
  };
  const save = (name) => page.screenshot({ path: join(out, name + ".png") });
  await evaluate("mount");
  const pushed = await evaluate("publish");
  writeFileSync(join(out, "push.json"), JSON.stringify(pushed, null, 2));
  await openGroups();
  await shot.waitFor();
  assert.equal(await page.locator('[data-item-id="hidden"]').count(), 0);
  for (const id of ["private", "held", "r1"]) {
    await card(id).click();
    assert.equal(await thumbs.count(), 0);
    await card(id).click();
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(pages, []);
  const sizes = [
    [85, 60, "data:image/jpeg"],
    [340, 230, "data:image/png"],
  ];
  await evaluate("pause");
  await shot.click();
  const boxes = page.locator("[data-tool-images]");
  await boxes.waitFor();
  const reserved = (await boxes.boundingBox()).height;
  await evaluate("release");
  await thumbs.nth(1).waitFor();
  assert.equal((await boxes.boundingBox()).height, reserved);
  assert.deepEqual(await decode(thumbs), sizes);
  assert.deepEqual(
    reads.map((r) => r.slice(0, 3)),
    [
      ["shot1", 0, 0],
      ["shot1", 1, 0],
      ["shot1", 1, 262144],
    ],
  );
  await save("thumbnails");
  await thumbs.last().click();
  await zoom.waitFor();
  assert.deepEqual(await decode(zoom), [sizes[1]]);
  await save("original");
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(
    () => globalThis.document.querySelector('[role="dialog"] img')?.naturalWidth === 85,
  );
  assert.deepEqual(await decode(zoom), [sizes[0]]);
  await page.keyboard.press("Escape");
  await zoom.waitFor({ state: "detached" });
  await shot.click();
  assert.equal(await thumbs.count(), 0);
  await evaluate("pause");
  await shot.click();
  await page.locator('[data-tool-images] [aria-busy="true"]').first().waitFor();
  await evaluate("select", "other");
  await page.getByText("另一会话").waitFor();
  await evaluate("select", "history");
  await openGroups();
  await shot.waitFor();
  await evaluate("release");
  await settle();
  assert.equal(await thumbs.count(), 0);
  assert.equal(reads.length, 4);
  await shot.click();
  await thumbs.nth(1).waitFor();
  assert.deepEqual(await decode(thumbs), sizes);
  await thumbs.first().click();
  await zoom.waitFor();
  const replacement = await evaluate("replace");
  assert.ok(replacement.watermark > pushed.watermark);
  await zoom.waitFor({ state: "detached" });
  assert.equal(await thumbs.count(), 0);
  writeFileSync(join(out, "replacement.json"), JSON.stringify(replacement, null, 2));
  await openGroups();
  await card("local").click();
  await thumbs.first().waitFor();
  assert.deepEqual(await decode(thumbs), [sizes[1]]);
  await save("view-image");
  await card("local").click();
  await page.setViewportSize({ width: 1120, height: 1200 });
  const shown = [];
  const many = card("many");
  const next = page.locator('[data-image-page="next"]');
  const previous = page.locator('[data-image-page="previous"]');
  const absolute = () => reads.filter((r) => r[0] === "many").map((r) => r[1]);
  const visible = async (offset) => {
    const count = Math.min(12, 25 - offset);
    await thumbs.nth(count - 1).waitFor();
    const dimensions = await decode(thumbs);
    shown.push({ offset, dimensions });
    assert.deepEqual(
      dimensions,
      Array.from({ length: count }, (_, i) => [110 + offset + i, 72, "data:image/png"]),
    );
    assert.deepEqual(
      absolute().slice(-count),
      Array.from({ length: count }, (_, i) => offset + i),
    );
  };
  await many.click();
  await visible(0);
  assert.equal(absolute().length, 12);
  assert.deepEqual(pages, []);
  await save("page-1");
  await next.press("Enter");
  await visible(12);
  assert.deepEqual(pages, [["many", 12, 12]]);
  await save("page-2");
  await next.press("Space");
  await visible(24);
  assert.deepEqual(pages, [
    ["many", 12, 12],
    ["many", 24, 1],
  ]);
  assert.equal(absolute().length, 25);
  assert.equal(await evaluate("matchesLast", await thumbs.first().getAttribute("src")), true);
  await save("page-3");
  await thumbs.first().locator("..").press("Enter");
  await zoom.waitFor();
  assert.deepEqual(await decode(zoom), [[134, 72, "data:image/png"]]);
  assert.equal(await evaluate("matchesLast", await zoom.getAttribute("src")), true);
  await save("last-original");
  await page.keyboard.press("Escape");
  await zoom.waitFor({ state: "detached" });
  await previous.press("Enter");
  await visible(12);
  await previous.press("Enter");
  await visible(0);
  assert.deepEqual(
    pages.map((p) => p[1]),
    [12, 24, 12],
  );
  // Delay the second page across closing, switching and replacing its owner.
  for (const action of ["close", "switch", "replace"]) {
    const count = absolute().length;
    await evaluate("pause");
    await next.click();
    await evaluate("pendingPage");
    await next.press("Enter");
    await settle();
    assert.equal(await thumbs.count(), 0);
    if (action === "close") await many.click();
    if (action === "switch") {
      await evaluate("select", "other");
      await page.getByText("另一会话").waitFor();
      await evaluate("select", "history");
      await openGroups();
      await many.waitFor();
    }
    if (action === "replace") {
      const takeover = await evaluate("replace", "many");
      assert.ok(takeover.watermark > replacement.watermark);
      writeFileSync(join(out, "many-replacement.json"), JSON.stringify(takeover, null, 2));
    }
    await evaluate("release");
    await settle();
    assert.equal(absolute().length, count);
    assert.equal(await boxes.count(), 0);
    if (action !== "replace") {
      await many.click();
      await visible(0);
    }
  }
  assert.deepEqual(
    pages.map((p) => p[1]),
    [12, 24, 12, 12, 12, 12],
  );
  const before = reads.length;
  await openGroups();
  await evaluate("pause");
  await card("local").click();
  await page.locator('[data-tool-images] [aria-busy="true"]').first().waitFor();
  await evaluate("detach");
  await evaluate("release");
  await queue;
  await settle();
  assert.equal(reads.length, before + 1);
  assert.equal(await thumbs.count(), 0);
  assert.deepEqual(errors, []);
  const report = {
    chromium: browser.version(),
    watermark: pushed.watermark,
    replacement: replacement.watermark,
    reserved,
    sizes,
    pages,
    shown,
    reads,
  };
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  console.log(report);
} finally {
  host.stdin.end();
  await browser.close();
  assert.equal((await closed)[0], 0);
}
