import { afterEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../src/test-utils/renderHook.js";
import { BrowserActivity } from "./BrowserActivity.js";
import type { BrowserActivityGroup } from "./processActivityProjection.js";

// Synthetic fixtures only: no real pages, accounts or personal data.
const PAGE = { title: "Fixture docs", url: "https://docs.fixture.test/guide", thumbnail: "QUJD" };
const roots: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    await act(async () => root.unmount());
    document.body.removeChild(container);
  }
});

function text(node: any): string {
  return `${node.nodeValue ?? (node.childNodes?.length ? "" : (node.textContent ?? ""))}${Array.from(
    node.childNodes ?? [],
  )
    .map(text)
    .join("")}`;
}
function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps"))!;
  return node[key];
}

async function render(group: BrowserActivityGroup, loadPage: () => Promise<typeof PAGE>) {
  ensureMiniDom();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(
      <BrowserActivity group={group} detailScope="s" running={false} loadPage={loadPage} />,
    );
    await flushMicrotasks();
  });
  await act(async () => {
    await flushMicrotasks();
    await flushMicrotasks();
  });
  return container;
}

const tool = (id: string, extra: Record<string, unknown> = {}) =>
  ({ kind: "tool", id, name: "browser_navigate", done: true, ...extra }) as any;

test("an ordinary activity is one line; the page picture only shows when opened", async () => {
  const loadPage = mock(async () => PAGE);
  const container = await render(
    { kind: "browser-activity", id: "browser:one", items: [tool("one")] },
    loadPage,
  );
  expect(loadPage).toHaveBeenCalledTimes(1);
  expect(text(container)).toContain("Fixture docs");
  expect(text(container)).not.toContain(PAGE.url);
  expect(nodes(container).filter((node) => node.tagName === "IMG")).toHaveLength(0);
  const heading = nodes(container).find((node) => node.tagName === "BUTTON");
  await act(async () => {
    props(heading).onClick();
    await flushMicrotasks();
  });
  expect(nodes(container).filter((node) => node.tagName === "IMG")).toHaveLength(1);
});

test("an activity that handed a form to the user never loads or shows its picture", async () => {
  const loadPage = mock(async () => PAGE);
  const container = await render(
    {
      kind: "browser-activity",
      id: "browser:one",
      items: [
        tool("one"),
        tool("two", {
          name: "browser_act",
          args: { action: "request_takeover" },
          browserTakeover: {
            id: "00000000-0000-4000-8000-000000000002",
            reason: "verification",
            state: "cancelled",
            title: "Fixture sign up",
            url: "https://signup.fixture.test/register",
          },
        }),
      ],
    },
    loadPage,
  );
  expect(loadPage).not.toHaveBeenCalled();
  expect(text(container)).toContain("已取消");
  expect(text(container)).not.toContain("Fixture sign up");
  expect(text(container)).not.toContain("signup.fixture.test");
  expect(nodes(container).filter((node) => node.tagName === "IMG")).toHaveLength(0);
});

test("narration inside one task stays in the opened body, once", async () => {
  const container = await render(
    {
      kind: "browser-activity",
      id: "browser:one",
      items: [
        tool("one"),
        { kind: "assistant", id: "note", text: "NARRATION", reasoning: "", done: true },
        tool("two"),
      ] as any,
    },
    mock(async () => PAGE),
  );
  const narration = nodes(container).find(
    (node) => text(node) === "NARRATION" && node.tagName === "P",
  );
  expect(props(narration).hidden).toBe(true);
  await act(async () => {
    props(nodes(container).find((node) => node.tagName === "BUTTON")).onClick();
    await flushMicrotasks();
  });
  expect(props(narration).hidden).toBe(false);
  expect(text(container).split("NARRATION")).toHaveLength(2);
});
