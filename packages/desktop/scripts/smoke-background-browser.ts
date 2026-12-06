import { checkTakeoverCard } from "./check-takeover-card.js";
import { checkPanelPointer } from "./check-panel-pointer.js";
import { checkBrowserDownloads } from "./check-browser-downloads.js";
import { checkBrowserHandoff } from "./check-browser-handoff.js";
import { checkPageDialogs } from "./check-page-dialogs.js";
/**
 * Real-Electron smoke for the unattended browser path.
 *
 * This is intentionally not part of `bun test`: it needs Electron's Chromium.
 * `bun run smoke:background-browser` bundles this entry, launches a hidden
 * BrowserWindow, navigates to a local page, observes its a11y tree, and captures
 * a real CDP screenshot.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { defaultLaunchCandidates } from "../src/main/browser-runtime/legacy-chromium.js";
import {
  defaultBrowserRuntimeProfilesRoot,
  browserRuntimeProfilePath,
} from "../src/main/browser-runtime/profile.js";
import { randomUUID } from "node:crypto";
import {
  AutomationBrowsers,
  partitionForAutomation,
} from "../src/main/browser-runtime/automation-browser.js";
import { createServer } from "node:http";
import { app, BrowserWindow, session, type WebContents } from "electron";
import { driverFor } from "../src/main/browser-driver/electron-cdp.js";
import {
  BackgroundBrowserRuntime,
  backgroundBrowserPartition,
} from "../src/main/browser-driver/background-runtime.js";
import {
  handleBrowserAction,
  type BrowserActionRequest,
} from "../src/main/browser-driver/automation-host.js";

async function listen(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = createServer((request, response) => {
    if (request.url === "/dialog-panel") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        '<webview partition="dialog-panel" src="/" style="width:700px;height:450px"></webview>',
      );
      return;
    }
    if (request.url === "/old-account") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        '<main id="status"></main><script>statusText=document.getElementById("status");statusText.textContent=' +
          JSON.stringify(request.headers.cookie === "fixture=previous" ? "signed in " : "guest ") +
          '+(localStorage.getItem("legacy-pref") || "no preference")</script>',
      );
      return;
    }
    if (request.url === "/account") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        "<main>" +
          (request.headers.cookie === "fixture=first" ? "first account" : "guest account") +
          "</main>",
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html>
      <html>
        <head><title>Background Browser Smoke</title></head>
        <body style="margin:0;background:#10233f;color:white;font:24px sans-serif">
          <main style="padding:48px">
            <button aria-label="Background browser ready">Background browser ready</button>
            <input aria-label="Shortcut fixture" value="Sample text" />
            <div style="margin-top:24px;width:320px;height:180px;background:#ff6b35"></div>
          </main>
          <script>
            window.copyEvents = 0;
            document.addEventListener('copy', (event) => {
              // Verify the browser editing command without changing the user's clipboard.
              event.preventDefault();
              window.copyEvents += 1;
            });
          </script>
        </body>
      </html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("smoke server has no TCP address");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

async function main(): Promise<void> {
  // Reclamation intentionally closes the only window before this smoke reopens it.
  app.on("window-all-closed", () => undefined);
  const home = process.env.CODESHELL_BROWSER_SMOKE_HOME;
  if (!home) throw new Error("Launch this test using smoke:background-browser");
  const userData = join(home, "electron");
  mkdirSync(userData);
  app.setPath("home", home);
  app.setPath("userData", userData);
  app.setPath("sessionData", userData);
  await app.whenReady();
  if (process.argv.includes("--handoff-host")) {
    try {
      console.log(JSON.stringify(await checkBrowserHandoff()));
    } finally {
      app.quit();
    }
    return;
  }
  if (process.argv.includes("--takeover-card")) {
    try {
      console.log(JSON.stringify(await checkTakeoverCard(home)));
    } finally {
      app.quit();
    }
    return;
  }
  if (process.argv.includes("--panel-pointer")) {
    const evidenceDir = process.argv
      .find((arg) => arg.startsWith("--evidence-dir="))
      ?.slice("--evidence-dir=".length);
    try {
      console.log(JSON.stringify(await checkPanelPointer(home, evidenceDir)));
    } finally {
      app.quit();
    }
    return;
  }
  if (process.argv.includes("--downloads")) {
    try { console.log(JSON.stringify(await checkBrowserDownloads(home))); }
    finally { app.quit(); }
    return;
  }
  const page = await listen();
  const scheduler = new AutomationBrowsers();
  const firstJob = randomUUID();
  const secondJob = randomUUID();
  const testSignal = new AbortController().signal;
  try {
    const oldJob = randomUUID();
    const profile = browserRuntimeProfilePath(
      defaultBrowserRuntimeProfilesRoot(home),
      "automation:" + oldJob,
    );
    const [candidate] = defaultLaunchCandidates();
    if (!candidate) throw new Error("The previous Chromium is required for migration acceptance");
    const previous = await chromium.launchPersistentContext(profile, {
      headless: true,
      ...(candidate.channel
        ? { channel: candidate.channel }
        : { executablePath: candidate.executablePath }),
    });
    try {
      const previousPage = await previous.newPage();
      await previousPage.goto(page.url);
      await previousPage.evaluate(() => localStorage.setItem("legacy-pref", "saved preference"));
      await previous.addCookies([
        {
          url: page.url,
          name: "fixture",
          value: "previous",
          httpOnly: true,
          expires: Math.floor(Date.now() / 1000) + 3600,
        },
      ]);
    } finally {
      await previous.close();
    }
    for (const [id, expected] of [
      [oldJob, "signed in saved preference"],
      [secondJob, "guest no preference"],
      [oldJob, "signed in saved preference"],
    ] as const) {
      const token = await scheduler.open(id);
      try {
        const act = (request: BrowserActionRequest) =>
          scheduler.act({ token, request }, testSignal);
        await act({ action: "navigate", url: page.url + "old-account" });
        const result = await act({ action: "readContent" });
        if (!result.text?.includes(expected))
          throw new Error("Previous automation account or web storage did not survive migration");
      } finally {
        scheduler.close(token);
      }
    }
    await session.fromPartition(partitionForAutomation(firstJob)).cookies.set({
      url: page.url,
      name: "fixture",
      value: "first",
    });
    for (const job of [firstJob, secondJob, firstJob]) {
      const token = await scheduler.open(job);
      const action = (request: BrowserActionRequest) =>
        scheduler.act({ token, request }, testSignal);
      const loaded = await action({ action: "navigate", url: page.url + "account" });
      const content = await action({ action: "readContent" });
      if (
        !loaded.ok ||
        !content.text.includes(job === firstJob ? "first account" : "guest account")
      )
        throw new Error("Unattended browser used the wrong account");
      if ((await action({ action: "requestTakeover" })).code !== "NEEDS_HUMAN")
        throw new Error("Unattended browser failed to report required human input");
      scheduler.close(token);
      await action({ action: "snapshot" }).then(
        () => {
          throw new Error("Expired run still owns a browser");
        },
        () => undefined,
      );
    }
  } finally {
    scheduler.disconnect();
    for (const job of [firstJob, secondJob])
      await session.fromPartition(partitionForAutomation(job)).clearStorageData();
  }
  let contents: WebContents | undefined;
  const runtime = new BackgroundBrowserRuntime({
    idleTtlMs: 1_000,
    deps: {
      createDriver: (webContents) => {
        contents = webContents;
        return driverFor(webContents);
      },
    },
  });
  const owner = {
    ownerId: "smoke",
    partition: backgroundBrowserPartition("smoke"),
  };
  let lease = runtime.acquire(owner);
  let panelOpened = false;
  const act = async <T>(request: BrowserActionRequest): Promise<T> =>
    JSON.parse(
      await handleBrowserAction(request, {
        activeGuest: () => null,
        backgroundBridge: lease.bridge,
        policy: () => ({ allowedDomains: [] }),
        openPanel: async () => {
          panelOpened = true;
          return false;
        },
      }),
    ) as T;

  try {
    const navigated = await act<{ ok: boolean; detail?: string }>({
      action: "navigate",
      url: page.url,
    });
    if (!navigated.ok) throw new Error(navigated.detail || "navigation failed");
    const loaded = await act<{ ok: boolean; detail?: string }>({
      action: "waitForLoad",
      timeoutMs: 10_000,
    });
    if (!loaded.ok) throw new Error(loaded.detail || "page did not load");

    const snapshot = await act<Awaited<ReturnType<typeof lease.bridge.snapshot>>>({
      action: "snapshot",
    });
    if (!snapshot.elements.some((element) => element.name === "Background browser ready")) {
      throw new Error("a11y snapshot did not contain the smoke button");
    }
    const input = snapshot.elements.find((element) => element.name === "Shortcut fixture");
    if (!input) throw new Error("a11y snapshot did not contain the shortcut input");
    const selected = await lease.bridge.pressKey("ControlOrMeta+a", input.ref);
    const selection = await contents!.executeJavaScript(`(() => {
      const input = document.querySelector('input');
      return { start: input.selectionStart, end: input.selectionEnd, length: input.value.length };
    })()`);
    if (!selected.ok || selection.start !== 0 || selection.end !== selection.length) {
      throw new Error("ControlOrMeta+a did not select the complete input");
    }
    if (process.platform === "darwin") {
      await lease.bridge.pressKey("Control+c");
      if ((await contents!.executeJavaScript("window.copyEvents")) !== 0) {
        throw new Error("literal Control+c was incorrectly converted into a macOS copy command");
      }
    }
    await lease.bridge.pressKey("ControlOrMeta+c");
    if ((await contents!.executeJavaScript("window.copyEvents")) !== 1) {
      throw new Error("ControlOrMeta+c did not trigger the browser copy command");
    }

    const screenshot = await act<Awaited<ReturnType<typeof lease.bridge.screenshot>>>({
      action: "screenshot",
    });
    if (
      !screenshot.ok ||
      screenshot.mediaType !== "image/jpeg" ||
      !screenshot.base64 ||
      screenshot.base64.length < 1_000
    ) {
      throw new Error(screenshot.detail || "hidden-window screenshot was empty");
    }
    if (panelOpened) throw new Error("background action unexpectedly opened the browser panel");

    const dialogs = await checkPageDialogs(page.url, contents!, lease.bridge);
    const [before] = await lease.bridge.listTabs();
    lease.release();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    lease = runtime.acquire(owner);
    const [closed] = await lease.bridge.listTabs();
    if (closed?.tabId !== before?.tabId || closed?.status !== "closed") {
      throw new Error("idle reclamation did not retain the closed task handle");
    }
    const stale = await lease.bridge.switchTab(before!.tabId);
    if (stale.ok || stale.code !== "TARGET_CLOSED") {
      throw new Error("reclaimed target did not request explicit recovery");
    }
    await lease.bridge.navigate(page.url);
    await lease.bridge.waitForLoad(10_000);
    const recovered = await lease.bridge.snapshot();
    const oldRef = await lease.bridge.click(input.ref);
    if (!oldRef.staleRef || recovered.snapshotId === snapshot.snapshotId) {
      throw new Error("old snapshot refs survived target recreation");
    }
    if ((await lease.bridge.listTabs())[0]?.tabId !== before!.tabId) {
      throw new Error("explicit recovery changed the task's logical tab handle");
    }

    // The user closing the revealed window is a stop: nothing in this run may
    // reopen it, however often the agent retries; the next run may.
    await lease.show();
    const revealed = contents && BrowserWindow.fromWebContents(contents);
    if (!revealed?.isVisible()) throw new Error("takeover did not reveal the task window");
    const closedByUser = new Promise<void>((resolve) => revealed.once("closed", () => resolve()));
    revealed.close();
    await closedByUser;
    const windowsAfterClose = BrowserWindow.getAllWindows().length;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const retried = await lease.bridge.navigate(page.url);
      if (retried.ok || retried.code !== "TARGET_CLOSED") {
        throw new Error("navigation reopened a window the user closed in this run");
      }
      if ((await lease.bridge.requestHumanTakeover!()).ok) {
        throw new Error("takeover reopened a window the user closed in this run");
      }
    }
    if (BrowserWindow.getAllWindows().length !== windowsAfterClose) {
      throw new Error("a retry created a browser window after the user closed it");
    }
    runtime.beginRun(owner.ownerId);
    if (!(await lease.bridge.navigate(page.url)).ok) {
      throw new Error("a new run could not reopen the closed task window");
    }

    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({
        ok: true,
        url: snapshot.url,
        elements: snapshot.elements.length,
        screenshotBytes: Math.floor((screenshot.base64.length * 3) / 4),
        runtime: runtime.stats(),
        automationAccountIsolation: true,
        previousJobLoginAndWebStorage: true,
        keyboardShortcut: true,
        dialogs,
        targetRecovery: true,
        userCloseStopsRun: true,
      }),
    );
  } finally {
    lease.release();
    runtime.closeAll();
    await page.close();
    app.quit();
  }
}

void main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error);
  app.exit(1);
});
