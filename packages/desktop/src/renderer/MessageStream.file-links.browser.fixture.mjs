/* global window, requestAnimationFrame */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

assert(process.env.CODE_SHELL_TEST_HOME, "Run via scripts/run-isolated-node-smoke.mjs");
const renderer = fileURLToPath(new URL(".", import.meta.url));
const bundle = await build({
  stdin: {
    contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {flushSync} from "react-dom";
      import {MessageStream} from "./MessageStream";
      import {OpenWithMenu} from "./chat/OpenWithMenu";
      import {ToastProvider} from "./ui/ToastProvider";
      import {FilesPanel} from "./panels/FilesPanel";
      import {I18nProvider} from "./i18n/I18nProvider";
      const root=createRoot(document.getElementById("root"));
      const panel=createRoot(document.getElementById("panel"));
      const project={id:"project",name:"Fixture",primaryRootId:"main",roots:[{id:"main",path:"/project",name:"main"}]};
      window.calls=[];
      window.reads=[];
      window.checks=[];
      window.waiting=[];
      window.codeshell={
        log(){},
        turnUndoState:async()=>({undoable:true,redoable:false}),
        sessionFileExists:async (sid,id,path)=>{
          window.checks.push([sid,id,path]);
          if(window.delay===sid) await new Promise(resolve=>window.waiting.push(resolve));
          return !window.denied && !path.includes('missing');
        },
        localFileExists:async()=>true,
        readSessionDir:async()=>[],
        readSessionFileContent:async(sid,id,path)=>{
          window.reads.push([sid,id,path]);
          return {path,text:"Fixture preview",size:15};
        },
        readLocalFilePreview:async path=>window.calls.push(["external-preview",path]),
        openPath:async (...args)=>{window.calls.push(["system",...args]);return window.openResult ?? "opened";},
        revealInFinder:async (...args)=>window.calls.push(["reveal",...args]),
      };
      window.addEventListener("codeshell:open-file",e=>{
        window.calls.push(["panel",e.detail]);
        panel.render(<I18nProvider><FilesPanel project={project} cwd="/project" engineSessionId="chat"
          sessionMainRootId="main" revealFile={{...e.detail,nonce:window.calls.length}}/></I18nProvider>);
      });
      window.showOpenMenu=(result)=>{
        window.openResult=result;
        window.calls=[];
        flushSync(()=>root.render(<I18nProvider><ToastProvider key={result}>
          <OpenWithMenu path="bin/setup" cwd="/repo"/>
        </ToastProvider></I18nProvider>));
      };
      const user=id=>({kind:"user",id,text:"next"});
      const answer=(id,text)=>({kind:"assistant",id,done:true,text});
      window.render=({sid="chat",cwd="/project",id="main",status="ok",paths=[],prior="",text,keep=false})=>{
        if(!keep) window.rows=[
          user("first"),
          ...(prior?[answer("prior",prior)]:[]),
          ...(paths.length?[{kind:"files_changed",id:"changes",totalAdded:1,totalRemoved:0,
            files:paths.map(path=>({added:1,removed:0,count:1,...(typeof path==="string"?{path}:path)}))}]:[]),
          user("next"),answer("last",text)
        ];
        flushSync(()=>root.render(<I18nProvider><MessageStream messages={window.rows}
          engineSessionId={sid} rootId={id} rootStatus={status} cwd={cwd}/></I18nProvider>));
      };
    `,
    resolveDir: renderer,
    loader: "tsx",
  },
  bundle: true,
  format: "esm",
  write: false,
  tsconfig: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "dataurl", ".wav": "empty" },
});
const browser = await chromium.launch({
  executablePath: process.env.CODESHELL_TEST_CHROMIUM || undefined,
  args: ["--disable-background-networking", "--use-mock-keychain"],
});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(String(error));
    console.error(error);
  });
  await page.route("**/*", (route) => route.abort());
  const origin = "https://chat.fixture.invalid/";
  await page.route(origin, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<div id="root"></div><div id="panel"></div>',
    }),
  );
  await page.goto(origin);
  await page.addScriptTag({ type: "module", content: bundle.outputFiles[0].text });
  await page.waitForFunction(() => typeof window.render === "function");
  const last = page.locator('[data-message-kind="assistant"]').last();
  const links = last.locator('[data-path-link="true"]');
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  const verify = async (name, options, expected) => {
    await page.evaluate((opts) => window.render(opts), options);
    await settle();
    const titles = await links.evaluateAll((nodes) => nodes.map((node) => node.title));
    console.log(name, JSON.stringify(titles));
    assert.deepEqual(errors, []);
    assert.deepEqual(titles, expected);
  };
  const text = "README.md:7";
  await verify(
    "changes across turns",
    { paths: ["docs/README.md", "./docs/README.md", "/project/docs/README.md"], text },
    ["/project/docs/README.md:7"],
  );
  await links.click();
  await page.locator("#panel").getByText("Fixture preview").waitFor();
  const reads = await page.evaluate(() => window.reads);
  assert.deepEqual(reads, [["chat", "main", "/project/docs/README.md"]]);
  console.log("FilesPanel", JSON.stringify(reads));
  await links.click({ modifiers: ["Meta"] });
  // macOS maps a physical Control-click to the context menu.
  await links.dispatchEvent("click", { ctrlKey: true });
  const calls = await page.evaluate(() => window.calls);
  console.log(JSON.stringify(calls));
  assert.deepEqual(calls[0], ["panel", { path: "docs/README.md", cwd: "/project", line: 7 }]);
  assert.equal(calls.length, 3);
  for (const call of calls.slice(1))
    assert.deepEqual(call, [
      "system",
      "/project/docs/README.md:7",
      undefined,
      { requireFile: true },
    ]);
  await verify("worktree replacement", { keep: true, cwd: "/other" }, []);
  await verify("new worktree", { cwd: "/other", paths: ["new/README.md"], text }, [
    "/other/new/README.md:7",
  ]);
  await verify("prior markdown", { prior: "[source](src/README.md:9)", text: "`README.md`" }, [
    "/project/src/README.md",
  ]);
  await verify("prior mention cannot migrate", { keep: true, cwd: "/changed" }, []);
  await verify("ambiguous", { prior: "src/README.md", paths: ["docs/README.md"], text }, []);
  await verify(
    "missing and unauthorized",
    {
      paths: [
        "missing/README.md",
        "/other/README.md",
        "../escape/README.md",
        { path: "child/README.md", origin: { kind: "external-agent", sourceId: "task" } },
      ],
      text,
    },
    [],
  );
  await verify("no source", { text }, []);
  await last.click();
  await verify("disabled root", { paths: ["docs/README.md"], text, status: "root_removed" }, []);
  await page.evaluate(() => {
    window.delay = "old";
  });
  await verify("pending", { sid: "old", paths: ["old/README.md"], text }, []);
  assert((await page.evaluate(() => window.waiting.length)) > 0);
  await verify("new session", { sid: "new", text }, []);
  await page.evaluate(() => {
    window.waiting.splice(0).forEach((resolve) => resolve());
  });
  await settle();
  assert.equal(await links.count(), 0);
  await verify("before delayed click", { sid: "previous", paths: ["docs/README.md"], text }, [
    "/project/docs/README.md:7",
  ]);
  await page.evaluate(() => {
    window.delay = "previous";
  });
  await links.click();
  await verify("switch during click", { sid: "next", text }, []);
  await page.evaluate(() => {
    window.waiting.splice(0).forEach((resolve) => resolve());
  });
  await settle();
  assert.deepEqual(await page.evaluate(() => window.calls), calls);
  await verify("before revoke", { paths: ["docs/README.md"], text }, ["/project/docs/README.md:7"]);
  await page.evaluate(() => {
    window.denied = true;
  });
  await links.dispatchEvent("click", { ctrlKey: true });
  await settle();
  assert.equal(await links.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls), calls);
  // Exercise the real portalled menu. Radix checks for the DOM when first imported.
  for (const result of ["opened", "revealed"]) {
    await page.evaluate((value) => window.showOpenMenu(value), result);
    await page.locator("#root button").first().click();
    await page.getByRole("menuitem").first().click();
    await settle();
    assert.deepEqual(await page.evaluate(() => window.calls), [["system", "bin/setup", "/repo"]]);
    const hint = page.getByText(/没有直接打开，已在文件夹中显示。|shown in its folder/i);
    assert.equal(await hint.count(), result === "revealed" ? 1 : 0);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.reads), reads);
  console.log("PASS", JSON.stringify(await page.evaluate(() => window.checks)));
} finally {
  await browser.close();
}
