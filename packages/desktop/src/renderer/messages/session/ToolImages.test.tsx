import { afterEach, test, expect } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import { fixture, result, tool, user, type Frame } from "../../../../scripts/session-items-fixture";
import { SessionMessages } from "./SessionMessages";

const data =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4AWTIsQkAAADCsOL/P+sqWugSGdyL6SAAAAD//7Xpw9QAAAAGSURBVAMAU7oH/8VQya4AAAAASUVORK5CYII=";
const block = { type: "image", source: { type: "base64", media_type: "image/png", data } };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});
async function mount(frames: Frame[]) {
  ensureMiniDom();
  const f = await fixture([user("check"), ...frames], {
    "session-v2/items/read": (p) =>
      p.imagePage
        ? { data: [item], missing: [], imagePage: { status: "archived" } }
        : { data: [item], missing: [], range: { status: "archived" } },
  });
  const rootNode = document.createElement("div"),
    root = createRoot(rootNode);
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(<SessionMessages client={f.client} />);
    await f.client.open("s");
  });
  const item = f.client.current!.state.items.find((i) => i.itemId === "shot")!;
  function all(el: any): any[] {
    return [el, ...Array.from(el.childNodes ?? []).flatMap(all)];
  }
  function props(el: any) {
    return el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!] ?? {};
  }
  const steps = all(rootNode).find((el) => props(el)["data-process"] !== undefined);
  await act(async () => props(steps).onClick({ currentTarget: steps }));
  const toggle = async () => {
    const button = all(rootNode).find((el) => props(el)["data-disclosure"] === "toolCall");
    await act(async () => {
      props(button).onClick({ currentTarget: button });
    });
  };
  return {
    ...f,
    item,
    toggle,
    next: async () => {
      const button = all(rootNode).find((el) => props(el)["data-image-page"] === "next");
      await act(async () => {
        props(button).onClick();
      });
    },
    images: () => all(rootNode).filter((el) => props(el)["data-tool-images"] !== undefined),
    reads: () => f.calls.filter((c) => c.method === "session-v2/items/read"),
  };
}
test("26.20: only expanding a successful tool requests its versioned image once, even if archived", async () => {
  const f = await mount([tool("shot"), result("shot", "sample", { contentBlocks: [block] })]);
  expect(f.item).toMatchObject({
    status: "completed",
    images: [{ mediaType: "image/png", totalLength: data.length }],
  });
  expect(f.reads()).toEqual([]);
  await f.toggle();
  expect(f.images()).toHaveLength(1);
  expect(f.reads().map((c) => c.params.range)).toEqual([
    {
      field: "image",
      imageIndex: 0,
      updatedOrdinal: f.item.updatedOrdinal,
      offset: 0,
      length: 262144,
    },
  ]);
  await f.toggle();
  expect(f.images()).toHaveLength(0);
  expect(f.reads()).toHaveLength(1);
});
test("26.21: plain text and restricted blocks leave images undefined and trigger no reads", async () => {
  for (const extra of [
    {},
    { contentBlocks: [{ type: "text", text: "image/png" }] },
    { sensitive: true, contentBlocks: [block] },
    { withheld: true, contentBlocks: [block] },
  ]) {
    const f = await mount([tool("shot"), result("shot", "sample", extra)]);
    expect(f.item).not.toHaveProperty("images");
    await f.toggle();
    expect(f.images()).toHaveLength(0);
    expect(f.reads()).toEqual([]);
  }
});

test("one page stays resident and an unavailable continuation cannot retry itself", async () => {
  const f = await mount([
    tool("shot"),
    result("shot", "sample", { contentBlocks: Array(25).fill(block) }),
  ]);
  expect(f.item).toMatchObject({
    imageCount: 25,
    images: Array(12).fill({ mediaType: "image/png", totalLength: data.length }),
  });
  await f.toggle();
  expect(f.reads().map((c) => c.params.range.imageIndex)).toEqual(
    Array.from({ length: 12 }, (_, i) => i),
  );
  await f.next();
  expect(f.reads()).toHaveLength(13);
  expect(f.reads().at(-1)?.params.imagePage).toEqual({
    offset: 12,
    updatedOrdinal: f.item.updatedOrdinal,
  });
  await f.toggle();
  expect(f.images()).toHaveLength(0);
  expect(f.reads()).toHaveLength(13);
});
