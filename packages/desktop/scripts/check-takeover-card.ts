import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserWindow, ipcMain, type WebContents } from "electron";
import { BUILTIN_TOOLS, type BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import { notificationQueue } from "@cjhyy/code-shell-core/internal";
import {
  interactiveBrowserBridgeForSession,
  forgetBrowserRun,
  interactiveBrowserRuntimeOwner,
} from "../src/main/browser-runtime/dispatch.js";
import { browserTakeovers } from "../src/main/browser-runtime/takeover.js";
import { browserRuntime } from "../src/main/browser-runtime/runtime.js";
import {
  browserPartitionForBucket,
  registerGuest,
  registerSessionBucket,
  forgetSession,
} from "../src/main/browser-driver/active-guest.js";

export async function checkTakeoverCard(home: string) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      "<title>Fixture sign-in</title><button onclick=\"this.textContent='Manual step complete'\">Manual step</button>",
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/`;
  const html = join(home, "takeover-card.html");
  writeFileSync(
    html,
    '<meta charset="utf-8"><div id="card"></div><script src="takeover-card-fixture.js"></script>',
  );
  const sessions = new Map<number, string>();
  ipcMain.handle("browser-runtime:takeover", (event, sessionId, id, action) => {
    assert.equal(sessions.get(event.sender.id), sessionId);
    return browserTakeovers.present(sessionId, id, action);
  });
  const builtin = BUILTIN_TOOLS.find((tool) => tool.definition.name === "browser_act")!;
  const output: string[] = [];
  try {
    for (const mode of ["background", "panel", "closed"] as const) {
      const sessionId = "ct7-card-" + mode;
      registerSessionBucket(sessionId, sessionId);
      const win = new BrowserWindow({
        width: 790,
        height: 560,
        show: true,
        webPreferences: {
          preload: resolve("out/preload/index.cjs"),
          webviewTag: true,
          contextIsolation: true,
          sandbox: true,
        },
      });
      sessions.set(win.webContents.id, sessionId);
      const read = (js: string) => win.webContents.executeJavaScript(js);
      const bridge = interactiveBrowserBridgeForSession(sessionId);
      try {
        const file = pathToFileURL(html);
        file.search = new URLSearchParams({ session: sessionId }).toString();
        await win.loadURL(file.href);
        let target: WebContents;
        if (mode === "panel") {
          const partition = browserPartitionForBucket(sessionId);
          const attach = once(win.webContents, "did-attach-webview");
          await read(
            `(()=>{const v=document.createElement('webview');v.setAttribute('partition',${JSON.stringify(partition)});v.src=${JSON.stringify(url)};document.body.appendChild(v)})()`,
          );
          [, target] = (await attach) as [unknown, WebContents];
          if (!target.getURL() || target.isLoadingMainFrame())
            await once(target, "did-finish-load");
          registerGuest({
            guest: target,
            bucket: sessionId,
            partition,
            engineSessionId: sessionId,
            windowId: win.id,
          });
          assert.ok((await bridge.switchTab(String(target.id))).ok);
        } else {
          assert.ok((await bridge.navigate(url)).ok);
          const lease = await browserRuntime.acquire({
            ownerId: interactiveBrowserRuntimeOwner(sessionId),
            profileId: sessionId,
            visibility: "hidden",
          });
          // A lazy lease binds to the existing target upon first read.
          await lease.bridge.listTabs();
          target = lease.takeoverContents!()!;
          lease.release();
        }
        const before = await bridge.snapshot();
        const old = before.elements.find((e) => e.name === "Manual step")!;
        assert.ok(old);
        const out = await builtin.executeOnInteractiveHost!(
          { action: "request_takeover", reason: "login" },
          { cwd: home, sessionId, browser: bridge },
        );
        assert.ok(out.ok, out.ok ? undefined : out.error);
        const receipt: BrowserTakeoverReceipt = JSON.parse(
          String(out.result).slice("Browser handoff: ".length),
        );
        assert.equal(receipt.state, "waiting");
        assert.equal(receipt.reason, "login");
        assert.equal(receipt.title, "Fixture sign-in");
        assert.equal(receipt.url, url);
        assert.ok(!JSON.stringify(out).includes("base64"));
        assert.equal((await bridge.resumeControl!()).ok, false);
        assert.equal((await bridge.click(old.ref)).ok, false);
        assert.equal(await browserTakeovers.present("another-session", receipt.id, "return"), null);
        await read(
          `window.dispatchEvent(new CustomEvent("fixture:card",{detail:${JSON.stringify(receipt)}}))`,
        );
        for (
          let i = 0;
          i < 80 &&
          !(await read("!!document.querySelector('[data-browser-handoff=waiting] button')"));
          i++
        )
          await delay(30);
        // The handed-over page is usually a form: the card never shows a picture of it.
        await delay(300);
        assert.equal(await read("document.querySelectorAll('#card img').length"), 0);
        if (mode === "closed") {
          BrowserWindow.fromWebContents(target)!.close();
          for (
            let i = 0;
            i < 100 &&
            !(await read("/已取消|Cancelled/.test(document.querySelector('#card').textContent)"));
            i++
          )
            await delay(30);
          assert.ok(
            await read("/已取消|Cancelled/.test(document.querySelector('#card').textContent)"),
          );
        } else {
          if (mode === "panel")
            await read(
              "window.addEventListener('codeshell:reveal-browser-guest',event => { document.body.dataset.revealed = String(event.detail.guestId); }, {once:true})",
            );
          await read("document.querySelector('#card button').click()");
          if (mode === "panel") {
            for (
              let attempt = 0;
              attempt < 40 && !(await read("document.body.dataset.revealed"));
              attempt++
            )
              await delay(25);
            assert.equal(await read("document.body.dataset.revealed"), String(target.id));
          }
          await target.executeJavaScript("document.querySelector('button').click()");
          await read("document.querySelectorAll('#card button')[1].click()");
          for (
            let i = 0;
            i < 100 &&
            !JSON.stringify(notificationQueue.getSnapshot(sessionId)).includes(
              "Manual step complete",
            );
            i++
          )
            await delay(30);
          assert.ok(
            JSON.stringify(notificationQueue.getSnapshot(sessionId)).includes(
              "Manual step complete",
            ),
            "missing returned fresh observation",
          );
          assert.ok(
            await read("/已交还|Returned/.test(document.querySelector('#card').textContent)"),
          );
          // Settled in place as one line: no buttons, no repeated title or address.
          assert.equal(await read("document.querySelectorAll('#card button').length"), 0);
          assert.ok(
            !(await read("document.querySelector('#card').textContent.includes('127.0.0.1')")),
          );
          assert.equal((await bridge.click(old.ref)).ok, false, "old refs survived the handback");
          const after = await bridge.snapshot();
          assert.ok(after.elements.some((e) => e.name === "Manual step complete"));
        }
        output.push(mode);
      } finally {
        sessions.delete(win.webContents.id);
        forgetBrowserRun(sessionId);
        browserRuntime.close(interactiveBrowserRuntimeOwner(sessionId));
        forgetSession(sessionId);
        win.destroy();
      }
    }
    return { verified: output };
  } finally {
    ipcMain.removeHandler("browser-runtime:takeover");
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
