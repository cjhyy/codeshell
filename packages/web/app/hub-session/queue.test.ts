import { expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, renderHook, waitForRender } from "../../src/test-utils/renderHook.js";
import { SessionDrafts } from "../drafts.js";
import type { HubSessionLink } from "./link.js";
import { useHubQueue } from "./queue.js";

for (const outcome of [
  "queued",
  "accepted",
  "missing",
  "offline",
  "delayed",
  "reopened",
] as const) {
  test(`a lost Hub enqueue checks its original input id when ${outcome}`, async () => {
    ensureMiniDom();
    const drafts = new SessionDrafts();
    const sessionId = "session";
    drafts.setText(sessionId, "do this once");
    let online = true;
    let selected = true;
    let failRead = false;
    const keys: string[] = [],
      receipts: string[] = [];
    let items: object[] = [];
    const link = {
      hostId: "host",
      projectOf: () => "project",
      selection: () => (selected ? "open" : undefined),
      client: {
        hello: {},
        authorityEpoch: Symbol(),
        isRevoked: () => false,
        observeQueue: () => () => {},
        observe: () => () => {},
        async queue(_id: string, action: any) {
          if (action.kind === "enqueue") {
            keys.push(action.item.inputId);
            if (outcome === "queued" || keys.length === 2)
              items = [{ ...action.item, status: "queued", mine: true }];
            if (keys.length === 1) {
              if (outcome === "offline") online = false;
              throw Error("connection lost");
            }
          }
          if (!online) throw Error("offline");
          if (failRead) {
            failRead = false;
            throw Error("temporary queue read failure");
          }
          const version = outcome === "delayed" || outcome === "reopened" ? 1 : keys.length;
          return { hostId: "host", sessionId, items, version, generation: 1 };
        },
      },
      async receipt({ inputId }: { inputId: string }) {
        receipts.push(inputId);
        if (outcome === "reopened" && receipts.length === 1) return { status: "unknown" };
        if (outcome === "delayed") {
          if (receipts.length === 1) return { status: "unknown" };
          if (receipts.length === 2) throw Error("temporary read failure");
          return { status: "missing" };
        }
        return { status: outcome === "missing" ? "missing" : "accepted" };
      },
    } as unknown as HubSessionLink;
    const hook = await renderHook(() =>
      useHubQueue({
        link,
        sessionId,
        online,
        busy: true,
        active: () => true,
        mounted: () => true,
        drafts,
        sync() {},
        confirm() {},
        error() {},
      }),
    );
    try {
      await waitForRender("queue snapshot", () => !!hook.result.current.panel);
      await act(async () => {
        expect(hook.result.current.enqueue("original", "do this once")).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(drafts.get(sessionId).text).toBe(outcome === "missing" ? "do this once" : "");
      if (outcome === "offline") {
        await hook.rerender();
        online = true;
        await hook.rerender();
        await waitForRender("receipt after reconnect", () => receipts.length > 0);
      }
      if (outcome === "reopened") {
        selected = false;
        await hook.rerender();
        expect(receipts).toEqual(["original"]);
        selected = true;
        failRead = true;
        await hook.rerender();
        await waitForRender("receipt after a failed queue read", () => receipts.length > 1);
        expect(receipts).toEqual(["original", "original"]);
        expect(drafts.get(sessionId).text).toBe("");
      } else if (outcome === "delayed") {
        // The connection and queue version stay the same while the receipt settles.
        await hook.rerender();
        expect(hook.result.current.checking).toBe(true);
        await waitForRender("receipt without reconnect", () => !!drafts.get(sessionId).text);
        await hook.rerender();
        expect(hook.result.current.checking).toBe(false);
        expect(drafts.get(sessionId).text).toBe("do this once");
        expect(receipts).toEqual(["original", "original", "original"]);
        expect(keys).toEqual(["original"]);
      } else if (outcome !== "queued") expect(receipts).toEqual(["original"]);
      if (outcome === "missing" || outcome === "delayed") {
        await act(async () => {
          hook.result.current.enqueue("new", "do this once");
        });
        expect(keys).toEqual(["original", "original"]);
      } else expect(keys).toEqual(["original"]);
    } finally {
      await hook.unmount();
    }
  });
}
