import { expect, test } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { SessionLiveSource, type LiveNotice } from "@cjhyy/code-shell-host/session-v2";
import { nodePrivatePort } from "../../host/native-peer.js";
import { bindMobileLive, connectMobileLive } from "./mobile-session-live.js";

function channel() {
  const { port1, port2 } = new MessageChannel();
  const source = new SessionLiveSource();
  const notices: LiveNotice[] = [];
  const reads: string[] = [];
  const service = bindMobileLive(nodePrivatePort(port1), "h", source, async ({ sessionId }) => {
    reads.push(sessionId);
    return { turns: [], items: [], removed: [], scope: "viewer", watermark: 0, assertCurrent() {} };
  });
  let resets = 0;
  const client = connectMobileLive(
    nodePrivatePort(port2),
    (n) => {
      notices.push(n);
      return true;
    },
    () => resets++,
  );
  async function watch(sessionId: string) {
    const result = await client.request("session-v2/sessions/subscribe", {
      hostId: "h",
      sessionId,
      incarnation: "i",
      since: 0,
    });
    if ("error" in result || !("subscriptionId" in result.result))
      throw Error("Subscription rejected");
    result.assertCurrent();
    return { ...result, result: result.result };
  }
  return {
    watch,
    notices,
    source,
    service,
    reads,
    get resets() {
      return resets;
    },
    fence: () =>
      client.request("session-v2/sessions/unsubscribe", { hostId: "h", subscriptionId: "absent" }),
    received(session: string) {
      return new Promise<void>((resolve) => {
        const observe = (frame: { type: string; input?: { sessionId?: string } }) => {
          if (frame.type === "call" && frame.input?.sessionId === session) {
            port1.off("message", observe);
            resolve();
          }
        };
        port1.on("message", observe);
      });
    },
    close() {
      client.close();
      service.close();
    },
  };
}

test.each(["revoke", "gap"] as const)("手机应答后确认前 %s 仅要求重新同步一次", async (reason) => {
  const peer = channel();
  try {
    const offer = await peer.watch("one");
    if (reason === "revoke") peer.source.revoke("one");
    else peer.source.publish("one", { type: "session_started", outputRecovery: "incomplete" });
    expect(peer.resets).toBe(0);
    offer.delivered();
    offer.delivered();
    await peer.fence();
    expect(peer.notices).toEqual([]);
    expect(peer.resets).toBe(1);
  } finally {
    peer.close();
  }
});

test.each(["delivered", "cancel"] as const)(
  "手机并发请求等待上一份 %s 后再计算淘汰",
  async (settle) => {
    const peer = channel();
    try {
      for (const id of ["a", "b", "c", "d"]) (await peer.watch(id)).delivered();
      await peer.fence();
      const received = peer.received("f");
      const first = peer.watch("e");
      const second = peer.watch("f");
      const a = await first;
      await received;
      const before = [...peer.reads];
      expect(a.result.evicted).toBe("a");
      a[settle]();
      const b = await second;
      expect(before).toEqual(["a", "b", "c", "d", "e"]);
      a.delivered();
      b.delivered();
      await peer.fence();
      const dropped = peer.notices.filter((n) => n.method === "session-v2/session/unsubscribed");
      expect(b.result.evicted).toBe(settle === "delivered" ? "b" : "a");
      expect(dropped.map((n) => n.params.sessionId)).toEqual(
        settle === "delivered" ? ["a", "b"] : ["a"],
      );
      expect(peer.resets).toBe(0);
    } finally {
      peer.close();
    }
  },
);

test("私有端口关闭使待确认应答失效并释放排队请求", async () => {
  const peer = channel();
  try {
    const offer = await peer.watch("old");
    const received = peer.received("queued");
    const waiting = peer.watch("queued").then(
      () => false,
      () => true,
    );
    await received;
    peer.service.close();
    expect(await waiting).toBe(true);
    expect(() => offer.assertCurrent()).toThrow();
    offer.delivered();
    expect(peer.notices).toEqual([]);
    expect(peer.resets).toBe(1);
  } finally {
    peer.close();
  }
});

test("未交付的失效应答取消后可重订，旧确认不能结束新订阅", async () => {
  const peer = channel();
  try {
    const stale = await peer.watch("one");
    peer.source.revoke("one");
    const next = peer.watch("one");
    stale.cancel();
    const fresh = await next;
    stale.delivered();
    fresh.delivered();
    await peer.fence();
    expect(peer.resets).toBe(0);
    expect(peer.notices).toEqual([
      {
        method: "session-v2/synchronized",
        params: { subscriptionId: fresh.result.subscriptionId, n: 1, watermark: 0 },
      },
    ]);
  } finally {
    peer.close();
  }
});
