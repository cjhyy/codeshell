/* Real PanelArea/launcher state and production Tailwind in isolated Chrome. */
/* global document, window, requestAnimationFrame */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import {
  checkLauncherCLI,
  checkStartupConsoleMenu,
  checkLongConsoleIDs,
  checkPanelTerminalFilter,
  checkConsoleIdentity,
} from "./panelTerminalFilter.browser.mjs";
import {
  checkPreferenceMirrors,
  checkStartupReview,
  checkPanelsWithoutCLI,
} from "./panelConsoleSelection.browser.mjs";

assert.ok(process.env.CODE_SHELL_TEST_HOME, "Run through run-isolated-node-smoke.mjs");
const desktop = fileURLToPath(new URL("../../..", import.meta.url));
const renderer = path.join(desktop, "src/renderer");
const require = createRequire(path.join(desktop, "package.json"));
const tailwindRequire = createRequire(require.resolve("@tailwindcss/vite"));
const { compile } = tailwindRequire("@tailwindcss/node");
const { Scanner } = tailwindRequire("@tailwindcss/oxide");
const output = "/tmp/codeshell-panel-launcher-availability-qa/browser";
await mkdir(output, { recursive: true });
const source = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {flushSync} from 'react-dom';
  import {FolderTree,PanelsTopLeft,NotebookPen,Link} from 'lucide-react';
  import {PanelArea} from './panels/PanelArea';
  import {PanelConsoleDefault} from './panels/PanelConsoleDefault';
  import {PanelDesktopConsoleToggle} from './panels/PanelDesktopConsoleToggle';
  import {PANEL_REGISTRY} from './panels/PanelRegistry';
  import {PANEL_LAUNCHER_KIND} from './panels/panelLauncherKind';
  import {PanelTerminalFocus,returnFromLauncher} from './panels/panelTerminalNavigation';
  import {I18nProvider} from './i18n/I18nProvider';
  import {translate} from './i18n/translate';
  import {saveUILanguage} from './uiLanguage';
  const SINGLE='launcher-notes',APP='launcher-data',LINK='launcher-link',INTERNAL='launcher-private',LAST='launcher-final';
  const outputListeners=new Set();
  const exitListeners=new Set();
  window.exitConsole=sessionId=>{for(const cb of exitListeners)cb({sessionId,exitCode:0})};
  window.ptyStarts=[];window.ptyWrites=[];window.terminalRequests=[];window.terminalKills=[];
  window.codeshell={windowToken:"fixture",
    panelDesktopConsolePreference:async (cwd,appId,change)=>{
      if(window.holdPreference && !change)
        await new Promise((resolve,reject)=>window.failPreference=()=>reject(new Error("read failed")));
      if(change){
        if(change.expectedRevision!==window.desktopPref.revision)throw new Error("PANEL_STARTUP_CONFLICT");
        window.desktopWrites.push({cwd,appId,change});
        window.desktopPref={revision:change.selection?'desktop-on':'desktop-off',selection:change.selection?
          {appId:change.selection.appId,version:'1.2.3',current:true}:null};
      }
      return window.desktopPref;
    },
    panelConsolePreference:async (cwd,change)=>{
      if(change){
        window.prefWrites.push({cwd,change});
        if(change.expectedRevision!==window.pref.revision)throw new Error("PANEL_STARTUP_CONFLICT");
        window.pref=change.selection==='menu'?{revision:'menu',menu:true,selection:null}:{revision:change.selection?'on':'off',selection:change.selection?
          {appId:change.selection.appId,version:'1.2.3',current:true}:null};
      }
      return window.pref;
    },
    panelConsoleCommand:async target=>{
      window.consoleTargets.push(target);
      throw new Error('fixture: unavailable');
    },
    panelServiceStatus:async (target,change)=>{
      window.serviceTargets.push({target,change});
      if(change)window.desired=change.desired;
      return {desired:window.desired,desiredRevision:change?2:1,phase:window.desired==='always'?'running':'stopped',lastError:null};
    },
    onPtyData:cb=>{outputListeners.add(cb);return ()=>outputListeners.delete(cb)},
    onPtyExit:cb=>{exitListeners.add(cb);return ()=>exitListeners.delete(cb)},
    ptyResize:async()=>{},ptyWrite:async(id,data)=>window.ptyWrites.push([id,data]),
    ptyKill:async(sessionId)=>{window.terminalKills.push(sessionId);return {busy:null}},
    ptyStart:async request=>{const {sessionId,panelConsole}=request;window.ptyStarts.push(sessionId);
      window.terminalRequests.push(request);
      if(panelConsole?.packageDigest && window.holdConsole) await new Promise(resolve=>window.releaseConsole=resolve);
      if(panelConsole && !panelConsole.packageDigest && window.holdAttach) await new Promise(resolve=>window.releaseAttach=resolve);
      if(panelConsole?.packageDigest && window.denyConsole) return {ok:false,detail:"denied"};
      for(const cb of outputListeners)cb({sessionId,data:"selected output"});
      return {ok:true}},
    openPanelAppWindow:async input=>{window.openRequests.push(input)}};
  // Chrome has no Electron guest. This readiness stub only checks renderer orchestration; the native fixture exercises real binding.
  function RetainedPanel({context,app,manualReady}){
    const [draft,setDraft]=React.useState('');
    React.useEffect(()=>{window.mounts.push(context.tabId);if(app){window.finishSourceReady=()=>context.onPanelAppStateChange?.(context.tabId,'ready');if(!manualReady)window.finishSourceReady()}return()=>window.unmounts.push(context.tabId)},[context.tabId]);
    return <div className="flex min-h-0 flex-1 flex-col gap-3 p-4" data-retained-panel={context.tabId}>
      <label className="text-sm font-medium" htmlFor={'draft-'+context.tabId}>{window.labels.notes}</label>
      <textarea id={'draft-'+context.tabId} aria-label={context.tabId} value={draft} onChange={event=>setDraft(event.target.value)} className="min-h-24 w-full resize-y rounded-lg border border-border bg-background p-3 text-sm"/>
    </div>;
  }
  function Fixture({pane,onlyNote=false,empty=false,projectPath=null}){
    const [tabs,setTabs]=React.useState(empty?[]:[{id:'notes-retained',kind:SINGLE},...(onlyNote?[]:[{id:'data-retained',kind:APP}])]);
    const [activeId,setActiveId]=React.useState('notes-retained');
    const [target,setTarget]=React.useState(null);
    const pickTerminal=(choice)=>{
      const next=returnFromLauncher({tabs,activeId,open:true,requestNonce:0,requestKind:null},choice);
      setTabs(next.tabs);setActiveId(next.activeId);setTarget(next.terminalFocus);
    };
    window.fixtureState={tabs,activeId};
    return <main id="launcher-fixture" className="fixed inset-0 flex min-h-0 min-w-0 justify-center bg-muted/30 text-foreground">
      <PanelTerminalFocus.Provider value={target?{target,consume:()=>setTarget(null)}:null}>
      <PanelArea projectPath={projectPath} bucket="launcher-browser" tabs={tabs} setTabs={setTabs} activeId={activeId} setActiveId={setActiveId} onReturnToTerminal={pickTerminal}
        requestNonce={0} requestKind={null} width={pane} onClose={()=>{}} onResizeStart={()=>{}}/>
      </PanelTerminalFocus.Provider>
    </main>;
  }
  const root=createRoot(document.getElementById('root'));let generation=0;let dispose=[];
  window.renderPreferences=()=>{
    const choice={appId:'fixture-data',title:'Data workspace',version:'1.2.3',packageDigest:'a'.repeat(64)};
    flushSync(()=>root.render(<I18nProvider key={++generation}>
      {['dock','extensions','other'].map(id=>{
        const projectPath=id==='other'?'/second':'/first';
        return <div key={id} id={id}>
          <PanelConsoleDefault projectPath={projectPath} choices={[choice,{...choice,appId:"other-copy",packageDigest:"b".repeat(64)}]}/>
          <PanelDesktopConsoleToggle projectPath={projectPath} {...choice}/>
        </div>;
      })}
    </I18nProvider>));
  };
  window.renderFixture=props=>{
    window.consoleTargets=[];window.serviceTargets=[];window.desired='off';
    window.prefWrites=[];window.pref={revision:'off',selection:null};
    window.desktopWrites=[];window.desktopPref={revision:'desktop-off',selection:null};
    flushSync(()=>root.render(null));for(const remove of dispose)remove();dispose=[];
    window.mounts=[];window.unmounts=[];window.openRequests=[];window.finishSourceReady=undefined;saveUILanguage(props.lang);document.documentElement.classList.toggle('dark',props.mode==='dark');
    window.labels={notes:props.lang==='zh'?'项目笔记':'Project notes',clear:translate(props.lang,'panels.launcher.clearSearch')};
    const register=(key,title,owner,singleton=true,internalOnly=false,icon=PanelsTopLeft)=>dispose.push(PANEL_REGISTRY.register({key,title:{kind:'literal',value:title},owner,icon,
      startup:owner.kind==='panel-app'?{version:"1.2.3",revision:key+'-rev',packageDigest:'a'.repeat(64),hasConsole:!props.withoutCLI && (key===APP || props.consoleIds?.includes(owner.appId)===true),services:key===APP?["feed"]:[],...(props.review && key===LAST?{hasConsole:true}:{})}:undefined,
      order:900+dispose.length,singleton,internalOnly,enabled:()=>true,render:context=><RetainedPanel context={context} app={owner.kind==='panel-app'} manualReady={props.manualReady}/>}));
    register(SINGLE,window.labels.notes,{kind:'builtin'},true,false,NotebookPen);
    for (const appId of props.consoleIds ?? []) register('app:'+appId,'Twin demo',{kind:'panel-app',appId});
    if(!props.noApps){
    register(APP,props.lang==='zh'?'数据工作台':'Data workspace',{kind:'panel-app',appId:'fixture-data'});
    register(LINK,props.lang==='zh'?'Link 调研工作台':'Link research',{kind:'panel-app',appId:'fixture-link'},false,false,Link);
    for(let index=0;index<7;index++)register('launcher-collection-'+index,(props.lang==='zh'?'项目面板 ':'Project panel ')+(index+1),{kind:'panel-app',appId:'fixture-'+index});
    register('launcher-long',(props.lang==='zh'?'跨工作区资料整理与长名称面板':'Cross-workspace research and long panel title')+' client '+('LongIdentifierWithoutSpaces'.repeat(7)),{kind:'panel-app',appId:'fixture-long'});
    register(LAST,props.lang==='zh'?'归档面板':'Archive panel',{kind:'panel-app',appId:'fixture-final'});
    }
    register(INTERNAL,'Internal hidden entry',{kind:'builtin'},true,true,FolderTree);
    window.kinds={single:SINGLE,app:APP,link:LINK,internal:INTERNAL,last:LAST,launcher:PANEL_LAUNCHER_KIND};
    flushSync(()=>root.render(<I18nProvider key={++generation}><Fixture {...props}/></I18nProvider>));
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
const terminalCss = await readFile(require.resolve("@xterm/xterm/css/xterm.css"), "utf8");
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
  args: ["--disable-background-networking", "--disable-component-update", "--no-pings"],
});
const context = await browser.newContext({ reducedMotion: "reduce", serviceWorkers: "block" });
const failures = [],
  errors = [],
  blocked = [],
  reports = [];
let emptyCatalogCases = 0;
let sourceReadinessCases = 0;
await context.route("**/*", (route) => {
  if (
    ["http://panel-launcher.test/", "https://panel-launcher.test/"].includes(route.request().url())
  )
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><meta charset="utf-8"><style>${css}
${terminalCss}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`,
    });
  blocked.push(route.request().url());
  return route.abort();
});
const page = await context.newPage();
page.setDefaultTimeout(5000);
page.on("pageerror", (error) => errors.push(error.message));
await page.goto("http://panel-launcher.test/");
const launcher = page.locator("[data-panel-launcher]");
const plus = page.locator('[data-panel-action="new-tab"]');
async function settle() {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}
async function reachable(locator, label) {
  await locator.scrollIntoViewIfNeeded();
  assert.ok(
    await locator.evaluate((node) => {
      const box = node.getBoundingClientRect(),
        hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return (
        box.width > 0 &&
        box.height > 0 &&
        box.left >= 0 &&
        box.right <= window.innerWidth + 1 &&
        box.top >= 0 &&
        box.bottom <= window.innerHeight + 1 &&
        (hit === node || node.contains(hit))
      );
    }),
    label + ": keyboard/pointer control remains reachable",
  );
}
async function geometry(label) {
  const result = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth,
    pane: document.querySelector('[data-theme-surface="panel"]').clientWidth,
    paneScroll: document.querySelector('[data-theme-surface="panel"]').scrollWidth,
    launcher: document.querySelector("[data-panel-launcher]").clientWidth,
    launcherScroll: document.querySelector("[data-panel-launcher]").scrollWidth,
  }));
  assert.ok(
    result.document <= result.viewport + 1 &&
      result.paneScroll <= result.pane + 1 &&
      result.launcherScroll <= result.launcher + 1,
    label + ": no horizontal overflow " + JSON.stringify(result),
  );
  for (const card of await launcher.locator("[data-panel-launcher-kind]").all())
    assert.ok(
      await card.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      label + ": long card labels stay within their card",
    );
  reports.push({ label, geometry: result });
}
async function preserved(label) {
  assert.equal(
    await page.locator('textarea[aria-label="notes-retained"]').inputValue(),
    "Preserved panel input",
    label + ": original input value retained",
  );
  assert.ok(
    await page.evaluate(
      () =>
        document.querySelector('textarea[aria-label="notes-retained"]') === window.originalInput,
    ),
    label + ": original input DOM stays mounted",
  );
  assert.deepEqual(
    await page.evaluate(() => window.unmounts),
    [],
    label + ": no panel was unmounted",
  );
}
// A confirmation key can reach a button as focus leaves the editor.
// Browser defaults run even if all JavaScript shortcuts ignored the event.
async function checkImeActivation(control, { opensOnKeyDown = false } = {}) {
  const method = await page.context().newCDPSession(page);
  try {
    await control.evaluate((node) => {
      window.activationClicks = 0;
      node.addEventListener("click", () => window.activationClicks++, { once: true });
    });
    for (const [code, down, up] of [
      ["Enter", 229, 13],
      ["NumpadEnter", 229, 13],
      ["Space", 229, 32],
      // Radix opens a popup immediately on an ordinary Space down, before
      // the release can report a change of input method.
      ...(opensOnKeyDown ? [] : [["Space", 32, 229]]),
    ]) {
      await control.focus();
      await method.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        code,
        key: code === "Space" ? " " : "Process",
        text: code === "Space" ? " " : "\r",
        windowsVirtualKeyCode: down,
      });
      await method.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        code,
        key: code === "Space" ? " " : "Enter",
        windowsVirtualKeyCode: up,
      });
      assert.equal(
        await page.evaluate(() => window.activationClicks),
        0,
        "IME confirmation activated a panel control: " + [code, down, up].join("/"),
      );
    }
  } finally {
    await method.detach();
  }
}
async function checkSelectionCancellation(input) {
  const method = await page.context().newCDPSession(page);
  try {
    const compose = (text) =>
      method.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    const selection = () =>
      input.evaluate((node) => [
        node.value,
        node.selectionStart,
        node.selectionEnd,
        node.selectionDirection,
      ]);
    await input.fill("保留原始文字内容");
    await input.evaluate((node) => node.setSelectionRange(2, 6, "backward"));
    await compose("wen");
    assert.equal(await input.inputValue(), "保留wen内容");
    await compose("");
    await settle();
    assert.deepEqual(await selection(), ["保留原始文字内容", 2, 6, "backward"]);
    await compose("wen");
    await method.send("Input.insertText", { text: "文" });
    assert.equal(await input.inputValue(), "保留文内容");
  } finally {
    await method.detach();
  }
}

async function checkTerminalTabs() {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: "https://panel-launcher.test",
  });
  await page.goto("https://panel-launcher.test/");
  await page.evaluate(() =>
    window.renderFixture({
      pane: 600,
      onlyNote: true,
      lang: "en",
      mode: "light",
      projectPath: "/project A\u202e/demo",
    }),
  );
  await plus.click();
  const shortcut = launcher.locator("[data-panel-launcher-consoles]");
  const shown = '"/project A\\u202e/demo"';
  const settings = launcher.locator("[data-panel-startup-settings]");
  await settings.click();
  assert.equal(await launcher.getByText(shown, { exact: true }).count(), 1);
  await settings.click();
  await checkLauncherCLI(page, launcher);
  const panel = page.locator('[data-panel-active="true"][data-panel-id="terminal"]');
  const openChoices = page.getByRole("menu");
  await openChoices.getByText(shown, { exact: true }).waitFor({ timeout: 6000 });
  await openChoices.getByText("fixture-data · 1.2.3").waitFor();
  await page.keyboard.press("Escape");
  await openChoices.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => window.terminalRequests.some((r) => r.panelConsole)),
    false,
  );
  const firstRow = panel.locator(".xterm-rows > div").first();
  await firstRow.getByText("selected output", { exact: false }).first().waitFor();
  const bounds = await firstRow.evaluate((row) => {
    const range = document.createRange();
    range.selectNodeContents(row);
    const rect = range.getBoundingClientRect();
    return { x: rect.x + 1, end: rect.right - 1, y: rect.y + rect.height / 2 };
  });
  await page.mouse.move(bounds.x, bounds.y);
  await page.mouse.down();
  await page.mouse.move(bounds.end, bounds.y, { steps: 15 });
  await page.mouse.up();
  const selection = panel.locator(".xterm-selection div").first();
  const selectedColor = () =>
    selection.evaluate((node) => window.getComputedStyle(node).backgroundColor);
  const light = await selectedColor();
  assert.notEqual(light, "rgb(255, 255, 255)", "selection is visible on the white terminal");
  if (process.platform === "darwin") {
    await page.keyboard.press("Meta+c");
    await page.waitForFunction(
      async () => (await window.navigator.clipboard.readText()) === "selected output",
    );
  }
  await panel.getByRole("button", { name: "Copy selection" }).click();
  assert.equal(await page.evaluate(() => window.navigator.clipboard.readText()), "selected output");
  await panel.getByText("Copied", { exact: true }).waitFor();
  const input = panel.locator(".xterm-helper-textarea");
  await input.focus();
  await page.evaluate(() => window.navigator.clipboard.writeText("before shortcut"));
  await page.keyboard.press("Control+Shift+c");
  await page.waitForFunction(
    async () => (await window.navigator.clipboard.readText()) === "selected output",
  );
  assert.equal(
    await page.evaluate(() => window.ptyWrites.length),
    0,
    "copy never sends data to the shell",
  );
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await settle();
  assert.notEqual(
    await selectedColor(),
    light,
    "selection follows theme without replacing the terminal",
  );
  // Shells are sub-tabs inside the one terminal dock tab (also named "Terminal").
  const tab = panel.getByRole("tab", { name: "Terminal", exact: true });
  await tab.dblclick();
  const rename = page.getByRole("textbox", { name: "Rename terminal" });
  await checkSelectionCancellation(rename);
  await rename.fill("构建");
  for (const key of ["Enter", "Escape"]) {
    for (const mode of [{ isComposing: true }, { keyCode: 229 }]) {
      await rename.dispatchEvent("keydown", { key, ...mode });
      await settle();
      assert.ok(await rename.isVisible(), "IME selection must keep the rename editor open");
      assert.equal(await rename.inputValue(), "构建");
    }
  }
  await rename.dispatchEvent("compositionstart");
  await rename.dispatchEvent("keydown", { key: "Enter" });
  await settle();
  assert.ok(await rename.isVisible(), "Unflagged key during composition must not commit");
  await rename.dispatchEvent("compositionend");
  await rename.fill("build");
  await rename.press("Enter");
  await panel.getByRole("tab", { name: "build", exact: true }).press("F2");
  await rename.fill("cancelled");
  await rename.press("Escape");
  await panel.getByRole("tab", { name: "build", exact: true }).waitFor();
  await page.getByRole("button", { name: "New terminal", exact: true }).click();
  // The new shell is appended after the (now hidden) first one.
  await panel
    .locator(".xterm-rows")
    .last()
    .getByText("selected output", { exact: false })
    .first()
    .waitFor();
  // Each shell has its own xterm; only the shown one takes focus.
  assert.ok(
    await page.evaluate(
      () =>
        document.activeElement?.classList.contains("xterm-helper-textarea") === true &&
        document.activeElement.closest("[hidden]") === null,
    ),
    "new shell is ready for typing",
  );
  for (const mode of [{ isComposing: true }, { keyCode: 229 }]) {
    await page.locator(".xterm-helper-textarea:focus").dispatchEvent("keydown", {
      key: "Tab",
      ctrlKey: true,
      ...mode,
    });
    await settle();
    assert.equal(
      await panel.getByRole("tab", { name: "build", exact: true }).getAttribute("aria-selected"),
      "false",
      "IME interaction must not move focus to another terminal",
    );
  }
  await page.keyboard.press("Control+Tab");
  await page.waitForFunction(
    () =>
      document.querySelector("[data-panel-active=true] [role=tab][aria-selected=true]")
        ?.textContent === "build" &&
      document.activeElement?.classList.contains("xterm-helper-textarea") === true &&
      document.activeElement.closest("[hidden]") === null,
  );
  await page.keyboard.press("Control+Shift+Tab");
  await page.waitForFunction(
    () =>
      document.querySelector("[data-panel-active=true] [role=tab][aria-selected=true]")
        ?.textContent === "Terminal 2",
  );
  await page.keyboard.press("ControlOrMeta+v");
  await page.waitForFunction(() => window.ptyWrites.some(([, data]) => data === "selected output"));
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+k");
  const state = await page.evaluate(() => ({ starts: window.ptyStarts, writes: window.ptyWrites }));
  assert.equal(new Set(state.starts).size, 2);
  assert.deepEqual(state.writes, [
    [state.starts[1], "selected output"],
    [state.starts[1], "\x03"],
    [state.starts[1], "\x0b"],
  ]);
  const menu = panel.getByRole("button", { name: "Panel CLI" });
  await checkImeActivation(menu, { opensOnKeyDown: true });
  assert.equal(await page.getByRole("menuitem").count(), 0);
  await menu.press("Enter");
  const option = page.getByRole("menuitem", { name: /Data workspace.*fixture-data · 1\.2\.3/ });
  await option.focus();
  await option.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await option.dispatchEvent("keydown", { key: " ", isComposing: true });
  await settle();
  assert.equal(await option.isVisible(), true);
  await option.press("Escape");
  await option.waitFor({ state: "hidden" });
  const launch = async () => {
    await menu.click();
    const items = page.getByRole("menuitem");
    assert.equal(await items.count(), 1);
    await option.click();
  };
  await page.evaluate(() => {
    window.denyConsole = true;
  });
  await launch();
  await panel.getByRole("alert").waitFor();
  assert.equal(await panel.locator(".xterm").count(), 2);
  await page.evaluate(() => {
    window.denyConsole = false;
  });
  await launch();
  const active = panel.getByRole("tab", { name: "Data workspace", exact: true });
  await active.waitFor();
  assert.equal(await active.getAttribute("aria-selected"), "true");
  await page.waitForFunction(() => window.terminalRequests.length >= 5);
  await settle();
  assert.deepEqual(
    await page.evaluate(() => ({
      count: window.terminalRequests.length,
      focus: document.activeElement?.tagName,
      inTerminal: !!document.activeElement?.closest(".xterm"),
    })),
    { count: 5, focus: "TEXTAREA", inTerminal: true },
  );
  const [request, reattach] = await page.evaluate(() => window.terminalRequests.slice(-2));
  assert.equal(
    request.cwd,
    "/project A\u202e/demo",
    "Display escaping must never change the launch directory",
  );
  assert.deepEqual(request.panelConsole, { appId: "fixture-data", packageDigest: "a".repeat(64) });
  assert.equal(reattach.sessionId, request.sessionId);
  assert.deepEqual(reattach.panelConsole, { appId: "fixture-data" });
  assert.equal(reattach.historyKey, undefined);
  assert.deepEqual(await page.evaluate(() => window.ptyWrites), state.writes);
  assert.ok(
    !JSON.stringify(await page.evaluate(() => window.fixtureState)).includes("packageDigest"),
  );
  const switchBack = async (connection) => {
    await panel.getByRole("tab", { name: "build", exact: true }).click();
    await menu.click();
    const item = page.getByRole("menuitem", { name: /Data workspace.*Tab 3/ });
    assert.ok((await item.innerText()).includes(connection), "Show connection before switching");
    assert.match(
      await item.innerText(),
      /fixture-data/,
      "A retained tab still identifies its package",
    );
    assert.doesNotMatch(
      await item.innerText(),
      /1\.2\.3/,
      "A tab cannot attest an installed version",
    );
    await item.click();
    await page.getByRole("menu").waitFor({ state: "hidden" });
    await page.waitForFunction(
      () =>
        document.querySelector('[role="tab"][aria-selected="true"][id^="terminal-sub-"]')
          ?.textContent === "Data workspace",
    );
    await settle();
    assert.equal(await active.getAttribute("aria-selected"), "true");
    assert.equal(await page.evaluate(() => window.terminalRequests.length), 5);
  };
  await switchBack("Running");
  // Even in the minimum-width dock the whole active tab, including the
  // separate close button, should come into view without manual scrolling.
  await panel.evaluate((node) => {
    node.style.maxWidth = "320px";
  });
  await settle();
  const wholeTabVisible = () =>
    active.evaluate((button) => {
      const item = button.parentElement.getBoundingClientRect();
      const strip = button.closest('[role="tablist"]').getBoundingClientRect();
      return item.left >= strip.left - 1 && item.right <= strip.right + 1;
    });
  assert.equal(await wholeTabVisible(), true, "active terminal stays reachable after resizing");
  await checkConsoleIdentity(panel);
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains("xterm-helper-textarea"),
  );
  const reopen = panel.getByRole("button", { name: "Reopen · 1.2.3" });
  assert.equal(await reopen.count(), 0);
  await page.evaluate((id) => window.exitConsole(id), request.sessionId);
  await reopen.waitFor();
  await switchBack("Disconnected");
  await reopen.waitFor();
  assert.equal(await wholeTabVisible(), true, "switching reveals the terminal close button");
  await checkConsoleIdentity(panel);
  await panel.evaluate((node) => {
    node.style.maxWidth = "";
  });
  assert.equal(await page.evaluate(() => window.terminalRequests.length), 5);
  await checkImeActivation(reopen);
  assert.equal(await page.evaluate(() => window.terminalRequests.length), 5);
  await page.evaluate(() => {
    window.denyConsole = true;
  });
  await reopen.click();
  await panel.getByRole("alert").waitFor();
  assert.equal(await panel.locator(".xterm").count(), 3);
  await page.evaluate(() => {
    window.denyConsole = false;
  });
  await reopen.click();
  await reopen.waitFor({ state: "hidden" });
  await settle();
  assert.equal(await panel.locator(".xterm").count(), 3);
  assert.equal(await active.getAttribute("aria-selected"), "true");
  assert.deepEqual(await page.evaluate(() => window.terminalRequests.slice(5)), [request, request]);
  await page.keyboard.type("x");
  await page.waitForFunction(() => window.ptyWrites.at(-1)?.[1] === "x");
  assert.deepEqual(await page.evaluate(() => window.ptyWrites.at(-1)), [request.sessionId, "x"]);
  // xterm should let the palette see both bindings without editing the draft.
  const offset = await page.evaluate(() => {
    window.paletteKeys = [];
    window.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        window.paletteKeys.push(event.ctrlKey ? "ctrl" : "meta");
        event.preventDefault();
      }
    });
    return window.ptyWrites.length;
  });
  await page.keyboard.press("Control+k");
  await page.keyboard.press("Meta+k");
  assert.deepEqual(await page.evaluate(() => window.paletteKeys), ["ctrl", "meta"]);
  assert.equal(await page.evaluate(() => window.ptyWrites.length), offset);
  // Rebuilding the menu after a fast second launch must not steal focus.
  await launch();
  await page.waitForFunction(() => window.terminalRequests.length === 9);
  await page.getByRole("menu").waitFor({ state: "hidden" });
  await settle();
  await page.keyboard.type("z");
  await page.waitForFunction(() => window.ptyWrites.at(-1)?.[1] === "z");
  const secondConsole = await page.evaluate(() => window.terminalRequests.at(-1).sessionId);
  assert.notEqual(secondConsole, request.sessionId);
  for (const number of [3, 4]) {
    const label = `Close CLI tab ${number} · fixture-data · Data workspace`;
    const closeCLI = panel.getByRole("button", { name: label, exact: true });
    assert.equal(await closeCLI.count(), 1, "same-name terminals require distinct close targets");
    assert.equal(await closeCLI.getAttribute("title"), label);
  }
  assert.equal(
    await panel.getByRole("button", { name: "Close tab: Data workspace", exact: true }).count(),
    0,
  );
  assert.deepEqual(await page.evaluate(() => window.ptyWrites.at(-1)), [secondConsole, "z"]);
  // Two named consoles share a package. Return by exact number, then by
  // pointer, without opening another shell or sending any input to either.
  const originalCount = await page.evaluate(() => window.ptyWrites.length);
  await checkPanelTerminalFilter(page, menu);
  await plus.click();
  const retained = launcher.locator("[data-launcher-terminal]");
  assert.equal(await retained.count(), 2);
  assert.equal(await retained.filter({ hasText: "Running" }).count(), 2);
  const filter = launcher.getByRole("searchbox");
  await checkLauncherCLI(page, launcher, true);
  await filter.fill("CLI fixture-data #3");
  assert.equal(await retained.count(), 1);
  await filter.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await settle();
  assert.ok(await filter.isVisible());
  await filter.press("Enter");
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains("xterm-helper-textarea"),
  );
  assert.equal(await page.evaluate(() => window.ptyWrites.length), originalCount);
  await page.keyboard.type("r");
  await page.waitForFunction(() => window.ptyWrites.at(-1)?.[1] === "r");
  assert.deepEqual(await page.evaluate(() => window.ptyWrites.at(-1)), [request.sessionId, "r"]);
  await plus.click();
  await retained.filter({ hasText: "#4" }).click();
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains("xterm-helper-textarea"),
  );
  assert.equal(await page.evaluate(() => window.terminalRequests.length), 9);
  await page.keyboard.type("w");
  await page.waitForFunction(() => window.ptyWrites.at(-1)?.[1] === "w");
  assert.deepEqual(await page.evaluate(() => window.ptyWrites.at(-1)), [secondConsole, "w"]);
  // The shortcut also reuses an existing dock. It cannot replace a running tab.
  await plus.click();
  await shortcut.click();
  await openChoices.getByRole("menuitem", { name: /Running.*Tab 3$/ }).click({ timeout: 6000 });
  await page.waitForFunction(() =>
    document.activeElement?.classList.contains("xterm-helper-textarea"),
  );
  await page.keyboard.type("q");
  await page.waitForFunction(() => window.ptyWrites.at(-1)?.[1] === "q");
  assert.deepEqual(await page.evaluate(() => window.ptyWrites.at(-1)), [request.sessionId, "q"]);
  assert.equal(await page.evaluate(() => window.terminalRequests.length), 9);
  // Let the PTY exit while a newly opened terminal is still attaching.
  // The late successful attach must not turn it back into a running entry.
  await page.evaluate(() => {
    window.holdAttach = true;
  });
  await menu.click();
  await option.click();
  await page.waitForFunction(() => !!window.releaseAttach);
  await panel.getByRole("tab", { name: "build", exact: true }).click();
  await menu.click();
  await page.getByRole("menuitem", { name: /Connecting.*Tab 5$/ }).click();
  // The menu applies a switch once it has released focus.
  await panel
    .getByRole("tab")
    .nth(4)
    .and(panel.getByRole("tab", { selected: true }))
    .waitFor({ timeout: 3000 });
  // The newest console is outside the first two slots. It must still be
  // reachable, and a late attach must not revive its connection badge.
  await plus.click();
  const fifth = retained.filter({ hasText: "#5" });
  await settle();
  assert.equal(await fifth.count(), 1);
  assert.match(await fifth.innerText(), /Connecting/);
  await page.evaluate(() => window.exitConsole(window.terminalRequests.at(-1).sessionId));
  await fifth.getByText("Disconnected", { exact: true }).waitFor({ timeout: 3000 });
  await launcher.getByRole("button", { name: "View all 3" }).click();
  await settle();
  await filter.press("ArrowUp");
  assert.ok(await fifth.evaluate((node) => node === document.activeElement));
  await page.keyboard.press("Home");
  assert.ok(await retained.first().evaluate((node) => node === document.activeElement));
  await page.keyboard.press("End");
  await page.keyboard.press("Escape");
  assert.ok(await filter.evaluate((node) => node === document.activeElement));
  assert.equal(await filter.inputValue(), "CLI ");
  assert.equal(await page.evaluate(() => window.terminalRequests.length), 11);
  assert.deepEqual(
    await retained.evaluateAll((nodes) => nodes.map((node) => node.innerText.match(/#\d+/)[0])),
    ["#3", "#4", "#5"],
  );
  await fifth.click();
  await reopen.waitFor({ timeout: 3000 });
  assert.equal(await page.evaluate(() => window.terminalRequests.length), 11);
  await panel.getByRole("tab", { name: "build", exact: true }).click();
  await menu.click();
  await page.getByRole("menuitem", { name: /Disconnected.*Tab 5$/ }).waitFor();
  await page.evaluate(() => {
    window.releaseAttach();
    window.holdAttach = false;
  });
  await page.getByRole("menuitem", { name: /Disconnected.*Tab 5$/ }).waitFor();
  await settle();
  assert.equal(await page.getByRole("menuitem", { name: /Running.*Tab [34]$/ }).count(), 2);
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "hidden" });
  await page.evaluate(() => {
    window.holdConsole = true;
  });
  await menu.click();
  await option.click();
  await page.waitForFunction(() => !!window.releaseConsole);
  await page.evaluate(() => {
    window.renderFixture({
      pane: 500,
      onlyNote: true,
      lang: "zh",
      mode: "dark",
      projectPath: "/project B",
    });
    window.releaseConsole();
  });
  await page.waitForFunction(() =>
    window.terminalKills.includes(window.terminalRequests.at(-1).sessionId),
  );
  await page.goto("http://panel-launcher.test/");
}
async function checkStartupColumns(overview, label) {
  const heading = overview.locator('[data-startup-column="cli"]');
  assert.match(await heading.innerText(), /运行 CLI|Run CLI/);
  const last = overview.getByRole("switch").last();
  await last.focus();
  await last.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await settle();
  for (let index = 0; index < 12; index++) {
    const position = await heading.evaluate((column) => {
      const bounds = column.closest("[data-panel-launcher]").getBoundingClientRect();
      const header = column.parentElement.getBoundingClientRect();
      const active = document.activeElement.getBoundingClientRect();
      return {
        visible: header.top >= bounds.top - 1 && header.bottom <= bounds.bottom + 1,
        clear: active.bottom > header.bottom && active.top >= header.bottom - 1,
        header: header.bottom,
        active: active.top,
        height: active.height,
        name: document.activeElement.getAttribute("aria-label")?.slice(0, 40),
      };
    });
    assert.ok(position.visible, label + ": both column labels stay visible while scrolling");
    assert.ok(
      position.clear,
      label + ": focused control is clear of header " + JSON.stringify(position),
    );
    await page.keyboard.press("Shift+Tab");
  }
}

try {
  await checkStartupConsoleMenu(page, plus, launcher, settle);
  await checkTerminalTabs();
  await checkPreferenceMirrors(page, settle);
  await checkStartupReview(page, plus, launcher, settle);
  await checkLongConsoleIDs(page, plus, launcher, settle);
  await checkPanelsWithoutCLI(page, plus, launcher, settle);
  await page.setViewportSize({ width: 360, height: 360 });
  await page.evaluate((props) => window.renderFixture(props), {
    lang: "zh",
    mode: "light",
    pane: 320,
    onlyNote: true,
  });
  await plus.click();
  await settle();
  assert.ok(
    await launcher.getByRole("searchbox").evaluate((node) => node === document.activeElement),
    "Explicit plus focuses search",
  );
  const keyboardLauncherId = await page.evaluate(() => window.fixtureState.activeId);
  // A synthetic keydown alone cannot exercise Chromium's built-in clearing
  // of type=search. Use its composition API and a real Escape keystroke.
  const keyboardSearch = launcher.getByRole("searchbox");
  await checkSelectionCancellation(keyboardSearch);
  await keyboardSearch.fill("数据   FIXTURE");
  assert.equal(await launcher.getByRole("button", { name: /数据工作台.*fixture-data/ }).count(), 1);
  await keyboardSearch.fill("数据 fixture-link");
  assert.equal(await launcher.locator("[data-panel-launcher-kind]").count(), 0);
  await keyboardSearch.fill("");
  const inputMethod = await page.context().newCDPSession(page);
  const compose = (text) =>
    inputMethod.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await keyboardSearch.fill("数据");
  const match = launcher.getByRole("button", { name: /数据工作台.*fixture-data/ });
  assert.equal(await match.count(), 1);
  await compose("gong");
  assert.equal(await keyboardSearch.inputValue(), "数据gong");
  assert.equal(await match.count(), 1, "Do not unmount matches while typing candidates");
  await page.keyboard.press("Escape");
  await compose("");
  assert.equal(await keyboardSearch.inputValue(), "数据");
  await compose("工作台");
  await page.keyboard.press("Enter");
  assert.equal(await keyboardSearch.inputValue(), "数据工作台");
  assert.equal(await page.evaluate(() => window.fixtureState.activeId), keyboardLauncherId);
  await compose("");
  await inputMethod.detach();
  await page.keyboard.press("Escape");
  assert.equal(await keyboardSearch.inputValue(), "");
  const keyboardLauncherTab = page.locator(`[role="tab"][id$="-tab-${keyboardLauncherId}"]`);
  const notesTab = page.locator('[role="tab"][id$="-tab-notes-retained"]');
  await notesTab.click();
  await notesTab.press("ArrowRight");
  await settle();
  assert.ok(
    await keyboardLauncherTab.evaluate((node) => node === document.activeElement),
    "ArrowRight to launcher retains tab-strip focus",
  );
  await keyboardLauncherTab.press("ArrowLeft");
  await settle();
  assert.ok(
    await notesTab.evaluate((node) => node === document.activeElement),
    "ArrowLeft returns to the real tab",
  );
  await notesTab.press("Delete");
  await settle();
  assert.ok(
    await keyboardLauncherTab.evaluate((node) => node === document.activeElement),
    "Deleting the neighboring real tab focuses the surviving launcher tab",
  );
  assert.equal(await page.getByRole("tab").count(), 1);
  await page.evaluate((props) => window.renderFixture(props), {
    lang: "zh",
    mode: "light",
    pane: 320,
    onlyNote: true,
    manualReady: true,
  });
  await page
    .getByRole("textbox", { name: "notes-retained", exact: true })
    .fill("Preserved panel input");
  await page.evaluate(
    () => (window.originalInput = document.querySelector('textarea[aria-label="notes-retained"]')),
  );
  await plus.click();
  const windowAction = launcher.locator('[data-panel-launcher-window-kind="launcher-data"]');
  await reachable(windowAction, "direct window action");
  await windowAction.focus();
  await windowAction.press("Enter");
  await settle();
  const sourceTab = await page.evaluate(() =>
    window.fixtureState.tabs.find((tab) => tab.kind === window.kinds.app),
  );
  assert.ok(sourceTab?.id, "window card creates a retained source tab");
  assert.deepEqual(
    await page.evaluate(() => window.openRequests),
    [],
    "window request waits for source binding readiness",
  );
  assert.equal(await page.locator('[data-panel-action="popout"]').isDisabled(), true);
  await page.waitForFunction(() => typeof window.finishSourceReady === "function");
  await page.evaluate(() => window.finishSourceReady());
  await settle();
  assert.deepEqual(
    await page.evaluate(() => window.openRequests),
    [{ appDescriptorId: "launcher-data", tabId: sourceTab.id, bucket: "launcher-browser" }],
    "ready source issues one exact window request",
  );
  await preserved("source-ready window action");
  await plus.click();
  await launcher.locator('[data-panel-launcher-window-kind="launcher-data"]').click();
  await settle();
  const repeated = await page.evaluate(() => ({
    requests: window.openRequests,
    tabs: window.fixtureState.tabs,
  }));
  assert.equal(repeated.requests.length, 2, "repeated window card uses the existing source");
  assert.deepEqual(repeated.requests[1], repeated.requests[0]);
  assert.equal(repeated.tabs.filter((tab) => tab.kind === "launcher-data").length, 1);
  await preserved("repeated window action");
  sourceReadinessCases++;
  for (const lang of ["zh", "en"])
    for (const mode of ["light", "dark"]) {
      const label = `no-apps-${lang}-${mode}`;
      await page.setViewportSize({ width: 360, height: 360 });
      await page.evaluate((props) => window.renderFixture(props), {
        lang,
        mode,
        pane: 320,
        onlyNote: true,
        noApps: true,
      });
      await plus.click();
      await settle();
      assert.equal(await launcher.locator('[data-panel-launcher-group="tools"]').count(), 1);
      assert.equal(
        await launcher.locator('[data-panel-launcher-group="panels"]').count(),
        0,
        "zero installed apps have no misleading empty Panel group",
      );
      assert.equal(await launcher.locator("[data-panel-launcher-window-kind]").count(), 0);
      assert.equal(await launcher.locator("[data-panel-launcher-consoles]").count(), 0);
      await geometry(label);
      await page
        .locator('[data-theme-surface="panel"]')
        .screenshot({ path: path.join(output, label + ".png"), animations: "disabled" });
      emptyCatalogCases++;
    }
  for (const lang of ["zh", "en"])
    for (const mode of ["light", "dark"])
      for (const layout of [
        { width: 1100, height: 800, pane: 620, name: "wide" },
        { width: 360, height: 360, pane: 320, name: "narrow" },
      ]) {
        const label = `${lang}-${mode}-${layout.name}`;
        try {
          await page.setViewportSize({ width: layout.width, height: layout.height });
          await page.evaluate((props) => window.renderFixture(props), {
            lang,
            mode,
            pane: layout.pane,
            projectPath: "/fixture/local",
          });
          const kinds = await page.evaluate(() => window.kinds),
            labels = await page.evaluate(() => window.labels);
          await page
            .getByRole("textbox", { name: "notes-retained", exact: true })
            .fill("Preserved panel input");
          await page.evaluate(() => {
            window.originalInput = document.querySelector('textarea[aria-label="notes-retained"]');
          });
          await plus.click();
          await settle();
          assert.equal(
            await page.getByRole("menu").count(),
            0,
            label + ": plus opens a page, without a dropdown menu",
          );
          assert.equal(await page.getByRole("tab").count(), 3);
          const first = await page.evaluate(() => window.fixtureState);
          assert.equal(first.tabs.find((tab) => tab.id === first.activeId).kind, kinds.launcher);
          const controls = launcher.locator(
            "[data-panel-startup-settings],[data-panel-launcher-consoles],[data-panel-launcher-refresh]",
          );
          assert.equal(await controls.count(), 3);
          assert.equal(
            await controls.evaluateAll(
              (items) => new Set(items.map((item) => item.offsetTop)).size,
            ),
            1,
            label + ": startup, CLI and refresh fit on one row",
          );
          const search = launcher.getByRole("searchbox");
          const appRows = launcher.locator(
            '[data-panel-launcher-group="panels"] [data-panel-launcher-kind]',
          );
          const initialRows = await appRows.evaluateAll(
            (rows) =>
              rows.filter((row) => {
                const bounds = row.getBoundingClientRect();
                return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
              }).length,
          );
          assert.ok(
            initialRows >= (layout.name === "wide" ? 6 : 1),
            label + ": project panels are available without scrolling, saw " + initialRows,
          );
          assert.ok(
            await search.evaluate((node) => node === document.activeElement),
            label + ": new launcher focuses search",
          );
          assert.equal(
            await page.locator(`[data-panel-id="${kinds.single}"]`).getAttribute("inert"),
            "",
          );
          await preserved(label);
          // Browse only the primary targets, even when switches, priority,
          // and "open in window" controls are interleaved with them.
          const focused = (target) => target.evaluate((node) => node === document.activeElement);
          const results = launcher.locator("[data-panel-launcher-kind]");
          await search.dispatchEvent("keydown", { key: "ArrowDown", keyCode: 229 });
          await search.press("Shift+ArrowDown");
          assert.ok(await focused(search));
          await search.press("ArrowDown");
          assert.ok(await focused(results.first()), label + " first panel");
          await page.keyboard.press("ArrowDown");
          assert.ok(await focused(results.nth(1)), label + " skip switches");
          await page.keyboard.press("End");
          assert.ok(await focused(results.last()), label + " final tool");
          await page.keyboard.press("Escape");
          assert.ok(await focused(search));
          const switcher = launcher.getByRole("switch").first();
          await reachable(switcher, label + "/startup");
          assert.equal(await switcher.isChecked(), false);
          await switcher.click();
          assert.equal(await switcher.isChecked(), true);
          const priority = launcher.locator(
            '[data-panel-launcher-group="panels"] button[aria-pressed]',
          );
          assert.equal(await priority.count(), 1, "only an opted-in row can take priority");
          await reachable(priority, label + "/priority");
          await priority.press("Space");
          assert.equal(await priority.getAttribute("aria-pressed"), "true");
          assert.deepEqual(await page.evaluate(() => window.serviceTargets), []);
          const settings = launcher.locator("[data-panel-startup-settings]");
          await settings.click();
          const overview = launcher.locator("[data-panel-startup-overview]");
          assert.equal(await overview.count(), 1);
          const declaration = overview.locator("[data-startup-services]");
          assert.equal(await declaration.count(), 1);
          assert.match(await declaration.innerText(), /feed/);
          assert.deepEqual(await page.evaluate(() => window.serviceTargets), []);
          const articles = launcher.getByRole("article");
          for (const text of [
            "CLI",
            "FEED",
            lang === "zh" ? "后台服务" : "service",
            "cli feed 1.2.3",
          ]) {
            await search.fill(text);
            assert.equal(await articles.count(), 1, text + " must match the declared capabilities");
            assert.equal(await articles.getByText(/fixture-data · 1.2.3/).count(), 1);
          }
          for (const text of ["fixture-link CLI", "feed fixture-link", "CLI 0.0.0"]) {
            await search.fill(text);
            assert.equal(await articles.count(), 0);
          }
          assert.equal(
            await page.evaluate(() => window.serviceTargets.some((r) => r.change)),
            false,
          );
          assert.deepEqual(await page.evaluate(() => window.desktopWrites), []);
          await search.fill(lang === "zh" ? "数据 FIXTURE" : "FIXTURE Workspace Data");
          assert.equal(await launcher.getByRole("article").count(), 1);
          assert.equal(await launcher.getByText(/fixture-data · 1.2.3/).count(), 1);
          const viewHint =
            lang === "zh" ? /可信本地对话.*右侧.*仅本机/ : /right.*trusted local chat.*device only/;
          assert.match(
            (await articles.getByRole("switch").first().getAttribute("aria-description")) ?? "",
            viewHint,
          );
          await search.press("ArrowDown");
          assert.ok(await focused(launcher.getByRole("article").getByRole("heading")));
          await page.keyboard.press("Enter");
          await page.keyboard.press("Escape");
          assert.ok(await focused(search));
          assert.equal(await launcher.getByRole("article").count(), 1);
          await search.press("Escape");
          const dataCard = overview.getByRole("article").first();
          const details = dataCard.getByRole("button", { name: /详细设置|Startup details/ });
          await search.press("ArrowDown");
          assert.ok(await focused(details));
          await page.keyboard.press("End");
          const lastRow = overview
            .getByRole("article")
            .last()
            .locator("button[aria-expanded]")
            .first();
          assert.ok(await focused(lastRow));
          await page.keyboard.press("Home");
          assert.ok(await focused(details));
          await page.keyboard.press("ArrowUp");
          assert.ok(await focused(search));
          assert.equal(await details.getAttribute("aria-expanded"), "false");
          assert.equal(await dataCard.getByRole("switch").count(), 2);
          assert.equal(await overview.getByRole("article").nth(1).getByRole("switch").count(), 1);
          const totals = async (views, consoles) => {
            await settle();
            assert.deepEqual(
              await overview.locator("[data-startup-total]").allTextContents(),
              [String(views), String(consoles)],
              "startup counts reflect the visible controls, not terminal startup or manual tabs",
            );
          };
          await totals(1, 0);
          const otherView = overview.getByRole("article").nth(1).getByRole("switch");
          assert.match((await otherView.getAttribute("aria-description")) ?? "", viewHint);
          await otherView.click();
          await totals(2, 0);
          await otherView.click();
          await totals(1, 0);
          if (label === "zh-light-wide") {
            await page.evaluate(() => {
              window.holdPreference = true;
              window.dispatchEvent(new window.Event("focus"));
            });
            await totals(1, "…");
            await page.evaluate(() => {
              window.holdPreference = false;
              window.failPreference();
            });
            await totals(1, "?");
            await dataCard.getByRole("button", { name: /刷新设置|Refresh setting/ }).click();
            await totals(1, 0);
            for (const [selection, count] of [
              [{ appId: "fixture-data", version: "1.2.3", current: true }, 1],
              [{ appId: "fixture-data", version: "1.2.3", current: false }, 0],
              [null, 0],
            ]) {
              await page.evaluate((value) => {
                window.desktopPref = { revision: "desktop-off", selection: value };
                window.dispatchEvent(new window.Event("focus"));
              }, selection);
              await totals(1, count);
            }
          }
          assert.equal(await dataCard.getByText(/fixture-data · 1.2.3/).count(), 1);
          await geometry(label + "/overview");
          await checkStartupColumns(overview, label);
          await details.press("Enter");
          assert.equal(await details.getAttribute("aria-expanded"), "true");
          await totals(1, 0);
          await dataCard.getByRole("button", { name: /复制常驻|Copy interactive CLI/ }).waitFor();
          await details.press("Space");
          assert.equal(await details.getAttribute("aria-expanded"), "false");
          assert.equal(await dataCard.getByRole("switch").first().isChecked(), true);
          assert.deepEqual(await page.evaluate(() => window.desktopWrites), []);
          assert.deepEqual(
            await page.evaluate(() => window.serviceTargets.filter((row) => row.change)),
            [],
          );
          const firstChoice = launcher.getByRole("button", {
            name: /启动时优先显示|first on startup/,
          });
          assert.equal(await firstChoice.count(), 1, "only enabled panels offer priority");
          assert.equal(await firstChoice.getAttribute("aria-pressed"), "true");
          await firstChoice.click();
          assert.equal(await firstChoice.getAttribute("aria-pressed"), "false");
          await firstChoice.click();
          const terminal = launcher.getByRole("combobox");
          const save = launcher.getByRole("button", { name: /^(保存|Save)$/ });
          await terminal.click();
          await page.getByRole("option", { name: /fixture-data/ }).click();
          await search.fill("unknown-panel-id");
          await settle();
          assert.equal(await launcher.getByRole("article").count(), 0);
          assert.equal(await terminal.count(), 1, "zero matches must keep terminal settings");
          await search.press("Escape");
          await settle();
          assert.equal(await save.isEnabled(), true, "search must preserve a pending choice");
          assert.deepEqual(await page.evaluate(() => window.prefWrites), []);
          await save.click();
          await launcher.getByText(/已保存，下次|Saved for the next/).waitFor();
          assert.deepEqual(await page.evaluate(() => window.prefWrites), [
            {
              cwd: "/fixture/local",
              change: {
                expectedRevision: "off",
                selection: { appId: "fixture-data", packageDigest: "a".repeat(64) },
              },
            },
          ]);
          await terminal.click();
          await page.getByRole("option", { name: /普通聊天|Chat \(default\)/ }).click();
          await page.evaluate(() => {
            window.pref = { revision: "other", selection: null };
            window.dispatchEvent(new window.Event("focus"));
          });
          await launcher.getByRole("alert").waitFor();
          assert.equal(await save.isDisabled(), true);
          assert.equal(await page.evaluate(() => window.prefWrites.length), 1);
          // CLI selects the original package again. Revisions describe content,
          // so this can be the same revision a now-discarded draft started on.
          await page.evaluate(() => {
            window.pref = {
              revision: "on",
              selection: { appId: "fixture-data", version: "1.2.3", current: true },
            };
            window.dispatchEvent(new window.Event("focus"));
          });
          await settle();
          assert.equal(await save.isDisabled(), true, "external changes must not revive a draft");
          assert.equal(await page.evaluate(() => window.prefWrites.length), 1);
          await launcher
            .getByRole("button", { name: /刷新终端启动页|Refresh terminal startup/ })
            .click();
          await page.evaluate(() => {
            window.pref = { revision: "damaged", selection: null, needsReset: true };
            window.dispatchEvent(new window.Event("focus"));
          });
          const reset = launcher.getByRole("button", { name: /恢复普通聊天|Restore normal chat/ });
          await reset.waitFor();
          assert.equal(await terminal.count(), 0);
          assert.equal(await page.evaluate(() => window.prefWrites.length), 1);
          await reset.click();
          await terminal.waitFor();
          assert.deepEqual(await page.evaluate(() => window.prefWrites.at(-1)), {
            cwd: "/fixture/local",
            change: { expectedRevision: "damaged", selection: null },
          });
          await terminal.click();
          await page.getByRole("option", { name: /每次启动时选择|Ask at every launch/ }).click();
          assert.equal(await page.evaluate(() => window.prefWrites.length), 2);
          await save.click();
          await launcher.getByText(/已保存，下次|Saved for the next/).waitFor();
          assert.deepEqual(await page.evaluate(() => window.prefWrites.at(-1)), {
            cwd: "/fixture/local",
            change: { expectedRevision: "off", selection: "menu" },
          });
          assert.equal(await save.isDisabled(), true);
          await search.fill("fixture-data");
          await search.dispatchEvent("compositionstart");
          await search.dispatchEvent("keydown", { key: "Escape" });
          await settle();
          assert.equal(await search.inputValue(), "fixture-data");
          await search.dispatchEvent("compositionend");
          await search.press("Enter");
          await settle();
          const card = launcher.getByRole("article");
          assert.equal(await card.count(), 1);
          assert.equal(await card.getByRole("switch").first().isChecked(), true);
          const autoCLI = card.getByRole("switch", {
            name: /桌面启动时运行|Run .* CLI at desktop startup/,
          });
          await reachable(autoCLI, label + "/desktop-cli");
          assert.equal(await autoCLI.isChecked(), false);
          const startsBefore = await page.evaluate(() => window.ptyStarts.length);
          if (label === "zh-light-wide") {
            await checkImeActivation(autoCLI);
            assert.deepEqual(await page.evaluate(() => window.desktopWrites), []);
            await autoCLI.press("Space");
          } else await autoCLI.click();
          await card.getByText(/下次启动桌面端|next desktop launch/).waitFor();
          assert.equal(await autoCLI.isChecked(), true);
          assert.deepEqual(await page.evaluate(() => window.desktopWrites), [
            {
              cwd: "/fixture/local",
              appId: "fixture-data",
              change: {
                expectedRevision: "desktop-off",
                selection: { appId: "fixture-data", packageDigest: "a".repeat(64) },
              },
            },
          ]);
          assert.equal(await page.evaluate(() => window.pref.menu), true);
          await page.evaluate(() => {
            window.desktopPref = { revision: "external", selection: null };
          });
          await autoCLI.click();
          await card.getByRole("alert").waitFor();
          assert.equal(await autoCLI.isDisabled(), true);
          await card.getByRole("button", { name: /刷新设置|Refresh setting/ }).click();
          await settle();
          assert.equal(await autoCLI.isChecked(), false);
          assert.equal(await page.evaluate(() => window.ptyStarts.length), startsBefore);
          const always = card.getByRole("button", {
            name: /^(随 CodeShell 启动|Start with CodeShell)$/,
          });
          await reachable(always, label + "/service");
          await always.click();
          await card.getByText(/^(运行中|Running)$/).waitFor();
          const target = {
            projectPath: "/fixture/local",
            appId: "fixture-data",
            revision: kinds.app + "-rev",
          };
          assert.deepEqual(
            await page.evaluate(() => window.serviceTargets.filter((row) => row.change)),
            [
              {
                target: { ...target, name: "feed" },
                change: { desired: "always", expectedRevision: 1 },
              },
            ],
          );
          await geometry(label + "/startup");
          await page.locator('[data-theme-surface="panel"]').screenshot({
            path: path.join(output, `startup-${label}.png`),
            animations: "disabled",
          });
          await card
            .getByRole("button", { name: /复制常驻 CLI 命令|Copy interactive CLI command/ })
            .click();
          await card.getByRole("alert").waitFor();
          assert.deepEqual(await page.evaluate(() => window.consoleTargets), [target]);
          await search.press("Escape");
          assert.equal(await search.inputValue(), "");
          await geometry(label + "/all-startup");
          await search.press("Escape");
          assert.equal(await launcher.getByRole("article").count(), 0);
          assert.equal(await switcher.isChecked(), true);
          assert.equal(await priority.getAttribute("aria-pressed"), "true");
          await switcher.click();
          assert.equal(await switcher.isChecked(), false);
          assert.equal(await priority.count(), 0);
          await switcher.click();
          assert.equal(
            await priority.getAttribute("aria-pressed"),
            "false",
            "disabling clears priority",
          );
          await switcher.click();
          await search.focus();
          assert.deepEqual(
            await page.evaluate(() => window.mounts),
            ["notes-retained", "data-retained"],
            label + ": listing entries mounts none of them",
          );
          assert.equal(
            await launcher
              .locator(
                `[data-panel-launcher-kind="${kinds.internal}"],[data-panel-launcher-kind="subagent"]`,
              )
              .count(),
            0,
          );
          assert.equal(await launcher.locator('[data-panel-launcher-group="tools"]').count(), 1);
          assert.equal(await launcher.locator('[data-panel-launcher-group="panels"]').count(), 1);
          await geometry(label);
          await page.evaluate(() => document.activeElement?.blur());
          await page.locator('[data-theme-surface="panel"]').screenshot({
            path: path.join(output, `launcher-${label}.png`),
            animations: "disabled",
          });
          const jump = launcher.locator("[data-launcher-jump-tools]");
          await jump.press("Enter");
          await settle();
          const firstTool = launcher
            .locator('[data-panel-launcher-group="tools"] [data-panel-launcher-kind]')
            .first();
          assert.ok(await firstTool.evaluate((button) => document.activeElement === button));
          await reachable(firstTool, label + "/tools link");
          assert.equal(await launcher.count(), 1, "jumping to tools must not open one");
          await page.getByRole("tab", { name: labels.notes, exact: true }).click();
          await settle();
          assert.equal(await launcher.getAttribute("inert"), "");
          assert.equal(
            await launcher.locator('input[type="search"]').isDisabled(),
            true,
            label + ": inactive launcher cannot receive input",
          );
          await plus.click();
          await settle();
          assert.deepEqual(
            await page.evaluate(() => window.fixtureState),
            first,
            label + ": reopening plus reuses its single launcher tab",
          );
          await reachable(
            launcher.locator(`[data-panel-launcher-kind="${kinds.last}"]`),
            label + "/last card",
          );
          await search.fill("  LINK  ");
          await settle();
          assert.equal(
            await launcher.locator("[data-panel-launcher-kind]").count(),
            1,
            label + ": trim/case-insensitive search filters entries",
          );
          await geometry(label + "/search");
          await page
            .locator('[data-theme-surface="panel"]')
            .screenshot({ path: path.join(output, `search-${label}.png`), animations: "disabled" });
          const link = launcher.locator(`[data-panel-launcher-kind="${kinds.link}"]`);
          await reachable(link, label + "/search result");
          await link.focus();
          await link.press("Enter");
          await settle();
          const selected = await page.evaluate(() => window.fixtureState);
          assert.equal(selected.tabs.length, 3);
          assert.equal(selected.tabs[2].kind, kinds.link);
          assert.notEqual(
            selected.tabs[2].id,
            first.activeId,
            label + ": selected entry replaces launcher with a new panel id",
          );
          assert.equal(selected.activeId, selected.tabs[2].id);
          assert.equal(await launcher.count(), 0);
          assert.ok(
            await page
              .locator('[role="tab"][aria-selected="true"]')
              .evaluate((node) => node === document.activeElement),
            label + ": keyboard selection focuses the new tab",
          );
          await preserved(label + "/pick");
          await plus.click();
          await settle();
          await launcher.getByRole("searchbox").fill(kinds.single);
          await settle();
          await launcher.locator(`[data-panel-launcher-kind="${kinds.single}"]`).click();
          await settle();
          assert.deepEqual(
            await page.evaluate(() => window.fixtureState),
            { tabs: selected.tabs, activeId: "notes-retained" },
            label + ": existing singleton focuses without duplication",
          );
          await preserved(label + "/singleton");
          assert.equal(
            await page.locator(`[data-panel-id="${kinds.link}"]`).getAttribute("inert"),
            "",
          );
          await plus.click();
          await settle();
          await launcher.getByRole("searchbox").fill("DefinitelyNoMatchingPanel");
          await settle();
          assert.equal(await launcher.locator("[data-panel-launcher-kind]").count(), 0);
          const clear = launcher.getByRole("button", { name: labels.clear, exact: true });
          await reachable(clear.last(), label + "/no result clear");
          await clear.last().click();
          await settle();
          assert.equal(await launcher.getByRole("searchbox").inputValue(), "");
          assert.ok(await focused(search), "the empty state returns focus to search");
          await search.fill("LINK");
          await clear.first().press("Enter");
          assert.ok(await focused(search), "the inline button returns focus to search");
          const currentId = await page.evaluate(() => window.fixtureState.activeId);
          const currentTab = page.locator(`[role="tab"][id$="-tab-${currentId}"]`);
          await currentTab.focus();
          await currentTab.press("Delete");
          await settle();
          assert.equal(
            await launcher.count(),
            0,
            label + ": normal tab keyboard close removes launcher",
          );
          await preserved(label + "/close");
          assert.deepEqual(
            await page.evaluate(() => window.openRequests),
            [],
            label + ": ordinary card keeps dock behavior without opening a window",
          );
        } catch (error) {
          failures.push({ label, error: error.stack });
          await page.screenshot({ path: path.join(output, `failure-${label}.png`) });
          if (process.argv.includes("--fail-fast")) throw error;
        }
      }
} catch (error) {
  if (!failures.length) failures.push({ error: error.stack });
} finally {
  await browser.close();
}
const result = {
  result: failures.length || errors.length || blocked.length ? "fail" : "pass",
  workflows: 8,
  keyboardCases: 1,
  emptyCatalogCases,
  sourceReadinessCases,
  geometryCases: reports.length,
  reports,
  failures,
  browserErrors: errors,
  blockedRequests: blocked,
  output,
};
await writeFile(path.join(output, "report.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
if (result.result !== "pass") process.exitCode = 1;
