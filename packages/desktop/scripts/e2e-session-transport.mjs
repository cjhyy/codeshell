/* global window */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { launchCodeShellElectron, makeIsolatedElectronHome } from "./electron-harness.mjs";

assert.equal(process.env.NODE_ENV, "test", "Use run-isolated-node-smoke.mjs");
const appDir = fileURLToPath(new URL("..", import.meta.url));
const isolated = await makeIsolatedElectronHome("desktop-session-transport-");
const mainEntry = join(isolated.home, "transport.cjs");
const html = join(isolated.home, "transport.html");
const preload = join(appDir, "out/preload/index.cjs");
let app;
try {
  await writeFile(
    html,
    '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>Session</title>',
  );
  await writeFile(
    mainEntry,
    `
    const {app,ipcMain,BrowserWindow,MessageChannelMain}=require("electron");
    const calls=global.calls=[];
    ipcMain.on("desktop-host:connect",({senderFrame})=>{
      const {port1,port2}=new MessageChannelMain();
      port1.on("message",({data:{method,id,params}})=>{
        calls.push({method,params});
        const send=(frame)=>port1.postMessage({jsonrpc:"2.0",...frame});
        const answer=(result)=>send({id,result});
        const fail=(code)=>send({id,error:{code,message:"private",data:{internal:true}}});
        if(method==="initialize"){
          if(params.protocolVersions)return answer({protocolVersion:"2.0",host:{kind:"electron",version:"test"},methods:["links/listLocalProviders"]});
          return answer({hostId:"h",sessionVersion:3,capabilities:{
            methods:["sessions/open","sessions/subscribe","sessions/unsubscribe","items/read","sessions/updateMeta"].map(n=>"session-v2/"+n),
            push:true,maxTurnsPage:100,maxItemsPage:200,inputReceipts:true,ordinaryInput:true}});
        }
        if(method==="session-v2/sessions/open")return answer({
          session:{...{hostId:"h",projectId:"p",sessionId:"s"},kind:"work",source:{runtime:"native",origin:"desktop"},
            title:"sample",titleSource:"custom",createdAt:1,lastActivityAt:1,runState:"idle",settings:{},effective:{},
            pendingApprovals:0,pendingQuestions:0},
          incarnation:"inc",watermark:1,turns:[],pending:{questions:[],approvals:[]}
        });
        if(method==="session-v2/sessions/subscribe"){
          send({method:"session-v2/synchronized",params:{subscriptionId:"sub",n:1,watermark:4}});
          return answer({subscriptionId:"sub",epoch:"e",watermark:4});
        }
        if(method==="session-v2/items/read")return params.itemIds.length>1 ? fail(-32023):answer({data:[],missing:params.itemIds});
        if(method==="session-v2/sessions/updateMeta")return fail(-32022);
        if(method==="session-v2/sessions/getInputReceipt"){
          const {inputDigest,...key}=params;
          return answer({...key,status:"missing"});
        }
        if(method==="session-v2/sessions/submitInput")return fail(-32603);
        if(id!==undefined)answer({});
      });
      port1.start();
      senderFrame.postMessage("desktop-host:port",1,[port2]);
    });
    app.whenReady().then(()=>{
      const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,
        preload:${JSON.stringify(preload)},additionalArguments:["--codeshell-desktop-host"]}});
      win.loadFile(${JSON.stringify(html)});
    });
  `,
  );
  app = await launchCodeShellElectron({
    appDir,
    ...isolated,
    mainEntry,
    env: { CODESHELL_E2E_MOCK_KEYCHAIN: "1" },
    runtimeTimeoutMs: 60000,
  });
  const page = await app.firstWindow();
  await page.waitForLoadState();
  assert.deepEqual(
    await page.evaluate(() => [typeof window.require, typeof window.codeshell?.sessionV3?.listen]),
    ["undefined", "function"],
  );
  const { outputFiles } = await build({
    entryPoints: [join(appDir, "src/renderer/session-connection.ts")],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    globalName: "fixture",
  });
  const start = async () => {
    await page.evaluate(outputFiles[0].text + "\nwindow.fixture=fixture;");
    return page.evaluate(async () => {
      const owner = window.fixture.installDesktopSessions();
      const second = window.fixture.installDesktopSessions();
      if (owner.client !== second.client) throw new Error("duplicate desktop client");
      second.dispose();
      second.dispose();
      await owner.ready();
      const refused = await window.codeshell.sessionV2.initialize().then(
        () => false,
        () => true,
      );
      if (!refused) throw new Error("competing reader");
      const view = await owner.client.open("s");
      const detail = await view.readItems({ turnId: "turn", itemIds: ["a", "b", "a"] });
      const error = await owner.client
        .updateMeta({ hostId: "h", sessionId: "s", operationId: "rename", pinned: true })
        .catch((e) => ({ code: e.code, message: e.message, private: e.data !== undefined }));
      const delivery = await owner.client
        .submitInput({
          hostId: "h",
          sessionId: "s",
          projectId: "p",
          operationId: "operation",
          inputId: "id",
          channel: "native",
          input: { task: "sample" },
        })
        .catch((e) => e.delivery);
      return { watermark: view.state.watermark, missing: detail.missing, error, delivery };
    });
  };
  for (let i = 0; i < 2; i++) {
    if (i) await page.reload();
    const result = await start();
    assert.equal(result.watermark, 4);
    assert.deepEqual(result.missing, ["a", "b", "a"]);
    assert.equal(result.error.code, -32022);
    assert.equal(result.error.private, false);
    assert(!result.error.message.includes("private"));
    assert.equal(result.delivery, "unknown");
  }
  const calls = await app.evaluate(() => globalThis.calls);
  assert.equal(calls.filter((c) => c.method === "session-v2/sessions/submitInput").length, 1);
  assert.equal(calls.filter((c) => c.method === "session-v2/resolve").length, 0);
  assert.deepEqual(
    calls.filter((c) => c.params.sessionVersions).map((c) => c.params.sessionVersions),
    [[3], [3]],
  );
  assert(
    calls
      .filter((c) => c.method === "session-v2/sessions/getInputReceipt")
      .every(
        (c) =>
          c.params.inputDigest?.length === 64 &&
          c.params.operationId === "operation" &&
          c.params.inputId === "id",
      ),
  );
  console.log(
    "PASS isolated preload, structured errors, item split, early sync and reload with one durable submission",
  );
} finally {
  try {
    await app?.close();
  } finally {
    await isolated.cleanup();
  }
}
