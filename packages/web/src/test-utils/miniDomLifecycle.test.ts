import { expect, test } from "bun:test";
import { useState } from "react";
import { ensureMiniDom, renderHook, withoutMiniDom } from "./renderHook";

// Every global the mini DOM installs. Mirrors `globals` in renderHook.tsx.
const MINI_DOM_KEYS = [
  "IS_REACT_ACT_ENVIRONMENT",
  "window",
  "document",
  "Event",
  "CustomEvent",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "DocumentFragment",
  "SVGElement",
  "getComputedStyle",
  "ResizeObserver",
  "MutationObserver",
  "NodeFilter",
];
const g = globalThis as Record<string, unknown>;
const snapshot = () =>
  new Map(MINI_DOM_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
function expectSameDescriptors(actual: ReturnType<typeof snapshot>, expected: typeof actual) {
  for (const key of MINI_DOM_KEYS) {
    const a = actual.get(key);
    const e = expected.get(key);
    expect(a === undefined).toBe(e === undefined);
    if (a && e) {
      expect(a.value).toBe(e.value);
      expect(a.get).toBe(e.get);
      expect(a.set).toBe(e.set);
      expect([a.writable, a.enumerable, a.configurable]).toEqual([
        e.writable,
        e.enumerable,
        e.configurable,
      ]);
    }
  }
}

test("withoutMiniDom exposes the pre-install environment and restores the installed one", async () => {
  ensureMiniDom();
  const installed = snapshot();
  const miniEvent = g.Event;
  // This is the condition the OpenAI SDK reads as a browser.
  expect(typeof (g.window as { document?: unknown }).document).toBe("object");
  g.__miniDomLifecycleFixture = "kept";
  const seen = await withoutMiniDom(() => ({
    window: typeof g.window,
    document: typeof g.document,
    act: g.IS_REACT_ACT_ENVIRONMENT,
    nativeEvent: g.Event !== miniEvent && String(g.Event).includes("[native code]"),
    fixture: g.__miniDomLifecycleFixture,
  }));
  expect(seen).toEqual({
    window: "undefined",
    document: "undefined",
    act: undefined,
    nativeEvent: true,
    fixture: "kept",
  });
  expectSameDescriptors(snapshot(), installed);
  expect(g.__miniDomLifecycleFixture).toBe("kept");
  delete g.__miniDomLifecycleFixture;
});

test("a throwing or re-installing scope still restores the entry globals", async () => {
  ensureMiniDom();
  const installed = snapshot();
  await expect(
    withoutMiniDom(() => {
      throw new Error("fixture failure");
    }),
  ).rejects.toThrow("fixture failure");
  expectSameDescriptors(snapshot(), installed);
  await withoutMiniDom(() => {
    // A nested renderer test installs a fresh mini DOM inside the scope.
    ensureMiniDom();
    expect(g.window).not.toBe(installed.get("window")?.value);
  });
  expectSameDescriptors(snapshot(), installed);
});

test("roots rendered before the scope keep rendering and unmounting after it", async () => {
  let set!: (value: number) => void;
  const hook = await renderHook(() => {
    const [value, setValue] = useState(1);
    set = setValue;
    return value;
  });
  await withoutMiniDom(() => undefined);
  const { act } = await import("react");
  await act(async () => set(2));
  expect(hook.result.current).toBe(2);
  await hook.rerender();
  await hook.unmount();
  // A later ensure in the same file keeps the installed instance.
  const before = g.window;
  ensureMiniDom();
  expect(g.window).toBe(before);
});
