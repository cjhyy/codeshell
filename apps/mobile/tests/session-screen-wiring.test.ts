import { expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import { transcriptList } from "./react-native-fixture";

mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: "zh",
    t: ((key, args) => phoneTranslate("zh", key, args)) satisfies PhoneTranslate,
  }),
}));
mock.module("../src/WorkSessionAttachment", () => ({ WorkSessionAttachment: () => null }));
mock.module("../src/MarkdownBody", () => ({ MarkdownBody: () => null }));
mock.module("../src/WorkspaceFilePreview", () => ({ WorkspaceFilePreview: () => null }));
mock.module("../src/RoomApprovalInbox", () => ({ RoomApprovalInbox: () => null }));
const { WorkSessionTranscript } = await import("../src/WorkSessionTranscript");
const { SessionDrawer } = await import("../src/SessionDrawer");

function findReload(node: Element): HTMLElement | undefined {
  if (
    node.tagName?.toLowerCase() === "button" &&
    node.getAttribute("aria-label") === phoneTranslate("zh", "retryExternalSessions")
  )
    return node as HTMLElement;
  for (const child of Array.from(node.childNodes ?? [])) {
    const match = findReload(child as Element);
    if (match) return match;
  }
}

function text(node: Node): string {
  return node.childNodes?.length
    ? Array.from(node.childNodes, text).join("")
    : (node.nodeValue ?? node.textContent ?? "");
}

test("fresh, loading and retry screens reserve the space above the composer", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    for (const phase of ["fresh", "loading", "error"] as const) {
      await act(async () => {
        root.render(
          React.createElement(WorkSessionTranscript, {
            read: { retry() {} } as never,
            selection: { sessionId: "s", phase } as never,
          }),
        );
      });
      if (phase === "fresh") expect(text(container)).toContain("发一条消息开始");
      expect((container.childNodes[0] as Element).getAttribute("data-flex")).toBe("1");
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("a disabled external provider has one actionable explanation, distinct from an empty search", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    for (const provider of ["claude", "codex"] as const) {
      for (const enabled of [false, true]) {
        let on = enabled;
        const api = {
          display: { get() {}, forget() {} },
          read: async () => ({ enabled: on, sessions: [], next: null }),
        };
        await act(async () => {
          root.render(
            React.createElement(SessionDrawer, {
              api: api as never,
              app: {
                status: "online",
                sessions: [],
                projects: [],
                loading: {},
                sessionsHasMore: true,
              } as never,
              options: { provider, mode: "time", external: true },
              onChange() {},
              onOpen() {},
              onExternal() {},
              onCreate() {},
            }),
          );
        });
        const rendered = text(container);
        expect(rendered.includes("没有匹配的会话")).toBe(enabled);
        expect(rendered.includes("外部 CLI 会话")).toBe(!enabled);
        expect(rendered).not.toContain(phoneTranslate("zh", "loadMoreSessions"));
        if (!enabled) {
          on = true;
          const button = findReload(container);
          expect(button).toBeDefined();
          const props = Object.keys(button!).find((key) => key.startsWith("__reactProps"))!;
          await act(async () => {
            (button as any)[props].onClick();
          });
          expect(text(container)).toContain("没有匹配的会话");
          expect(text(container)).not.toContain("外部 CLI 会话");
        }
      }
    }
  } finally {
    await act(async () => root.unmount());
  }
});

const LINE = 20;
const VIEWPORT = 600;
/** Every text takes one line per row of text; everything else stacks. */
const heightOf = (node: any): number =>
  node.childNodes?.length
    ? node.childNodes.reduce((sum: number, child: any) => sum + heightOf(child), 0)
    : text(node)
      ? LINE * text(node).split("\n").length
      : 0;
function topIn(node: any, ancestor: any): number {
  let top = 0;
  for (let at = node; at !== ancestor; at = at.parentNode) {
    if (!at?.parentNode) throw Error("Not mounted");
    for (const before of at.parentNode.childNodes) {
      if (before === at) break;
      top += heightOf(before);
    }
  }
  return top;
}

/** A Session whose list is laid out and scrolled like the phone's inverted one. */
async function longSession(steps = 183) {
  ensureMiniDom();
  const container = document.createElement("div");
  const prototype = Object.getPrototypeOf(container);
  prototype.measureLayout = function (this: any, ancestor: any, done: (...at: number[]) => void) {
    if (this === ancestor) done(0, 0, 0, heightOf(this));
    else done(0, topIn(this, ancestor), 0, heightOf(this));
  };
  const root = createRoot(container);
  let offset = 0;
  const moves: number[] = [];
  const at = (y: number) => {
    offset = Math.max(0, Math.min(y, heightOf(transcriptList.content) - VIEWPORT));
    transcriptList.props!.onScroll({ nativeEvent: { contentOffset: { y: offset } } });
  };
  transcriptList.scrollTo = (y) => {
    moves.push(y);
    at(y);
  };
  const turn = (id: string, operations: number) => ({
    turnId: id,
    status: "completed",
    stats: { operations, subAgents: 0, byType: {} },
  });
  const state = {
    turns: [
      ...Array.from({ length: 40 }, (_, index) => turn("old-" + index, 7)),
      turn("long", steps),
      turn("after", 9),
      turn("new", 10),
    ],
    visibleItems: [] as object[],
    expanded: [] as string[],
    optimistic: [],
  };
  const waiting: Array<() => void> = [];
  const later = (change: () => unknown) =>
    new Promise<any>((resolve) => waiting.push(() => resolve(change())));
  let sessionId = "s";
  const step = (index: number) => ({
    type: "commandExecution",
    itemId: "step-" + index,
    turnId: "long",
    status: "completed",
    command: { text: "run " + index + "." },
  });
  const read = {
    expand: (id: string) =>
      later(() => {
        state.expanded = [id];
        state.visibleItems = Array.from({ length: steps }, (_, index) => step(index));
        draw();
      }),
    collapse: () =>
      later(() => {
        state.expanded = [];
        state.visibleItems = [];
        draw();
      }),
    readItem: (_turn: string, id: string) =>
      later(() => ({
        ...step(Number(id.slice(5))),
        result: { text: Array.from({ length: 60 }, (_, line) => "line " + line).join("\n") },
      })),
  };
  function draw() {
    root.render(
      React.createElement(WorkSessionTranscript, {
        read: read as never,
        selection: { sessionId, phase: "ready", session: { ...state } } as never,
      }),
    );
  }
  await act(async () => draw());
  expect(heightOf(transcriptList.content)).toBe(43 * LINE);
  transcriptList.props!.onLayout({ nativeEvent: { layout: { height: VIEWPORT } } });
  const find = (label: string, node: any = container): any =>
    node.getAttribute?.("aria-label")?.includes(label)
      ? node
      : Array.from(node.childNodes ?? []).reduce(
          (hit: any, child) => hit ?? find(label, child),
          undefined,
        );
  const button = (label: string) => {
    const node = find(label);
    if (!node) throw Error("Missing " + label);
    return node;
  };
  return {
    state,
    moves,
    at: (y: number) => act(async () => at(y)),
    offset: () => offset,
    /** Distance of a title's top from the bottom edge of the screen. */
    screen(label: string) {
      const node = button(label);
      let row = node;
      while (row.parentNode !== transcriptList.content) row = row.parentNode;
      return topIn(row, row.parentNode) + heightOf(row) - topIn(node, row) - offset;
    },
    press: (label: string) =>
      act(async () => {
        const node = button(label);
        node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!].onClick();
      }),
    answer: () => act(async () => waiting.splice(0).forEach((resolve) => resolve())),
    draw: () => act(async () => draw()),
    select: (id: string) =>
      act(async () => {
        sessionId = id;
        draw();
      }),
    drag: () => act(async () => transcriptList.props!.onScrollBeginDrag()),
    close: () => act(async () => root.unmount()),
  };
}

const long = "183 个操作";

test("opening and closing a 183-step turn and the steps inside it leaves the pressed title in place", async () => {
  const ui = await longSession();
  try {
    const title = ui.screen(long);
    await ui.press(long);
    await ui.answer();
    expect(ui.offset()).toBeGreaterThan(3000);
    expect(ui.screen(long)).toBe(title);

    // A step in the middle: its output arrives later, while newer turns appear below.
    await ui.at(1500);
    const step = ui.screen("run 100.");
    await ui.press("run 100.");
    expect(ui.screen("run 100.")).toBe(step);
    ui.state.turns = [
      ...ui.state.turns,
      { turnId: "live", status: "completed", stats: { operations: 1, subAgents: 0, byType: {} } },
    ];
    await ui.draw();
    expect(ui.screen("run 100.")).toBe(step);
    await ui.answer();
    expect(ui.screen("run 100.")).toBe(step);
    // One right after another, before the first has settled.
    const next = ui.screen("run 104.");
    await ui.press("run 104.");
    await ui.answer();
    expect(ui.screen("run 104.")).toBe(next);
    await ui.press("run 100.");
    await ui.press("run 104.");

    await ui.at(ui.offset() + ui.screen(long) - 300);
    expect(ui.screen(long)).toBe(300);
    await ui.press(long);
    await ui.answer();
    // Closed, everything below fits the screen: the live end is as far as it goes.
    expect(ui.offset()).toBe(0);
  } finally {
    await ui.close();
  }
});

test("closing a long turn keeps its title where it was when there is room below", async () => {
  const ui = await longSession();
  try {
    ui.state.turns = [
      ...ui.state.turns,
      ...Array.from({ length: 60 }, (_, index) => ({
        turnId: "later-" + index,
        status: "completed",
        stats: { operations: 1, subAgents: 0, byType: {} },
      })),
    ];
    await ui.draw();
    await ui.at(503);
    const title = ui.screen(long);
    expect(ui.offset()).toBe(503);
    for (let round = 0; round < 3; round++) {
      await ui.press(long);
      await ui.answer();
      expect(ui.screen(long)).toBe(title);
      expect(ui.moves.length).toBeGreaterThan(round);
    }
  } finally {
    await ui.close();
  }
});

test("a late answer never moves a list the reader has scrolled, or another Session", async () => {
  const ui = await longSession();
  try {
    await ui.press(long);
    await ui.drag();
    await ui.answer();
    expect(ui.moves).toEqual([]);
    await ui.press(long);
    await ui.select("other");
    await ui.answer();
    expect(ui.moves).toEqual([]);
  } finally {
    await ui.close();
  }
});

test("a message shown elsewhere has no transcript row; an unconfirmed row can only be checked", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  const verify = mock(() => {});
  const draw = (hidden: string[]) =>
    act(async () =>
      root.render(
        React.createElement(WorkSessionTranscript, {
          read: {} as never,
          selection: {
            sessionId: "s",
            phase: "ready",
            session: {
              turns: [],
              visibleItems: [],
              expanded: [],
              optimistic: [
                { clientMessageId: "a", input: { text: "a" }, status: "unknown" },
                { clientMessageId: "b", input: { text: "b" }, status: "sending" },
              ],
            },
          } as never,
          inputs: { elsewhere: (id) => hidden.includes(id), verify },
        }),
      ),
    );
  try {
    const [sending, unknown, check] = (
      ["workInputSending", "workInputUnconfirmed", "verifyDelivery"] as const
    ).map((key) => phoneTranslate("zh", key));
    await draw([]);
    for (const part of [sending, unknown, check]) expect(text(container)).toContain(part!);
    await draw(["a"]);
    expect(text(container)).toContain(sending!);
    expect(text(container)).not.toContain(unknown!);
    await draw(["a", "b"]);
    expect(text(container)).not.toContain(sending!);
  } finally {
    await act(async () => root.unmount());
  }
});
