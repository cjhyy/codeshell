import { act } from "react";
import { test, expect } from "bun:test";
import { workbenchDirectory as view } from "../workbenchDirectory";
import { directoryRow } from "../test-utils/directory.fixture";
import { renderHook } from "../test-utils/renderHook";
import { useSessionIndices } from "./useSessionIndices";
test("the directory projects automation activity and revocation without importing history", async () => {
  const hook = await renderHook(() => useSessionIndices());
  const row = directoryRow("auto");
  row.source.origin = "automation";
  try {
    await act(async () => view.publish([{ ...row, runState: "running" }]));
    expect(hook.result.current.sessionIndices.p.sessions[0]).toMatchObject({
      source: "automation",
      runStatus: "running",
    });
    await act(async () => view.publish([row]));
    expect(hook.result.current.sessionIndices.p.sessions[0].runStatus).toBe("idle");
    await act(async () => view.publish([]));
    expect(hook.result.current.sessionIndices.p).toBeUndefined();
  } finally {
    await hook.unmount();
    view.disconnect();
  }
});
