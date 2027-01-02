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

/** One message of this window waiting on the Host. */
async function withWaitingMessage(
  check: (message: {
    actions: QueueAction[];
    controls: object[];
    failures: number[];
    shown(): QueuedInputState[string];
    view(): NonNullable<ReturnType<ReturnType<typeof useWorkQueue>["get"]>>;
    /** The Host handed it to the running turn. */
    turnTakes(): void;
  }) => Promise<void>,
) {
  ensureMiniDom();
  const bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
  const bucket = `${NO_REPO_KEY}::A`;
  let version = 1;
  let item: QueueItem = {
    id: "q", inputId: "m", text: "next", mine: true, createdAt: 1, status: "queued",
  };
  let cancelled = false;
  const actions: QueueAction[] = [];
  const controls: object[] = [];
  const failures: number[] = [];
  const row = { id: "A", title: "A", createdAt: 1, updatedAt: 1 };
  seedDirectory(null, { sessions: [row], activeSessionId: "A" });
  const host = historyBridge({
    projects: () => [project],
    rows: () => [{ ...row, projectId: project }],
    // The turn gives a message back, and the Host drops it from the queue.
    control: async ({ action }) => {
      controls.push(action);
      cancelled = true;
      version++;
      return { kind: "completed", value: { removed: true } };
    },
    queue({ hostId, sessionId, action }) {
      if (action.kind !== "read") {
        actions.push(action);
        version++;
      }
      if (action.kind === "enqueue") item = { ...item, ...action.item };
      if (action.kind === "cancel") {
        if (item.wait) throw Object.assign(Error("with the turn"), { code: -32022 });
        cancelled = true;
      }
      return {
        hostId, sessionId, generation: "g", version, paused: false, items: cancelled ? [] : [item],
        dispatchInfo: 1, hostDispatch: true, waitInfo: 1,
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
    failed: () => failures.push(1),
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
      actions, controls, failures,
      shown: () => shown[bucket],
      view: () => work.get(bucket)!,
      turnTakes() {
        item = { ...item, status: "unconfirmed", wait: "insert" };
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

test("an independently queued summary retains its Goal suppression on Host round trip", async () => {
  await withWaitingMessage(async ({ view, shown }) => {
    await view().enqueue({
      id: "summary",
      text: "summarize",
      clientMessageId: "summary",
      suppressGoal: true,
    });
    expect(shown()).toMatchObject([{ id: "summary", suppressGoal: true }]);
  });
});

test("a message the running turn holds is shown as waiting for it, not as uncertain", async () => {
  await withWaitingMessage(async ({ shown, view, turnTakes, actions }) => {
    await act(async () => {
      turnTakes();
      await view().queue.refresh();
    });
    expect(shown()).toMatchObject([{ id: "q", wait: "insert" }]);
    expect(shown()![0]!.unconfirmed).toBeUndefined();
    // The window only looks: the Host alone claims and delivers.
    expect(actions).toEqual([]);
  });
});

test("removing a message the running turn has just taken asks that turn for it", async () => {
  await withWaitingMessage(async ({ view, turnTakes, controls, actions, failures }) => {
    // The window still shows it as waiting.
    turnTakes();
    await act(async () => {
      view().cancel("q");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(controls).toEqual([{ kind: "withdraw", id: "q" }]);
    expect(actions.filter((action) => action.kind === "cancel")).toHaveLength(1);
    expect(failures).toEqual([]);
    expect(view().queue.state?.items).toEqual([]);
  });
});

test("an ordinary message may be read by the running turn, a Goal answer may not", async () => {
  await withWaitingMessage(async ({ view, actions }) => {
    await view().enqueue({ id: "x", clientMessageId: "x", text: "also this" });
    await view().enqueue({ id: "y", clientMessageId: "y", text: "yes", goalReplyKey: "g" });
    expect(actions).toMatchObject([
      { kind: "enqueue", deliver: "current" },
      { kind: "enqueue", priority: "goal" },
    ]);
    expect(actions[1]).not.toHaveProperty("deliver");
  });
});

test("desktop requests a targeted Host guide, never a separate Stop or client merge", async () => {
  await withWaitingMessage(async ({ actions, view }) => {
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
