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

test.each([
  ["stale", "queued"],
  ["unknown", "unconfirmed"],
] as const)("a queued message whose turn answers %s is left %s", async (kind, outcome) => {
  ensureMiniDom();
  const bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
  const bucket = `${NO_REPO_KEY}::A`;
  let version = 1;
  let item: QueueItem = {
    id: "q", inputId: "m", text: "next", mine: true, createdAt: 1, status: "queued",
  };
  const actions: QueueAction[] = [];
  const row = { id: "A", title: "A", createdAt: 1, updatedAt: 1 };
  seedDirectory(null, { sessions: [row], activeSessionId: "A" });
  const host = historyBridge({
    projects: () => [project],
    rows: () => [{ ...row, projectId: project }],
    control: async (): Promise<SessionControlResult> => ({ kind }),
    queue({ hostId, sessionId, action }) {
      if (action.kind !== "read") {
        actions.push(action);
        version++;
      }
      if (action.kind === "claim") item = { ...item, status: "unconfirmed" };
      if (action.kind === "resolve" && action.outcome === "queued")
        item = { ...item, status: "queued" };
      return {
        hostId, sessionId, generation: "g", version, paused: false, items: [item],
        ...(action.kind === "claim" && { token: "t" }),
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
    failed() {},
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
    await act(async () => {
      expect(await work.get(bucket)!.offer(shown[bucket]![0]!, "ended", false)).toBe(kind);
      await flushMicrotasks();
    });
    expect(actions).toMatchObject([{ kind: "claim", mode: "offer" }, { kind: "resolve", outcome }]);
    expect(!!shown[bucket]![0]!.unconfirmed).toBe(outcome === "unconfirmed");
  } finally {
    await act(async () => root.unmount());
    workbenchDirectory.disconnect();
    if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
    else Reflect.deleteProperty(window, "codeshell");
  }
});
