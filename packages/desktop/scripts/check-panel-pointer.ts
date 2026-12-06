import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserWindow, type WebContents } from "electron";
import { createDesktopInputControl } from "../src/main/computer-use/computer-use-control.js";
import {
  registerGuest,
  browserPartitionForBucket,
} from "../src/main/browser-driver/active-guest.js";
import {
  installBrowserInputControl,
  runBrowserInput,
} from "../src/main/browser-driver/input-control.js";
import { installPanelPointerPresentation } from "../src/main/browser-driver/panel-pointer.js";
import {
  getElectronBrowser,
  releaseElectronBrowser,
} from "../src/main/browser-driver/electron-puppeteer.js";

/** Real embedded Chromium guests and the production React overlay in two independently zoomed windows. */
export async function checkPanelPointer(home: string, evidenceDir?: string) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      '<style>body{margin:0;background:#fafafa}button,input{box-sizing:border-box;position:absolute;left:55px;top:42px;width:130px;height:48px;background:#bad9bb;border:0}input{top:130px}</style><button aria-label="Fixture button"></button><input aria-label="Fixture field">',
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/`;
  const directory = resolve("out/renderer/assets");
  const css = readdirSync(directory).find((file) => /^main-.*\.css$/.test(file));
  assert.ok(css, "build the desktop renderer first");
  const html = join(home, "panel-pointer.html");
  writeFileSync(
    html,
    '<meta charset="utf-8"><style>' +
      readFileSync(join(directory, css), "utf8") +
      '</style><style>body{margin:0}#panel{position:absolute;left:36px;top:28px;width:480px;height:360px}</style><div id="panel"></div><script src="panel-pointer-fixture.js"></script>',
  );
  const control = createDesktopInputControl({ idleSeconds: () => 4, log() {} });
  installBrowserInputControl(control);
  const dispose = installPanelPointerPresentation(control.bus);
  const results: Array<{
    source: "panel" | "popout";
    action: "click" | "type";
    x: number;
    y: number;
    inkPixels: number;
    guestZoom: number;
    hostZoom: number;
  }> = [];
  try {
    for (const [source, guestZoom, hostZoom] of [
      ["panel", 1.25, 1],
      ["popout", 1, 1.25],
    ] as const) {
      const win = new BrowserWindow({
        width: 800,
        height: 620,
        show: true,
        webPreferences: {
          preload: resolve("out/preload/index.cjs"),
          webviewTag: true,
          sandbox: true,
          contextIsolation: true,
        },
      });
      let guest: WebContents | undefined;
      try {
        const partition = browserPartitionForBucket("pointer-fixture");
        const attached = once(win.webContents, "did-attach-webview");
        const page = pathToFileURL(html);
        page.search = new URLSearchParams({ url, partition }).toString();
        await win.loadURL(page.href);
        [, guest] = (await attached) as [unknown, WebContents];
        if (!guest.getURL() || guest.isLoadingMainFrame()) await once(guest, "did-finish-load");
        registerGuest({ guest, bucket: "pointer-fixture", partition, windowId: win.id, source });
        win.webContents.setZoomFactor(hostZoom);
        guest.setZoomFactor(guestZoom);
        await delay(200);
        const driver = await getElectronBrowser(guest);
        const read = (expression: string) => win.webContents.executeJavaScript(expression);
        for (const action of ["click", "type"] as const) {
          const selector = action === "click" ? "button" : "input";
          const snap = await driver.snapshot();
          const ref = snap.elements.find(
            (el) => el.name === (action === "click" ? "Fixture button" : "Fixture field"),
          )?.ref;
          assert.ok(ref);
          const point = await guest.executeJavaScript(
            `(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
          );
          const response = await runBrowserInput("pointer-fixture", action, async () =>
            JSON.stringify(
              action === "click" ? await driver.click(ref) : await driver.type(ref, "fixture"),
            ),
          );
          assert.ok(JSON.parse(response).ok, response);
          const locator = `document.querySelector('[data-browser-pointer="${action}"]')`;
          for (let i = 0; i < 35 && !(await read(`!!${locator}`)); ++i) await delay(20);
          const overlay = await read(
            `(()=>{const view=document.querySelector('webview').getBoundingClientRect();const p=${locator}?.getBoundingClientRect();return p?{x:p.x,y:p.y,viewX:view.x,viewY:view.y}:null})()`,
          );
          assert.ok(overlay, source + " " + action + " overlay missing");
          const expected = {
            x: overlay.viewX + (point.x * guestZoom) / hostZoom,
            y: overlay.viewY + (point.y * guestZoom) / hostZoom,
          };
          assert.ok(
            Math.abs(overlay.x - expected.x) < 2 && Math.abs(overlay.y - expected.y) < 2,
            JSON.stringify({ source, action, expected, overlay }),
          );
          await delay(50);
          const capture = await win.webContents.capturePage();
          const screenshot = capture.resize({ width: win.getContentSize()[0] });
          const { width } = screenshot.getSize();
          const bitmap = screenshot.toBitmap();
          const cx = Math.round(expected.x * hostZoom),
            cy = Math.round(expected.y * hostZoom);
          let ink = 0;
          for (let y = cy; y < cy + 15; y++)
            for (let x = cx; x < cx + 13; x++) {
              const offset = 4 * (y * width + x);
              if (bitmap[offset] < 65 && bitmap[offset + 1] < 65 && bitmap[offset + 2] < 65) ink++;
            }
          assert.ok(
            ink >= 5,
            `${source} ${action}: missing pointer in screenshot at ${cx},${cy} (${ink})`,
          );
          const guestCapture = (await guest.capturePage()).resize({
            width: Math.round(
              (await read("document.querySelector('webview').getBoundingClientRect().width")) *
                hostZoom,
            ),
          });
          const guestBytes = guestCapture.toBitmap();
          const center =
            4 *
            (Math.round(point.y * guestZoom) * guestCapture.getSize().width +
              Math.round(point.x * guestZoom));
          assert.ok(
            guestBytes[center] > 120 && guestBytes[center + 1] > 120,
            "the guest screenshot includes the overlay",
          );
          if (evidenceDir)
            writeFileSync(join(evidenceDir, source + "-" + action + ".png"), screenshot.toPNG(), {
              flag: "wx",
            });
          control.stopInput("fixture");
          for (let i = 0; i < 20 && (await read(`!!${locator}`)); i++) await delay(20);
          assert.equal(await read(`!!${locator}`), false);
          control.resumeInput("fixture");
          results.push({ source, action, x: cx, y: cy, inkPixels: ink, guestZoom, hostZoom });
        }
      } finally {
        if (guest && !guest.isDestroyed()) releaseElectronBrowser(guest);
        win.destroy();
      }
    }
    return results;
  } finally {
    dispose();
    installBrowserInputControl(undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
