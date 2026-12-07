import { afterEach, expect, test } from "bun:test";
import type { BrowserBridge, BrowserDownloadReceipt, BrowserResult } from "../browser-bridge.js";
import { browserActTool } from "./browser-tools.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { notificationQueue } from "./agent-notifications.js";
import { browserFollowLimits } from "./browser-follow.js";

const sessionId = "ct6-tool-test";
afterEach(() => {
  backgroundJobRegistry.dropForSession(sessionId);
  notificationQueue.reset(sessionId);
});

test("recovering a lost click acknowledgement follows the same transfer without another click", async () => {
  let clicks = 0;
  let receipt: BrowserDownloadReceipt;
  let complete!: (result: BrowserResult) => void;
  const terminal = new Promise<BrowserResult>((resolve) => {
    complete = resolve;
  });
  let reads = 0;
  const browser = {
    async click(_ref, id) {
      clicks++;
      receipt = {
        id: id!,
        filename: "fixture.bin",
        state: "running",
        receivedBytes: 12,
        totalBytes: 30,
      };
      return { ok: false, detail: "reply timed out" };
    },
    async downloadStatus(id) {
      expect(id).toBe(receipt.id);
      if (++reads === 1) return { ok: true, download: receipt };
      return terminal;
    },
  } as Partial<BrowserBridge> as BrowserBridge;
  const answer = await browserActTool({ action: "click", ref: "e1" }, { browser, sessionId });
  expect(answer).toContain("Error");
  expect(clicks).toBe(1);
  const key = "browser-download-" + receipt!.id;
  expect(backgroundJobRegistry.get(key)?.progress?.summary).toContain("12/30 bytes");
  complete({
    ok: true,
    download: { ...receipt!, state: "completed", receivedBytes: 30, path: "/tmp/host-fixture.bin" },
  });
  await Bun.sleep(0);
  expect(backgroundJobRegistry.get(key)?.status).toBe("completed");
  expect(JSON.stringify(notificationQueue.getSnapshot(sessionId))).toContain(
    "/tmp/host-fixture.bin",
  );
  expect(clicks).toBe(1);
});

test("a step batch preserves completed download receipts, including on a later failed step", async () => {
  const browser = {
    click: async (ref) =>
      ref === "missing"
        ? { ok: false, staleRef: true }
        : {
            ok: true,
            download: {
              id: "file",
              state: "completed",
              filename: "small",
              path: "/Downloads/small",
              receivedBytes: 3,
            },
          },
  } as Partial<BrowserBridge> as BrowserBridge;
  for (const second of ["yes", "missing"]) {
    const reply = await browserActTool(
      {
        action: "steps",
        steps: [
          { action: "click", ref: "first" },
          { action: "click", ref: second },
        ],
      },
      { browser },
    );
    expect(reply).toContain("Downloaded to /Downloads/small");
    expect(reply).toContain(second === "yes" ? "Completed 2/2" : "Stopped after 1/2");
  }
});

test("polling and cancellation use the receipt even after the selected tab is closed", async () => {
  const calls: unknown[] = [];
  const browser = {
    async downloadStatus(id, ms, cancel) {
      calls.push([id, ms, cancel]);
      return {
        ok: true,
        download: {
          id,
          filename: "data",
          receivedBytes: 1,
          state: cancel ? "cancelled" : "running",
        },
      };
    },
    switchTab: async () => {
      throw new Error("download status must not acquire a page");
    },
  } as Partial<BrowserBridge> as BrowserBridge;
  for (const action of ["download_status", "wait_download", "cancel_download"])
    expect(
      await browserActTool({ action, downloadId: "d", tabId: "closed" }, { browser }),
    ).toContain("Download d");
  expect(calls).toEqual([
    ["d", 0, false],
    ["d", 15_000, false],
    ["d", 3_000, true],
  ]);
});

test("a transient status failure does not end download tracking", async () => {
  const realSleep = browserFollowLimits.sleep;
  browserFollowLimits.sleep = async () => {};
  try {
    let reads = 0;
    let receipt!: BrowserDownloadReceipt;
    const browser = {
      async click(_ref, id) {
        receipt = { id: id!, filename: "big.iso", state: "running", receivedBytes: 1 };
        return { ok: true, download: receipt };
      },
      async downloadStatus() {
        reads++;
        if (reads === 1) return { ok: false, failure: "timed_out", detail: "host timeout" };
        if (reads === 2) throw new Error("pipe closed");
        return { ok: true, download: { ...receipt, state: "completed", path: "/tmp/big.iso" } };
      },
    } as Partial<BrowserBridge> as BrowserBridge;
    await browserActTool({ action: "click", ref: "e1" }, { browser, sessionId });
    for (let i = 0; i < 20; i++) await Bun.sleep(0);
    expect(reads).toBe(3);
    expect(backgroundJobRegistry.get("browser-download-" + receipt.id)?.status).toBe("completed");
    expect(JSON.stringify(notificationQueue.getSnapshot(sessionId))).toContain("/tmp/big.iso");
  } finally {
    browserFollowLimits.sleep = realSleep;
  }
});
