// Separate process: Radix initializes against the mini DOM before import.
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import type { SessionProfileChoice } from "../sessionProfileChoice";

ensureMiniDom();
HTMLElement.prototype.getBoundingClientRect = () =>
  ({ x: 0, y: 0, top: 0, left: 0, right: 240, bottom: 36, width: 240, height: 36 }) as DOMRect;
const createElement = document.createElement.bind(document);
document.createElement = ((...args: Parameters<typeof document.createElement>) => {
  const element = createElement(...args);
  element.style.setProperty = (name: string, value: string | null) => {
    (element.style as unknown as Record<string, string>)[name] = value ?? "";
  };
  element.style.removeProperty = (name: string) => {
    const value = (element.style as unknown as Record<string, string>)[name] ?? "";
    delete (element.style as unknown as Record<string, string>)[name];
    return value;
  };
  element.style.getPropertyValue = (name: string) =>
    (element.style as unknown as Record<string, string>)[name] ?? "";
  return element;
}) as typeof document.createElement;
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem() {}, removeItem() {} },
});
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
});
Object.defineProperty(globalThis, "cancelAnimationFrame", {
  configurable: true,
  value: clearTimeout,
});

const { SessionDigitalHumanControl } = await import("./SessionDigitalHumanControl");
const scenario = process.argv[2];

function nodes(node: Element): Element[] {
  return [node, ...Array.from(node.children).flatMap(nodes)];
}
function props(node: Element): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, any>)[key] : {};
}
function text(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? (node as Text).data ?? "";
  return node.childNodes.length
    ? Array.from(node.childNodes).map(text).join("")
    : (node.textContent ?? "");
}
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const settle = async (action: () => void) => {
  await act(async () => {
    action();
    await flushMicrotasks();
  });
};
const trigger = () => {
  const button = nodes(container).find((node) => node.tagName === "BUTTON");
  assert.ok(button, "The Session control renders a trigger");
  return button as HTMLButtonElement;
};
const menu = () => nodes(document.body).find((node) => props(node).role === "menu");
const items = () =>
  nodes(menu()!)
    .filter((node) => props(node).role === "menuitem")
    .map((node) => text(node));
const item = (prefix: string) => {
  const found = nodes(menu()!).find(
    (node) => props(node).role === "menuitem" && text(node).startsWith(prefix),
  );
  assert.ok(found, `menu item ${prefix} (have: ${items().join(" | ")})`);
  return found;
};
const openMenu = async () => {
  trigger().focus();
  await settle(() =>
    props(trigger()).onKeyDown({ key: "Enter", defaultPrevented: false, preventDefault() {} }),
  );
  assert.ok(menu(), "the trigger opens the menu");
};
const select = async (prefix: string) => {
  const node = item(prefix);
  await settle(() =>
    props(node).onClick({ defaultPrevented: false, stopPropagation() {}, currentTarget: node }),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushMicrotasks();
  });
};

const choices: SessionProfileChoice[] = [];
const legacy: string[] = [];
const profiles = [
  { name: "pm", label: "产品经理" },
  { name: "ux", label: "UI 设计师" },
];
const render = (choice: SessionProfileChoice | undefined, extra: Record<string, unknown> = {}) =>
  settle(() =>
    root.render(
      <SessionDigitalHumanControl
        sessionId={(extra.sessionId as string) ?? "session-a"}
        profile={choice?.kind === "profile" ? choice.name : null}
        profiles={profiles}
        choice={choice}
        onChoiceChange={(next) => choices.push(next)}
        onProfileChange={(name) => legacy.push(name)}
        disabled={extra.disabled === true}
      />,
    ),
  );

try {
  if (scenario === "inherit-to-none") {
    await render(undefined);
    assert.equal(props(trigger())["aria-label"], "会话操作");
    await openMenu();
    assert.ok(!items().some((label) => label.startsWith("使用项目默认")), "already inheriting");
    await select("不使用数字人");
    assert.deepEqual(choices, [{ kind: "none" }]);
    assert.deepEqual(legacy, [], "the three-state path never falls back to a name");
  } else if (scenario === "none-badge-to-inherit") {
    await render({ kind: "none" });
    assert.equal(props(trigger())["data-session-profile-none"], "true");
    assert.ok(text(trigger()).includes("无数字人"));
    await openMenu();
    assert.ok(!items().some((label) => label.startsWith("不使用数字人")), "already none");
    await select("使用项目默认");
    assert.deepEqual(choices, [{ kind: "inherit" }]);
  } else if (scenario === "named-to-none") {
    await render({ kind: "profile", name: "pm" });
    assert.equal(props(trigger())["aria-label"], "查看当前数字人：产品经理");
    await openMenu();
    await select("不使用数字人");
    assert.deepEqual(choices, [{ kind: "none" }]);
  } else if (scenario === "session-switch-closes-menu") {
    await render(undefined);
    await openMenu();
    await render(undefined, { sessionId: "session-b" });
    assert.equal(menu(), undefined, "another Session never inherits an open menu");
    assert.deepEqual(choices, []);
  } else if (scenario === "disabled") {
    await render({ kind: "profile", name: "pm" }, { disabled: true });
    await openMenu();
    const none = props(item("不使用数字人"));
    assert.ok(none["aria-disabled"] === true || none["data-disabled"] !== undefined);
    await select("不使用数字人");
    assert.deepEqual(choices, []);
  } else {
    assert.fail(`Unknown fixture scenario: ${scenario}`);
  }
} finally {
  await settle(() => root.unmount());
  document.body.removeChild(container);
}
