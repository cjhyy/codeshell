import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserWindow } from "electron";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { forgetSession, registerSessionBucket } from "../src/main/browser-driver/active-guest.js";
import { readBrowserActivity } from "../src/main/browser-runtime/activity.js";
import {
  forgetBrowserRun,
  interactiveBrowserBridgeForSession,
  interactiveBrowserRuntimeOwner,
} from "../src/main/browser-runtime/dispatch.js";
import { browserRuntime } from "../src/main/browser-runtime/runtime.js";
import { browserTakeovers } from "../src/main/browser-runtime/takeover.js";

export async function checkBrowserHandoff() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      "<title>Local handoff</title><button onclick=\"this.textContent='Manual step complete'\">Manual step</button>",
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
    return { returned: true, cancelledOnClose: true, ownerOnlyJpeg: true };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
