import { afterEach, expect, test } from "bun:test";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SessionMessages } from "../messages/session/SessionMessages";
import { frames, subagentHost } from "../subagents/subagentHost.fixture";
import { openChild } from "../subagents/SubagentNavigation";
import type { SubagentSelection } from "../subagents/SubagentNavigation";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import type { OpenTab } from "./PanelArea";

// App integration suites mock the canonical PanelArea module. Keep this
// interaction test on the real dock regardless of the shared shard's order.
const { PanelArea } = await import("./PanelArea?subagent-dock-test");

let root: Root | undefined;

function nodes(node: any, tag: string): any[] {
  return [
    ...(node.tagName === tag ? [node] : []),
    ...Array.from(node.childNodes ?? []).flatMap((child) => nodes(child, tag)),
  ];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function text(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? node.textContent ?? "";
  return node.childNodes?.length
    ? Array.from(node.childNodes).map(text).join("")
    : (node.textContent ?? "");
}
async function click(node: any) {
  expect(node).toBeDefined();
  await act(async () => {
    props(node).onClick({ stopPropagation() {}, currentTarget: node });
    await flushMicrotasks();
    await flushMicrotasks();
  });
}
afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await flushMicrotasks();
  });
  root = undefined;
});

test("child conversations open in a retained dock tab while the parent stream and draft stay mounted", async () => {
  ensureMiniDom();
  const h = await subagentHost({ parent: frames("first", "second") });
  await h.client.open("parent");
  const container = document.createElement("div");
  root = createRoot(container);
  function Harness() {
    const [selection, setSelection] = useState<SubagentSelection>();
    const [nonce, setNonce] = useState(0);
    const [open, setOpen] = useState(false);
    const [tabs, setTabs] = useState<OpenTab[]>([]);
    const [activeId, setActiveId] = useState<string | null>(null);
    return (
      <div className="flex">
        <main>
          <SessionMessages
            client={h.client}
            actions={{
              onChild: openChild((next) => {
                setSelection(next);
                setNonce((value) => value + 1);
                setOpen(true);
              }),
            }}
          />
          <textarea defaultValue="Unsent draft" />
        </main>
        {selection && (
          <PanelArea
            projectPath={null}
            engineSessionId="parent"
            bucket="project::parent"
            hidden={!open}
            onClose={() => setOpen(false)}
            tabs={tabs}
            setTabs={setTabs}
            activeId={activeId}
            setActiveId={setActiveId}
            requestNonce={nonce}
            requestKind="subagent"
            subagentSelection={selection}
            width={480}
            onResizeStart={() => undefined}
          />
        )}
      </div>
    );
  }
  await act(async () => {
    root!.render(<Harness />);
    await flushMicrotasks();
  });
  const main = nodes(container, "MAIN")[0];
  const parentStream = nodes(main, "DIV").find(
    (node) => props(node)["data-session-feed"] !== undefined,
  );
  expect(Boolean(parentStream)).toBe(true);
  const draft = nodes(main, "TEXTAREA")[0];
  async function openAgent(id: string) {
    const card = nodes(main, "DIV").find((node) => props(node)["data-item-id"] === id);
    const header = nodes(card, "BUTTON").find(
      (node) => props(node)["data-disclosure"] === "subAgent",
    );
    expect(props(header)["aria-expanded"]).toBe(false);
    await click(header);
    await click(nodes(card, "BUTTON").find((node) => props(node)["data-open-child"] === id));
    expect(props(header)["aria-expanded"]).toBe(true);
    await click(header);
  }
  await openAgent("first");
  expect(h.reads()).toContain("first");
  expect(text(main)).toContain("Parent conversation");
  expect(nodes(main, "TEXTAREA")[0]).toBe(draft);
  expect(nodes(main, "DIV").includes(parentStream)).toBe(true);
  let tab = nodes(container, "BUTTON").find((node) => props(node).role === "tab");
  const tabId = props(tab).id;
  expect(text(tab)).toContain("first");
  expect(nodes(container, "DIV").filter((node) => props(node).role === "tabpanel")).toHaveLength(1);
  expect(text(nodes(container, "DIV").find((node) => props(node).role === "tabpanel"))).toContain(
    "Process first",
  );
  expect(text(main)).not.toContain("Process first");
  expect(nodes(container, "BUTTON").some((node) => props(node).role === "combobox")).toBe(false);

  await openAgent("second");
  tab = nodes(container, "BUTTON").find((node) => props(node).role === "tab");
  expect(props(tab).id).toBe(tabId);
  expect(text(tab)).toContain("second");
  expect(text(container)).toContain("Process second");
  expect(text(container)).not.toContain("Process first");
  expect(h.reads()).toEqual(["first", "first", "second", "second"]);
  expect(nodes(container, "BUTTON").some((node) => props(node).role === "combobox")).toBe(false);
  expect(nodes(main, "TEXTAREA")[0]).toBe(draft);

  await click(
    nodes(container, "BUTTON").find((node) => props(node)["aria-label"]?.startsWith("关闭标签:")),
  );
  expect(text(main)).toContain("Parent conversation");
  expect(nodes(main, "DIV").includes(parentStream)).toBe(true);
  expect(nodes(main, "TEXTAREA")[0]).toBe(draft);
  expect(nodes(container, "DIV").filter((node) => props(node).role === "tabpanel")).toHaveLength(0);
});
