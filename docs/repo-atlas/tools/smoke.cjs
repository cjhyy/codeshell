const { chromium } = require(process.env.ATLAS_PLAYWRIGHT || "playwright-core");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const fs = require("node:fs");
const { gunzipSync } = require("node:zlib");
(async () => {
  const root = process.argv[2],
    url = pathToFileURL(path.resolve(root, "index.html")).href;
  const inventory = JSON.parse(
    gunzipSync(
      Buffer.from(
        /id="d-inventory">([^<]+)/.exec(
          fs.readFileSync(path.resolve(root, "index.html"), "utf8"),
        )[1],
        "base64",
      ),
    ),
  );
  const paths = inventory.repos[0].inventory.map((row) => row[0]);
  const fileId = (file) => {
    const id = paths.indexOf(file);
    assert(id >= 0, file);
    return id;
  };
  const ipcId = fileId("packages/desktop/src/main/pet/pet-ipc.ts"),
    externalId = fileId("packages/desktop/src/main/pet/pet-external-runtime.ts"),
    swiftId = fileId("packages/desktop/src/main/computer-use/native/computer-use.swift"),
    iconId = fileId("apps/mobile/assets/icon.png");
  const screenshot = async (name) => {
    if (process.env.ATLAS_QA_DIR) {
      fs.mkdirSync(process.env.ATLAS_QA_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.ATLAS_QA_DIR, name + ".png") });
    }
  };
  const browser = await chromium.launch({
    executablePath: process.env.ATLAS_BROWSER || undefined,
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }),
    errors = [];
  await page.context().setOffline(true);
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  let checks = 0;
  async function check(name, fn) {
    await fn();
    console.log("PASS " + name);
    checks++;
  }
  async function ready() {
    await page.waitForFunction(
      () =>
        document.querySelector("main h1") &&
        !document.querySelector("main[aria-busy]") &&
        document.querySelector("main").dataset.route === location.hash,
    );
  }
  async function navigate(hash, want) {
    await page.goto(url + hash);
    await ready();
    if (want) await page.getByRole("heading", { name: want, exact: true }).first().waitFor();
  }
  try {
    await navigate("#home", "CodeShell 源码架构图谱");
    await check("首页与所有工作区", async () => {
      assert((await page.locator(".graphnode").count()) > 3);
      assert.equal(await page.locator(".grid .tile b", { hasText: "packages/" }).count(), 12);
    });
    await screenshot("desktop");
    await navigate("#story?k=mimi", "桌面 Mimi 如何聊天");
    await check("Mimi 分叉图与源码定位", async () => {
      assert.equal(await page.locator("article.node").count(), 18);
      await page.getByText("展开流程图", { exact: false }).click();
      assert.equal(await page.locator(".diagram svg a").count(), 18);
      await page.locator("article.node").nth(6).locator("a.evidence").click();
      await ready();
      await page
        .locator(".srcrow.hit")
        .filter({ hasText: 'ipcRenderer.invoke("pet:dispatch"' })
        .waitFor();
    });
    await check("源码可点击定义", async () => {
      const l = page.locator(".srcrow .tok:not(.decl)").first();
      await l.waitFor();
      const dest = await l.getAttribute("href");
      await l.click();
      await ready();
      assert(page.url().endsWith(dest));
    });
    await navigate(
      "#bindings?f=" + encodeURIComponent("桌面 IPC") + "&q=pet%3Adispatch",
      "接口与功能装配",
    );
    await check("IPC 请求与接收端", async () => {
      const detail = page.locator("main details").filter({ hasText: "pet:dispatch" }).first();
      await detail.locator("summary").click();
      await detail.locator(".entry").first().waitFor();
      const t = await detail.innerText();
      assert(t.includes("pet-ipc.ts") && t.includes("pet-api.ts"));
    });
    await navigate(
      "#bindings?f=" +
        encodeURIComponent("服务端路由") +
        "&s=c%3Aapps%2Faccount-server%2F&q=%2Fapi%2Fv1%2Faccount%2Fprofile",
      "接口与功能装配",
    );
    await check("账号路由动态前缀定位", async () => {
      assert(
        (await page.locator("main summary").allTextContents()).some((x) =>
          x.includes("/api/v1/account/profile"),
        ),
      );
    });
    await navigate("#tree?r=0&p=packages%2Fserver%2Fsrc%2F", "文件树");
    await check("Server 文件树", async () => {
      await page.getByRole("link", { name: /project-runtime\// }).click();
      await ready();
      await page.locator(".entry").filter({ hasText: "control-server.ts" }).first().click();
      await ready();
      await page.locator(".srcrow").first().waitFor();
    });
    await check("逐文件加载回溯", async () => {
      await page.getByRole("link", { name: "加载路径", exact: true }).click();
      await ready();
      assert((await page.locator("main").innerText()).includes("code-shell-serve.ts"));
    });
    await check("函数声明与调用点", async () => {
      await page.locator(".chips a").filter({ hasText: /^声明/ }).click();
      await ready();
      await page.getByRole("searchbox").fill("startProjectControlServer");
      const row = page.locator(".entry").filter({ hasText: "startProjectControlServer" }).first();
      await row.getByText("内部调用").click();
      await ready();
      await page.locator(".entries .entry").first().waitFor();
    });
    await navigate("#file?r=0&i=" + ipcId + "&t=graph", "pet-ipc.ts");
    await check("文件引用图、按方向与行列跳转", async () => {
      assert((await page.locator("svg.graph,svg[aria-label='源码引用邻接图']").count()) > 0);
      const d = page.locator("main details").first();
      await d.locator("summary").click();
      const use = d.getByRole("link", { name: /使用处 L/ }).first();
      await use.waitFor();
      assert((await use.getAttribute("href")).includes("c="));
      await use.click();
      await ready();
      await page.locator(".srcrow.hit .focuscol").first().waitFor();
    });
    await navigate("#file?r=0&i=" + externalId + "&t=blocks", "pet-external-runtime.ts");
    await check("嵌套控制流索引", async () => {
      assert((await page.locator("main .entries").innerText()).includes("上层"));
    });
    await navigate("#file?r=0&i=" + swiftId + "&t=refs", "computer-use.swift");
    await check("Swift 原生引用", async () => assert((await page.locator(".entry").count()) > 0));
    await navigate("#surfaces?q=terminal", "桌面功能加载表");
    await check("终端侧栏按需载入", async () => {
      const d = page.locator(".panel").filter({ hasText: "TerminalPanel" }).first();
      assert((await d.innerText()).includes("按需 import()"));
      await d.getByRole("link", { name: /载入组件/ }).click();
      await ready();
      assert((await page.locator(".srcrow.hit").innerText()).includes('import("./TerminalPanel'));
    });
    await navigate("#surfaces?q=pet_memory", "桌面功能加载表");
    await check("Mimi 记忆页面注册与静态载入", async () => {
      assert((await page.locator(".panel").first().innerText()).includes("静态 import"));
    });
    await navigate("#entrypoints?q=code-shell-serve", "包导出与进程入口");
    await check("Server CLI 从清单到源码", async () => {
      assert((await page.locator("main").innerText()).includes("src/bin/code-shell-serve.ts"));
    });
    await navigate("#locked", "跨仓包版本");
    await check("服务锁版本、导出和历史源码", async () => {
      const t = await page.locator("main").innerText();
      assert(t.includes("0.10.1") && t.includes("packages/server/src/index.serve.ts"));
      assert((await page.locator(".source .srcrow").count()) > 5);
    });
    await navigate("#matrix?p=packages%2Fdesktop%2Fsrc%2F", "模块依赖矩阵");
    await check("目录矩阵与可回溯的边", async () => {
      const cell = page.locator(".cell-weight").first();
      await cell.click();
      await page.locator(".matrix-scroll + div .entry").first().waitFor();
      assert((await cell.getAttribute("aria-pressed")) === "true");
      await screenshot("dependencies");
    });
    await navigate("#tools?q=DelegateWork", "工具、命令与开关");
    await check("Mimi 工具注册与执行", async () => {
      const d = page.locator("main .panel").first();
      assert((await d.innerText()).includes("DelegateWork"));
      await d.getByRole("link", { name: /^执行/ }).click();
      await ready();
      assert(page.url().includes("c="));
      await page.locator(".srcrow.hit").waitFor();
    });
    await navigate("#routes?r=1&q=%2Fapi%2Fv1%2Faccount%2Fprofile", "服务端路由分支");
    await check("云端 HTTP 分支及其内部调用", async () => {
      const d = page.locator("main details").first();
      await d.locator("summary").click();
      await d.locator(".entry").first().waitFor();
      assert((await d.innerText()).includes("分支语句"));
    });
    await navigate("#server", "Server 与独立服务架构");
    await check("Server 总览与分支图", async () => {
      assert((await page.locator("details[open] svg a").count()) > 6);
      await page.getByRole("combobox", { name: "选择服务端流程" }).selectOption("links");
      await ready();
      await page.getByRole("heading", { name: "Link 请求与资源执行", exact: true }).waitFor();
    });
    await navigate("#story?k=signup", "网站注册与账号服务的邀请码");
    await check("跨仓注册链路", async () => {
      assert((await page.locator("article.node").count()) > 8);
      await page
        .locator("article.node")
        .filter({ has: page.locator("b", { hasText: "注册事务" }) })
        .locator("a.evidence")
        .click();
      await ready();
      assert((await page.locator(".srcrow.hit").innerText()).includes("consumeInvitation"));
    });
    await navigate("#file?r=0&i=" + externalId + "&t=refs", "pet-external-runtime.ts");
    await check("仓外标准库声明定位", async () => {
      const filter = page.getByRole("searchbox");
      await filter.fill("lib.");
      const d = page.locator(".entry").filter({ hasText: "标准库" }).first();
      await d.getByRole("link", { name: /定位/ }).click();
      await ready();
      assert((await page.locator("main h1").innerText()).includes("标准库"));
      await page.locator(".srcrow.hit .focuscol").waitFor();
    });
    await navigate("#file?r=0&i=" + iconId, "icon.png");
    await check("离线资源预览", async () => {
      await page.getByRole("button", { name: "读取原文件" }).click();
      await page.waitForFunction(() => document.querySelector(".asset-preview")?.naturalWidth > 0);
      assert(
        (await page.getByRole("link", { name: "保存原文件" }).getAttribute("href")).startsWith(
          "blob:",
        ),
      );
    });
    await navigate(
      "#grep?r=0&p=packages%2Fdesktop%2Fsrc%2Fmain%2Fpet%2F&q=findRunResultByClientMessageId",
      "离线全文检索",
    );
    await check("源码全文按行列跳转", async () => {
      await page.locator("main [data-done='true']").waitFor();
      const d = page.locator("details").filter({ hasText: "pet-external-runtime.ts" });
      await d.locator("summary").click();
      const hit = d.locator(".entry").first();
      await hit.click();
      await ready();
      assert(
        (await page.locator(".srcrow.hit").innerText()).includes("findRunResultByClientMessageId"),
      );
    });
    await navigate("#find?r=0&m=defs&q=createPetModule", "检索源码图谱");
    await check("全库符号查询", async () => {
      assert(
        (await page.locator(".entries").innerText()).includes("packages/pet/src/capability.ts"),
      );
    });
    await navigate("#map?r=0&v=all", "全仓文件地图");
    await check("全树画布", async () => {
      await page.waitForFunction(() => document.querySelector("canvas")?.width > 400);
      await screenshot("map");
      await page.locator("canvas").click({ position: { x: 60, y: 15 } });
      await ready();
      assert(!page.url().endsWith("v=all") || page.url().includes("p="));
    });
    await navigate("#coverage", "覆盖范围与读图口径");
    await check("范围与计数", async () => {
      const content = await page.locator("table").innerText();
      assert(
        inventory.repos.every((r) => content.includes(r.inventory.length.toLocaleString("en-US"))),
      );
    });
    await navigate("#story?k=mimi", "桌面 Mimi 如何聊天");
    await check("独立分发图离线打开", async () => {
      const pop = page.waitForEvent("popup");
      await page.getByRole("button", { name: /独立 Mimi/ }).click();
      const child = await pop;
      await child.waitForFunction(() => document.title.includes("Mimi"), undefined, {
        timeout: 12000,
      });
      await child.close();
    });
    for (const [width, height] of [
      [1440, 900],
      [1600, 1000],
      [1920, 1080],
      [2048, 1320],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await navigate("#home", "CodeShell 源码架构图谱");
      await check("首页宽度 " + width, async () =>
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)),
      );
    }
    await screenshot("phone");
    await check("移动端主题切换", async () => {
      await page.locator("#theme").click();
      assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    });
    for (const route of [
      "#coverage",
      "#bindings",
      "#surfaces",
      "#locked",
      "#entrypoints",
      "#file?r=0&i=" + ipcId + "&t=graph",
      "#grep",
      "#routes",
      "#matrix",
      "#tools",
    ]) {
      await navigate(route);
      await check("手机布局 " + route, async () =>
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          await page.evaluate(() => document.documentElement.scrollWidth),
        ),
      );
    }
    const full = pathToFileURL(path.resolve(root, "atlas-full.html")).href;
    await page.goto(full + "#story?k=server");
    await ready();
    await check("单文件版独立跳转", async () => {
      await page.locator("article.node a.evidence").first().click();
      await ready();
      assert((await page.locator(".source").innerText()).includes("runServeCli"));
    });
    await page.goto(full + "#map?r=0");
    await ready();
    await check("单文件版导出全节点 SVG", async () => {
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: /导出包含全部文件名的 SVG/ }).click();
      assert.equal((await download).suggestedFilename(), "repo-map.svg");
    });
    assert.deepEqual(errors, []);
    console.log(checks + " checks, no page errors");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
