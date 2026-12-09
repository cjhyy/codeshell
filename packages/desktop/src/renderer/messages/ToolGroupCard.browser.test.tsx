import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import { I18nProvider } from "../i18n/I18nProvider";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import type { Message, ToolMessage } from "../types";
import { buildStreamItems, type ToolGroup, type TurnProcessGroup } from "./streamGroups";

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

const user = (id: string, text: string): Message => ({ kind: "user", id, text }) as Message;
const say = (id: string, text: string): Message =>
  ({ kind: "assistant", id, text, done: true }) as Message;
const navigate = tool("nav-1", "browser_navigate", { url: "https://signup.fixture.test/register" });
const observe = tool("observe-1", "browser_observe", { mode: "snapshot" }, "Fixture");
const takeover = tool(
  "takeover-1",
  "browser_act",
  { action: "request_takeover", reason: "verification" },
  handoffResult("waiting"),
);
const narration = say("narration", "NARRATION: the form is loading.");

describe("browser activity card", () => {
  let root: Root;
  let container: HTMLElement;
  let ToolGroupCard: typeof import("./ToolGroupCard").ToolGroupCard;
  let TurnProcessGroupCard: typeof import("./TurnProcessGroupCard").TurnProcessGroupCard;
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
    ({ TurnProcessGroupCard } = await import("./TurnProcessGroupCard"));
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

  const card = () =>
    descendants(container).find((node) => attr(node, "data-browser-activity") === "");
  const heading = () =>
    descendants(card()).find((node) => attr(node, "data-tool-group-heading") === "");
  const buttons = () =>
    descendants(container)
      .filter((node) => node.tagName === "BUTTON")
      .map((node) => textOf(node));
  const click = async (label: string) => {
    const button = descendants(container).find(
      (node) => node.tagName === "BUTTON" && textOf(node) === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      reactPropsOf(button).onClick({ currentTarget: button, stopPropagation() {} });
      await flushMicrotasks();
      await flushMicrotasks();
    });
  };

  test("an ordinary visit is one title line; its picture appears only on demand", async () => {
    const items = buildStreamItems([
      tool("nav-docs", "browser_navigate", { url: PAGE.url }),
      say("a-1", "Opened the guide. Here is what it says."),
    ]);
    const group = items[0] as ToolGroup;
    // The reply renders once, as its own message; the card does not copy it.
    expect(JSON.stringify(group)).not.toContain("Opened the guide");
    expect(items[1]).toMatchObject({ kind: "assistant", id: "a-1" });

    await render(<ToolGroupCard group={group} sessionId="s-1" />);
    expect(browserActivity).toHaveBeenCalledTimes(1);
    expect(textOf(heading())).toBe("Fixture docs已完成");
    expect(text()).not.toContain(PAGE.url);
    expect(images()).toHaveLength(0);

    await expand();
    expect(images().map((node) => attr(node, "src"))).toEqual([
      "data:image/jpeg;base64," + PAGE.thumbnail,
    ]);
  });

  test("a waiting handoff is directly actionable, with the reason-specific primary action", async () => {
    browserTakeover.mockImplementation(async () => ({
      ...JSON.parse(handoffResult("waiting").slice("Browser handoff: ".length)),
      preview: "Rk9STQ==",
    }));
    const group = buildStreamItems([navigate, narration, observe, takeover])[0] as ToolGroup;
    await render(<ToolGroupCard group={group} sessionId="s-1" />);
    expect(attr(card(), "data-browser-handoff")).toBe("waiting");
    expect(attr(heading(), "aria-expanded")).toBe(false);
    expect(buttons()).toEqual(["Fixture sign up等待你操作", "去验证", "完成，交还", "取消接管"]);
    // Details (navigation, narration, observation) stay in the collapsed body.
    expect(text()).not.toContain("NARRATION");
    // Old Hosts still attach a page picture to the status reply: never shown.
    expect(images()).toHaveLength(0);
    expect(browserActivity).not.toHaveBeenCalled();
  });

  for (const [action, label, state, status] of [
    ["cancel", "取消接管", "cancelled", "已取消"],
    ["return", "完成，交还", "returned", "已交还"],
  ] as const) {
    test(`clicking ${action} settles the same card into its title line`, async () => {
      let current: BrowserTakeoverReceipt["state"] = "waiting";
      browserTakeover.mockImplementation(async (...args: unknown[]) => {
        if (args[2] === action) current = state;
        return {
          ...JSON.parse(handoffResult(current).slice("Browser handoff: ".length)),
          preview: "Rk9STQ==",
        };
      });
      const group = buildStreamItems([navigate, observe, takeover])[0] as ToolGroup;
      await render(<ToolGroupCard group={group} sessionId="s-1" />);
      const before = card();
      await click(label);
      expect(browserTakeover.mock.calls.some((call) => call[2] === action)).toBe(true);
      expect(card()).toBe(before);
      expect(attr(card(), "data-browser-handoff")).toBe(state);
      expect(buttons()).toEqual(["Fixture sign up" + status]);
      expect(text().split("Fixture sign up")).toHaveLength(2);
      expect(text()).not.toContain("signup.fixture.test");
      expect(images()).toHaveLength(0);
      await expand();
      expect(images()).toHaveLength(0);
    });
  }

  test("a replayed waiting receipt the Host no longer knows settles as cancelled", async () => {
    browserTakeover.mockImplementation(async () => null);
    const group = buildStreamItems([navigate, takeover])[0] as ToolGroup;
    await render(<ToolGroupCard group={group} sessionId="s-1" />);
    expect(attr(card(), "data-browser-handoff")).toBe("cancelled");
    expect(buttons()).toEqual(["Fixture sign up已取消"]);
  });

  test("appending later steps keeps the same card, its disclosure and its position", async () => {
    browserTakeover.mockImplementation(async () =>
      JSON.parse(handoffResult("waiting").slice("Browser handoff: ".length)),
    );
    const first = buildStreamItems([navigate])[0] as ToolGroup;
    await render(<ToolGroupCard key={first.id} group={first} sessionId="s-1" />);
    const before = card();
    await expand();
    const later = buildStreamItems([navigate, narration, observe, takeover])[0] as ToolGroup;
    expect(later.id).toBe(first.id);
    await render(<ToolGroupCard key={later.id} group={later} sessionId="s-1" />);
    expect(card()).toBe(before);
    expect(attr(heading(), "aria-expanded")).toBe(true);
    expect(text().split("NARRATION")).toHaveLength(2);
    expect(attr(card(), "data-browser-handoff")).toBe("waiting");
  });

  test("a collapsed process keeps its browser card visible without a duplicate", async () => {
    browserTakeover.mockImplementation(async () =>
      JSON.parse(handoffResult("waiting").slice("Browser handoff: ".length)),
    );
    const mixed = buildStreamItems([
      user("u", "Check the sign-up page."),
      tool("bash-1", "Bash", { command: "echo before" }, "BASH-OUTPUT"),
      navigate,
      narration,
      observe,
      takeover,
      say("final", "FINAL"),
    ]);
    const process = mixed[1] as TurnProcessGroup;
    expect(process.kind).toBe("turn_process_group");
    expect(mixed[2]).toMatchObject({ kind: "assistant", id: "final" });
    await render(<TurnProcessGroupCard group={process} sessionId="s-1" />);
    // The process header stays closed and its other tools stay hidden...
    expect(text()).not.toContain("BASH-OUTPUT");
    expect(text()).not.toContain("echo before");
    // ...while the one browser card and its actions are visible.
    expect(
      descendants(container).filter((node) => attr(node, "data-browser-activity") === ""),
    ).toHaveLength(1);
    expect(buttons()).toContain("去验证");

    const browserOnly = buildStreamItems([
      user("u", "Check the sign-up page."),
      navigate,
      narration,
      observe,
      takeover,
      say("final", "FINAL"),
    ])[1] as TurnProcessGroup;
    await render(<TurnProcessGroupCard group={browserOnly} sessionId="s-1" />);
    expect(
      descendants(container).some((node) =>
        /cs-process-heading/.test(attr(node, "className") ?? ""),
      ),
    ).toBe(false);
    expect(buttons()[0]).toBe("Fixture sign up等待你操作");
  });

  test("the standalone handoff card keeps its actions and never shows a page picture", async () => {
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
    expect(buttons()).toEqual(["打开页面", "完成，交还", "取消接管"]);
    expect(text()).toContain("Fixture sign up · signup.fixture.test");
    expect(text()).not.toContain("/register");
    expect(images()).toHaveLength(0);
  });
});
