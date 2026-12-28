import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { app, BrowserWindow, ipcMain, session } from "electron";
import { installHtmlPreviewProtocol } from "../src/main/html-preview-protocol.js";
import { registerLocalFilePreviewIpc } from "../src/main/local-file-preview-ipc.js";
import { registerPanelAppSchemePrivileges } from "../src/main/panel-app-protocol.js";
import { createBrowserWindowShell } from "../src/main/shell/browser-windows.js";
import { htmlPreviewPartition } from "../src/shared/html-preview.js";

const root = process.env.CODESHELL_PREVIEW_FIXTURE!;
assert.ok(root && process.env.CODE_SHELL_TEST_HOME?.startsWith(`${process.env.HOME}/`));
app.setPath("userData", root);
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-features", "LocalNetworkAccessChecks,LocalNetworkAccessChecksWebRTC");
registerPanelAppSchemePrivileges();

async function run() {
  await app.whenReady();
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url!);
    response.writeHead(200, { "Access-Control-Allow-Origin": "*" }).end("hello");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const udp = createSocket("udp4");
  udp.on("message", () => hits.push("offline UDP"));
  udp.bind(0, "127.0.0.1");
  await once(udp, "listening");

  const site = join(root, "site");
  await mkdir(site);
  await writeFile(join(site, ".env"), "private");
  await writeFile(join(site, "own.js"), "window.own = true");
  await writeFile(join(site, "index.html"), `<!doctype html><script src="own.js"></script>
    <script>
      window.check = async (name) => {
        if (!window.own || window.codeshell || window.require) throw Error("guest isolation");
        if ((await fetch(".env")).status !== 403) throw Error("hidden file");
        if (name !== "once") {
          const rtc = window.rtc = new RTCPeerConnection({
            iceServers: [{urls: "stun:127.0.0.1:${udp.address().port}"}]
          });
          rtc.createDataChannel("test");
          await rtc.setLocalDescription(await rtc.createOffer());
        }
        try {
          const r = await fetch("http://127.0.0.1:${address.port}/" + name);
          return await r.text();
        } catch { return "offline"; }
      };
    </script>`);
  const preload = join(root, "preload.cjs");
  await writeFile(preload, `
    const {contextBridge,ipcRenderer}=require("electron");
    contextBridge.exposeInMainWorld("preview", allowNetwork =>
      ipcRenderer.invoke("fsLocal:readPreview", ${JSON.stringify(join(site, "index.html"))},
        { html:true, allowNetwork }));
  `);
  installHtmlPreviewProtocol(session);
  const win = new BrowserWindow({
    show: false,
    webPreferences: { webviewTag: true, sandbox: true, contextIsolation: true, preload },
  });
  const shell = createBrowserWindowShell({
    mainWindows: new Set([win]),
    panelAppBridge: { registerGuest: () => assert.fail("unexpected panel") },
    appRendererNavigation: { bind: () => {}, assertSender: () => assert.fail("unexpected popout") },
    mainDirectory: root,
  });
  shell.hardenWebviewGuests(win);
  registerLocalFilePreviewIpc(ipcMain, (sender) => sender === win.webContents, shell.isBrowserPopout);
  await win.loadURL("data:text/html,<!doctype html><body></body>");

  // Keep all three guests alive together, including the first offline grant.
  for (const name of ["before", "once", "after"]) {
    const online = name === "once";
    const result = await win.webContents.executeJavaScript(`(async () => {
      const grant = await window.preview(${online});
      const guest = document.createElement("webview");
      guest.partition = "${htmlPreviewPartition(!online)}";
      guest.src = grant.htmlPreviewUrl;
      const ready = new Promise(resolve => guest.addEventListener("dom-ready", resolve, {once:true}));
      document.body.appendChild(guest);
      await ready;
      return [!!grant.htmlPreviewOffline, await guest.executeJavaScript("window.check('${name}')")];
    })()`);
    assert.deepEqual(result, [!online, online ? "hello" : "offline"]);
  }
  await wait(1500);
  assert.deepEqual(hits, ["/once"]);
  // Electron quits by itself once the last window is gone, so report first.
  await writeFile(join(root, "passed"), "ok");
  win.destroy();
  udp.close();
  server.close();
}

run().then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
