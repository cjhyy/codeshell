import { afterEach, expect, test } from "bun:test";
import type { BrowserBridge, BrowserResult, BrowserTakeoverReceipt } from "../browser-bridge.js";
import { requestBrowserTakeover } from "./browser-takeover.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { notificationQueue } from "./agent-notifications.js";
const session = "takeover-worker-fixture";
afterEach(() => {
  backgroundJobRegistry.dropForSession(session);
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
