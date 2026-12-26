// Run via scripts/run-isolated-node-smoke.mjs. Every review RPC starts a fresh
// Bun process with the same isolated on-disk Session and job history.
/* global window */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

assert.ok(
  process.env.CODE_SHELL_TEST_HOME &&
    process.env.CODE_SHELL_TEST_HOME === process.env.CODE_SHELL_HOME,
);
const desktop = fileURLToPath(new URL("../../..", import.meta.url));
const renderer = join(desktop, "src/renderer");
const root = join(process.env.HOME, "main");
const worker = join(process.env.HOME, "worker");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
mkdirSync(root);
git(root, "init", "-q", "-b", "main");
git(root, "config", "user.name", "fixture");
git(root, "config", "user.email", "fixture@example.test");
for (let i = 0; i < 65; i++) writeFileSync(join(root, "old-" + i + ".txt"), "old\n");
git(root, "add", "-A");
git(root, "commit", "-qm", "base");
const baseRef = git(root, "rev-parse", "HEAD");
git(root, "worktree", "add", "-qb", "topic", worker);
git(worker, "rm", "-q", "old-*.txt");
writeFileSync(join(worker, "answer.ts"), "export const answer = 42;\n");
git(worker, "add", "-A");
git(worker, "commit", "-qm", "code");
writeFileSync(join(worker, "README.md"), "done\n");
git(worker, "add", "-A");
git(worker, "commit", "-qm", "docs only");
const headRef = git(worker, "rev-parse", "HEAD");
const run = (program, data) =>
  JSON.parse(
    execFileSync("bun", ["-e", program], {
      cwd: desktop,
      encoding: "utf8",
      env: { ...process.env, FIXTURE_INPUT: JSON.stringify(data) },
    }),
  );
const job = run(
  `
  import { SessionManager } from "@cjhyy/code-shell-core";
  import { backgroundJobRegistry as jobs } from "@cjhyy/code-shell-core/internal";
  const {root,worker,baseRef,headRef}=JSON.parse(process.env.FIXTURE_INPUT);
  new SessionManager().create(root,"m","p","review-owner");
  new SessionManager().create(root,"m","p","other-owner");
  const id="cc-fixture";
  jobs.start(id,"review-owner","fixture",{persist:true,kind:"drive-agent",isolation:"worktree",cwd:worker,workspaceRoot:root,worktreePath:worker,worktreeBranch:"topic",worktreeBaseRef:baseRef});
  jobs.finish(id,{status:"completed",worktreeDelivery:{root:worker,repositoryRoot:root,branch:"topic",baseRef,headRef,hasUncommittedChanges:false}});
  console.log(JSON.stringify({id,startedAt:jobs.get(id).startedAt}));
`,
  { root, worker, baseRef, headRef },
);
// A separate native task runs through the real Bash tool. Each following
// list/review call starts with no worker, relying on the Session sidecar.
const shellRuns = ["continue", "observe_only"].map((behavior) =>
  run(
    `
  import {launchShell} from "./src/main/__tests__/shell-delivery-fixture.ts";
  import {setTrust} from "@cjhyy/code-shell-host/project-trust";
  const {root,behavior}=JSON.parse(process.env.FIXTURE_INPUT);
  const owner="ui-"+behavior;
  await setTrust(root,"trusted");
  const run=await launchShell(root,owner,behavior,{trusted:()=>true});
  const receipt=await run.finish();
  if(!receipt.shell_delivery)throw new Error("Shell delivery unavailable");
  await run.engine.dispose();
  console.log(JSON.stringify({owner,receipt,root:run.shell.cwd}));
  `,
    { root, behavior },
  ),
);
for (const task of shellRuns) {
  task.head = git(task.root, "rev-parse", "HEAD");
  git(root, "worktree", "remove", task.root);
}
// Obtain a real turn through the file-history hook, advance its checkout,
// then hydrate in a different process. No current HEAD is used for display.
const captured = join(process.env.HOME, "turn");
git(root, "worktree", "add", "-qb", "turn-topic", captured);
const live = run(
  `
  import {captureTurn} from "./src/main/__tests__/turn-diff-fixture.ts";
  const events=await captureTurn(JSON.parse(process.env.FIXTURE_INPUT),"turn-owner");
  console.log(JSON.stringify(events[0]));
`,
  captured,
);
assert.equal(live.captureSource.commit, baseRef);
git(captured, "add", "same.txt");
git(captured, "commit", "-qm", "advance");
git(captured, "switch", "-qc", "after-capture");
writeFileSync(join(captured, "same.txt"), "newer bytes");
const cold = run(
  `
  import {sessionsRoot} from "@cjhyy/code-shell-core";
  import {readOutputJournal} from "@cjhyy/code-shell-core/internal";
  const page=readOutputJournal(sessionsRoot(),"turn-owner");
  if (!page.complete) throw Error("Incomplete capture");
  console.log(JSON.stringify(page.frames.map(frame=>frame.event)));
`,
  null,
);
const source = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {fixture} from '../../scripts/session-items-fixture';
  import {SessionMessages} from './messages/session/SessionMessages';
  import {reviewSessionChange} from './messages/session/review';
  import {FilesChangedCard} from './messages/FilesChangedCard';
  import {TaskDeliveryReview} from './messages/TaskDeliveryReview';
  import {BackgroundShellPanel} from './panels/BackgroundShellPanel';
  import {ReviewPanel} from './panels/ReviewPanel';
  localStorage.setItem("codeshell.uiLanguage","zh");
  const ui=createRoot(document.getElementById("root"));
  const cwd=${JSON.stringify(root)};
  const files=["a.ts","b.ts","unknown.ts"].map(path=>({path,added:1,removed:0,count:1}));
  const sessionDiffs=files.slice(0,2).map(({path})=>({path,toolCallId:path,diff:"diff --git a/"+path+" b/"+path+"\\n--- a/"+path+"\\n+++ b/"+path+"\\n@@ -1 +1 @@\\n-old\\n+new-"+path+"\\n"}));
  window.opens=[];
  window.addEventListener("codeshell:open-file",e=>window.opens.push(e.detail));
  window.codeshell={listBackgroundWork:window.backgroundList,getReviewDiff:window.reviewRead,getReviewRecentCommits:window.commits,openPath:path=>window.opens.push(path)};
  function show(turn={},sessionId="review-owner"){
    ui.render(<div className="flex flex-col h-screen">
      <FilesChangedCard message={{kind:"files_changed",id:"card",files,sessionDiffs,totalAdded:2,totalRemoved:0}} cwd={cwd} sessionId={sessionId} isLatest={false}/>
      <TaskDeliveryReview parentSessionId={sessionId} job={${JSON.stringify(job)}}/>
      <ReviewPanel cwd={cwd} sessionId={sessionId} files={turn.files} turnDiff={turn.diff}/>
    </div>);
  }
  let replay;
  window.reopen=async frames=>{
    replay=await fixture(frames);
    await replay.client.open("turn-owner");
    ui.render(<SessionMessages client={replay.client} actions={{
      onReview:({item,path})=>reviewSessionChange(item,path)
    }}/>);
  };
  window.addEventListener("codeshell:review-files",e=>{
    if(!replay) return show(e.detail);
    window.selectedPatch=e.detail;
    ui.render(<ReviewPanel cwd={cwd} sessionId="turn-owner" files={e.detail.files}
      turnCapture={e.detail.capture} turnDiff={e.detail.diff}/>);
  });
  window.shellPanel=sessionId=>ui.render(<div className="flex flex-col h-screen">
    <BackgroundShellPanel sessionId={sessionId}/>
    <ReviewPanel cwd={cwd} sessionId={sessionId}/>
  </div>);
  window.switchTarget=()=>show({},"other-owner");
  show();
`;
const built = await build({
  stdin: { contents: source, resolveDir: renderer, loader: "tsx" },
  tsconfig: join(desktop, "tsconfig.json"),
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const require = createRequire(import.meta.url);
const tailwind = createRequire(require.resolve("@tailwindcss/vite"));
const cssPath = join(renderer, "styles/tailwind.css");
const compiled = await tailwind("@tailwindcss/node").compile(readFileSync(cssPath, "utf8"), {
  base: join(renderer, "styles"),
  from: cssPath,
  onDependency() {},
});
const scanner = new (tailwind("@tailwindcss/oxide").Scanner)({
  sources: [{ base: renderer, pattern: "**/*.{ts,tsx,html}", negated: false }],
});
const css = compiled.build(scanner.scan());
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CODESHELL_TEST_CHROMIUM,
});
try {
  const page = await browser.newPage({
    viewport: { width: 920, height: 760 },
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(10000);
  const errors = [];
  const reads = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.exposeFunction("commits", (sessionId, limit) =>
    run(
      `
    import {reviewService} from "./src/main/review-service.ts";
    console.log(JSON.stringify(await reviewService.getRecentCommits(...JSON.parse(process.env.FIXTURE_INPUT))));
  `,
      [sessionId, limit],
    ),
  );
  await page.exposeFunction("backgroundList", (sessionId, options) =>
    run(
      `
    import {registerBackgroundWorkIpc} from "./src/main/cc-room/background-work-ipc.ts";
    const sender={mainFrame:{}};
    const registered=new Map();
    registerBackgroundWorkIpc({handle:(key,fn)=>registered.set(key,fn)},[{isDestroyed:()=>false,webContents:sender}],()=>null);
    const result=await registered.get("backgroundWork:list")({sender,senderFrame:sender.mainFrame},...JSON.parse(process.env.FIXTURE_INPUT));
    console.log(JSON.stringify(result));
  `,
      [sessionId, options],
    ),
  );
  await page.exposeFunction("reviewRead", (sessionId, request) => {
    reads.push({ sessionId, request });
    return run(
      `
      import {hostDiff} from "./src/main/__tests__/shell-delivery-fixture.ts";
      console.log(JSON.stringify(await hostDiff(...JSON.parse(process.env.FIXTURE_INPUT))));
    `,
      [sessionId, request],
    );
  });
  await page.route("**/*", (route) =>
    route.request().url() === "http://fixture.test/"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
      : route.abort(),
  );
  const mount = async () => {
    await page.goto("http://fixture.test/");
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: built.outputFiles[0].text });
    await page.getByText("当前范围没有改动").waitFor();
  };
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  await mount();
  await click("已编辑 3 个文件");
  for (const name of ["b.ts", "a.ts"]) {
    await click(name);
    await page.locator('[data-review-path][title="' + name + '"]').waitFor();
    assert.equal(await page.locator("[data-review-path]").count(), 1);
  }
  assert.ok(await page.locator('[data-review-turn-file="unknown.ts"]').isDisabled());
  assert.deepEqual(await page.evaluate(() => window.opens), []);
  assert.equal(reads.length, 1);
  await click("完整任务改动");
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/共 67 个文件.*已显示 64/).waitFor();
  await click("下一页");
  await dialog.getByText(/已显示 3/).waitFor();
  await dialog.getByRole("textbox").fill("old-");
  await click("排除删除");
  await dialog.getByText(/已显示 2 .*已排除 65/).waitFor();
  assert.deepEqual(
    await dialog
      .locator("[data-review-path]")
      .evaluateAll((nodes) => nodes.map((n) => n.title).sort()),
    ["README.md", "answer.ts"],
  );
  await click("刷新任务改动");
  await dialog.getByText(/已显示 2 .*已排除 65/).waitFor();
  assert.equal(await dialog.locator("[data-review-open-file]").count(), 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await click("选择审查范围");
  await page.getByRole("menuitem", { name: "提交", exact: true }).hover();
  await page.getByRole("menuitem", { name: /^base/ }).click();
  await page.getByText("EMPTY.." + baseRef).waitFor();
  assert.ok(
    (await page.getByRole("button", { name: "选择审查范围" }).innerText()).includes("单个提交"),
  );
  await page.evaluate(() => window.switchTarget());
  await page.getByText("当前范围没有改动").waitFor();
  assert.deepEqual(
    reads.filter((row) => row.sessionId === "other-owner").map((row) => row.request),
    [{ kind: "working", mode: "all" }],
  );
  assert.equal(await page.getByText("上次任务提交范围").count(), 0);
  git(root, "worktree", "remove", worker);
  await mount();
  await page.setViewportSize({ width: 480, height: 700 });
  await click("上次任务提交范围");
  await dialog.getByText(/共 67 个文件.*已显示 64/).waitFor();
  assert.ok((await dialog.innerText()).includes(baseRef + ".." + headRef));
  await click("仅看删除");
  await dialog.getByText(/匹配 65 .*已排除 2/).waitFor();
  assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  for (const task of shellRuns) {
    await mount();
    await page.evaluate((id) => window.shellPanel(id), task.owner);
    await page.getByText("后台 Shell 提交记录").waitFor();
    await click("完整任务改动");
    await dialog.getByText(/共 2 个文件.*已显示 2/).waitFor();
    assert.ok((await dialog.innerText()).includes(baseRef + ".." + task.head));
    assert.ok((await dialog.innerText()).includes("专属工作树"));
    assert.deepEqual(
      await dialog
        .locator("[data-review-path]")
        .evaluateAll((nodes) => nodes.map((n) => n.title).sort()),
      ["README.md", "answer.ts"],
    );
    assert.equal(reads.at(-1).request.workRef, task.receipt.work_ref);
    assert.equal(reads.at(-1).sessionId, task.owner);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await mount();
    await page.evaluate((id) => window.shellPanel(id), task.owner);
    await click("上次任务提交范围");
    await dialog.getByText(/共 2 个文件.*已显示 2/).waitFor();
    assert.equal(reads.at(-1).request.workRef, task.receipt.work_ref);
    await page.evaluate(() => window.shellPanel("other-owner"));
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.getByText("上次任务提交范围").count(), 0);
    assert.equal(await page.getByText("完整任务改动").count(), 0);
  }
  const previousReads = reads.length;
  await page.evaluate((items) => window.reopen(items), cold);
  const origin = page.locator("[data-turn-snapshot-source]");
  const assertOrigin = async () => {
    const text = await origin.innerText();
    for (const value of [
      captured,
      root,
      "turn-topic",
      baseRef,
      "与当前会话目录不同",
      "本轮文件补丁",
    ])
      assert.ok(text.includes(value), text);
    assert.ok(!text.includes("after-capture"));
  };
  await page.locator('[data-disclosure="capture"]').click();
  await page.getByText(baseRef, { exact: false }).first().waitFor();
  await page.locator("[data-review-path]").click();
  await assertOrigin();
  const selected = await page.evaluate(() => window.selectedPatch);
  assert.deepEqual(selected.capture.captureSource, live.captureSource);
  assert.equal(selected.diff, live.files[0].diff);
  await page.getByText("original patch").first().waitFor();
  assert.equal(reads.length, previousReads);
  assert.deepEqual(await page.evaluate(() => window.opens), []);
  assert.deepEqual(errors, []);
  console.log(
    "PASS captured origin, cold turn patch, card, pagination, filter, refresh, cold reopen narrow dialog and both real Shell delivery policies",
    reads.length,
    "Host reads",
  );
} finally {
  await browser.close();
}
