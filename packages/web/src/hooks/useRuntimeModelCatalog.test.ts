import { expect, test } from "bun:test";
import { act } from "react";
import type { MobileClientEvent } from "@cjhyy/code-shell-core";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook.js";
import { useRuntimeModelCatalog } from "./useRuntimeModelCatalog.js";

test("native model results are bound to the latest request and selected Session", async () => {
  ensureMiniDom();
  const hook = await renderHook(useRuntimeModelCatalog);
  const requests: Extract<MobileClientEvent, { type: "runtime.models" }>[] = [];
  const send = (frame: (typeof requests)[number]) => {
    requests.push(frame);
    return true;
  };
  try {
    await act(async () => {
      hook.result.current.request(send, "old");
      hook.result.current.request(send, "next");
    });
    const oldReply = {
      type: "runtime.models.ok" as const,
      models: [],
      requestId: requests[0]!.requestId,
      nativeCatalog: { sessionId: "old", connections: [{ id: "old-text", label: "Old" }] },
    };
    const newReply = {
      type: "runtime.models.ok" as const,
      models: [],
      requestId: requests[1]!.requestId,
      nativeCatalog: { sessionId: "next", connections: [{ id: "new-text", label: "New" }] },
    };
    await act(async () => hook.result.current.accept(oldReply, "next"));
    expect(hook.result.current.nativeModelCatalog).toBeUndefined();
    expect(hook.result.current.runtimeModelsLoading).toBe(true);
    await act(async () => hook.result.current.accept(newReply, "next"));
    expect(hook.result.current.nativeModelCatalog).toEqual(newReply.nativeCatalog);
    await act(async () => hook.result.current.reset());
    await act(async () => hook.result.current.accept(newReply, "next"));
    expect(hook.result.current.nativeModelCatalog).toBeUndefined();
  } finally {
    await hook.unmount();
  }
});
