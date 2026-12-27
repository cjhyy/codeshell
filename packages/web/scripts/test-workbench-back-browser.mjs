/** Real Workbench/PanelHost navigation in an isolated browser. Owned HTTP fixtures only. */
/* global document, window, history, location, Event, innerWidth, requestAnimationFrame */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const web = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(path.join(web, "../desktop/package.json"));
const { build } = require("esbuild");
const { chromium } = require("playwright");
const development = process.argv.includes("--development");
const sourceArg = process.argv.indexOf("--source-repo");
const resolveDir =
  sourceArg < 0
    ? path.join(web, "app")
    : path.join(process.argv[sourceArg + 1], "packages/web/app");
const output = await mkdtemp(path.join(tmpdir(), "codeshell-workbench-back-"));
const source = `import React from 'react';import{createRoot}from'react-dom/client';import{Workbench}from'./Workbench';
const noop=()=>{};window.sends=[];window.selections=[];
function Fixture(){const[draft,setDraft]=React.useState('Owned retained draft'),[workspace,setWorkspace]=React.useState('owned');window.changeWorkspace=()=>setWorkspace('other-owned');
const controller={panelSessionId:'owned-session',host:'desktop',workspaceApi:true,connection:'open',activeId:'owned-session',chat:{items:Array.from({length:70},(_,i)=>({kind:'assistant',id:'row-'+i,text:'Owned conversation '+i+' '.repeat(1)+'retained reading position '.repeat(12),done:true})),run:'idle'},sessions:[],workspaceCwd:'/owned',workspaceName:'Owned workspace',workspaceKey:workspace,title:'Owned conversation',configuration:null,configurationVersion:0,sessionsVersion:0,draft,files:[],uploading:false,uploadBusy:false,hasUnsent:Boolean(draft),uncertain:false,running:false,localDrafts:[],approvals:[],approvalCount:()=>0,approvalContent:null,error:'',clearError:noop,setDraft,removeFile:noop,selectSession:id=>window.selections.push(id),newSession:noop,send:()=>{window.sends.push(draft);return false},stop:noop,addFiles:noop,refreshSessions:noop,refreshConfiguration:noop,onAuthLost:()=>{throw Error('Unexpected auth loss')}};return <Workbench controller={controller}/>};createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);`;
const bundle = await build({
  stdin: { contents: source, resolveDir, loader: "tsx" },
  bundle: true,
  write: false,
  outdir: output,
  platform: "browser",
  format: "iife",
  define: { "process.env.NODE_ENV": JSON.stringify(development ? "development" : "production") },
});
const js = bundle.outputFiles.find((f) => f.path.endsWith(".js")).text;
const css = bundle.outputFiles
  .filter((f) => f.path.endsWith(".css"))
  .map((f) => f.text)
  .join("\n");
const origin = "http://localhost:41735";
const external = "https://owned-external.invalid/";
const panel = {
  id: "owned-panel",
  version: "1.0.0",
  title: { default: "Owned Panel" },
  entry: "app/index.html",
  icon: "panel",
  singleton: true,
  permissions: ["resources", "external.open"],
  revision: "a".repeat(64),
  bound: true,
  enabled: true,
  globalDisabled: false,
  updatable: false,
  source: { kind: "local", label: "Owned fixture" },
  compatibility: { supported: true, reasons: [] },
};
const assetId = "asset-" + "b".repeat(64);
const config = {
  workspace: { path: "/owned", settingsScope: "local", skillDirectories: [] },
  defaults: {},
  connections: [],
  catalog: [],
  skills: [],
  mcpServers: [],
  restartRequired: false,
};
const errors = [],
  blocked = [],
  unexpected = [],
  reports = [],
  revoked = [];
let sequence = 0;
let expectedPanelSessionId = "owned-session";
let resourceHold;
const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CODESHELL_TEST_CHROMIUM ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : undefined),
});
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  serviceWorkers: "block",
});
await context.addInitScript(() => {
  Object.defineProperty(window, "navigation", { configurable: true, value: undefined });
});
await context.route("**/*", async (route) => {
  const request = route.request(),
    url = new URL(request.url()),
    pathname = url.pathname;
  const reply = (body, type = "application/json", status = 200, headers = {}) =>
    route.fulfill({
      status,
      headers: { ...headers, "content-type": type },
      body: type === "application/json" ? JSON.stringify(body) : body,
    });
  if (url.origin !== origin) {
    blocked.push(request.url());
    return route.abort();
  }
  if (pathname === "/outside") return reply("<h1>Outside owned application</h1>", "text/html");
  if (pathname === "/mobile/")
    return reply(
      '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script></html>',
      "text/html",
      200,
      // What every host sends with the web app (WEB_APP_FRAME_POLICY).
      { "content-security-policy": "frame-src 'self' blob: data:" },
    );
  if (pathname === "/fixture.js") return reply(js, "text/javascript");
  if (pathname === "/fixture.css") return reply(css, "text/css");
  if (pathname === "/api/v1/environment")
    return reply({ error: "Unavailable owned environment" }, "application/json", 503);
  if (pathname === "/api/v1/configuration") return reply(config);
  if (pathname === "/api/v1/panels")
    return reply({ workspace: "/owned", hasProject: true, panels: [panel] });
  if (pathname === "/api/v1/files") {
    const folder = url.searchParams.get("path") ?? "";
    return reply({
      path: folder,
      files: folder
        ? [
            {
              name: "owned.txt",
              path: folder + "/owned.txt",
              kind: "file",
              size: 20,
              modifiedAt: 0,
            },
            {
              name: "report.html",
              path: folder + "/report.html",
              kind: "file",
              size: 20,
              modifiedAt: 0,
            },
          ]
        : [{ name: "reports", path: "reports", kind: "directory", size: 0, modifiedAt: 0 }],
      truncated: false,
    });
  }
  if (pathname === "/api/v1/files/content") {
    const file = url.searchParams.get("path");
    return reply({
      path: file,
      name: file.split("/").at(-1),
      kind: "text",
      size: 20,
      content: "Owned preview content",
    });
  }
  if (pathname === "/api/v1/files/html-preview")
    return reply({ url: `${pathname}/${"C".repeat(43)}/report.html`, expiresAt: Date.now() + 6e5 });
  if (pathname.startsWith("/api/v1/files/html-preview/"))
    return reply(`<a id="source" href="${external}">Owned source</a>`, "text/html");
  if (pathname === "/api/v1/panels/runtime/prepare") {
    assert.equal(request.postDataJSON().sessionId, expectedPanelSessionId);
    const instanceId = "owned-instance-" + String(++sequence).padStart(12, "0");
    return reply({
      instanceId,
      src: "/api/v1/panel-assets/" + instanceId + "/index.html",
      expiresAt: Date.now() + 600000,
      context: { host: "desktop", sessionId: expectedPanelSessionId },
      limitations: [],
    });
  }
  if (pathname.startsWith("/api/v1/panel-assets/")) {
    const id = pathname.split("/")[4];
    return reply(
      `<button id="preview">Open owned resource</button><button id="confirm">Request confirmation</button><a id="anchor-a" href="#a">Owned child A</a><a id="anchor-b" href="#b">Owned child B</a><script>
   const id=${JSON.stringify(id)};let n=0;const call=(method,params)=>parent.postMessage({type:'codeshell-panel:call',instanceId:id,requestId:'owned-'+(++n),method,params},'*');
   addEventListener('message',event=>{if(event.data?.type==='codeshell-panel:response'&&event.data.result?.opened)document.body.dataset.opened=String(Number(document.body.dataset.opened||0)+1)});
   document.querySelector('#preview').onclick=()=>call('resources.open',{assetId:${JSON.stringify(assetId)}});
   document.querySelector('#confirm').onclick=()=>call('external.open',{url:${JSON.stringify(external)}});
   parent.postMessage({type:'codeshell-panel:ready',instanceId:id},'*');
   </script>`,
      "text/html",
    );
  }
  if (pathname.endsWith("/events")) return reply({ cursor: 0, events: [] });
  if (pathname.endsWith("/call")) {
    const call = request.postDataJSON(),
      id = pathname.split("/")[5];
    if (call.method === "resources.open") {
      if (resourceHold) await resourceHold.promise;
      return reply({
        effect: "resources.open",
        asset: { id: assetId, name: "Owned resource.txt", mimeType: "text/plain", bytes: 20 },
        url: "/api/v1/panels/runtime/" + id + "/resources/" + assetId,
      });
    }
    if (call.method === "external.open") return reply({ effect: "external.open", url: external });
  }
  if (pathname.startsWith("/api/v1/panels/runtime/") && request.method() === "DELETE") {
    revoked.push(pathname);
    return reply({ closed: true });
  }
  unexpected.push(request.method() + " " + pathname);
  return reply({ error: "Unexpected owned request" }, "application/json", 404);
});
const page = await context.newPage();
page.setDefaultTimeout(7000);
page.on("pageerror", (e) => errors.push(String(e)));
page.on("dialog", (dialog) => dialog.accept());
const frames = () =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
const clickPreview = async () => {
  const preview = page.frameLocator("iframe").locator("#preview");
  // The button may exist before the parent has seen both load and the guest's ready message.
  await preview.waitFor({ state: "visible" });
  await page.locator(".panel-host-loading").waitFor({ state: "hidden" });
  await frames();
  await Promise.all([
    page.waitForRequest(
      (request) =>
        request.url().includes("/call") && request.postDataJSON()?.method === "resources.open",
    ),
    preview.click(),
  ]);
};
const nav = async (label) => {
  if (await page.getByRole("button", { name: "展开侧栏", exact: true }).count())
    await page.getByRole("button", { name: "展开侧栏", exact: true }).tap();
  await page.locator(".workbench-nav").getByRole("button", { name: label, exact: true }).tap();
};
const back = () => page.locator(".workbench-back");
const checkBack = async (label) => {
  await page
    .getByRole("button", { name: label, exact: true })
    .filter({ has: page.locator("span") })
    .first()
    .waitFor();
  const bounds = await back().evaluate((node) => {
    const b = node.getBoundingClientRect(),
      hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    return {
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      hit: node === hit || node.contains(hit),
      right: b.right,
    };
  });
  assert.ok(
    bounds.width >= 44 && bounds.height >= 44 && bounds.x >= 0 && bounds.right <= 390 && bounds.hit,
    JSON.stringify(bounds),
  );
};
try {
  await page.goto(origin + "/outside");
  await page.goto(origin + "/mobile/");
  await page.locator(".composer textarea").waitFor();
  await page.locator(".messages").evaluate((node) => {
    node.scrollTop = 300;
    node.dispatchEvent(new Event("scroll"));
  });
  await frames();
  const scroll = await page.locator(".messages").evaluate((n) => n.scrollTop);
  await nav("设置");
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  assert.equal(await back().count(), 0, "sidebar destinations have no header Back");
  await page
    .locator(".hub-settings")
    .getByRole("button", { name: /模型与连接/ })
    .tap();
  await page.getByRole("heading", { name: "模型与连接", exact: true }).waitFor();
  await checkBack("返回设置");
  await page.evaluate(() => history.back());
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  await nav("对话");
  await page.locator(".chat:not([hidden])").waitFor();
  assert.equal(await page.locator(".composer textarea").inputValue(), "Owned retained draft");
  assert.equal(await page.locator(".messages").evaluate((n) => n.scrollTop), scroll);
  // The composer's model button leaves the conversation, so it returns there.
  await page.getByRole("button", { name: "模型设置", exact: true }).tap();
  await page.getByRole("heading", { name: "模型与连接", exact: true }).waitFor();
  await checkBack("返回对话");
  await back().tap();
  await page.locator(".chat:not([hidden])").waitFor();
  assert.equal(await page.locator(".composer textarea").inputValue(), "Owned retained draft");
  await nav("文件");
  await page.getByRole("button", { name: /reports.*文件夹/ }).tap();
  await page.getByRole("button", { name: /owned.txt/ }).tap();
  await page.locator(".file-preview pre").waitFor();
  await checkBack("返回文件列表");
  assert.ok(
    !(await page.evaluate(() => JSON.stringify(history.state) + location.href)).includes(
      "owned.txt",
    ),
  );
  await page.evaluate(() => history.back());
  await page.locator(".file-preview").waitFor({ state: "hidden" });
  await checkBack("返回上级文件夹");
  await page.evaluate(() => history.forward());
  await page.locator(".file-preview pre").waitFor();
  await back().tap();
  await page.locator(".file-preview").waitFor({ state: "hidden" });
  await back().tap();
  await page.getByRole("button", { name: /reports.*文件夹/ }).waitFor();
  assert.equal(await back().count(), 0, "the Files root is a sidebar destination");
  await nav("对话");
  await page.locator(".chat:not([hidden])").waitFor();
  reports.push("settings and file layers; real Back/Forward; draft and reading position retained");
  await nav("面板");
  await page.locator(".panels-card").getByRole("button", { name: "打开面板", exact: true }).tap();
  await clickPreview();
  await page.locator(".panel-host-preview").waitFor();
  const persisted = await page.evaluate(() => JSON.stringify(history.state) + location.href);
  assert.ok(
    !persisted.includes("owned-instance") &&
      !persisted.includes("asset-") &&
      !persisted.includes("/resources/"),
    "History contains no Panel grant or resource URL",
  );
  await checkBack("返回面板");
  // Trusted overlays hide the mobile guest; simulate its asynchronous request.
  await page
    .frameLocator("iframe")
    .locator("#confirm")
    .evaluate((button) => button.click());
  await page.locator(".panel-host-confirm").waitFor();
  await page.evaluate(() => history.back());
  await page.locator(".panel-host-preview").waitFor({ state: "hidden" });
  assert.equal(await page.locator(".panel-host-confirm").count(), 1);
  assert.equal(await page.locator(".navigation-prompt").count(), 0);
  await page.evaluate(() => history.back());
  await page.locator(".navigation-prompt").waitFor();
  await page.getByRole("button", { name: "留在此页", exact: true }).tap();
  await frames();
  assert.equal(await page.locator(".panel-host-confirm").count(), 1);
  const before = revoked.length;
  await back().tap();
  await page.locator(".navigation-prompt").waitFor();
  await page.getByRole("button", { name: "放弃修改并离开", exact: true }).tap();
  await page.locator(".panels-grid").waitFor();
  await frames();
  assert.ok(revoked.length > before);
  // A rejected dirty navigation intentionally abandons its Forward branch.
  // Ordinary clean Back/Forward preserves the same authorized guest instance.
  await page.locator(".panels-card").getByRole("button", { name: "打开面板", exact: true }).tap();
  await page.frameLocator("iframe").locator("#preview").waitFor();
  const retainedSrc = await page.locator("iframe").getAttribute("src");
  const retainedRevocations = revoked.length;
  const retainedPreparations = sequence;
  await page.evaluate(() => history.back());
  await page.locator(".panels-grid").waitFor();
  assert.equal(await page.locator("iframe").isVisible(), false);
  await page.evaluate(() => history.forward());
  await page.frameLocator("iframe").locator("#preview").waitFor();
  assert.equal(await page.locator("iframe").getAttribute("src"), retainedSrc);
  assert.equal(revoked.length, retainedRevocations);
  assert.equal(sequence, retainedPreparations);
  assert.equal(await page.locator(".panel-host-preview").count(), 0);
  await back().tap();
  await page.locator(".panels-grid").waitFor();
  reports.push(
    "Panel preview preserves pending confirmation; explicit discard revokes; clean Back/Forward keeps the same grant",
  );
  await page.getByRole("textbox", { name: "GitHub 仓库地址" }).fill("https://owned.invalid/source");
  await frames();
  await page.evaluate(() => history.back());
  await page.locator(".navigation-prompt").waitFor();
  await page.getByRole("button", { name: "留在此页", exact: true }).tap();
  await frames();
  assert.equal(
    await page.getByRole("textbox", { name: "GitHub 仓库地址" }).inputValue(),
    "https://owned.invalid/source",
  );
  await page.evaluate(() => history.back());
  await page.locator(".navigation-prompt").waitFor();
  await page.evaluate(() => window.changeWorkspace());
  await page.locator(".navigation-prompt").waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("textbox", { name: "GitHub 仓库地址" }).inputValue(), "");
  await page.evaluate(() => history.back());
  await frames();
  assert.equal(await page.locator(".panels-grid").count(), 1);
  assert.equal(await page.locator(".navigation-prompt").count(), 0);
  reports.push(
    "dirty Back restores known entry; Stay preserves form; workspace retires pending intent and old scope",
  );
  // A sandbox iframe contributes joint history without a parent popstate.
  await page.goto(origin + "/outside");
  expectedPanelSessionId = undefined;
  await page.goto(origin + "/mobile/?view=panels");
  await page.locator(".panels-card").getByRole("button", { name: "打开面板", exact: true }).tap();
  await page.evaluate(() => {
    window.parentPops = 0;
    window.addEventListener("popstate", () => window.parentPops++);
  });
  const childHistoryStart = await page.evaluate(() => history.length);
  await page
    .frameLocator("iframe")
    .locator("#anchor-a")
    .evaluate((link) => link.click());
  await page
    .frameLocator("iframe")
    .locator("#anchor-b")
    .evaluate((link) => link.click());
  assert.equal(
    await page
      .frameLocator("iframe")
      .locator("body")
      .evaluate(() => location.hash),
    "#b",
  );
  assert.equal(await page.evaluate(() => history.length), childHistoryStart + 2);
  assert.equal(await page.evaluate(() => window.parentPops), 0);
  await page
    .frameLocator("iframe")
    .locator("#confirm")
    .evaluate((button) => button.click());
  await page.locator(".panel-host-confirm").waitFor();
  const childCloseStart = revoked.length;
  await back().tap();
  await page.locator(".navigation-prompt").waitFor();
  await page.getByRole("button", { name: "放弃修改并离开", exact: true }).tap();
  await page.locator(".panels-grid").waitFor();
  await frames();
  assert.equal(
    revoked.length,
    childCloseStart + 1,
    "One accepted parent Back revokes the instance despite iframe history",
  );
  reports.push("iframe joint hash history cannot consume explicit parent Back");
  // Preview Back is also parent-owned, and must not close the underlying Panel.
  await page.locator(".panels-card").getByRole("button", { name: "打开面板", exact: true }).tap();
  await clickPreview();
  await page.locator(".panel-host-preview").waitFor();
  await page
    .frameLocator("iframe")
    .locator("#anchor-a")
    .evaluate((link) => link.click());
  await page
    .frameLocator("iframe")
    .locator("#anchor-b")
    .evaluate((link) => link.click());
  const previewCloseStart = revoked.length;
  await back().tap();
  await page.locator(".panel-host-preview").waitFor({ state: "hidden" });
  assert.equal(await page.locator("iframe").count(), 1);
  assert.equal(revoked.length, previewCloseStart);
  await checkBack("返回面板列表");
  reports.push("explicit preview Back ignores child history and retains the Panel instance");

  // Jump across child history and press Back again while the leave prompt is up.
  // No asynchronous approval may be inherited by the second traversal.
  await page.goto(origin + "/outside");
  expectedPanelSessionId = undefined;
  await page.goto(origin + "/mobile/?view=panels");
  await page.locator(".panels-card").getByRole("button", { name: "打开面板", exact: true }).tap();
  await page
    .frameLocator("iframe")
    .locator("#anchor-a")
    .evaluate((link) => link.click());
  await page
    .frameLocator("iframe")
    .locator("#anchor-b")
    .evaluate((link) => link.click());
  await clickPreview();
  await page.locator(".panel-host-preview").waitFor();
  await page
    .frameLocator("iframe")
    .locator("#confirm")
    .evaluate((button) => button.click());
  await page.locator(".panel-host-confirm").waitFor();
  const repeatedCloseStart = revoked.length;
  await page.evaluate(() => {
    window.rapidBackPops = 0;
    const again = () => {
      window.rapidBackPops++;
      if (window.rapidBackPops === 1) history.back();
      else window.removeEventListener("popstate", again);
    };
    window.addEventListener("popstate", again);
    history.go(-4);
  });
  await page.waitForFunction(() => window.rapidBackPops >= 2);
  await page.locator(".navigation-prompt").waitFor();
  await page.evaluate(() => history.back());
  await frames();
  assert.equal(await page.locator(".navigation-prompt").count(), 1);
  assert.equal(await page.locator(".panel-host-confirm").count(), 1);
  assert.equal(revoked.length, repeatedCloseStart);
  await page.getByRole("button", { name: "留在此页", exact: true }).tap();
  await frames();
  assert.equal(await page.locator(".panel-host-confirm").count(), 1);
  await page.evaluate(() => history.back());
  await page.locator(".navigation-prompt").waitFor();
  await page.getByRole("button", { name: "放弃修改并离开", exact: true }).tap();
  await page.locator(".panels-grid").waitFor();
  await frames();
  assert.equal(revoked.length, repeatedCloseStart + 1);
  assert.equal(await page.locator(".navigation-prompt").count(), 0);
  reports.push(
    "repeated Back during dirty restoration retains confirmation; only explicit acceptance revokes",
  );
  // A resource response arriving after navigation must not take over chat.
  await page.goto(origin + "/outside");
  expectedPanelSessionId = undefined;
  await page.goto(origin + "/mobile/?view=panels");
  await page.locator(".panels-card").getByRole("button", { name: "打开面板", exact: true }).tap();
  await page.frameLocator("iframe").locator("#preview").waitFor();
  const delayedPreviewSrc = await page.locator("iframe").getAttribute("src");
  const delayedPreviewPreparations = sequence;
  const delayedPreviewRevocations = revoked.length;
  let releaseResource;
  resourceHold = {
    promise: new Promise((resolve) => {
      releaseResource = resolve;
    }),
    release: () => releaseResource(),
  };
  await clickPreview();
  await nav("对话");
  await page.locator(".chat:not([hidden])").waitFor();
  resourceHold.release();
  resourceHold = undefined;
  await page.frameLocator("iframe").locator('body[data-opened="1"]').waitFor({ state: "attached" });
  await frames();
  assert.equal(await page.locator(".chat:not([hidden])").isVisible(), true);
  assert.equal(await page.locator(".panel-host-preview").isVisible(), false);
  assert.equal(await page.locator("iframe").getAttribute("src"), delayedPreviewSrc);
  await nav("面板");
  await page.locator(".panel-host-preview").waitFor();
  assert.equal(await page.locator("iframe").getAttribute("src"), delayedPreviewSrc);
  assert.equal(sequence, delayedPreviewPreparations);
  assert.equal(revoked.length, delayedPreviewRevocations);
  reports.push(
    "a delayed resource preview keeps chat visible and appears only after returning to the same retained guest",
  );

  // The page's policy stops both kinds of frame from opening other addresses, and
  // its report names no frame. Only the one that was stopped may say so.
  await page.goto(origin + "/outside");
  await page.goto(origin + "/mobile/?view=panels");
  await page.locator(".panels-card").getByRole("button", { name: "打开面板", exact: true }).tap();
  const loadedFrame = async (selector) => {
    const frame = await (await page.locator(selector).elementHandle()).contentFrame();
    await frame.waitForLoadState();
    return frame;
  };
  const openReport = async () => {
    await nav("文件");
    await page.getByRole("button", { name: /reports.*文件夹/ }).tap();
    await page.getByRole("button", { name: /report.html/ }).tap();
    return loadedFrame(".file-html-frame");
  };
  const stoppedPanel = page.locator(".panel-host-notice");
  const stoppedPage = page.locator(".file-preview .library-hint");
  const guest = await loadedFrame(".panel-host-frame");
  await (await openReport()).locator("#source").tap();
  await stoppedPage.waitFor();
  assert.match(await stoppedPage.innerText(), /页面想打开其他网址，已拦下/);
  await page.screenshot({ path: path.join(output, "stopped-page.png") });
  // The Panel kept its content; telling the person to reload it would lose that.
  await nav("面板");
  await guest.locator("#preview").waitFor();
  assert.equal(await stoppedPanel.count(), 0);
  const report = await openReport();
  assert.equal(await stoppedPage.count(), 0, "opening the page again brings it back");
  await guest.evaluate((address) => {
    location.href = address;
  }, external);
  await stoppedPanel.waitFor({ state: "attached" });
  assert.equal(await stoppedPage.count(), 0);
  await report.locator("#source").waitFor();
  await nav("面板");
  assert.match(await stoppedPanel.innerText(), /面板想打开其他网址，已拦下/);
  await page.screenshot({ path: path.join(output, "stopped-panel.png") });
  reports.push("a stopped address is explained by the Panel or the previewed page it belongs to");

  // Fresh direct links to a sidebar destination add no header Back and no Back loop.
  await page.goto(origin + "/outside");
  expectedPanelSessionId = undefined;
  await page.goto(origin + "/mobile/?view=panels");
  await page.locator(".panels-grid").waitFor();
  assert.equal(await back().count(), 0);
  await page.goBack();
  assert.equal(new URL(page.url()).pathname, "/outside");
  reports.push("direct sidebar link has no header Back; browser Back leaves application");
  await page.goto(origin + "/mobile/?view=settings&section=models");
  await page.getByRole("heading", { name: "模型与连接", exact: true }).waitFor();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const b = await back().boundingBox();
    assert.ok(b.height >= 44 && b.x >= 0 && b.x + b.width <= width);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await page.screenshot({ path: path.join(output, `back-${width}.png`) });
  }
  assert.deepEqual(await page.evaluate(() => window.sends), []);
  assert.deepEqual(await page.evaluate(() => window.selections), []);
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    path.join(output, "receipt.json"),
    JSON.stringify(
      { development, reports, revoked: revoked.length, errors, blocked, unexpected },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ ok: true, output, reports, revoked: revoked.length }));
} catch (error) {
  await page.screenshot({ path: path.join(output, "failure.png") }).catch(() => {});
  await writeFile(
    path.join(output, "failure.json"),
    JSON.stringify(
      {
        error: String(error),
        url: page.url(),
        errors,
        blocked,
        unexpected,
        body: await page.locator("body").innerText(),
      },
      null,
      2,
    ),
  );
  console.error("Back navigation evidence:", output);
  throw error;
} finally {
  resourceHold?.release();
  await context.close();
  await browser.close();
}
