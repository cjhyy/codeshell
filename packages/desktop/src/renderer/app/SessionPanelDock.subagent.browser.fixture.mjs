/* Chat → real bucket hook → retained dock → registry → selected child process. */
/* global document, window, requestAnimationFrame */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const desktop = fileURLToPath(new URL("../../..", import.meta.url));
const renderer = path.join(desktop, "src/renderer");
const require = createRequire(path.join(desktop, "package.json"));
const tailwindRequire = createRequire(require.resolve("@tailwindcss/vite"));
const { compile } = tailwindRequire("@tailwindcss/node");
const { Scanner } = tailwindRequire("@tailwindcss/oxide");
const output = "/tmp/codeshell-subagent-chat-navigation-qa";
await mkdir(output, { recursive: true });
const source = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {useWorkbenchFeed} from './app/useWorkbenchFeed';
  import {setupAgents} from '../../scripts/subagent-browser-fixture.mjs';
  import {usePanelBuckets} from './app/usePanelBuckets';
  import {SessionPanelDock} from './app/SessionPanelDock';
  import {bucketKey} from './transcripts';
  import {I18nProvider,useT} from './i18n/I18nProvider';
  import {saveUILanguage} from './uiLanguage';
  const noop=()=>{};
  const off=()=>()=>{};
  const ids=['first','second','third'];
  window.codeshell={
    onBrowserAnchorFromPopout:off,onBrowserAnchorRemoveFromPopout:off,onBrowserAnchorUpdateFromPopout:off,
    syncBrowserAnchors:noop,onWorkspaceChanged:off,onStreamEvent:off,
  };
  const ready=setupAgents(parent=>({agents:[
    ...ids.map(id=>({itemId:parent+'-'+id,name:'Link '+id})),
    ...[1,2].map(index=>({itemId:'ambiguous-'+index,name:'Repeated task',verified:false})),
  ]}));
  function Fixture({paneWidth}){
    const {t}=useT();
    window.fixtureLabels={openFromChat:t('msg.agent.openFromChat')};
    const [session,setSession]=React.useState('parent-a');
    const [draft,setDraft]=React.useState('Unsent draft');
    const [sessionIndices,setSessionIndices]=React.useState({project:{sessions:['parent-a','parent-b'].map(id=>({id,engineSessionId:id,title:id,createdAt:1,updatedAt:1})),activeSessionId:'parent-a'}});
    const activeBucket=bucketKey('project',session);
    const activeBucketRef=React.useRef(activeBucket);activeBucketRef.current=activeBucket;
    const sessionIndicesRef=React.useRef(sessionIndices);sessionIndicesRef.current=sessionIndices;
    const [quickChatSessions,setQuickChatSessions]=React.useState({});
    const quickChatSessionsRef=React.useRef(quickChatSessions);quickChatSessionsRef.current=quickChatSessions;
    const controls={gitReviewAvailable:false,engineToBucketRef:React.useRef(new Map()),setPermissionOverrides:noop,setModelOverrides:noop,
      defaultPermissionMode:'default',quickChatDefaultModelKey:null,resolveEngineSessionIdForBucket:bucket=>bucket.endsWith('parent-b')?'parent-b':'parent-a',
      dispatch:noop,approvalBucketsRef:React.useRef(new Map()),setApprovalQueue:noop,setApproval:noop,setBusyForKey:noop};
    const stream={runningBucketRef:React.useRef(null),coalescersRef:React.useRef(new Map()),coalescerSeqRef:React.useRef(new Map()),appliedSeqRef:React.useRef(new Map())};
    const panels=usePanelBuckets({sessions:{activeBucket,activeProjectId:'project',activeBucketRef,sessionIndices,sessionIndicesRef,setSessionIndices,
      materializeActiveSessionForPanel:()=>{window.actions.push(['materialize']);return activeBucketRef.current}},
      quickChat:{quickChatSessions,setQuickChatSessions,setQuickChatDrafts:noop,setQuickChatAttachments:noop,quickChatSessionsRef},
      controls,stream,shell:{toast:noop,t,setViewMode:noop}});
    window.fixtureState={session,activeBucket,panelByBucket:panels.panelByBucket};
    window.tryGenericNavigation=()=>panels.openSubagent({parentSessionId:session,label:'Generic child list'});
    const feed=useWorkbenchFeed({
      projectId:'project',sessionId:session,bucket:activeBucket,pending:false,
      setBusyForKey:noop,queuedInputs:{},setQueuedInputs:noop,
      steeredIdsRef:React.useRef(new Set()),injectedSteerIdsRef:React.useRef(new Set()),
      mainChatRef:React.useRef({}),dispatchMain:noop,
    });
    return <main id="dock-fixture" className="fixed inset-0 flex min-h-0 min-w-0 bg-background text-foreground">
      <section id="parent-chat" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap gap-2 border-b border-border p-3 text-xs">
          <button onClick={panels.togglePanel}>Toggle panels</button>
          <button onClick={()=>{const next=session==='parent-a'?'parent-b':'parent-a';setSession(next);setSessionIndices(current=>({...current,project:{...current.project,activeSessionId:next}}))}}>Switch parent</button>
        </header>
        {feed.render?.(undefined,panels.openSubagent)(0,null,{})}
        <textarea aria-label="Parent draft" value={draft} onChange={event=>setDraft(event.target.value)} className="m-3 h-16 shrink-0 rounded-lg border border-border bg-background p-2 text-sm"/>
      </section>
      <SessionPanelDock panelBuckets={panels.panelBuckets} panelByBucket={panels.panelByBucket} activeBucket={activeBucket} isChatView={true}
        projects={[{id:'project',path:'/fixture',name:'Project'}]} updatePanelBucket={panels.updatePanelBucket} onRevealConsumed={panels.onRevealConsumed} onOpenCliSessionConsumed={panels.onOpenCliSessionConsumed}
        panelWidth={paneWidth} beginPanelResize={noop} onAttachImage={noop} anchorsByBucket={panels.anchorsByBucket} removeAnchor={panels.removeAnchor}
        updateAnchorComment={panels.updateAnchorComment} resolveEngineSessionIdForBucket={controls.resolveEngineSessionIdForBucket}
        quickChatSessions={quickChatSessions} mainChat={{}} setBusyForKey={noop} busyKeys={new Set()} approvalForBucket={()=>null} noRepoCwd={null}
        permissionOverrides={{}} defaultPermissionMode="default" modelOverrides={{}} defaultSessionModelKey={null} defaultActiveModelKey={null}
        quickChatDrafts={{}} quickChatAttachments={{}} modelOptions={[]} imageDetail={undefined} setQuickChatPermission={noop} setQuickChatModel={noop}
        ensureQuickChatSession={noop} cleanupQuickChatPanelSession={noop} restartQuickChatSession={noop} setQuickChatDraft={noop} setQuickChatAttachmentState={noop}
        sendQuickChat={noop} stop={noop} handleAskUserAnswer={noop} decideEnvelope={noop}/>
    </main>;
  }
  const root=createRoot(document.getElementById('root'));let generation=0;
  window.renderFixture=async props=>{await ready;
    root.render(null);localStorage.clear();saveUILanguage(props.lang);document.documentElement.classList.toggle('dark',props.mode==='dark');window.actions=[];
    if(props.legacy)localStorage.setItem('codeshell.panelState.'+bucketKey('project','parent-a'),JSON.stringify({open:true,tabs:[{id:'legacy-child-tab',kind:'subagent'}],activeId:'legacy-child-tab'}));
    root.render(<I18nProvider key={++generation}><Fixture {...props}/></I18nProvider>);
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
});
const failures = [],
  errors = [],
  blocked = [],
  reports = [];
const context = await browser.newContext({ reducedMotion: "reduce", serviceWorkers: "block" });
await context.route("**/*", (route) => {
  if (route.request().url() === "http://subagent-dock.test/")
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`,
    });
  blocked.push(route.request().url());
  return route.abort();
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(error.message));
page.setDefaultTimeout(5000);
await page.goto("http://subagent-dock.test/");

async function settle() {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}
function heading(id) {
  return page.locator(`#parent-chat [data-item-id="${id}"] [data-disclosure="subAgent"]`);
}
async function reveal(id) {
  const toggle = heading(id);
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  const action = page.locator(`#parent-chat [data-open-child="${id}"]`);
  await action.scrollIntoViewIfNeeded();
  const geometry = await action.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return {
      height: box.height,
      hit: el === hit || el.contains(hit),
      fits: el.scrollWidth <= el.clientWidth + 1,
    };
  });
  assert.ok(geometry.height >= 36 && geometry.hit && geometry.fits, id + " reachable");
  return action;
}
async function exactChild(parent, id, label) {
  const target = `${parent}-${id}`;
  const action = await reveal(target);
  await action.focus();
  await action.press("Enter");
  await heading(target).click();
  const dock = page.locator(
    '[data-theme-surface="panel"]:not([aria-hidden="true"]) [data-panel-id="subagent"][data-panel-active="true"]',
  );
  await dock.getByText(`Exact process ${target}`, { exact: true }).waitFor();
  assert.equal(
    await dock.getByRole("combobox").count(),
    0,
    `${label}: exact child has no sibling picker`,
  );
  assert.equal(await page.getByRole("tab").count(), 1, `${label}: one retained subagent tab`);
  const state = await page.evaluate(() => window.fixtureState);
  const selection = state.panelByBucket[state.activeBucket].subagentSelection;
  assert.equal(selection.agentId, target, `${label}: real bucket selection carries exact child`);
  assert.equal(selection.parentSessionId, parent, `${label}: real bucket retains parent identity`);
  const actions = await page.evaluate(() => window.actions);
  assert.ok(
    actions.some((item) => item[0] === "steps" && item[1] === target),
    `${label}: bridge reads child items`,
  );
  assert.equal(selection.childSessionId, "linked-" + target);
  assert.equal(selection.turnId, "run");
  assert.ok(actions.some((item) => item[0] === "read" && item[1] === parent && item[2] === target));
  assert.equal(
    await page
      .locator("#parent-chat")
      .getByText(`Exact process ${target}`, { exact: true })
      .count(),
    0,
    `${label}: child never replaces main conversation`,
  );
  assert.equal(
    await page.getByRole("textbox", { name: "Parent draft" }).inputValue(),
    "Preserved draft",
    `${label}: main draft preserved`,
  );
  reports.push({ label, parent, target, tabId: await page.getByRole("tab").getAttribute("id") });
  return dock;
}
try {
  for (const lang of ["zh", "en"])
    for (const mode of ["light", "dark"]) {
      const label = `${lang}-${mode}`;
      try {
        await page.setViewportSize({
          width: lang === "zh" ? 1100 : 760,
          height: lang === "zh" ? 680 : 420,
        });
        await page.evaluate((props) => window.renderFixture(props), {
          lang,
          mode,
          paneWidth: lang === "zh" ? 420 : 320,
        });
        await page.getByRole("textbox", { name: "Parent draft" }).fill("Preserved draft");
        for (const index of [1, 2]) {
          const id = "ambiguous-" + index;
          await heading(id).click();
          await page
            .locator("#parent-chat")
            .getByText("Exact process " + id, { exact: true })
            .waitFor();
          assert.equal(await page.locator("#parent-chat [data-open-child]").count(), 0);
          await heading(id).click();
        }
        await page.evaluate(() => {
          window.parentDraftNode = document.querySelector("textarea");
          window.parentStreamNode = document.querySelector("#parent-chat [data-session-feed]");
        });
        await page.getByRole("button", { name: "Toggle panels", exact: true }).click();
        await settle();
        assert.equal(
          await page.locator('[data-panel-menu-kind="subagent"]').count(),
          0,
          `${label}: no generic landing action`,
        );
        assert.equal(
          await page.locator('[data-theme-surface="panel"] [data-panel-id="subagent"]').count(),
          0,
        );
        await page.locator('[data-panel-action="new-tab"]').click();
        await page.locator("[data-panel-launcher]").waitFor();
        assert.equal(
          await page.locator('[data-panel-launcher-kind="subagent"]').count(),
          0,
          `${label}: no generic new-tab option`,
        );
        await page.getByRole("tab").focus();
        await page.getByRole("tab").press("Delete");
        await page.getByRole("button", { name: "Toggle panels", exact: true }).click();
        const before = await page.evaluate(() => JSON.stringify(window.fixtureState.panelByBucket));
        await page.evaluate(() => window.tryGenericNavigation());
        await settle();
        assert.equal(
          await page.evaluate(() => JSON.stringify(window.fixtureState.panelByBucket)),
          before,
          `${label}: generic navigation does not open a list`,
        );
        let dock = await exactChild("parent-a", "second", `${label}-second`);
        const firstTab = await page.getByRole("tab").getAttribute("id");
        const firstNonce = await page.evaluate(() => {
          const state = window.fixtureState;
          return state.panelByBucket[state.activeBucket].subagentSelection.navigationNonce;
        });
        await dock.locator('[data-subagent-action="back-to-list"]').click();
        await dock.locator('[data-subagent-list-id="parent-a-third"]').waitFor();
        const readsBeforeReopen = (await page.evaluate(() => window.actions)).filter(
          (item) => item[0] === "read",
        ).length;
        dock = await exactChild("parent-a", "second", `${label}-same-child-reopen`);
        assert.equal(
          await dock.locator("[data-subagent-list]").count(),
          0,
          `${label}: repeating the same chat action leaves the list for the exact conversation`,
        );
        assert.equal(
          await page.getByRole("tab").getAttribute("id"),
          firstTab,
          `${label}: repeating the same child retains the tab`,
        );
        const repeated = await page.evaluate(() => {
          const state = window.fixtureState;
          return {
            nonce: state.panelByBucket[state.activeBucket].subagentSelection.navigationNonce,
            reads: window.actions.filter((item) => item[0] === "read").length,
          };
        });
        assert.ok(
          repeated.nonce > firstNonce,
          `${label}: real hook issues a fresh navigation nonce`,
        );
        assert.equal(
          repeated.reads,
          readsBeforeReopen + 1,
          `${label}: repeated child gets one fresh verification`,
        );
        await dock.screenshot({
          path: path.join(output, `preview-${label}-second.png`),
          animations: "disabled",
        });
        dock = await exactChild("parent-a", "third", `${label}-third`);
        assert.equal(
          await page.getByRole("tab").getAttribute("id"),
          firstTab,
          `${label}: child switch reuses same tab`,
        );
        assert.equal(
          await dock.getByText("Exact process parent-a-second", { exact: true }).count(),
          0,
          `${label}: old child content removed`,
        );
        await page.getByRole("button", { name: "Toggle panels", exact: true }).click();
        assert.equal(
          await page.locator('[data-theme-surface="panel"]:not([aria-hidden="true"])').count(),
          0,
          `${label}: dock closes`,
        );
        await page.getByRole("button", { name: "Toggle panels", exact: true }).click();
        await dock.getByText("Exact process parent-a-third", { exact: true }).waitFor();
        assert.equal(
          await page.getByRole("tab").getAttribute("id"),
          firstTab,
          `${label}: close/reopen retains exact child`,
        );
        assert.ok(
          await page.evaluate(
            () =>
              document.querySelector("textarea") === window.parentDraftNode &&
              document.querySelector("#parent-chat [data-session-feed]") ===
                window.parentStreamNode,
          ),
          `${label}: parent composer and stream remain mounted`,
        );
        await page.getByRole("button", { name: "Switch parent", exact: true }).click();
        await settle();
        assert.equal(
          await page.locator('[data-theme-surface="panel"]:not([aria-hidden="true"])').count(),
          0,
          `${label}: other parent starts without inherited dock`,
        );
        await exactChild("parent-b", "second", `${label}-other-parent`);
        await page.getByRole("button", { name: "Switch parent", exact: true }).click();
        await page
          .locator(
            '[data-theme-surface="panel"]:not([aria-hidden="true"]) [data-panel-id="subagent"][data-panel-active="true"]',
          )
          .getByText("Exact process parent-a-third", { exact: true })
          .waitFor();
        const geometry = await page.evaluate(() => ({
          width: window.innerWidth,
          scroll: document.documentElement.scrollWidth,
        }));
        assert.ok(geometry.scroll <= geometry.width + 1, `${label}: no horizontal page overflow`);
        await page.screenshot({
          path: path.join(output, `integration-${label}.png`),
          animations: "disabled",
        });
      } catch (error) {
        failures.push({ label, error: error.stack });
        await page.screenshot({ path: path.join(output, `failure-${label}.png`) });
        if (process.argv.includes("--fail-fast")) break;
      }
    }
  for (const lang of ["zh", "en"]) {
    try {
      await page.setViewportSize({ width: 900, height: 560 });
      await page.evaluate((props) => window.renderFixture(props), {
        lang,
        mode: "light",
        paneWidth: 360,
        legacy: true,
      });
      const dock = page.locator('[data-panel-id="subagent"][data-panel-active="true"]');
      const hint = await page.evaluate(() => window.fixtureLabels.openFromChat);
      await dock.getByText(hint, { exact: true }).waitFor();
      await settle();
      assert.equal(
        await dock.getByRole("combobox").count(),
        0,
        `${lang}: legacy tab has no sibling picker`,
      );
      assert.deepEqual(
        await page.evaluate(() =>
          window.actions.filter((item) => item[0] === "catalog" || item[0] === "steps"),
        ),
        [],
        `${lang}: legacy tab never guesses or reads a child`,
      );
      assert.equal(
        await dock.getByRole("button").last().isDisabled(),
        true,
        `${lang}: legacy tab cannot refresh a generic list`,
      );
      await dock.screenshot({
        path: path.join(output, `legacy-${lang}.png`),
        animations: "disabled",
      });
    } catch (error) {
      failures.push({ label: `legacy-${lang}`, error: error.stack });
    }
  }
} finally {
  await browser.close();
}
const result = {
  result: failures.length || errors.length || blocked.length ? "fail" : "pass",
  navigationCases: reports.length,
  workflows: 4,
  legacyCases: 2,
  reports,
  failures,
  browserErrors: errors,
  blockedRequests: blocked,
  output,
};
await writeFile(path.join(output, "report.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
if (result.result !== "pass") process.exitCode = 1;
