import { expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { MobileSessionReads } from "@codeshell/web/hooks/mobileSessionReads";
import { sessionInputConflict } from "@cjhyy/code-shell-core/session-v2";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import {
  V3Host,
  v3Error,
  v3HostId,
  v3Opened,
  v3Row,
} from "../../../packages/web/src/test-utils/sessionV3Host";
import { earlierWorkDraft, MobileMessageDraft } from "../src/message-draft";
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
const { useSessionDelivery } = await import("../src/session-delivery");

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
  const latest: { current: (() => void) | null } = { current: null };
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
        latest,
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
    latest: () => act(async () => latest.current!()),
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

test("showing the newest message moves the real list and ends a held title; reading does not", async () => {
  const ui = await longSession();
  try {
    await ui.at(350);
    const before = ui.offset();
    expect(before).toBeGreaterThan(0);
    await ui.latest();
    expect([ui.offset(), ui.moves]).toEqual([0, [0]]);
    // A turn is still opening, so its title holds the list where the reader was.
    await ui.at(before);
    await ui.press(long);
    await ui.latest();
    await ui.answer();
    expect(ui.offset()).toBe(0);
    // Opening and closing a step while reading history never jumps to the end.
    await ui.at(1500);
    await ui.press("run 100.");
    await ui.answer();
    await ui.press("run 100.");
    await ui.draw();
    expect(ui.offset()).toBeGreaterThan(1000);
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

/** One Session screen over the real phone reader and Session client. */
async function deliveryScreen(turns: object[]) {
  ensureMiniDom();
  const settle = async () => {
    for (let round = 0; round < 8; round++) await new Promise((done) => setTimeout(done, 0));
  };
  const saved = new Map<string, string>();
  const reads = new MobileSessionReads(() => ({
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  }));
  const connect = async (
    prepare: (host: V3Host) => void,
    { device = "phone", authorization }: { device?: string; authorization?: object } = {},
  ) => {
    const sent: string[] = [];
    const host = new V3Host({ sent, message: (event) => void reads.observe(event as never) });
    host.rows = [v3Row("s")];
    host.answers["session-v2/sessions/open"] = () => {
      const { result } = v3Opened(host.rows[0]!);
      return { result: { ...result, turns } };
    };
    prepare(host);
    await act(async () => {
      reads.connect(
        {
          type: "auth.ok",
          device: { id: device, name: "Phone" },
          sessionReadHostId: v3HostId,
        } as never,
        (event) => !!sent.push(JSON.stringify(event)),
        authorization,
      );
      await host.drain(settle);
      // Another device: the phone went home, and the person opens the Session again.
      if (device !== "phone") reads.deselect();
      void reads.select(
        "s",
        () => {},
        () => true,
      );
      await host.drain(settle);
    });
    return host;
  };
  // As RemoteScreen keeps them: one draft per draft key.
  const drafts = new Map<string, MobileMessageDraft>();
  let draft = new MobileMessageDraft();
  const app = {
    activeSessionId: "s",
    status: "online",
    chat: {},
    loading: {},
    checkDelivery: async (_kind: string, id: string, inputId: string) => {
      try {
        const receipt = await reads.checkInput(id, inputId);
        if (!receipt || receipt === "queued" || receipt.status === "unknown") return "unknown";
        reads.forgetInput(inputId);
        return receipt.status;
      } catch {
        return "unknown";
      }
    },
    sendChat: async (input: Parameters<RemoteApp["sendChat"]>[0]) => {
      try {
        const scope = await reads.inputScope("s");
        const receipt = await reads.submitInput(scope, input.clientMessageId!, {
          text: input.text,
        });
        return receipt.status === "accepted";
      } catch {
        input.onUncertain?.(input.clientMessageId!);
        return false;
      }
    },
  } as unknown as RemoteApp;
  let refresh = () => {};
  let send!: () => Promise<void>;
  function Screen() {
    const latest = React.useRef<(() => void) | null>(null);
    const [, bump] = React.useReducer((count: number) => count + 1, 0);
    refresh = bump;
    const view = React.useSyncExternalStore(reads.subscribe, reads.getSnapshot);
    const target = view.draftTarget;
    if (target) {
      if (!drafts.has(target.key))
        drafts.set(
          target.key,
          drafts.size
            ? (earlierWorkDraft(drafts, target.earlier, true) ?? new MobileMessageDraft())
            : draft,
        );
      draft = drafts.get(target.key)!;
    }
    const delivery = useSessionDelivery({
      app,
      sessionId: "s",
      selection: view.selection,
      composer: draft,
      refreshDraft: bump,
      online: reads.connected && view.selection?.phase === "ready",
      latest,
    });
    const { inputs } = delivery;
    verify = inputs.verify;
    send = delivery.send;
    return React.createElement(WorkSessionTranscript, {
      read: {} as never,
      selection: view.selection,
      inputs,
      latest,
    });
  }
  let verify: (() => void) | undefined;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(React.createElement(Screen)));
  return {
    get draft() {
      return draft;
    },
    connect,
    /** How often the transcript calls a message unconfirmed. */
    unconfirmed: () =>
      text(container).split(phoneTranslate("zh", "workInputUnconfirmed")).length - 1,
    async send(host: V3Host) {
      await act(async () => {
        void send();
        await host.drain(settle);
      });
    },
    edit: (value: string) =>
      act(async () => {
        draft.edit(value);
        refresh();
      }),
    drop: () =>
      act(async () => {
        reads.disconnect();
        await settle();
      }),
    drain: (host: V3Host) => act(async () => host.drain(settle)),
    verify: (host: V3Host) =>
      act(async () => {
        verify?.();
        await host.drain(settle);
      }),
    async close() {
      await act(async () => root.unmount());
      reads.disconnect(true);
    },
  };
}

const oneTurn = (status: "inProgress" | "completed") => [
  {
    turnId: "turn",
    ordinal: 1,
    updatedOrdinal: 1,
    status,
    stats: { operations: 1, subAgents: 0, byType: {}, backgroundRunning: 0 },
    itemsView: "summary",
    items: [],
  },
];
const submitInput = "session-v2/sessions/submitInput";
const getReceipt = "session-v2/sessions/getInputReceipt";
const queueRead = "session-v2/sessions/queue";
const emptyQueue = () => ({
  result: {
    hostId: v3HostId,
    sessionId: "s",
    generation: "a".repeat(64),
    version: 0,
    paused: false,
    items: [],
  },
});

test.each([
  ["before any turn", [], false],
  ["while a turn runs", oneTurn("inProgress"), false],
  ["after the last turn", oneTurn("completed"), false],
  ["beside a newer draft", [], true],
] as const)(
  "a message refused while the phone was away comes back once and is never lost: %s",
  async (_case, turns, newer) => {
    const ui = await deliveryScreen([...turns]);
    const photo = {
      clientId: "photo",
      file: new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
    };
    try {
      const before = await ui.connect((host) => delete host.answers[submitInput]);
      await ui.edit("first");
      ui.draft.addAttachments([photo]);
      const moves: number[] = [];
      transcriptList.scrollTo = (offset) => moves.push(offset);
      await ui.send(before);
      expect(moves).toEqual([0]);
      expect(before.reads(submitInput)).toHaveLength(1);
      await ui.drop();
      expect([ui.unconfirmed(), ui.draft.text, ui.draft.unsent]).toEqual([1, "", []]);
      if (newer) await ui.edit("second");

      // The shared client learns of the refusal and drops its row; the composer's own
      // read fails. Until it knows, the message is still on screen as unconfirmed.
      const after = await ui.connect((host) => {
        let lookups = 0;
        host.answers[getReceipt] = (params) =>
          ++lookups === 2
            ? v3Error(-32603, "unavailable")
            : { result: { ...params, status: "rejected", message: "refused" } };
      });
      expect(after.reads(getReceipt)).toHaveLength(2);
      expect([ui.unconfirmed(), ui.draft.unsent]).toEqual([1, []]);

      const place = () => [
        ui.unconfirmed(),
        ui.draft.text,
        ui.draft.attachments,
        ui.draft.unsent.map((message) => [message.text, message.attachments]),
      ];
      const back = newer ? [0, "second", [], [["first", [photo]]]] : [0, "first", [photo], []];
      await ui.verify(after);
      expect(place()).toEqual(back);
      // Another connection finds nothing left to ask and makes no second copy.
      await ui.drop();
      const again = await ui.connect(() => {});
      expect(place()).toEqual(back);
      expect([again.reads(getReceipt), again.reads(submitInput)]).toEqual([[], []]);
      expect(after.reads(submitInput)).toEqual([]);
    } finally {
      await ui.close();
    }
  },
);

test.each([
  ["the computer has it", "same authorization"],
  ["the computer never got it", "same authorization"],
  ["the computer has it", "another sign-in"],
] as const)(
  "an unconfirmed message after the computer renamed this phone: %s, %s",
  async (outcome, access) => {
    const ui = await deliveryScreen([]);
    const photo = {
      clientId: "photo",
      file: new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
    };
    const grant = {};
    try {
      const before = await ui.connect((host) => delete host.answers[submitInput], {
        device: "grant-1",
        authorization: grant,
      });
      await ui.edit("first");
      ui.draft.addAttachments([photo]);
      await ui.send(before);
      const { inputId } = before.reads(submitInput)[0]!.params as { inputId: string };
      const sender = ui.draft;
      await ui.drop();

      const received = outcome === "the computer has it";
      const same = access === "same authorization";
      const owner = same ? grant : {};
      // The Host refuses to answer another device about an input it holds.
      const after = await ui.connect(
        (host) => {
          host.answers[queueRead] = emptyQueue;
          host.answers[getReceipt] = (params) =>
            received
              ? v3Error(sessionInputConflict, "conflict")
              : { result: { ...params, status: "missing" } };
        },
        { device: "grant-2", authorization: owner },
      );
      if (!same) {
        // Nothing proves the account, so nothing of the old draft is shown.
        expect([ui.draft === sender, ui.draft.text, ui.unconfirmed()]).toEqual([false, "", 0]);
        expect(after.reads(getReceipt)).toEqual([]);
        return;
      }
      expect(ui.draft).toBe(sender);
      expect(after.reads(getReceipt).map((frame) => frame.params)).toContainEqual(
        expect.objectContaining({ inputId }),
      );
      if (!received) {
        // Proven missing: back in the composer for a person to send again.
        expect([ui.draft.text, ui.draft.attachments, ui.unconfirmed()]).toEqual([
          "first",
          [photo],
          0,
        ]);
      } else {
        expect([ui.draft.text, ui.unconfirmed()]).toEqual(["", 1]);
        await ui.drop();
        // The Session's history carries the same input: it was taken after all.
        const later = await ui.connect(
          (host) => {
            host.answers[queueRead] = emptyQueue;
            host.answers[getReceipt] = () => v3Error(sessionInputConflict, "conflict");
            const open = host.answers["session-v2/sessions/open"] as () => {
              result: { turns: object[] };
            };
            host.answers["session-v2/sessions/open"] = () => {
              const { result } = open();
              return {
                result: {
                  ...result,
                  turns: [
                    {
                      ...oneTurn("completed")[0],
                      items: [
                        {
                          itemId: "message",
                          turnId: "turn",
                          ordinal: 1,
                          ordinalInFrame: 0,
                          updatedOrdinal: 1,
                          source: { channel: "native" },
                          type: "userMessage",
                          status: "completed",
                          text: { text: "first" },
                          clientMessageId: inputId,
                        },
                      ],
                    },
                  ],
                },
              };
            };
          },
          { device: "grant-3", authorization: owner },
        );
        expect(ui.draft).toBe(sender);
        expect([ui.draft.text, ui.draft.awaiting, ui.unconfirmed()]).toEqual(["", [], 0]);
        expect(later.reads(submitInput)).toEqual([]);
      }
      expect(after.reads(submitInput)).toEqual([]);
    } finally {
      await ui.close();
    }
  },
);
