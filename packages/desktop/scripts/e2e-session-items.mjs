/** Isolated browser-only fixture. Pass the evidence directory, §9.1 capture and browser executable. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { build } from "esbuild";

const [out, capture, executablePath] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const desktop = join(import.meta.dirname, "..");
const replay = JSON.parse(readFileSync(capture, "utf8")).entries.find(
  (entry) => entry.name === "supplement",
);
const script = await build({
  entryPoints: [join(desktop, "src/renderer/test-utils/session-items.browser.tsx")],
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
  assert.equal(
    await page.evaluate((e) => globalThis.exercise.replay(e), replay),
    replay.expected.watermark,
  );
  await page.getByText("Input", { exact: true }).waitFor();
  const processCard = page.locator("[data-process]");
  await processCard.focus();
  await page.keyboard.press("Enter");
  await page.locator('[data-disclosure="commandExecution"]').click();
  await page.locator('[data-range="result"]').waitFor();
  assert.equal(await page.locator("[data-approval]").count(), 0);
  assert.ok((await page.locator("[data-item-id=t1]").innerText()).includes("echo sample"));
  await page.screenshot({ path: join(out, "replay.png") });
  console.log(
    "§9.1 supplement: projected Host subscription, keyboard disclosure, command and historical approval passed",
  );
  await page.evaluate(() => globalThis.exercise.history());
  const feed = page.locator("[data-session-feed]");
  const tail = page.locator('[data-turn-id="row-95"]');
  await tail.waitFor();
  const bottom = () =>
    page.waitForFunction(() => {
      const el = globalThis.document.querySelector("[data-session-feed]");
      return el.scrollHeight - el.scrollTop - el.clientHeight < 3;
    });
  await bottom();
  await page.evaluate(() => globalThis.exercise.write("开始核查"));
  await page.getByText("开始核查", { exact: false }).first().waitFor();
  await bottom();
  await feed.hover();
  await page.mouse.wheel(0, -380);
  await page.waitForFunction(() => {
    const el = globalThis.document.querySelector("[data-session-feed]");
    return el.scrollHeight - el.scrollTop - el.clientHeight > 300;
  });
  const top = () => feed.evaluate((el) => el.scrollTop);
  const paused = await top();
  await page.evaluate(() => globalThis.exercise.write("后续内容"));
  await page.getByText("后续内容", { exact: false }).first().waitFor();
  assert.ok(Math.abs((await top()) - paused) < 3);
  await page.screenshot({ path: join(out, "history.png") });
  const report = () => page.evaluate(() => globalThis.exercise.report());
  for (const dir of ["older", "older", "older", "newer", "newer", "newer"]) {
    const before = await report();
    if (dir === "newer" && before.ids.at(-1) === "row-95") break;
    const older = dir === "older";
    await feed.hover();
    await page.mouse.wheel(0, older ? -100000 : 100000);
    if (!older) {
      await page.waitForFunction((ids) => {
        const el = globalThis.document.querySelector("[data-session-feed]");
        return (
          el.scrollHeight - el.scrollTop - el.clientHeight < 2 ||
          !ids.includes(globalThis.exercise.report().ids.at(-1))
        );
      }, before.ids);
      if (before.ids.includes((await report()).ids.at(-1)))
        await page.locator('[data-page="newer"]').click();
    }
    await page.waitForFunction(
      ({ older, ids }) => {
        const turns = globalThis.document.querySelectorAll("[data-turn-id]");
        const edge = older ? turns[0] : turns[turns.length - 1];
        return edge && !ids.includes(edge.dataset.turnId);
      },
      { older, ids: before.ids },
    );
    const result = await report();
    console.log(dir, JSON.stringify(result));
    assert.ok(result.ids.length <= 20);
    assert.ok(result.pages.length > before.pages.length);
    assert.equal(new Set(result.ids).size, result.ids.length);
    const pinned = before.ids[older ? 0 : before.ids.length - 1];
    const box = await page.locator('[data-turn-id="' + pinned + '"]').boundingBox();
    assert.ok(box && box.y < 650 && box.y + box.height > 0);
  }
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve())),
      ),
  );
  const anchor = (await report()).anchor?.turnId;
  assert.ok(anchor);
  await page.evaluate(() => globalThis.exercise.switchTo("other"));
  await page.getByText("另一会话").waitFor();
  assert.equal(await tail.count(), 0);
  await page.evaluate(() => globalThis.exercise.switchTo("s"));
  await tail.waitFor();
  const restored = await page.locator('[data-turn-id="' + anchor + '"]').boundingBox();
  assert.ok(restored && restored.y < 650 && restored.y + restored.height > 0);
  await page.evaluate(() => globalThis.exercise.write("迟到内容"));
  await page.evaluate(() => globalThis.exercise.write("恢复完成"));
  await page.getByText("恢复完成", { exact: false }).first().waitFor();
  assert.ok(!(await feed.innerText()).includes("迟到内容"));
  assert.equal(await tail.count(), 1);
  await page.setViewportSize({ width: 920, height: 920 });
  await page.evaluate(() => globalThis.exercise.review());
  const approval = page.locator("[data-approval]");
  await approval.waitFor();
  await page.locator('[data-disclosure="diff"]').click();
  assert.ok(
    (await page.locator("[data-diff-plain]").innerText()).includes("+  return label.trim()"),
  );
  await page.locator('[data-disclosure="subAgent"]').click();
  await page.getByText("空字符串仍返回空字符串，中间的空格不会被合并。").waitFor();
  await page.screenshot({ path: join(out, "review.png") });
  await approval.focus();
  await page.keyboard.press("Space");
  assert.deepEqual(await page.evaluate(() => globalThis.exercise.blurAndInspect()), [
    "review-request",
  ]);
  await approval.waitFor({ state: "detached" });
  console.log(
    "Native child page, per-path diff, keyboard approval and background retirement passed",
  );
  await page.evaluate(() => globalThis.exercise.sequence());
  const stopped = page.locator('[data-turn-id="run"]');
  await stopped.locator('[data-terminal="interrupted"]').waitFor();
  for (const line of await stopped.locator("[data-process]").all()) {
    assert.equal(await line.getAttribute("aria-expanded"), "false");
    await line.click();
  }
  assert.equal(await stopped.locator('[data-item-id="same"]').count(), 1);
  const completed = page.locator('[data-turn-id="continued"]');
  for (const line of await completed.locator("[data-process]").all())
    assert.equal(await line.getAttribute("aria-expanded"), "false");
  assert.ok((await completed.innerText()).includes("8s"));
  assert.ok((await completed.innerText()).includes("顺便检查依赖"));
  assert.equal(await page.locator("[data-turn-id]").count(), 3);
  assert.equal(await page.locator('[data-item-type="fileChange"]').count(), 0);
  const current = page.locator('[data-turn-id="current"]');
  assert.equal(await current.locator('[data-item-type="goal"]').count(), 1);
  assert.ok((await current.innerText()).includes("已达到上限"));
  assert.equal(await current.locator('[data-item-type="reasoning"]').count(), 0);
  const main = await current.locator('[data-item-type="agentMessage"]').elementHandle();
  await current.locator('[data-disclosure="subAgent"]').click();
  const child = current.locator('[data-parent-id="worker"][data-item-type="agentMessage"]');
  await child.waitFor();
  assert.equal(
    await current.locator('[data-parent-id="worker"][data-item-type="reasoning"]').count(),
    1,
  );
  await page.evaluate(() => globalThis.exercise.streamChild());
  await page.waitForFunction(() =>
    globalThis.document
      .querySelector('[data-parent-id="worker"][data-item-type="agentMessage"]')
      ?.textContent.includes("起始" + "文".repeat(10000)),
  );
  assert.equal(await main.evaluate((node) => node.isConnected), true);
  assert.ok((await main.innerText()).includes("主回复保持不动"));
  assert.ok(!(await main.innerText()).includes("文"));
  assert.equal(await child.count(), 1);
  console.log(
    "Interrupted process, id-less follow-up, goal exhaustion and 10000 child deltas passed",
  );
  assert.deepEqual(errors, []);
  console.log(
    "Streaming, paused anchor, bounded bi-directional history, switch and retired notification passed",
  );
} finally {
  await browser.close();
}
