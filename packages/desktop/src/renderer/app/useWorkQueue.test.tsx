import type { SessionControlResult } from "@cjhyy/code-shell-core/session-v2";
import type { QueueAction, QueueItem } from "@cjhyy/code-shell-session-client";
import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { historyBridge } from "../../../scripts/history-page-fixture";
import type { QueuedInputState } from "../queuedInput";
import { seedDirectory } from "../test-utils/directory.fixture";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { NO_REPO_KEY } from "../transcripts";
import { WorkbenchDirectoryGate } from "../WorkbenchDirectoryGate";
import { workbenchDirectory } from "../workbenchDirectory";
import { useWorkQueue } from "./useWorkQueue";

/** One message of this window waiting on the Host, and how its turn answers an offer. */
async function withWaitingMessage(
  answer: SessionControlResult,
  check: (message: {
    actions: QueueAction[];
    returned: string[];
    failures: number[];
    shown(): QueuedInputState[string];
    view(): NonNullable<ReturnType<ReturnType<typeof useWorkQueue>["get"]>>;
    offer(): Promise<void>;
    /** The Host puts it back: the run ended without reading it. */
    unread(): void;
  }) => Promise<void>,
  hostDispatch = false,
) {
  ensureMiniDom();
  const bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
  const bucket = `${NO_REPO_KEY}::A`;
  let version = 1;
  let item: QueueItem = {
    id: "q", inputId: "m", text: "next", mine: true, createdAt: 1, status: "queued",
  };
  let claimed = false;
  let cancelled = false;
  const actions: QueueAction[] = [];
  const returned: string[] = [];
  const failures: number[] = [];
  const row = { id: "A", title: "A", createdAt: 1, updatedAt: 1 };
  seedDirectory(null, { sessions: [row], activeSessionId: "A" });
  const host = historyBridge({
    projects: () => [project],
    rows: () => [{ ...row, projectId: project }],
    control: async () => answer,
    queue({ hostId, sessionId, action }) {
      if (action.kind !== "read") {
        actions.push(action);
        if (action.kind === "resolve" && !claimed) throw Error("no such claim");
        version++;
      }
      if (action.kind === "enqueue") item = { ...item, ...action.item };
      if (action.kind === "claim") item = { ...item, status: "unconfirmed" };
      if (action.kind === "resolve" && action.outcome === "queued")
        item = { ...item, status: "queued" };
      if (action.kind === "claim" || action.kind === "resolve") claimed = action.kind === "claim";
      if (action.kind === "cancel") cancelled = true;
      return {
        hostId, sessionId, generation: "g", version, paused: false, items: cancelled ? [] : [item],
        ...(action.kind === "claim" && { token: "t" }),
        ...(hostDispatch && { dispatchInfo: 1, hostDispatch: true }),
      };
    },
  });
  const project: string = host.bridge.unassignedProject;
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { log() {}, sessionV3: host.bridge },
  });
  let shown: QueuedInputState = {};
  let work!: ReturnType<typeof useWorkQueue>;
  const options = {
    set: (next: React.SetStateAction<QueuedInputState>) => {
      shown = typeof next === "function" ? next(shown) : next;
    },
    injected: new Set<string>(),
    returned: (id: string) => returned.push(id),
    failed: () => failures.push(1),
    wake() {},
  };
  function Queue() {
    work = useWorkQueue(bucket, shown, options);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => {
      root.render(<WorkbenchDirectoryGate><Queue /></WorkbenchDirectoryGate>);
      await flushMicrotasks();
    });
    expect(shown[bucket]).toMatchObject([{ id: "q", hostQueued: true }]);
    await check({
      actions, returned, failures,
      shown: () => shown[bucket],
      view: () => work.get(bucket)!,
      offer: () => act(async () => {
        expect(await work.get(bucket)!.offer(shown[bucket]![0]!, "turn", false)).toBe(answer.kind);
        await flushMicrotasks();
      }),
      unread() {
        item = { ...item, status: "queued" };
        claimed = false;
        version++;
      },
    });
  } finally {
    await act(async () => root.unmount());
    workbenchDirectory.disconnect();
    if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
    else Reflect.deleteProperty(window, "codeshell");
  }
}

test.each([
  ["stale", "queued"],
  ["unknown", "unconfirmed"],
] as const)("a queued message whose turn answers %s is left %s", async (kind, outcome) => {
  await withWaitingMessage({ kind }, async ({ actions, shown, offer }) => {
    await offer();
    expect(actions).toMatchObject([{ kind: "claim", mode: "offer" }, { kind: "resolve", outcome }]);
    expect(!!shown()![0]!.unconfirmed).toBe(outcome === "unconfirmed");
  });
});

const taken = { kind: "pending", turnId: "turn" } as const;

test("an independently queued summary retains its Goal suppression on Host round trip", async () => {
  await withWaitingMessage(taken, async ({ view, shown }) => {
    await view().enqueue({
      id: "summary",
      text: "summarize",
      clientMessageId: "summary",
      suppressGoal: true,
    });
    expect(shown()).toMatchObject([{ id: "summary", suppressGoal: true }]);
  });
});

test("a message its run never read is waiting again, no longer in flight", async () => {
  await withWaitingMessage(taken, async ({ actions, returned, shown, view, offer, unread }) => {
    await offer();
    expect(view().occupied).toBeTruthy();
    expect(returned).toEqual([]);
    await act(async () => {
      unread();
      await view().queue.refresh();
    });
    expect(returned).toEqual(["q"]);
    expect(view().occupied).toBeFalsy();
    expect(shown()).toHaveLength(1);
    expect(shown()![0]!.unconfirmed).toBeUndefined();
    expect(actions.map((action) => action.kind)).toEqual(["claim"]);
  });
});

test("a message its run has just handed back can still be deleted", async () => {
  await withWaitingMessage(taken, async ({ actions, failures, shown, view, offer, unread }) => {
    await offer();
    await act(async () => {
      unread();
      // This window has not heard of it yet.
      view().cancel("q", true);
      await flushMicrotasks();
    });
    expect(actions.map((action) => action.kind)).toEqual(["claim", "resolve", "cancel"]);
    expect(shown()).toBeUndefined();
    expect(failures).toEqual([]);
  });
});

test("desktop requests a targeted Host guide, never a separate Stop or client merge", async () => {
  await withWaitingMessage(taken, async ({ actions, view }) => {
    await view().enqueue({ id: "guide", clientMessageId: "input", text: "focus" }, "turn");
    view().guide("turn");
    await flushMicrotasks();
    expect(actions).toMatchObject([
      { kind: "enqueue", expected: 1, generation: "g", guideRunId: "turn",
        item: { id: "guide", inputId: "input", text: "focus" } },
      { kind: "guide", expected: 2, generation: "g", expectedRunId: "turn" },
    ]);
  });
});

test("a workbench observing a Host-dispatched item never takes its send claim", async () => {
  await withWaitingMessage({ kind: "unsupported" }, async ({ view, shown, actions }) => {
    let called = false;
    view().send(shown()[0]!, async () => { called = true; });
    await flushMicrotasks();
    expect(actions.some(a => a.kind === "claim")).toBe(false);
    expect(called).toBe(false);
  }, true);
});
