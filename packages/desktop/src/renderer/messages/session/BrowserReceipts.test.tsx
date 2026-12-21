import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import { fixture, user, delta, done, type Frame } from "../../../../scripts/session-items-fixture";
import { SessionMessages } from "./SessionMessages";
import type { BrowserPeer } from "./browserActions";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});
const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
const nodes = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(nodes)];
const text = (n: any): string =>
  n.childNodes?.length
    ? Array.from(n.childNodes).map(text).join("")
    : (n.nodeValue ?? n.textContent ?? "");
const receipt = {
  id: "transfer",
  state: "waiting",
  reason: "verification",
  title: "Hosted check",
  url: "https://example.invalid/",
} as const;
const step = (id: string, takeover?: object): Frame => ({
  type: "tool_result",
  result: {
    id,
    toolName: takeover ? "browser_act" : "browser_navigate",
    uiVisibility: "milestones",
    browser: { operation: takeover ? "request_takeover" : "navigate", milestone: true, takeover },
  },
});
async function show(frames: Frame[], override: Partial<BrowserPeer> = {}) {
  ensureMiniDom();
  const f = await fixture([user("start"), ...frames]);
  const el = document.createElement("div"),
    root = createRoot(el);
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  const calls: string[] = [];
  const peer: BrowserPeer = {
    hostId: "host",
    title: async () => {
      calls.push("title");
      return "Page title";
    },
    page: async () => {
      calls.push("page");
      return null;
    },
    takeover: async () => {
      calls.push("receipt");
      return receipt;
    },
    ...override,
  };
  const render = (browser: BrowserPeer) =>
    root.render(<SessionMessages client={f.client} actions={{ browser }} />);
  await act(async () => {
    render(peer);
    await f.client.open("s");
  });
  const find = (key: string) => nodes(el).filter((n) => props(n)[key] !== undefined);
  return {
    ...f,
    peer,
    calls,
    find,
    render,
    text: () => text(el),
    expand: async () => {
      const n = find("data-browser-toggle")[0];
      await act(async () => props(n).onClick({ currentTarget: n }));
    },
  };
}
for (const reason of ["completed", "aborted_tools", "aborted_streaming"]) {
  test("narration belongs to one handoff without any page read on " + reason, async () => {
    const f = await show([
      step("nav"),
      delta("interlude"),
      step("handoff", receipt),
      done("", { reason }),
    ]);
    expect(f.find("data-browser-card")).toHaveLength(1);
    expect(f.text()).not.toContain("interlude");
    await f.expand();
    expect(f.text().split("interlude")).toHaveLength(2);
    expect(f.text().split("Hosted check")).toHaveLength(2);
    expect(f.calls).toEqual(["receipt"]);
  });
}
for (const modelStop of [undefined, "filtered", "refused"]) {
  test(
    "the real tail survives independently of narration and model stop " + modelStop,
    async () => {
      const f = await show([
        step("nav"),
        delta("interlude"),
        step("handoff", receipt),
        delta("real tail"),
        done("real tail", { outcome: { didWork: true, backgroundPending: false, modelStop } }),
      ]);
      expect(f.find("data-browser-card")).toHaveLength(1);
      expect(f.text().split("real tail")).toHaveLength(2);
      expect(f.find("data-model-stop")).toHaveLength(modelStop ? 1 : 0);
      await f.expand();
      expect(f.text().split("real tail")).toHaveLength(2);
      expect(f.text().split("interlude")).toHaveLength(2);
      expect(f.calls).toEqual(["receipt"]);
    },
  );
}
test("current host only, retired title and verified action cannot survive a replaced receipt", async () => {
  const gate = Promise.withResolvers<string | null>();
  const f = await show([step("nav")], { title: () => gate.promise });
  const item = f.client.current!.state.items.find((i) => i.itemId === "nav")!;
  const replace = async (seq: number, id: string) =>
    act(async () =>
      f.send("session-v2/item/completed", {
        item: {
          ...item,
          updatedOrdinal: seq,
          toolName: "browser_act",
          browser: {
            operation: "request_takeover",
            milestone: true,
            takeover: { id, state: "waiting", reason: "verification" },
          },
        },
      }),
    );
  await replace(4, receipt.id);
  expect(f.find("data-handoff-action")).toHaveLength(3);
  await act(async () => gate.resolve("Stale page"));
  expect(f.text()).not.toContain("Stale page");
  await replace(5, "other");
  expect(f.find("data-handoff-action")).toHaveLength(0);
  expect(f.text()).not.toContain("Hosted check");
  expect(f.calls).toEqual(["receipt", "receipt"]);
});
test("historical terminal receipt cannot be reopened by stale status", async () => {
  const f = await show([step("hand", { ...receipt, state: "returned" })]);
  expect(props(f.find("data-handoff")[0])["data-handoff"]).toBe("returned");
  expect(f.find("data-handoff-action")).toHaveLength(0);
  expect(f.text()).not.toContain("Hosted check");
  await f.expand();
  expect(f.calls).toEqual(["receipt"]);
});
test("a foreign host receives no reads, and loss of the local grant clears the title", async () => {
  const f = await show([step("nav")], { hostId: "other" });
  await f.expand();
  expect(f.calls).toEqual([]);
  await act(async () => f.render({ ...f.peer, hostId: "host" }));
  expect(f.text()).toContain("Page title");
  await act(async () => f.render(f.peer));
  expect(f.text()).not.toContain("Page title");
  expect(f.calls).toEqual(["title", "page"]);
});

test("a failed permission check fences a delayed title and an address cannot become the heading", async () => {
  const late = Promise.withResolvers<string | null>();
  const f = await show([step("nav")], {
    title: () => late.promise,
    page: async () => {
      throw Error("retired grant");
    },
  });
  await f.expand();
  await act(async () => late.resolve("Retired title"));
  expect(f.text()).not.toContain("Retired title");
  await act(async () =>
    f.render({ ...f.peer, title: async () => receipt.url, page: async () => null }),
  );
  expect(f.text()).not.toContain(receipt.url);
});
test("the receipt reason belongs to the handoff and cannot be substituted by the peer", async () => {
  const f = await show([step("nav"), step("hand", receipt)], {
    takeover: async () => ({ ...receipt, reason: "login" }),
  });
  await f.expand();
  expect(f.find("data-handoff-action")).toHaveLength(0);
  expect(f.text()).not.toContain(receipt.title);
  expect(f.calls).toEqual([]);
});
