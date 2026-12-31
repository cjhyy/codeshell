import "./react-native-fixture";
import { expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import type { WorkbenchApi } from "../src/workbench-api";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";

mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: "zh",
    t: ((key, args) => phoneTranslate("zh", key, args)) satisfies PhoneTranslate,
  }),
}));
const { ChatImageScope, ChatImage } = await import("../src/ChatImage");

test("tap only shows the original, reuses it across rows, and drops late bytes after access loss", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  function walk(node: any): any[] {
    return [node, ...Array.from(node.childNodes ?? []).flatMap(walk)];
  }
  const props = (node: any) =>
    node[Object.keys(node).find((k) => k.startsWith("__reactProps"))!] ?? {};
  const all = (tag: string) => walk(container).filter((n) => n.tagName?.toLowerCase() === tag);
  const press = (i: number) => act(async () => props(all("button")[i]).onClick());
  const sources = () => all("img").map((n) => JSON.parse(props(n).src).uri);
  const listeners = new Set<() => void>();
  const api = {
    onAccessLost: (f: () => void) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
  } as unknown as WorkbenchApi;
  let finish!: (uri: string) => void;
  let last: AbortSignal | undefined;
  let count = 0;
  const fullImage = (signal: AbortSignal) => {
    count++;
    last = signal;
    return new Promise<string>((resolve) => {
      finish = resolve;
    });
  };
  const draw = (id: string, key: string) =>
    act(async () => {
      const children = React.createElement(ChatImage, {
        name: "screenshot.png",
        key,
        imageKey: "ref",
        preview: "small",
        fullImage,
      });
      root.render(React.createElement(ChatImageScope, { id, api, children }));
    });
  try {
    await draw("a", "chat");
    await press(0);
    expect(sources()).toEqual(["small"]);
    await act(async () => finish("original"));
    expect(sources()).toEqual(["small", "original"]);
    await press(1);
    await draw("a", "gallery");
    await press(0);
    expect(sources()).toEqual(["small", "original"]);
    expect(count).toBe(1);
    await draw("b", "gallery");
    expect(sources()).toEqual(["small"]);
    await press(0);
    expect(count).toBe(2);
    await act(async () => {
      for (const f of listeners) f();
    });
    expect(last?.aborted).toBe(true);
    await act(async () => finish("late"));
    expect(sources()).toEqual(["small"]);
    await press(0);
    expect(count).toBe(3);
    await act(async () => finish("new"));
    expect(sources()).toEqual(["small", "new"]);
    await act(async () => {
      for (const f of listeners) f();
    });
    await press(0);
    expect(count).toBe(4);
    expect(sources()).toEqual(["small"]);
  } finally {
    await act(async () => root.unmount());
  }
});
