import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app } from "electron";
import { BUILTIN_TOOLS } from "@cjhyy/code-shell-core";
import { backgroundJobRegistry, notificationQueue } from "@cjhyy/code-shell-core/internal";
import {
  beginBrowserRunForSession,
  cancelBrowserRunForSession,
  forgetBrowserRun,
  interactiveBrowserBridgeForSession,
  interactiveBrowserRuntimeOwner,
} from "../src/main/browser-runtime/dispatch.js";
import { registerSessionBucket, forgetSession } from "../src/main/browser-driver/active-guest.js";
import { browserRuntime } from "../src/main/browser-runtime/runtime.js";

/** Run in a disposable Electron profile with real Chromium downloads and no provider traffic. */
export async function checkBrowserDownloads(home: string) {
  const directory = join(home, "downloads");
  mkdirSync(directory);
  app.setPath("downloads", directory);
  const chunk = Buffer.alloc(64 * 1024, 42);
  const chunks = 64;
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<a href="/slow">Long file</a> <a href="/small">Small file</a> <button onclick="this.textContent=\'Finished other work\'">Other work</button>',
      );
      return;
    }
    const small = req.url === "/small";
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="fixture.bin"',
      "content-length": small ? chunk.length : chunk.length * chunks,
    });
    if (small) {
      res.end(chunk);
      return;
    }
    let written = 1;
    res.write(chunk);
    const timer = setInterval(() => {
      if (++written === chunks) res.end(chunk);
      else res.write(chunk);
    }, 760);
    res.once("close", () => clearInterval(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sessionId = "ct6-download-fixture";
  registerSessionBucket(sessionId, sessionId);
  const bridge = interactiveBrowserBridgeForSession(sessionId);
  const other = interactiveBrowserBridgeForSession("ct6-other-fixture");
  const builtin = BUILTIN_TOOLS.find((tool) => tool.definition.name === "browser_act")!;
  const act = async (action: string, args: Record<string, unknown>) => {
    const out = await builtin.executeOnInteractiveHost!(
      { action, ...args },
      { cwd: home, sessionId, browser: bridge },
    );
    assert.ok(out.ok, out.ok ? undefined : out.error);
    return out.result ?? "";
  };
  const ref = async (name: string) => {
    const snap = await bridge.snapshot();
    const element = snap.elements.find((e) => e.name === name);
    assert.ok(element, JSON.stringify(snap));
    return element.ref;
  };
  try {
    const opened = await bridge.navigate(`http://127.0.0.1:${address.port}/`);
    assert.ok(opened.ok, JSON.stringify(opened));
    const small = await act("download", { ref: await ref("Small file") });
    assert.match(small, /^Downloaded to /);
    const smallPath = small.slice("Downloaded to ".length);
    assert.deepEqual(readFileSync(smallPath), chunk);
    const start = Date.now();
    const receipt = await act("click", { ref: await ref("Long file") });
    assert.match(receipt, /Download [a-f0-9-]+ .*running/);
    const id = receipt.split(" ")[1];
    assert.equal((await other.downloadStatus!(id, 0, true)).ok, false);
    const jobId = "browser-download-" + id;
    assert.equal(backgroundJobRegistry.get(jobId)?.status, "running");
    assert.match(await act("click", { ref: await ref("Other work") }), /Clicked/);
    await ref("Finished other work");
    cancelBrowserRunForSession(sessionId);
    assert.equal((await bridge.downloadStatus!(id)).download?.state, "running");
    beginBrowserRunForSession(sessionId);
    const cancelled = await bridge.download!(await ref("Long file"));
    assert.equal(cancelled.download?.state, "running");
    assert.equal(
      (await bridge.downloadStatus!(cancelled.download!.id, 3000, true)).download?.state,
      "cancelled",
    );
    // Chromium must finish the transfer even if the idle target is reclaimed.
    browserRuntime.close(interactiveBrowserRuntimeOwner(sessionId));
    const deadline = start + 90_000;
    let done = await bridge.downloadStatus!(id);
    while (done.download?.state === "running" && Date.now() < deadline)
      done = await bridge.downloadStatus!(id, 10_000);
    assert.equal(done.download?.state, "completed", JSON.stringify(done));
    assert.ok(Date.now() - start > 45_000);
    const path = done.download!.path!;
    assert.equal(dirname(dirname(path)), directory);
    assert.notEqual(dirname(path), dirname(smallPath));
    const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const sha256 = digest(readFileSync(path));
    assert.equal(sha256, digest(Buffer.concat(Array(chunks).fill(chunk))));
    for (let i = 0; i < 20 && !notificationQueue.getSnapshot(sessionId).length; ++i)
      await delay(100);
    assert.equal(backgroundJobRegistry.get(jobId)?.status, "completed");
    assert.ok(JSON.stringify(notificationQueue.getSnapshot(sessionId)).includes(path));
    assert.equal(notificationQueue.getSnapshot("ct6-other-fixture").length, 0);
    beginBrowserRunForSession(sessionId);
    const reopened = await bridge.navigate(`http://127.0.0.1:${address.port}/`);
    assert.ok(reopened.ok, JSON.stringify(reopened));
    const ending = await bridge.download!(await ref("Long file"));
    assert.equal(ending.download?.state, "running");
    forgetBrowserRun(sessionId);
    assert.equal((await bridge.downloadStatus!(ending.download!.id)).ok, false);
    for (let i = 0; i < 30 && readdirSync(directory).length !== 2; ++i) await delay(100);
    assert.deepEqual(
      readdirSync(directory).sort(),
      [basename(dirname(smallPath)), basename(dirname(path))].sort(),
    );
    return {
      elapsedMs: Date.now() - start,
      bytes: done.download!.receivedBytes,
      sha256,
      sessionNotified: true,
    };
  } finally {
    forgetBrowserRun(sessionId);
    backgroundJobRegistry.dropForSession(sessionId);
    notificationQueue.reset(sessionId);
    forgetSession(sessionId);
    browserRuntime.closeAll();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
