import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserBridge, BrowserResult } from "@cjhyy/code-shell-core";
import type { DownloadItem, WebContents } from "electron";
import {
  activateChildBrowserRuntime,
  cancelBrowserRunForSession,
  dispatchInteractiveBrowserRuntimeAction,
  forgetBrowserRun,
} from "../browser-runtime/dispatch.js";
import type { BrowserRuntimeLike } from "../browser-runtime/runtime.js";
import {
  releaseBrowserDownloads,
  saveBrowserDownload,
  withBrowserDownloads,
} from "./electron-download.js";
import { BrowserRequestEnded, browserInputSignal } from "./input-control.js";

const directories: string[] = [];
afterEach(() => {
  releaseBrowserDownloads("fixture-a");
  releaseBrowserDownloads("fixture-b");
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "ct6-test-"));
  directories.push(directory);
  const target = Object.assign(new EventEmitter(), { session: new EventEmitter() });
  class Item extends EventEmitter {
    path = "";
    cancellations = 0;
    received = 1;
    getFilename() {
      return "../fixture.bin";
    }
    getURL() {
      return "https://example.test/file";
    }
    getURLChain() {
      return [this.getURL()];
    }
    setSavePath(path: string) {
      this.path = path;
    }
    getTotalBytes() {
      return 42;
    }
    getReceivedBytes() {
      return this.received;
    }
    cancel() {
      this.cancellations++;
      this.emit("done", {}, "cancelled");
    }
  }
  const item = new Item();
  const abort = new AbortController();
  const begin = async (click: () => Promise<void>, required = true) =>
    JSON.parse(
      await withBrowserDownloads(
        "fixture-a",
        { action: required ? "download" : "click" },
        async () =>
          JSON.stringify(
            await saveBrowserDownload(
              target as unknown as WebContents,
              click,
              abort.signal,
              item.getURL(),
              required,
              directory,
            ),
          ),
      ),
    ) as BrowserResult;
  function send(sender: object = target, candidate: Item = item) {
    target.session.emit("will-download", {}, candidate as unknown as DownloadItem, sender);
  }
  return { directory, target, item, abort, begin, send };
}
const status = async (id: string, owner = "fixture-a", cancel = false) =>
  JSON.parse(
    await withBrowserDownloads(
      owner,
      { action: "downloadStatus", downloadId: id, cancelDownload: cancel },
      () => {
        throw new Error("Status must not open a tab");
      },
    ),
  ) as BrowserResult;

test("only an exact target and URL are adopted; abort after adoption preserves data and progress", async () => {
  const f = fixture();
  const started = await f.begin(async () => {
    f.send({});
    expect(f.item.path).toBe("");
    f.send();
    f.abort.abort();
  });
  const id = started.download!.id;
  expect(started.download).toMatchObject({
    filename: "fixture.bin",
    totalBytes: 42,
    state: "running",
  });
  expect((await status(id, "fixture-b", true)).ok).toBe(false);
  expect(f.item.cancellations).toBe(0);
  f.item.received = 12;
  f.item.emit("updated");
  expect((await status(id)).download?.receivedBytes).toBe(12);
  writeFileSync(f.item.path, Buffer.alloc(42));
  f.item.emit("done", {}, "completed");
  expect((await status(id)).download).toMatchObject({
    state: "completed",
    path: f.item.path,
    receivedBytes: 42,
  });
  releaseBrowserDownloads("fixture-a");
  expect(readdirSync(f.directory).length).toBe(1);
  expect((await status(id)).ok).toBe(false);
});

test("normal click registers a late download, failure removes partial files and returns no path", async () => {
  const f = fixture();
  const waiting = await f.begin(async () => {}, false);
  expect(waiting.pendingDownload).toBeString();
  f.send();
  const id = waiting.pendingDownload!;
  expect((await status(id)).download?.state).toBe("running");
  writeFileSync(f.item.path + ".crdownload", "partial");
  f.item.emit("done", {}, "interrupted");
  expect((await status(id)).download).toMatchObject({ state: "failed" });
  expect((await status(id)).download?.path).toBeUndefined();
  expect(readdirSync(f.directory)).toEqual([]);
});

test("user cancellation and session deletion close only their own transfer or pending matcher", async () => {
  const f = fixture();
  const first = await f.begin(async () => {
    f.send();
  });
  expect((await status(first.download!.id, "fixture-a", true)).download?.state).toBe("cancelled");
  expect(f.item.cancellations).toBe(1);
  const second = fixture();
  await second.begin(async () => {
    second.send();
  });
  releaseBrowserDownloads("fixture-b");
  expect(second.item.cancellations).toBe(0);
  releaseBrowserDownloads("fixture-a");
  expect(second.item.cancellations).toBe(1);
  const pending = fixture();
  await pending.begin(async () => {}, false);
  releaseBrowserDownloads("fixture-a");
  pending.send();
  expect(pending.item.path).toBe("");
});

test("a sent click's download is followed after its request ended; an unsent click has none", async () => {
  const ended = new BrowserRequestEnded();
  const sent = fixture();
  const { pendingDownload } = await sent.begin(async () => sent.abort.abort(ended), false);
  sent.send();
  expect((await status(pendingDownload!)).download?.state).toBe("running");

  const unsent = fixture();
  const click = async () => {
    unsent.abort.abort(ended);
    unsent.abort.signal.throwIfAborted();
  };
  await expect(unsent.begin(click, false)).rejects.toBe(ended);
  unsent.send();
  expect(unsent.item.path).toBe("");

  const stopped = fixture();
  await stopped.begin(async () => stopped.abort.abort(new Error("stopped")), false);
  stopped.send();
  expect(stopped.item.path).toBe("");
});

test.each([
  ["the Session's own tab", undefined],
  ["a child task's tab", { sourceSessionId: "child", bindingId: "run-1" }],
])("Stop gives up a download that has not begun, on %s", async (_tab, child) => {
  const f = fixture();
  const call = new AbortController();
  const click = async () => {
    // A stopped worker first withdraws the call, then reports the stop.
    call.abort();
    cancelBrowserRunForSession("session", runtime);
  };
  const bridge = {
    click: () =>
      saveBrowserDownload(
        f.target as unknown as WebContents,
        click,
        browserInputSignal()!,
        undefined,
        false,
        f.directory,
      ),
  } as unknown as BrowserBridge;
  const runtime: BrowserRuntimeLike = {
    acquire: async (options) => ({
      ...options,
      backendKind: "in-app",
      canReveal: true,
      bridge,
      show: async () => {},
      hide() {},
      release() {},
    }),
    close() {},
    closeAll() {},
  };
  if (child) activateChildBrowserRuntime("session", child);
  try {
    const request = { action: "click", ref: "e1" } as const;
    await dispatchInteractiveBrowserRuntimeAction(
      "session",
      request,
      runtime,
      child,
      undefined,
      call.signal,
    );
    f.send();
    expect(f.item.path).toBe("");
  } finally {
    forgetBrowserRun("session");
  }
});

test("a delayed action cannot start a transfer after its session was removed", async () => {
  const f = fixture();
  let proceed!: () => void;
  const ready = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  const pending = withBrowserDownloads("fixture-a", { action: "click" }, async () => {
    await ready;
    return JSON.stringify(
      await saveBrowserDownload(
        f.target as unknown as WebContents,
        async () => {
          f.send();
        },
        f.abort.signal,
        undefined,
        true,
        f.directory,
      ),
    );
  });
  releaseBrowserDownloads("fixture-a");
  proceed();
  await expect(pending).rejects.toThrow();
  expect(f.item.path).toBe("");
});
