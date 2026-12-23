import { expect, test } from "bun:test";
import { HubV3Fixture } from "../hub-v3.fixture.js";
import type { ProtocolClient } from "../protocol.js";
import { HubSessionLink } from "./link.js";

async function fixture(available = true) {
  const hub = new HubV3Fixture();
  const child = "qchat-host-hidden";
  const parent = "main-chat";
  hub.session(parent, [{ user: "main question" }]);
  hub.accept = "unknown";
  const link = new HubSessionLink();
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const connect = (connectionGeneration: number) =>
    link.connect(
      {
        connectionGeneration,
        onNotification: () => () => {},
        onStateChange: () => () => {},
        async request(method: string, params: Record<string, unknown>) {
          requests.push({ method, params });
          switch (method) {
            case "session-v2/sessions/inputCapabilities":
              return { hostId: hub.hostId, drafts: false, goals: true, quickChat: available };
            case "session-v2/sessions/openQuickChat":
              if (!hub.rows.has(child))
                hub.session(child, [{ user: "earlier", answer: "side answer" }]);
              return {
                ...params,
                kind: "open",
                childSessionId: child,
                ref: "original",
                viewId: "view-" + connectionGeneration,
              };
            case "session-v2/sessions/closeQuickChat":
              return { closed: true };
            case "session-v2/sessions/stop":
              return { stopped: true };
            default:
              return (hub.answer({ id: requests.length, method, params }) as { result: unknown })
                .result;
          }
        },
      } as unknown as ProtocolClient,
      "account",
    );
  await connect(1);
  await link.refreshCatalog();
  expect(await link.open(parent)).toBe(true);
  return { hub, link, requests, child, parent, connect };
}

test("Web Hub opens a side view without changing selection and restores without a second send", async () => {
  const { hub, link, requests, child, parent, connect } = await fixture();
  try {
    const main = link.client.current;
    const side = await link.openQuickChat(parent, () => true);
    if (side?.kind !== "open") throw Error("expected a side view");
    expect(link.client.current).toBe(main);
    expect(link.quickFeed(side)?.items.map((item) => item.type)).toEqual([
      "userMessage",
      "agentMessage",
    ]);
    const { receipt } = await side.handle.submit({
      operationId: "op",
      inputId: "id",
      text: "question",
    });
    expect(receipt.status).toBe("unknown");
    expect(link.quickFeed(side)?.optimistic?.[0]?.text).toBe("question");
    expect(hub.submitted[0]).toMatchObject({
      channel: "session",
      sessionId: child,
      input: { text: "question", target: { kind: "quickChat", ref: "original" } },
    });
    expect(JSON.stringify(link.feed(parent, []))).not.toContain("side answer");
    link.disconnect();
    expect(link.quickFeed(side)).toBeUndefined();
    await connect(2);
    expect(link.quickFeed(side)?.sessionId).toBe(child);
    expect(hub.submitted).toHaveLength(1);
    expect(requests.filter((r) => r.method.endsWith("/openQuickChat")).at(-1)?.params.ref).toBe(
      "original",
    );
    await side.handle.stop("turn-2");
    expect(requests.find((r) => r.method.endsWith("/stop"))?.params).toMatchObject({
      expectedRunId: "turn-2",
      sessionId: child,
      target: { ref: "original" },
    });
    await side.handle.close();
    expect(link.quickFeed(side)).toBeUndefined();
    expect(requests.find((r) => r.method.endsWith("/closeQuickChat"))?.params.viewId).toBe(
      "view-2",
    );
    expect(link.client.current?.state.session?.sessionId).toBe(parent);
  } finally {
    link.dispose();
  }
});

test("Web Hub never falls back to a parent input when quick chat is unsupported", async () => {
  const { link, requests, parent } = await fixture(false);
  try {
    expect((await link.openQuickChat(parent, () => true))?.kind).toBe("unsupported");
    expect(requests.some((r) => /openQuickChat|submitInput|agent\//.test(r.method))).toBe(false);
  } finally {
    link.dispose();
  }
});
