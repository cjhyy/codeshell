// Separate process: a fresh DOM shim per scenario. No module mocks: the real
// SimpleSelect is driven through its live props.
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import type { RuntimeBase } from "../../shared/profile-runtime-bases";
import type { StarterBaseChoice } from "./StarterBaseCards";

ensureMiniDom();
const scenario = process.argv[2];
// Any IPC call from browsing would be a write path; there must be none.
const ipcCalls: string[] = [];
Object.assign(window, {
  codeshell: new Proxy({}, { get: (_target, name) => () => ipcCalls.push(String(name)) }),
});
const { StarterBaseCards } = await import("./StarterBaseCards");
const { SimpleSelect } = await import("@/components/ui/simple-select");
const { componentProps } = await import("./fiberProps");

function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function textOf(node: any): string {
  if (node.nodeType === 3) return node.data ?? node.textContent ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}
async function update(action: () => void) {
  await act(async () => {
    action();
    await flushMicrotasks();
  });
}
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const card = (id: string) => {
  const node = nodes(container).find((candidate) => props(candidate)["data-starter-base"] === id);
  assert.ok(node, `Expected card ${id}`);
  return node;
};
const action = (id: string, kind: "direct" | "wrap") => {
  const node = nodes(card(id)).find(
    (candidate) => props(candidate)["data-starter-action"] === kind,
  );
  assert.ok(node, `Expected ${kind} on ${id}`);
  return node;
};

const bases: RuntimeBase[] = [
  {
    id: "codex",
    label: "Codex",
    available: true,
    personaReachable: true,
    models: [
      { key: "codex/gpt-5", model: "gpt-5", label: "GPT-5", available: true },
      { key: "codex/gpt-5-mini", model: "gpt-5-mini", label: "GPT-5 mini", available: true },
    ],
  },
  {
    id: "broken",
    label: "Broken",
    available: false,
    reason: "需要重新核验当前工作区的运行时版本。",
    personaReachable: true,
    models: [{ key: "broken/x", model: "x", label: "X", available: false }],
  },
  {
    id: "local-agent",
    label: "Local agent",
    available: true,
    personaReachable: false,
    personaReason: "no persona channel",
    models: [{ key: "local-agent/a", model: "a", label: "A", available: true }],
  },
];
const direct: StarterBaseChoice[] = [];
const wrapped: StarterBaseChoice[] = [];
let refreshes = 0;
let release: () => void = () => {};
await update(() =>
  root.render(
    <StarterBaseCards
      bases={bases}
      onDirectUse={(choice) => {
        direct.push(choice);
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      }}
      onWrap={(choice) => wrapped.push(choice)}
      onRefresh={() => refreshes++}
    />,
  ),
);

try {
  if (scenario === "double-click-once") {
    const button = action("codex", "direct");
    await update(() => {
      props(button).onClick();
      props(button).onClick();
    });
    assert.equal(direct.length, 1, "A double click starts exactly one Session");
    assert.equal(props(action("codex", "direct")).disabled, true);
    await update(() => release());
    assert.equal(props(action("codex", "direct")).disabled, false);
    assert.deepEqual(direct[0]?.modelKey, "codex/gpt-5");
  } else if (scenario === "wrap-emits-choice") {
    await update(() => props(action("codex", "wrap")).onClick());
    assert.equal(wrapped.length, 1);
    assert.equal(wrapped[0]?.model, "gpt-5");
    assert.equal(direct.length, 0, "Wrapping opens the editor and starts nothing");
  } else if (scenario === "unavailable-disabled") {
    assert.equal(props(action("broken", "direct")).disabled, true);
    assert.equal(props(action("broken", "wrap")).disabled, true);
    assert.ok(textOf(card("broken")).includes("需要重新核验"));
    // No persona channel: direct use works, wrapping is refused with the reason.
    assert.equal(props(action("local-agent", "direct")).disabled, false);
    assert.equal(props(action("local-agent", "wrap")).disabled, true);
    assert.equal(props(action("local-agent", "wrap")).title, "no persona channel");
    assert.ok(textOf(card("local-agent")).includes("no persona channel"));
  } else if (scenario === "refresh-only") {
    const refresh = nodes(container).find(
      (node) => node.tagName === "BUTTON" && textOf(node).includes("刷新"),
    );
    assert.ok(refresh, "Expected refresh");
    await update(() => props(refresh).onClick());
    assert.equal(refreshes, 1);
    assert.deepEqual([direct.length, wrapped.length], [0, 0]);
  } else if (scenario === "model-pick") {
    const trigger = nodes(card("codex")).find((node) => props(node)["aria-label"] === "模型");
    assert.ok(trigger, "Expected model select");
    const select = componentProps<{ onChange: (value: string) => void }>(trigger, SimpleSelect);
    await update(() => select.onChange("codex/gpt-5-mini"));
    await update(() => props(action("codex", "wrap")).onClick());
    assert.equal(wrapped[0]?.model, "gpt-5-mini");
    assert.equal(wrapped[0]?.modelKey, "codex/gpt-5-mini");
  } else throw new Error(`Unknown scenario: ${scenario}`);
  assert.deepEqual(ipcCalls, [], "Browsing the starter cards never calls the host");
} finally {
  await update(() => root.unmount());
  document.body.removeChild(container);
}
