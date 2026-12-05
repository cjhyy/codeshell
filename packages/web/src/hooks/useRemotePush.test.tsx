import { expect, test } from "bun:test";
import { act } from "react";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import { renderHook } from "../test-utils/renderHook";
import { useRemotePush } from "./useRemotePush";

test("tracks push changes only from the active request and resets on reauth", async () => {
  const sent: Array<Extract<MobileClientEvent, { type: "push.set" }>> = [];
  const send = {
    current: (event: MobileClientEvent) => {
      if (event.type === "push.set") sent.push(event);
      return true;
    },
  };
  const hook = await renderHook(() => useRemotePush(send));
  const auth: Extract<MobileServerEvent, { type: "auth.ok" }> = {
    type: "auth.ok",
    device: { id: "fixture", name: "Fixture", createdAt: 1 },
    capabilities: { mobilePush: { enabled: false } },
  };
  try {
    expect(hook.result.current.settings).toBeUndefined();
    await act(async () => {
      expect(hook.result.current.observe(auth)).toBe(false);
    });
    const update = hook.result.current.settings!.update;
    const expired = update({ platform: "ios", token: "fixture-token" });
    const pending = update({ platform: "android", token: "other-fixture-token" }, true);
    expect(await expired).toBe(false);
    expect(sent[1]?.refresh).toBe(true);

    await act(async () => {
      expect(
        hook.result.current.observe({
          type: "push.state",
          requestId: sent[0]!.requestId,
          state: "enabled",
        }),
      ).toBe(true);
    });
    expect(hook.result.current.settings?.enabled).toBe(false);
    await act(async () => {
      hook.result.current.observe({
        type: "push.state",
        requestId: sent[1]!.requestId,
        state: "enabled",
      });
    });
    expect(await pending).toBe(true);
    expect(hook.result.current.settings?.enabled).toBe(true);

    const revocation = update(null);
    await act(async () => {
      hook.result.current.observe({ ...auth, capabilities: {} });
    });
    expect(await revocation).toBe(false);
    expect(hook.result.current.settings).toBeUndefined();
  } finally {
    hook.result.current.cancel();
    await hook.unmount();
  }
});
