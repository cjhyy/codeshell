import { expect, test } from "bun:test";
import { act } from "react";
import { openPanelQuickChat } from "../app/quickChatPanelView";
import { quickChatBucket, type QuickChatSessionRef } from "../quickChatSession";
import { panelHost } from "../test-utils/quickChatHost.fixture";
import { renderHook } from "../test-utils/renderHook";
import { useQuickChatImages } from "./useQuickChatImages";

test("sibling views share staged images but a closed tab cannot append a late upload", async () => {
  const parent = { projectId: "p", sessionId: "main" };
  const { client } = await panelHost(parent, { sameChild: true });
  const tab = async (key: string): Promise<QuickChatSessionRef> => {
    const binding = await openPanelQuickChat(client, parent, () => true);
    if (binding?.kind !== "open") throw Error("missing view");
    return {
      key,
      ownerBucket: "p::main",
      tabId: key,
      sessionId: binding.sessionId,
      bucket: quickChatBucket(binding.sessionId),
      cwd: null,
      sourceSessionId: "main",
      binding,
      status: "ready",
      creationNonce: key,
    };
  };
  const [one, two] = await Promise.all([tab("one"), tab("two")]);
  const live = { current: { one, two } as Record<string, QuickChatSessionRef> };
  const hook = await renderHook(() => useQuickChatImages(live));
  const image = {
    id: "a",
    name: "a.png",
    mime: "image/png",
    dataUrl: "data:image/png;base64,eA==",
    size: 1,
  };
  try {
    const first = hook.result.current.forSession(one);
    const late = first.beginSelection()!;
    await act(async () => first.beginSelection()!.appendImages([image], "overflow", []));
    expect(hook.result.current.forSession(two).attachments).toEqual([image]);
    delete live.current.one;
    await one.binding!.handle.close();
    expect(late.isCurrent()).toBe(false);
    await act(async () => late.appendImages([{ ...image, id: "late" }], "overflow", []));
    expect(hook.result.current.forSession(two).attachments).toEqual([image]);
    await act(async () => hook.result.current.forSession(two).setAttachments([]));
    expect(hook.result.current.forSession(two).attachments).toEqual([]);
  } finally {
    await hook.unmount();
    client.dispose();
  }
});
