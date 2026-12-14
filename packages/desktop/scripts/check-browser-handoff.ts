import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserWindow } from "electron";
import { createToolRegistryHarness, sessionsRoot } from "@cjhyy/code-shell-core";
import {
  browserPartitionForBucket,
  forgetSession,
  registerGuest,
  registerSessionBucket,
} from "../src/main/browser-driver/active-guest.js";
import { readBrowserActivity } from "../src/main/browser-runtime/activity.js";
import { builtInTabClaimBackend } from "../src/main/browser-runtime/built-in-handoff.js";
import {
  forgetBrowserRun,
  interactiveBrowserBridgeForSession,
  interactiveBrowserRuntimeOwner,
} from "../src/main/browser-runtime/dispatch.js";
import { browserRuntime } from "../src/main/browser-runtime/runtime.js";
import { browserTakeovers } from "../src/main/browser-runtime/takeover.js";

async function checkExplicitTabSelection(url: string) {
  const owner = "synthetic-browser-owner";
  const foreign = "synthetic-browser-foreign";
  const windows: BrowserWindow[] = [];
  const open = async (sessionId: string, label: string, active: boolean) => {
    const partition = browserPartitionForBucket(sessionId);
    const win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true } });
    windows.push(win);
    await win.loadURL(url + "?tab=" + label);
    registerGuest({
      guest: win.webContents,
      bucket: sessionId,
      partition,
      windowId: win.id,
      source: "panel",
      active,
    });
    return { id: String(win.webContents.id), win };
  };
  registerSessionBucket(owner, owner);
  registerSessionBucket(foreign, foreign);
  try {
    const { id: viewed } = await open(owner, "viewed", true);
    const { id: exact, win: selectedWindow } = await open(owner, "exact", false);
    const { id: foreignTab } = await open(foreign, "foreign", true);
    const bridge = interactiveBrowserBridgeForSession(owner);
    const tabs = await bridge.listTabs();
    assert.equal(tabs.find((tab) => tab.tabId === viewed)?.focused, true);
    assert(tabs.some((tab) => tab.tabId === exact && tab.placement === "panel"));
    assert(!tabs.some((tab) => tab.tabId === foreignTab));
    assert((await bridge.switchTab(exact)).ok);
    const snapshot = await bridge.snapshot();
    assert.equal(snapshot.url, url + "?tab=exact");
    assert.equal((await bridge.switchTab(foreignTab)).ok, false);
    assert.equal((await bridge.snapshot()).url, snapshot.url);
    const registry = createToolRegistryHarness({
      builtinTools: ["browser_act"],
      overrides: { browser: bridge },
    });
    const edit = (action: string, ref: string, text: string) =>
      registry.execute("browser_act", { action, ref, text });
    const readInput = () =>
      selectedWindow.webContents.executeJavaScript("document.querySelector('input').value");
    const inputRef = async () => {
      const ref = (await bridge.snapshot()).elements.find(
        (item) => item.name === "Fixture text",
      )?.ref;
      assert(ref);
      return ref;
    };
    const retired = await edit("type", await inputRef(), "unexpected");
    console.log(JSON.stringify({ retiredAction: retired.error ?? retired.result, field: await readInput() }));
    assert.match(String(retired.error ?? retired.result), /unknown action|validation/i);
    assert.equal(await readInput(), "initial");
    assert.match(String((await edit("set_value", await inputRef(), "replacement")).result), /Typed into/);
    assert.equal(await readInput(), "replacement");
    await edit("set_value", await inputRef(), "");
    assert.match(String((await edit("type_text", await inputRef(), "literal")).result), /Inserted text/);
    assert.equal(await readInput(), "literal");
    assert(builtInTabClaimBackend.revoke(owner));
    const ref = snapshot.elements.find((element) => element.name === "Manual step")?.ref;
    assert(ref);
    const blocked = await bridge.click(ref);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "NEEDS_HUMAN");
    assert.equal(
      await selectedWindow.webContents.executeJavaScript("document.querySelector('button').textContent"),
      "Manual step",
    );
  } finally {
    builtInTabClaimBackend.clearSession(owner);
    forgetBrowserRun(owner);
    browserRuntime.close(interactiveBrowserRuntimeOwner(owner));
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
    forgetSession(owner);
    forgetSession(foreign);
  }
}

export async function checkBrowserHandoff() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      '<title>Local handoff</title><input aria-label="Fixture text" value="initial">' +
      "<button onclick=\"this.textContent='Manual step complete'\">Manual step</button>",
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/`;
  try {
    for (const action of ["return", "close"] as const) {
      const sessionId = `handoff-${randomUUID()}`;
      const ownerId = interactiveBrowserRuntimeOwner(sessionId);
      const id = randomUUID();
      await mkdir(join(sessionsRoot(), sessionId), { recursive: true });
      registerSessionBucket(sessionId, sessionId);
      const bridge = interactiveBrowserBridgeForSession(sessionId);
      try {
        assert.ok((await bridge.forActivity!(id).navigate(`${url}?fixture=private`)).ok);
        const before = await bridge.snapshot();
        const old = before.elements.find((element) => element.name === "Manual step");
        assert.ok(old);
        if (action === "return") {
          let activity = await readBrowserActivity(sessionId, [id]);
          for (let retry = 0; !activity?.thumbnail && retry < 60; retry++) {
            await delay(50);
            activity = await readBrowserActivity(sessionId, [id]);
          }
          assert.equal(activity?.url, url);
          assert.ok(activity.thumbnail?.startsWith("/9j/"));
          assert.equal(await readBrowserActivity("other-session", [id]), null);
        }
        const waiting = await bridge.requestHumanTakeover!(id, "login");
        assert.equal(waiting.takeover?.state, "waiting");
        assert.equal((await bridge.click(old.ref)).ok, false);
        assert.equal(await browserTakeovers.present("other-session", id, "return"), null);
        const lease = await browserRuntime.acquire({
          ownerId,
          profileId: sessionId,
          visibility: "hidden",
        });
        await lease.bridge.listTabs();
        const target = lease.takeoverContents?.();
        lease.release();
        assert.ok(target);
        const settlement = bridge.takeoverStatus!(id, 5000);
        if (action === "return") {
          await browserTakeovers.present(sessionId, id, "open");
          await target.executeJavaScript("document.querySelector('button').click()");
          assert.equal(
            (await browserTakeovers.present(sessionId, id, "return"))?.state,
            "returned",
          );
          const returned = await settlement;
          assert.equal(returned.takeover?.state, "returned");
          assert.ok(
            returned.resumedSnapshot?.elements.some((item) => item.name === "Manual step complete"),
          );
          assert.equal((await bridge.click(old.ref)).ok, false);
        } else {
          const window = BrowserWindow.fromWebContents(target);
          assert.ok(window);
          window.close();
          assert.equal((await settlement).takeover?.state, "cancelled");
        }
      } finally {
        forgetBrowserRun(sessionId);
        browserRuntime.close(ownerId);
        forgetSession(sessionId);
      }
    }
    await checkExplicitTabSelection(url);
    return {
      returned: true, cancelledOnClose: true, ownerOnlyJpeg: true,
      explicitPanelSelection: true, canonicalFieldActions: true,
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
