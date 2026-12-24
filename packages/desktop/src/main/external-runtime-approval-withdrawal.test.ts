import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import type { BrowserWindow } from "electron";
import type { ApprovalLogEntry } from "../shared/approval-log.js";
import {
  ExternalRuntimeApprovals,
  settleWindowDecision,
  type ExternalApprovalRequest,
} from "./external-runtime-approvals.js";
import { askUserApprovalRequest } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

const question = {
  ...askUserApprovalRequest("Which in-memory option?"),
  reportFailure: true as const,
};

function fixture(timeoutMs?: number) {
  const controller = new AbortController();
  const cards: string[] = [];
  const closed: string[] = [];
  const log: ApprovalLogEntry[] = [];
  const hooks: { deliver?: (id: string) => void; enumerate?: () => void } = {};
  const window = {
    isDestroyed: () => false,
    webContents: {
      id: 5,
      send: (channel: string, { requestId }: { requestId: string }) => {
        if (channel === "externalRuntime:approvalRequest") {
          cards.push(requestId);
          hooks.deliver?.(requestId);
        } else {
          expect(channel).toBe("externalRuntime:approvalResolved");
          closed.push(requestId);
        }
      },
    },
  } as unknown as BrowserWindow;
  const approvals = new ExternalRuntimeApprovals({
    windows: () => {
      hooks.enumerate?.();
      return [window];
    },
    ownerWebContentsId: () => 5,
    approvalLog: {
      append: (entry) => void log.push(entry),
      failed: (error) => {
        throw error;
      },
    },
    timeoutMs,
  });
  const submit = (id: string) =>
    settleWindowDecision(
      approvals,
      { requestId: id, approved: true, answer: "memory", manual: true },
      5,
    );
  const request = (card: ExternalApprovalRequest = question) =>
    approvals.request("memory-session", card, { signal: controller.signal });
  return { approvals, controller, cards, closed, log, hooks, request, submit };
}

test.each(["window", "observer"] as const)(
  "withdrawal from a synchronous %s notification wins",
  async (where) => {
    const f = fixture();
    const first: string[] = [];
    const later: string[] = [];
    const abortAndTryAnswer = (id: string) => {
      f.controller.abort();
      expect(f.submit(id)).toBe(false);
    };
    if (where === "window") f.hooks.deliver = abortAndTryAnswer;
    f.approvals.subscribe((event) => {
      first.push(event.type);
      if (where === "observer" && event.type === "requested") abortAndTryAnswer(event.requestId);
    });
    f.approvals.subscribe(({ type }) => later.push(type));
    const pending = f.request();
    try {
      expect(f.submit(f.cards[0])).toBe(false);
      expect(await pending).toMatchObject({ approved: false, failure: "cancelled" });
      expect(f.approvals.pendingCount).toBe(0);
      expect(f.cards).toHaveLength(1);
      expect(f.closed).toEqual(f.cards);
      expect(f.log).toEqual([]);
      expect(first).toEqual(where === "window" ? ["resolved"] : ["requested", "resolved"]);
      expect(later).toEqual(["resolved"]);
      expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
    } finally {
      f.approvals.cancelSession("memory-session");
    }
  },
);

test("an earlier abort listener cannot settle an already aborted prompt", async () => {
  const f = fixture();
  let click: boolean | undefined;
  f.controller.signal.addEventListener(
    "abort",
    () => {
      click = f.submit(f.cards[0]);
    },
    { once: true },
  );
  const pending = f.request();
  f.controller.abort();
  expect(await pending).toMatchObject({ failure: "cancelled" });
  expect(click).toBe(false);
  expect(f.closed).toEqual(f.cards);
  expect(f.log).toEqual([]);
});

test.each(["window", "observer"] as const)(
  "a synchronous ordinary decision from %s can win before abort",
  async (where) => {
    const f = fixture();
    const later: string[] = [];
    const decideAndAbort = (id: string) => {
      expect(f.submit(id)).toBe(true);
      f.controller.abort();
    };
    if (where === "window") f.hooks.deliver = decideAndAbort;
    else
      f.approvals.subscribe((event) => {
        if (event.type === "requested") decideAndAbort(event.requestId);
      });
    f.approvals.subscribe(({ type }) => later.push(type));
    const settled = await f.request({ toolName: "Read", reportFailure: true });
    expect(settled).toEqual({ approved: true, answer: "memory" });
    expect(f.closed).toEqual(f.cards);
    // The manual log is scheduled after delivery, as in the existing approval tests.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.log).toHaveLength(1);
    expect(later).toEqual(["resolved"]);
    expect(f.approvals.pendingCount).toBe(0);
    expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
  },
);

test.each([false, true])(
  "delivery failure after abort=%s releases the timer and listener",
  async (aborted) => {
    const f = fixture();
    f.hooks.deliver = () => {
      if (aborted) f.controller.abort();
      throw new Error("synthetic window delivery failure");
    };
    const decision = await f.request();
    expect(decision).toMatchObject({
      approved: false,
      failure: aborted ? "cancelled" : "unavailable",
    });
    expect(f.approvals.pendingCount).toBe(0);
    expect(f.approvals.expire(f.cards[0])).toBe(false);
    expect(f.closed).toHaveLength(aborted ? 1 : 0);
    expect(f.log).toEqual([]);
    expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
  },
);

test.each([false, true])(
  "an abort before delivery (during lookup=%s) opens no card",
  async (duringLookup) => {
    const f = fixture();
    if (duringLookup) f.hooks.enumerate = () => f.controller.abort();
    else f.controller.abort();
    const pending = f.request();
    try {
      // Keep the original red fixture bounded without allowing a late response.
      if (f.cards.length) f.approvals.cancelSession("memory-session");
      expect(await pending).toMatchObject({ failure: "cancelled" });
      expect(f.cards).toEqual([]);
      expect(f.closed).toEqual([]);
      expect(f.approvals.pendingCount).toBe(0);
    } finally {
      f.approvals.cancelSession("memory-session");
    }
  },
);

test("timeout releases the listener and a later abort cannot close again", async () => {
  const f = fixture(1);
  const answer = f.request();
  expect(await answer).toMatchObject({ failure: "timed_out" });
  expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
  f.controller.abort();
  f.controller.abort();
  expect(f.closed).toEqual(f.cards);
  expect(f.submit(f.cards[0])).toBe(false);
  expect(f.approvals.pendingCount).toBe(0);
  expect(f.log).toEqual([]);
});
