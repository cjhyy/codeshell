import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { UI_LANGUAGE_STORAGE_KEY } from "../uiLanguage";

ensureMiniDom();
const { ActivityNavigation } = await import("./ActivityNavigation");

let language: "zh" | "en" = "zh";
let root: Root;
let container: HTMLElement;
let storageBefore: PropertyDescriptor | undefined;

function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function textOf(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? node.data ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}
function counts() {
  return nodes(container).filter((node) => node.tagName === "SPAN" && props(node)["aria-label"]);
}

beforeEach(() => {
  ensureMiniDom();
  language = "zh";
  storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => (key === UI_LANGUAGE_STORAGE_KEY ? language : null),
      setItem: () => {},
      removeItem: () => {},
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flushMicrotasks();
  });
  document.body.removeChild(container);
  if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

async function render(approvals: number | undefined) {
  await act(async () => {
    root.render(
      <ActivityNavigation
        page="usage"
        onNavigate={() => {}}
        taskInboxEnabled={false}
        counts={approvals === undefined ? undefined : { approvals }}
      />,
    );
    await flushMicrotasks();
  });
}

describe("ActivityNavigation", () => {
  test.each([
    ["zh", "3 项等你处理"],
    ["en", "3 waiting for you"],
  ] as const)(
    "in %s the approvals page shows how many wait for a person",
    async (locale, label) => {
      language = locale;
      await render(3);
      const [count] = counts();
      expect(textOf(count)).toBe("3");
      expect(props(count)["aria-label"]).toBe(label);
    },
  );

  test("nothing waiting shows no count", async () => {
    await render(0);
    expect(counts()).toHaveLength(0);
    await render(undefined);
    expect(counts()).toHaveLength(0);
  });
});
