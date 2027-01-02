import { afterEach, expect, test } from "bun:test";
import type { BrowserBridge, BrowserResult, BrowserTakeoverReceipt } from "../browser-bridge.js";
import { reattachBrowserWork, requestBrowserTakeover } from "./browser-takeover.js";
import { browserFollowLimits } from "./browser-follow.js";
import { backgroundJobHistory } from "./background-job-history.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { notificationQueue } from "./agent-notifications.js";
const session = "takeover-worker-fixture";
afterEach(() => {
  backgroundJobRegistry.dropForSession(session);
  backgroundJobHistory.dropForSession(session);
  notificationQueue.reset(session);
});

test("lost handoff acknowledgement recovers the existing tab and notifies only its owning session", async () => {
  let requests = 0;
  let receipt!: BrowserTakeoverReceipt;
  let complete!: (value: BrowserResult) => void;
  const returned = new Promise<BrowserResult>((resolve) => {
    complete = resolve;
  });
  const bridge = {
    requestHumanTakeover: async (id: string) => {
      requests++;
      receipt = {
        id,
        reason: "login",
        state: "waiting",
        title: "Fixture",
        url: "https://example.test",
      };
      return { ok: false, detail: "host timeout" };
    },
    takeoverStatus: async (id: string, waitMs: number) => {
      expect(id).toBe(receipt.id);
      return waitMs ? returned : { ok: true, takeover: receipt };
    },
  } as unknown as BrowserBridge;
  expect(await requestBrowserTakeover(bridge, session, "login")).toContain(receipt.id);
  expect(requests).toBe(1);
  complete({
    ok: true,
    takeover: { ...receipt, state: "returned" },
    resumedSnapshot: {
      url: "https://example.test/done",
      elements: [{ ref: "s2:e1", role: "button", name: "Continue manually" }],
    },
  });
  await Bun.sleep(0);
  expect(backgroundJobRegistry.get("browser-handoff-" + receipt.id)?.status).toBe("completed");
  expect(JSON.stringify(notificationQueue.getSnapshot(session))).toContain("Continue manually");
  expect(JSON.stringify(notificationQueue.getSnapshot("elsewhere"))).not.toContain(
    "Continue manually",
  );
});

const realLimits = { ...browserFollowLimits };
function fakeClock() {
  let now = 0;
  browserFollowLimits.now = () => now;
  browserFollowLimits.sleep = async (ms) => {
    now += ms;
  };
  return { advance: (ms: number) => (now += ms) };
}
afterEach(() => Object.assign(browserFollowLimits, realLimits));
const waitingReceipt = (id: string): BrowserTakeoverReceipt => ({
  id,
  reason: "login",
  state: "waiting",
  title: "Fixture",
  url: "https://example.test",
});
const flush = async () => {
  for (let i = 0; i < 20; i++) await Bun.sleep(0);
};

test("a failed status read is retried instead of ending the handoff as failed", async () => {
  fakeClock();
  let reads = 0;
  let id = "";
  const bridge = {
    requestHumanTakeover: async (takeoverId: string) => {
      id = takeoverId;
      return { ok: true, takeover: waitingReceipt(takeoverId) };
    },
    takeoverStatus: async () => {
      reads++;
      if (reads === 1) throw new Error("worker pipe hiccup");
      if (reads === 2) return { ok: false, failure: "timed_out", detail: "host timeout" };
      return {
        ok: true,
        takeover: { ...waitingReceipt(id), state: "returned" },
        resumedSnapshot: { url: "https://example.test/in", elements: [] },
      };
    },
  } as unknown as BrowserBridge;
  await requestBrowserTakeover(bridge, session, "login");
  await flush();
  expect(reads).toBe(3);
  expect(backgroundJobRegistry.get("browser-handoff-" + id)?.status).toBe("completed");
  expect(JSON.stringify(notificationQueue.getSnapshot(session))).toContain("returned the browser");
});

test("a handoff nobody returns expires with an explicit notice and is cancelled at the host", async () => {
  const clock = fakeClock();
  browserFollowLimits.takeoverLifetimeMs = 60_000;
  const cancels: string[] = [];
  let id = "";
  const bridge = {
    requestHumanTakeover: async (takeoverId: string) => {
      id = takeoverId;
      return { ok: true, takeover: waitingReceipt(takeoverId) };
    },
    takeoverStatus: async (takeoverId: string, waitMs: number, cancel?: boolean) => {
      if (cancel) {
        cancels.push(takeoverId);
        return { ok: true, takeover: { ...waitingReceipt(takeoverId), state: "cancelled" } };
      }
      clock.advance(waitMs);
      return { ok: true, takeover: waitingReceipt(takeoverId) };
    },
  } as unknown as BrowserBridge;
  await requestBrowserTakeover(bridge, session, "login");
  await flush();
  expect(cancels).toEqual([id]);
  expect(backgroundJobRegistry.get("browser-handoff-" + id)?.status).toBe("failed");
  expect(JSON.stringify(notificationQueue.getSnapshot(session))).toContain("expired");
});

test("cancelling the background wait records its end without waking a run", async () => {
  let id = "";
  let cancelled = false;
  const gone = Promise.withResolvers<void>();
  const bridge = {
    requestHumanTakeover: async (takeoverId: string) => {
      id = takeoverId;
      return { ok: true, takeover: waitingReceipt(takeoverId) };
    },
    takeoverStatus: async (_id: string, _waitMs: number, cancel?: boolean) => {
      if (cancel) {
        cancelled = true;
        gone.resolve();
      } else await gone.promise;
      return {
        ok: true,
        takeover: { ...waitingReceipt(id), state: cancelled ? "cancelled" : "waiting" },
      };
    },
  } as unknown as BrowserBridge;
  await requestBrowserTakeover(bridge, session, "login");
  await flush();
  const key = "browser-handoff-" + id;
  expect(await backgroundJobRegistry.cancel(key, undefined, "panel")).toBe(true);
  await flush();
  const results = notificationQueue.getSnapshot(session);
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    kind: "result",
    delivery: "observe-only",
    payload: { workId: key, browserWork: { kind: "handoff", id }, status: "cancelled" },
  });
  expect(notificationQueue.hasWakeableResults(session)).toBe(false);
});

test("a host that stops answering ends the wait with a notice, never silence", async () => {
  fakeClock();
  let id = "";
  const bridge = {
    requestHumanTakeover: async (takeoverId: string) => {
      id = takeoverId;
      return { ok: true, takeover: waitingReceipt(takeoverId) };
    },
    takeoverStatus: async () => ({ ok: false, failure: "owner_lost", detail: "host gone" }),
  } as unknown as BrowserBridge;
  await requestBrowserTakeover(bridge, session, "login");
  await flush();
  expect(backgroundJobRegistry.get("browser-handoff-" + id)?.status).toBe("failed");
  expect(JSON.stringify(notificationQueue.getSnapshot(session))).toContain("Lost contact");
});

test("a later worker re-follows host-held handoffs and downloads its predecessor left running", async () => {
  fakeClock();
  const takeoverId = "6f1c2f54-6a3e-4f43-9a55-1f9b58b7a001";
  const downloadId = "6f1c2f54-6a3e-4f43-9a55-1f9b58b7a002";
  const lostId = "6f1c2f54-6a3e-4f43-9a55-1f9b58b7a003";
  const deadWorker = { pid: 2 ** 30, token: "exited-worker" };
  for (const jobId of [
    "browser-handoff-" + takeoverId,
    "browser-download-" + downloadId,
    "browser-handoff-" + lostId,
  ])
    backgroundJobHistory.write(
      {
        jobId,
        sessionId: session,
        description: "",
        status: "running",
        startedAt: 1,
        hostHeld: true,
      },
      deadWorker,
    );
  let hostReads = 0;
  const bridge = {
    takeoverStatus: async (id: string) => {
      hostReads++;
      return id === lostId
        ? { ok: false, code: "TARGET_CLOSED", detail: "Browser handoff is no longer available." }
        : {
            ok: true,
            takeover: { ...waitingReceipt(id), state: "returned" },
            resumedSnapshot: { url: "https://example.test/after-restart", elements: [] },
          };
    },
    downloadStatus: async (id: string) => {
      hostReads++;
      return {
        ok: true,
        download: {
          id,
          filename: "report.pdf",
          state: "completed",
          receivedBytes: 4,
          path: "/tmp/restart-report.pdf",
        },
      };
    },
  } as unknown as BrowserBridge;
  await reattachBrowserWork(bridge, session);
  await flush();
  expect(backgroundJobRegistry.get("browser-handoff-" + takeoverId)?.status).toBe("completed");
  expect(backgroundJobRegistry.get("browser-download-" + downloadId)?.status).toBe("completed");
  const mailbox = JSON.stringify(notificationQueue.getSnapshot(session));
  expect(mailbox).toContain("after-restart");
  expect(mailbox).toContain("/tmp/restart-report.pdf");
  expect(mailbox).toContain("ended while CodeShell restarted");
  expect(backgroundJobHistory.hostHeldOrphans(session)).toEqual([]);
  // Wiring the session again neither contacts the Host nor reports anything twice.
  const reads = hostReads;
  await reattachBrowserWork(bridge, session);
  await flush();
  expect(hostReads).toBe(reads);
  expect(JSON.stringify(notificationQueue.getSnapshot(session))).toBe(mailbox);
});

test("a session without persisted browser work never contacts the Host when wired", async () => {
  let calls = 0;
  const bridge = {
    takeoverStatus: async () => {
      calls++;
      return { ok: true };
    },
  } as unknown as BrowserBridge;
  await reattachBrowserWork(bridge, "takeover-never-used");
  expect(calls).toBe(0);
});
