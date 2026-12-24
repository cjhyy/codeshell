import { afterEach, expect, test } from "bun:test";
import { cleanupWorkbench, completed, mount } from "../test-utils/workbenchGoal.fixture";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import { useWorkbenchRecovery } from "./useWorkbenchRecovery";

afterEach(cleanupWorkbench);

test("an approval in a turn that is not loaded can still be decided in the chat", async () => {
  const f = await mount(completed(), false);
  const status = (approvals: object[]) =>
    f.notify("session-v2/session/status", {
      status: { sessionId: "s", runState: "idle", pending: { questions: [], approvals } },
    });
  expect(f.feed().actionable("approval", "late")).toBe(false);
  await status([{ requestId: "late", turnId: "older-turn", itemId: "late" }]);
  expect(f.feed().actionable("approval", "late")).toBe(true);
  expect(f.feed().actionable("question", "late")).toBe(false);
  await status([]);
  expect(f.feed().actionable("approval", "late")).toBe(false);
});

test("a failed read is not reported as a damaged record; a flagged record is", async () => {
  ensureMiniDom();
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  for (const incomplete of [false, true]) {
    let reads = 0;
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        getSessionOutputRecoveryStatus: async () => {
          reads++;
          return { projectId: "p", incomplete, blocked: false, historicalGap: false };
        },
      },
    });
    const client = { hello: {}, selectedSessionId: "s" } as never;
    let phase = "ready";
    const hook = await renderHook(() => useWorkbenchRecovery(client, "s", "p", "alias", phase));
    phase = "failed";
    await hook.rerender();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await hook.rerender();
    // The failure asks again: the record may have been marked since.
    expect(reads).toBe(2);
    expect(hook.result.current.historyFailed).toBe(incomplete);
    await hook.unmount();
  }
  if (before) Object.defineProperty(window, "codeshell", before);
  else Reflect.deleteProperty(window, "codeshell");
});
