import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import { I18nProvider } from "../i18n/I18nProvider";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import type { ToolMessage } from "../types";
import { buildStreamItems, type ToolGroup } from "./streamGroups";

// Synthetic fixtures only: no real pages, accounts or personal data.
const PAGE = {
  title: "Fixture docs",
  url: "https://docs.fixture.test/guide",
  thumbnail: "TE9BRElORw==",
};

function reactPropsOf(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}

function descendants(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(descendants)];
}

// React writes a lone string child as the element's textContent, and the
// mini DOM does not aggregate textContent across children.
function textOf(node: any): string {
  return descendants(node)
    .map((child) =>
      typeof child.nodeValue === "string"
        ? child.nodeValue
        : child.childNodes?.length
          ? ""
          : (child.textContent ?? ""),
    )
    .join("");
}

function attr(node: any, name: string): string | undefined {
  return reactPropsOf(node)[name];
}

function tool(id: string, toolName: string, args: object, result?: string): ToolMessage {
  return {
    kind: "tool",
    id,
    toolName,
    args: JSON.stringify(args),
    result,
    status: "succeeded",
    startedAt: 1,
  };
}

function handoffResult(state: BrowserTakeoverReceipt["state"]): string {
  const receipt: BrowserTakeoverReceipt = {
    id: "00000000-0000-4000-8000-000000000001",
    reason: "verification",
    state,
    title: "Fixture sign up",
    url: "https://signup.fixture.test/register",
  };
  return "Browser handoff: " + JSON.stringify(receipt);
}

describe("browser activity rows", () => {
  let root: Root;
  let container: HTMLElement;
  let ToolGroupCard: typeof import("./ToolGroupCard").ToolGroupCard;
  let BrowserTakeoverCard: typeof import("../tool-cards/BrowserTakeoverCard").BrowserTakeoverCard;
  const browserActivity = mock(async () => PAGE);
  const browserTakeover = mock(
    async (): Promise<(BrowserTakeoverReceipt & { preview?: string }) | null> => null,
  );

  beforeEach(async () => {
    ensureMiniDom();
    (window as any).codeshell = { browserActivity, browserTakeover };
    browserActivity.mockClear();
    browserTakeover.mockClear();
    ({ ToolGroupCard } = await import("./ToolGroupCard"));
    ({ BrowserTakeoverCard } = await import("../tool-cards/BrowserTakeoverCard"));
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
    delete (window as any).codeshell;
  });

  async function render(node: React.ReactNode) {
    await act(async () => {
      root.render(<I18nProvider>{node}</I18nProvider>);
      await flushMicrotasks();
    });
    // The page loader and status poll settle on later microtasks.
    await act(async () => {
      await flushMicrotasks();
      await flushMicrotasks();
    });
  }

  const images = () => descendants(container).filter((node) => node.tagName === "IMG");
  const text = () => textOf(container);

  async function expand() {
    const heading = descendants(container).find(
      (node) => node.tagName === "BUTTON" && reactPropsOf(node)["aria-expanded"] !== undefined,
    );
    await act(async () => {
      reactPropsOf(heading).onClick({ currentTarget: heading, stopPropagation() {} });
      await flushMicrotasks();
    });
  }

  test("an ordinary page visit is one compact line; its picture appears only on demand", async () => {
    const items = buildStreamItems([
      tool("nav-1", "browser_navigate", { url: PAGE.url }),
      {
        kind: "assistant",
        id: "a-1",
        text: "Opened the guide. Here is what it says.",
        streaming: false,
      } as any,
    ]);
    const group = items[0] as ToolGroup;
    expect(group.kind).toBe("tool_group");
    // The reply renders once, as its own message; the row does not copy it.
    expect(JSON.stringify(group)).not.toContain("Opened the guide");
    expect(items[1]).toMatchObject({ kind: "assistant", id: "a-1" });

    await render(<ToolGroupCard group={group} sessionId="s-1" />);
    expect(browserActivity).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Fixture docs");
    // No bare address line and no loading screenshot in the collapsed row.
    expect(text()).not.toContain(PAGE.url);
    expect(images()).toHaveLength(0);

    await expand();
    expect(images().map((node) => attr(node, "src"))).toEqual([
      "data:image/jpeg;base64," + PAGE.thumbnail,
    ]);
  });

  for (const [state, label] of [
    ["cancelled", "已取消"],
    ["returned", "已交还"],
  ] as const) {
    test(`a ${state} handoff settles into one line with no page picture`, async () => {
      const group = buildStreamItems([
        tool("nav-1", "browser_navigate", { url: "https://signup.fixture.test/register" }),
        tool(
          "takeover-1",
          "browser_act",
          { action: "request_takeover", reason: "verification" },
          handoffResult("waiting"),
        ),
      ])[0] as ToolGroup;
      // An older Host still answers the poll with a picture of the form.
      browserTakeover.mockImplementation(async () => ({
        ...JSON.parse(handoffResult(state).slice("Browser handoff: ".length)),
        preview: "Rk9STQ==",
      }));

      await render(<ToolGroupCard group={group} sessionId="s-1" />);
      // The activity that handed a form to the user never requests its preview.
      expect(browserActivity).not.toHaveBeenCalled();
      const handoff = descendants(container).find(
        (node) => attr(node, "data-browser-handoff") !== undefined,
      );
      expect(attr(handoff, "data-browser-handoff")).toBe(state);
      expect(handoff?.tagName).toBe("P");
      expect(textOf(handoff)).toContain(label);
      expect(textOf(handoff)).not.toContain("Fixture sign up");
      expect(text()).not.toContain("signup.fixture.test");
      expect(
        descendants(container).some(
          (node) => node.tagName === "BUTTON" && /交还|取消接管/.test(textOf(node)),
        ),
      ).toBe(false);
      expect(images()).toHaveLength(0);

      await expand();
      expect(images()).toHaveLength(0);
    });
  }

  test("a waiting handoff stays prominent and actionable without a page picture", async () => {
    browserTakeover.mockImplementation(async () => ({
      ...JSON.parse(handoffResult("waiting").slice("Browser handoff: ".length)),
      preview: "Rk9STQ==",
    }));
    await render(
      <BrowserTakeoverCard
        receipt={JSON.parse(handoffResult("waiting").slice("Browser handoff: ".length))}
        sessionId="s-1"
      />,
    );
    const card = descendants(container).find(
      (node) => attr(node, "data-browser-handoff") === "waiting",
    );
    expect(card?.tagName).toBe("SECTION");
    const buttons = descendants(container)
      .filter((node) => node.tagName === "BUTTON")
      .map((node) => textOf(node));
    expect(buttons).toEqual(["打开页面", "完成，交还", "取消接管"]);
    expect(text()).toContain("Fixture sign up · signup.fixture.test");
    expect(text()).not.toContain("/register");
    expect(images()).toHaveLength(0);
  });
});
