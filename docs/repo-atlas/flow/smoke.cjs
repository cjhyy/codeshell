const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  zlib = require("node:zlib");
const { pathToFileURL } = require("node:url"),
  { chromium } = require(process.env.ATLAS_PLAYWRIGHT || "playwright-core");
const [atlas] = process.argv.slice(2),
  folder = path.resolve(atlas),
  url = pathToFileURL(path.join(folder, "flow.html")).href;
const html = fs.readFileSync(path.join(folder, "flow.html"), "utf8"),
  data = JSON.parse(
    zlib.gunzipSync(Buffer.from(html.match(/id="sceneData">([^<]+)/)[1], "base64")),
  );
const scenes = new Map(data.all.map((s) => [s.id, s])),
  src = (r, f) => data.files[r][f];
function shard(key) {
  const js = fs.readFileSync(path.join(folder, "flow-data", key + ".js"), "utf8");
  return JSON.parse(
    zlib.gunzipSync(
      Buffer.from(
        JSON.parse("[" + js.slice(js.indexOf("(") + 1, js.lastIndexOf(")")) + "]")[1],
        "base64",
      ),
    ),
  );
}
(async () => {
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      offline: true,
    }),
    page = await context.newPage(),
    errors = [];
  page.setDefaultTimeout(10000);
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  const ready = () => page.waitForSelector("body[data-ready]");
  const report = async (label, fn) => {
    await fn();
    console.log("PASS " + label);
  };
  async function go(hash) {
    await page.goto(url + hash);
    await ready();
    await page.waitForFunction(
      () => document.getElementById("current").textContent !== "读取流程…",
    );
  }
  async function inspect(scene, i) {
    await go("#s=" + scene + "&n=" + i);
    await page.locator("#evidence .source").waitFor();
  }
  async function next(i) {
    await page.locator('[data-next="' + i + '"]').click();
    await page.locator("#evidence .source").waitFor();
    assert(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("n") === String(i));
  }
  fs.mkdirSync(path.join(folder, "qa"), { recursive: true });
  const shot = (name) => page.screenshot({ path: path.join(folder, "qa", name + ".png") });
  try {
    await report("默认入口直接显示执行箭头", async () => {
      await page.goto(pathToFileURL(path.join(folder, "index.html")).href);
      await ready();
      assert(page.url().includes("flow.html"));
      await page.locator('.graph-node[aria-label="选择本轮运行时"]').waitFor();
      assert((await page.locator("polyline.edge").count()) >= 17);
      await shot("execution-flow");
    });
    await report("Mimi 两种窗口汇合，同一画布追到原生模型", async () => {
      await page.locator("#mimi").click();
      await page.waitForFunction(() =>
        document.getElementById("current").textContent.includes("Mimi"),
      );
      await shot("mimi-execution-flow");
      await page.locator('.graph-node[aria-label="气泡发送"]').click();
      for (const i of [6, 7, 9, 21, 10, 18, 12]) await next(i);
      await page.locator('[data-bridge="engine"]').click();
      await page.locator("#evidence .source").waitFor();
      assert((await page.locator("#scope").innerText()) === "运行路径");
    });
    await report("Mimi 外部运行时与回执，以及缺失运行时分支", async () => {
      await inspect("mimi", 18);
      await next(19);
      await next(20);
      assert((await page.locator(".source").innerText()).includes("不可用"));
      await page.locator("#back").click();
      await next(13);
      await page.locator('[data-bridge="external-mimi"]').click();
      for (const j of [1, 2, 3, 4, 9, 10, 12]) await next(j);
      assert((await page.locator("#inspector").innerText()).includes("appendRunResult"));
    });
    await report("HTTP 身份检查的 401、403 与八个短路处理器", async () => {
      await page.locator("#server").click();
      await page.locator('.graph-node[aria-label="存在有效会话？"]').click();
      await next(15);
      assert((await page.locator(".source").innerText()).includes("401"));
      await page.locator("#back").click();
      await next(16);
      await next(17);
      assert((await page.locator(".source").innerText()).includes("403"));
      await inspect("http-request", 21);
      await page.locator('[data-bridge="http-handlers"]').click();
      for (const i of [1, 2, 3, 4, 5, 6, 7, 9]) await next(i);
      assert((await page.locator("#inspector").innerText()).includes("上传路由"));
      await go("#s=http-request");
      await shot("http-execution-flow");
    });
    await report("声明及源码引用跳转，跨函数调用和返回", async () => {
      let cache;
      const cat = shard("functions0"),
        row = cat.find(
          (x) =>
            x[2].includes("回调") &&
            src(0, x[0]).endsWith("pet-dispatch-service.ts") &&
            shardCache(x[0])[2][x[1]][0].some(
              (n) => n[0] === "call" && n[3] === "this.requestRoutedRun" && n[4]?.length === 3,
            ),
        );
      function shardCache(id) {
        return (cache ||= shard("g0-" + id));
      } // file selected above is unique
      assert(row);
      const [ns, es, entry] = shardCache(row[0])[2][row[1]],
        keep = new Set([entry]);
      es.forEach(([a, b]) => {
        keep.add(a);
        keep.add(b);
      });
      const chosen = ns.findIndex((n) => n[0] === "call" && n[3] === "this.requestRoutedRun"),
        viewIndex = ns.slice(0, chosen).filter((_, i) => keep.has(i)).length;
      await go("#r=0&f=" + row[0] + "&b=" + row[1] + "&n=" + viewIndex);
      await page.locator("[data-fn].primary").click();
      await page.waitForFunction(() =>
        document.getElementById("current").textContent.includes("requestRoutedRun"),
      );
      await page.locator("#evidence .source").waitFor();
      await page.locator("#inspector [data-next]").first().click();
      await page.locator("#evidence .source").waitFor();
      await page.locator("[data-refs]").click();
      await page.locator("#refList .ref").first().waitFor();
      await page.locator("#refList button").first().click();
      assert.equal(await page.locator("#current").innerText(), "调用目标声明");
      await page.locator("#back").click();
      await page.locator("#back").click();
      await page.locator("#back").click();
      assert((await page.locator("#inspector h2").innerText()).includes("this.requestRoutedRun"));
    });
    await report("查找桌面功能、IPC 和函数，以及按需加载", async () => {
      await page.locator("#query").fill("pet:dispatch");
      await page.locator("#nav button", { hasText: "pet:dispatch" }).first().click();
      await page.locator('.scene.current .graph-node[aria-label="Renderer 发起请求"]').click();
      await page.locator("#inspector [data-next]").first().click();
      await page.locator("#evidence .source").waitFor();
      assert((await page.locator("#inspector").innerText()).includes("Main 处理请求"));
      const lazy = data.all.find(
        (s) => s.id.startsWith("ui-") && s.n.some((n) => n.t.includes("首次渲染时")),
      );
      assert(lazy);
      await inspect(
        lazy.id,
        lazy.n.findIndex((n) => n.t.includes("首次渲染时")),
      );
      assert((await page.locator(".source").innerText()).includes("import("));
      await page.locator("#byFn").click();
      await page.locator("#query").fill("requestRoutedRun");
      await page
        .locator("#nav button")
        .filter({ hasText: "PetDispatchService.requestRoutedRun" })
        .first()
        .click();
      await page.locator("#evidence .source").waitFor();
      assert.equal(await page.locator("#scope").innerText(), "函数控制流");
      await shot("function-execution-flow");
    });
    await report("Mimi 运行时判断展开到属性读取和逻辑运算", async () => {
      await inspect("mimi", 19);
      await page.locator("#evidence [data-fn]").click();
      await page.locator("[data-expression]").click();
      await page.waitForFunction(
        () => document.getElementById("scope").textContent === "表达式求值",
      );
      const graph = page.locator(".scene.current .graph-node");
      await graph
        .filter({ has: page.locator("title", { hasText: "读取属性 externalRuntime" }) })
        .waitFor();
      assert((await graph.allTextContents()).some((x) => x.includes("前缀 !")));
      await shot("expression-execution-flow");
      const direct = page.url();
      await page.reload();
      await ready();
      assert.equal(page.url(), direct);
      assert.equal(await page.locator("#scope").innerText(), "表达式求值");
    });
    await report("脚本与配置源证据、整图缩放和手机触摸导航", async () => {
      const config = scenes.get("entry-0");
      await inspect(config.id, 0);
      assert((await page.locator("#evidence .source").innerText()).includes("index.ts"));
      const swift = shard("native-functions0").find(
        (x) => x[1] && src(0, x[0]).endsWith("computer-use.swift"),
      );
      await go("#r=0&f=" + swift[0] + "&b=" + swift[1]);
      await page.locator("#evidence .source").waitFor();
      await page.locator("#overview").click();
      const prev = await page.locator("#zoom").innerText();
      await page.locator("#all").click();
      await page.waitForFunction((v) => document.getElementById("zoom").textContent !== v, prev);
      await page.locator("#overview").click();
      const t = await page.locator("#world").getAttribute("transform");
      await page.mouse.move(800, 500);
      await page.mouse.down();
      await page.mouse.move(870, 530, { steps: 8 });
      await page.mouse.up();
      assert.notEqual(await page.locator("#world").getAttribute("transform"), t);
      await page.setViewportSize({ width: 390, height: 844 });
      await go("#s=overview");
      await page.locator("#menu").click();
      await page.locator("#byStory").click();
      await page.locator("#query").fill("Mimi");
      await page.locator('#nav button[data-scene="mimi"]').click();
      await inspect("mimi", 18);
      await next(19);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await shot("phone-execution-flow");
    });
    await report("独立 HTML 在空目录中离线读取路由、函数及引用", async () => {
      const single = "CodeShell-Flow.html",
        temp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "cs-flow-alone-"));
      try {
        const copy = path.join(temp, single);
        fs.copyFileSync(path.join(folder, single), copy, fs.constants.COPYFILE_FICLONE);
        const route = data.all.find((q) => q.detailRoute && q.n.length > 8 && q.n[0].s[0] === 1);
        await page.goto(pathToFileURL(copy).href + "#s=" + route.id + "&n=0", { timeout: 60000 });
        await ready();
        const navigation = page.locator("#evidence [data-position]");
        await navigation.waitFor();
        await navigation.click();
        await page.locator("#evidence .source").waitFor();
        assert.equal(await page.locator("#scope").innerText(), "函数控制流");
        await page.locator("[data-refs]").click();
        await page.locator("#refList .ref").first().waitFor();
        await page.locator("[data-expression]").click();
        await page.waitForFunction(
          () => document.getElementById("scope").textContent === "表达式求值",
        );
        assert.equal(await page.locator("script[src]").count(), 0);
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    });
    assert.deepEqual(errors, []);
    console.log("Offline browser checks passed.");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
