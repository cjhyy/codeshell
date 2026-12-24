import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import { BACKGROUND_WORK_CHANGED_EVENT } from "../tool-cards/DriveAgentJobsContext";
import { useBackgroundSessions } from "./useBackgroundSessions";

ensureMiniDom();
const stored = Object.getOwnPropertyDescriptor(window, "codeshell");
afterEach(() => {
  if (stored) Object.defineProperty(window, "codeshell", stored);
  else Reflect.deleteProperty(window, "codeshell");
});

test("counts only running work per owning Session and drops the mark when it ends or cannot be read", async () => {
  const from = (sessionId: string) => ({ sourceSession: { sessionId } });
  let items: unknown[] = [
    { kind: "job", status: "running", ...from("a") },
    { kind: "subagent", status: "running", ...from("a") },
    { kind: "job", status: "completed", ...from("a") },
    { kind: "shell", shell: { status: "running" }, ...from("b") },
    { kind: "shell", shell: { status: "exited" }, ...from("c") },
  ];
  let fail = false;
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      listBackgroundWork: async () => {
        if (fail) throw Error("Host offline");
        return { items };
      },
    },
  });
  const changed = () =>
    act(async () => void window.dispatchEvent(new Event(BACKGROUND_WORK_CHANGED_EVENT)));
  let turn = 0;
  const hook = await renderHook(() => useBackgroundSessions(turn));
  try {
    await act(async () => {});
    expect(hook.result.current).toEqual({ a: 2, b: 1 });
    const before = hook.result.current;
    await changed();
    expect(hook.result.current).toBe(before);
    items = items.slice(1, 2);
    turn = 1;
    await hook.rerender();
    await act(async () => {});
    expect(hook.result.current).toEqual({ a: 1 });
    fail = true;
    await changed();
    expect(hook.result.current).toEqual({});
  } finally {
    await hook.unmount();
  }
});
