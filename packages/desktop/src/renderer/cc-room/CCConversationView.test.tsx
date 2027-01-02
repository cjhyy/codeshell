import { afterEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { cleanup, exchange, tick, turnOf } from "../test-utils/v3Host.fixture";
import { roomApprovals } from "../test-utils/roomApprovals.fixture";
import { desktopSessions } from "../test-utils/desktopSessions.fixture";
import { delta, done, user, type Frame } from "../../../scripts/session-items-fixture";
import { useCcRoomSettings } from "./useCcRoomSettings";
import type { CcRoomSettingsState } from "../../shared/mobile-remote";

// `bun test` shares one module registry across files, and CCRoomView's suite
// stubs "./CCConversationView". Re-register the real module through a distinct
// specifier so these tests exercise the component no matter the file order.
const realConversationView = await import("./CCConversationView?real");
mock.module("./CCConversationView", () => realConversationView);
const { CCConversationView } = realConversationView;

let root: Root | null = null;

describe("native CLI settings authority", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (cause: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }
  async function setup() {
    ensureMiniDom();
    let state: CcRoomSettingsState = {
      roomId: "room-a",
      sessionId: "thread-a",
      cwd: "/repo",
      kind: "codex",
      permissionMode: "default",
      modelKey: null,
      observing: false,
    };
    let input: Parameters<typeof useCcRoomSettings>[0] = {
      roomId: state.roomId,
      sessionId: state.sessionId,
      cwd: state.cwd,
      kind: "codex",
      mode: "default",
      active: true,
      observing: false,
      isSending: () => false,
    };
    const requests: unknown[][] = [];
    let response = deferred<any>();
    let read = async () => state;
    let catalogCalls = 0;
    Object.assign(window, {
      codeshell: {
        ccRoom: {
          settingsState: () => read(),
          onRoomState: () => () => {},
          openSession: (...args: unknown[]) => {
            requests.push(args);
            return response.promise;
          },
        },
        externalRuntime: {
          models: async () => {
            catalogCalls++;
            return [
              { key: "codex/one", kind: "codex", label: "One" },
              { key: "claude-code/sonnet", kind: "claude-code", label: "Sonnet" },
            ];
          },
        },
      },
    });
    const hook = await renderHook(() => useCcRoomSettings(input));
    expect(catalogCalls).toBe(0);
    await act(async () => hook.result.current.onModelMenuOpenChange(true));
    return {
      hook,
      requests,
      get response() {
        return response;
      },
      resetResponse() {
        response = deferred<any>();
      },
      setRead(value: typeof read) {
        read = value;
      },
      setState(value: Partial<CcRoomSettingsState>) {
        state = { ...state, ...value };
      },
      async setInput(value: Partial<typeof input>) {
        input = { ...input, ...value };
        await hook.rerender();
      },
      get catalogCalls() {
        return catalogCalls;
      },
    };
  }
  test("keeps confirmed values until the receipt and rejects stale reads, wrong kinds and duplicate changes", async () => {
    const f = await setup();
    try {
      expect(f.hook.result.current.models.map((entry) => entry.key)).toEqual(["codex/one"]);
      await act(async () => {
        await f.hook.result.current.change({ modelKey: "claude-code/sonnet" });
      });
      expect(f.requests).toHaveLength(0);
      const old = deferred<CcRoomSettingsState>();
      f.setRead(() => old.promise);
      let reading!: Promise<void>;
      let changing!: Promise<void>;
      await act(async () => {
        reading = f.hook.result.current.refresh();
        changing = f.hook.result.current.change({ modelKey: "codex/one" });
        expect(f.hook.result.current.isChanging()).toBe(true);
        void f.hook.result.current.change({ mode: "acceptEdits" });
      });
      expect(f.requests).toEqual([
        ["thread-a", "/repo", "default", "codex", { roomId: "room-a", modelKey: "codex/one" }],
      ]);
      expect(f.hook.result.current.modelKey).toBeNull();
      await act(async () => {
        f.response.resolve({
          roomId: "room-a",
          status: "running",
          permissionMode: "acceptEdits",
          modelKey: "codex/one",
        });
        await changing;
        old.resolve({
          roomId: "room-a",
          sessionId: "thread-a",
          cwd: "/repo",
          kind: "codex",
          permissionMode: "default",
          modelKey: null,
          observing: false,
        });
        await reading;
      });
      expect(f.hook.result.current.mode).toBe("acceptEdits");
      expect(f.hook.result.current.modelKey).toBe("codex/one");
      f.resetResponse();
      await act(async () => {
        changing = f.hook.result.current.change({ modelKey: null });
      });
      await act(async () => {
        f.response.resolve({
          roomId: "room-a",
          status: "running",
          permissionMode: "acceptEdits",
          modelKey: null,
        });
        await changing;
      });
      expect(f.hook.result.current.modelKey).toBeNull();
    } finally {
      await f.hook.unmount();
    }
  });
  test("blocks queued, approval, retiring, observing and same-tick sends without launching changes", async () => {
    const f = await setup();
    try {
      for (const busyReason of ["queued", "approval", "retiring", "turn"] as const) {
        f.setState({ busyReason });
        await act(async () => {
          await f.hook.result.current.refresh();
        });
        await act(async () => {
          await f.hook.result.current.change({ modelKey: "codex/one" });
        });
      }
      f.setState({ busyReason: undefined });
      await act(async () => {
        await f.hook.result.current.refresh();
      });
      await f.setInput({ isSending: () => true });
      await act(async () => {
        await f.hook.result.current.change({ modelKey: "codex/one" });
      });
      await f.setInput({ isSending: () => false, observing: true });
      const probes = f.catalogCalls;
      await act(async () => {
        await f.hook.result.current.change({ modelKey: "codex/one" });
      });
      expect(f.catalogCalls).toBe(probes);
      expect(f.requests).toHaveLength(0);
    } finally {
      await f.hook.unmount();
    }
  });
  test("keeps a denied change error across refresh and ignores a reply after navigating away", async () => {
    const f = await setup();
    try {
      let changing!: Promise<void>;
      await act(async () => {
        changing = f.hook.result.current.change({ modelKey: "codex/one" });
      });
      await act(async () => {
        f.response.reject(new Error("Host denied"));
        await changing;
      });
      await act(async () => {
        await f.hook.result.current.refresh();
      });
      expect(f.hook.result.current.error).toBe("Host denied");
      expect(f.hook.result.current.modelKey).toBeNull();
      f.resetResponse();
      await act(async () => {
        changing = f.hook.result.current.change({ modelKey: "codex/one" });
      });
      f.setState({ roomId: "room-b", sessionId: "thread-b" });
      await f.setInput({ roomId: "room-b", sessionId: "thread-b" });
      await act(async () => {
        f.response.resolve({
          roomId: "room-a",
          status: "running",
          permissionMode: "bypassPermissions",
          modelKey: "codex/one",
        });
        await changing;
      });
      expect(f.hook.result.current.modelKey).toBeNull();
      expect(f.hook.result.current.mode).toBe("default");
      expect(f.hook.result.current.switching).toBe(false);
    } finally {
      await f.hook.unmount();
    }
  });
});

function reactPropsOf(node: unknown): Record<string, any> {
  const key = Object.keys(node as object).find((candidate) =>
    candidate.startsWith("__reactProps$"),
  );
  return key ? ((node as Record<string, any>)[key] ?? {}) : {};
}

function findElementByProp(node: unknown, prop: string): any {
  const current = node as { childNodes?: unknown[] };
  if (reactPropsOf(current)[prop] !== undefined) return current;
  for (const child of current.childNodes ?? []) {
    const found = findElementByProp(child, prop);
    if (found) return found;
  }
  return undefined;
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
      await flushMicrotasks();
    });
  }
  root = null;
});

function renderedText(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? node.textContent ?? "";
  return node.childNodes?.length
    ? node.childNodes.map(renderedText).join("")
    : (node.textContent ?? "");
}

function elements(node: any, tag: string): any[] {
  return [
    ...(node.tagName === tag ? [node] : []),
    ...(node.childNodes ?? []).flatMap((child: any) => elements(child, tag)),
  ];
}

/** The room bridge beside the real desktop Session connection. The room's
 *  history is its Session `room-<roomId>` on the v3 Host stand-in. */
async function installRoomApi(
  overrides: Record<string, unknown> = {},
  sessions: Record<string, Frame[]> = {},
) {
  const forms = roomApprovals();
  const rooms = [
    "room",
    "next-room",
    "room-a",
    "room-b",
    "room-observe",
    "room-rejected",
    "room-files",
  ];
  const host = await desktopSessions(
    { ...Object.fromEntries(rooms.map((id) => ["room-" + id, []])), ...sessions },
    {
      ccRoom: {
        approval: forms.read,
        send: async () => ({ status: "accepted" }),
        queue: async () => ({ entries: [] }),
        respondApproval: async () => true,
        ...overrides,
      },
    },
  );
  return { ...forms.install(host), host };
}

/** Unmount before the Session connection and window.codeshell are restored. */
function newRoot(container: Element): Root {
  const next = createRoot(container);
  cleanup.push(() => {
    if (root !== next) return;
    act(() => next.unmount());
    root = null;
  });
  return next;
}

const enter = { key: "Enter", shiftKey: false, preventDefault() {} };

describe("CCConversationView latest progress", () => {
  async function renderProgress() {
    const api = await installRoomApi(
      {},
      { "room-progress-room": exchange("r1", "Earlier question", "Latest progress") },
    );
    const container = document.createElement("div");
    root = newRoot(container);
    const render = async (latestRequest = 1, active = true) => {
      await act(async () => {
        root!.render(
          <CCConversationView
            roomId="progress-room"
            sessionId="progress-session"
            cwd="/repo"
            mode="default"
            cliKind="codex"
            observing
            latestRequest={latestRequest}
            active={active}
            onBack={() => undefined}
          />,
        );
        await tick();
      });
    };
    await render();
    let height = 1800;
    let top = 0;
    // MiniDOM has no layout engine; model real scrollTop clamping while the
    // feed's actual effects and wheel listeners control its position.
    const measure = () => {
      const scroller = findElementByProp(container, "data-session-feed") as HTMLElement;
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, get: () => height },
        clientHeight: { configurable: true, value: 300 },
        scrollTop: {
          configurable: true,
          get: () => top,
          set: (value: number) => {
            top = Math.max(0, Math.min(value, height - 300));
          },
        },
      });
      return scroller;
    };
    let scroller = measure();
    let turn = 1;
    const append = async () => {
      height += 250;
      turn += 1;
      await api.host.append(
        "room-progress-room",
        turnOf(
          [user("ask " + turn, "c" + turn), delta(`Progress ${turn}`), done(`Progress ${turn}`)],
          "r" + turn,
        ),
      );
    };
    const scrollEarlier = async () => {
      await act(async () => {
        scroller.dispatchEvent(Object.assign(new Event("wheel"), { deltaY: -120 }));
        scroller.scrollTop = 150;
        await flushMicrotasks();
      });
    };
    return {
      api,
      container,
      get scroller() {
        return scroller;
      },
      remeasure: () => (scroller = measure()),
      get subscriptions() {
        return api.host.h.calls
          .filter((c) => c.method === "session-v2/sessions/subscribe")
          .map((c) => c.params.sessionId);
      },
      render,
      append,
      scrollEarlier,
    };
  }

  test("follows appended room turns only while reading latest; the jump button returns", async () => {
    const view = await renderProgress();
    expect(view.subscriptions).toEqual(["room-progress-room"]);
    expect(renderedText(view.container)).toContain("Latest progress");
    await view.append();
    expect(view.scroller.scrollTop).toBe(1750);
    await view.scrollEarlier();
    await view.append();
    expect(view.scroller.scrollTop).toBe(150);
    const jump = elements(view.container, "BUTTON").find(
      (node) => reactPropsOf(node)["aria-label"] === "回到底部",
    );
    expect(jump).toBeDefined();
    await act(async () => {
      reactPropsOf(jump).onClick();
      await flushMicrotasks();
    });
    expect(view.scroller.scrollTop).toBe(2000);
    await view.append();
    expect(view.scroller.scrollTop).toBe(2250);
    expect(view.subscriptions).toHaveLength(1);
  });

  test("a repeated progress click jumps without re-reading and reopening shows the latest", async () => {
    const view = await renderProgress();
    await view.append();
    await view.scrollEarlier();
    await view.append();
    expect(view.scroller.scrollTop).toBe(150);
    const opens = view.api.host.h.count("session-v2/sessions/open", "room-progress-room");
    await view.render(2);
    expect(view.scroller.scrollTop).toBe(2000);
    expect(view.subscriptions).toHaveLength(1);
    expect(view.api.host.h.count("session-v2/sessions/open", "room-progress-room")).toBe(opens);
    await view.render(2, false);
    expect(renderedText(view.container)).not.toContain("Progress 3");
    await view.api.host.append(
      "room-progress-room",
      turnOf(
        [
          user("while hidden", "hidden"),
          delta("Latest after reopening"),
          done("Latest after reopening"),
        ],
        "r9",
      ),
    );
    await view.render(2, true);
    expect(view.subscriptions).toHaveLength(2);
    expect(renderedText(view.container)).toContain("Latest after reopening");
  });
});

describe("CCConversationView transcript ownership", () => {
  test("switching foreground rooms unsubscribes A, subscribes B, then resubscribes A", async () => {
    const { host } = await installRoomApi();
    const subscriptions = (id: string) =>
      host.h.count("session-v2/sessions/subscribe", "room-" + id);
    const container = document.createElement("div");
    root = newRoot(container);

    const renderForeground = async (foreground: "room-a" | "room-b") => {
      await act(async () => {
        root?.render(
          <>
            <CCConversationView
              roomId="room-a"
              cwd="/repo-a"
              sessionId="session-a"
              mode="default"
              active={foreground === "room-a"}
              onBack={() => undefined}
            />
            <CCConversationView
              roomId="room-b"
              cwd="/repo-b"
              sessionId="session-b"
              mode="default"
              active={foreground === "room-b"}
              onBack={() => undefined}
            />
          </>,
        );
        await flushMicrotasks();
      });
    };

    await renderForeground("room-a");
    expect(subscriptions("room-a")).toBe(1);
    expect(subscriptions("room-b")).toBe(0);
    await renderForeground("room-b");
    expect(host.released("room-room-a")).toBe(1);
    expect(subscriptions("room-b")).toBe(1);
    await renderForeground("room-a");
    expect(host.released("room-room-b")).toBe(1);
    expect(subscriptions("room-a")).toBe(2);
  });

  test("observing tails history but disables the composer until explicit takeover", async () => {
    let takeovers = 0;
    let sends = 0;
    await installRoomApi({
      send: async () => {
        sends += 1;
      },
    });

    const container = document.createElement("div");
    root = newRoot(container);
    await act(async () => {
      root?.render(
        <CCConversationView
          roomId="room-observe"
          cwd="/repo"
          sessionId="thread-observe"
          mode="default"
          observing
          onTakeOver={async () => {
            takeovers += 1;
          }}
          onBack={() => undefined}
        />,
      );
      await tick();
    });

    expect(findElementByProp(container, "data-cc-room-state")).toBeDefined();
    expect(reactPropsOf(findElementByProp(container, "data-cc-room-composer")).disabled).toBe(true);
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-takeover")).onClick();
      await flushMicrotasks();
    });
    expect(takeovers).toBe(1);
    expect(sends).toBe(0);
  });

  test("keeps the draft when RoomManager rejects a send", async () => {
    let sends = 0;
    await installRoomApi({
      send: async () => {
        sends += 1;
        return { status: "rejected", message: "房间已停止" };
      },
    });

    const container = document.createElement("div");
    root = newRoot(container);
    await act(async () => {
      root?.render(
        <CCConversationView
          roomId="room-rejected"
          cwd="/repo"
          sessionId="thread-rejected"
          mode="default"
          onBack={() => undefined}
        />,
      );
      await tick();
    });

    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onChange({
        target: { value: "keep this draft" },
      });
      await flushMicrotasks();
    });
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown(enter);
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(sends).toBe(1);
    expect(reactPropsOf(findElementByProp(container, "data-cc-room-composer")).value).toBe(
      "keep this draft",
    );
  });

  test("sends a dropped PDF as an exact local path reference", async () => {
    const sentMessages: string[] = [];
    await installRoomApi({
      send: async (_roomId: string, text: string) => {
        sentMessages.push(text);
        return { status: "accepted" };
      },
    });

    const container = document.createElement("div");
    root = newRoot(container);
    await act(async () => {
      root?.render(
        <CCConversationView
          roomId="room-files"
          cwd="/repo"
          sessionId="thread-files"
          mode="default"
          onBack={() => undefined}
        />,
      );
      await tick();
    });

    const droppedFile = {
      name: "quarterly report.pdf",
      path: "/repo/My PDFs/quarterly report.pdf",
    } as File;
    await act(async () => {
      reactPropsOf(findElementByProp(container, "onDrop")).onDrop({
        preventDefault() {},
        dataTransfer: {
          files: [droppedFile],
          getData: () => "",
        },
      });
      await flushMicrotasks();
    });

    expect(findElementByProp(container, "data-cc-room-path-attachments")).toBeDefined();
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown(enter);
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(sentMessages).toEqual([
      '本地文件路径（由你拖入）:\n- "/repo/My PDFs/quarterly report.pdf"',
    ]);
  });
});

describe("CCConversationView composer and approvals", () => {
  async function render(props: Partial<React.ComponentProps<typeof CCConversationView>> = {}) {
    await act(async () => {
      root?.render(
        <CCConversationView
          roomId="room"
          cwd="/repo"
          sessionId="session"
          mode="default"
          onBack={() => undefined}
          {...props}
        />,
      );
      await tick();
    });
  }

  async function mount(props: Partial<React.ComponentProps<typeof CCConversationView>> = {}) {
    const container = document.createElement("div");
    root = newRoot(container);
    await render(props);
    return container;
  }

  async function editDraft(container: unknown, value: string) {
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onChange({
        target: { value },
      });
      await flushMicrotasks();
    });
  }

  test("typing in the composer does not re-measure the history scroll", async () => {
    await installRoomApi({}, { "room-room": exchange("r1", "scroll ask", "scroll-backlog") });
    const container = await mount({ sessionId: "" });
    expect(renderedText(container)).toContain("scroll-backlog");
    const history = findElementByProp(container, "data-session-feed") as Record<string, unknown>;
    let layoutReads = 0;
    Object.defineProperty(history, "scrollHeight", {
      configurable: true,
      get: () => {
        layoutReads++;
        return 0;
      },
    });
    await editDraft(container, "a");
    await editDraft(container, "ab");
    expect(layoutReads).toBe(0);
  });

  test("sending waits until the room Session is read", async () => {
    let sends = 0;
    const api = await installRoomApi({
      send: async () => {
        sends += 1;
        return { status: "accepted" };
      },
    });
    const release = api.host.hold("session-v2/sessions/open");
    const container = await mount();
    await editDraft(container, "too early");
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown(enter);
      await flushMicrotasks();
    });
    expect(sends).toBe(0);
    expect(reactPropsOf(findElementByProp(container, "data-cc-room-send")).disabled).toBe(true);
    await act(async () => {
      release();
      await tick();
    });
    expect(reactPropsOf(findElementByProp(container, "data-cc-room-send")).disabled).toBe(false);
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown(enter);
      await flushMicrotasks();
    });
    expect(sends).toBe(1);
  });

  test("rapid sends share one request and its acknowledgement preserves the next draft", async () => {
    let resolveSend!: (value: { status: string }) => void;
    let sends = 0;
    await installRoomApi({
      send: () => {
        sends += 1;
        return new Promise((resolve) => {
          resolveSend = resolve;
        });
      },
    });
    const container = await mount();
    await editDraft(container, "first message");
    const composer = findElementByProp(container, "data-cc-room-composer");
    await act(async () => {
      reactPropsOf(composer).onKeyDown(enter);
      reactPropsOf(composer).onKeyDown(enter);
      await flushMicrotasks();
    });
    expect(sends).toBe(1);
    await editDraft(container, "next draft");
    await act(async () => {
      resolveSend({ status: "accepted" });
      await flushMicrotasks();
    });
    expect(reactPropsOf(composer).value).toBe("next draft");
  });

  test("a message whose answer was lost is asked about by its id, never sent again", async () => {
    const ids: string[] = [];
    let found: { status: string } = { status: "unknown" };
    const asked: string[] = [];
    await installRoomApi({
      send: async (_room: string, _text: string, inputId: string) => {
        ids.push(inputId);
        return { status: "unknown" };
      },
      checkInput: async (_room: string, _text: string, inputId: string) => {
        asked.push(inputId);
        return found;
      },
    });
    const container = await mount();
    await editDraft(container, "only once");
    const composer = findElementByProp(container, "data-cc-room-composer");
    const press = () =>
      act(async () => {
        reactPropsOf(composer).onKeyDown(enter);
        await flushMicrotasks();
      });
    await press();
    await press();
    expect(ids).toHaveLength(1);
    expect(reactPropsOf(composer).value).toBe("only once");
    const ask = () =>
      act(async () => {
        const notice = findElementByProp(container, "data-cc-room-unconfirmed");
        reactPropsOf(elements(notice, "BUTTON")[0]!).onClick();
        await flushMicrotasks();
      });
    await ask();
    expect(reactPropsOf(composer).value).toBe("only once");
    found = { status: "accepted" };
    await ask();
    expect(asked).toEqual([ids[0]!, ids[0]!]);
    expect(reactPropsOf(composer).value).toBe("");
    await editDraft(container, "the next one");
    await press();
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
  });

  test("messages waiting in the room are shown and can be removed or continued", async () => {
    const actions: unknown[] = [];
    await installRoomApi({
      queue: async () => ({
        paused: "stopped",
        entries: [
          { id: "a", text: "from the phone", attachments: [], status: "queued", ownDevice: false },
          { id: "b", text: "from here", attachments: [], status: "queued", ownDevice: true },
        ],
      }),
      queueAction: async (_room: string, action: unknown) => {
        actions.push(action);
        return { ok: true };
      },
    });
    const container = await mount();
    const card = findElementByProp(container, "data-cc-room-queue");
    expect(renderedText(card)).toContain("from the phone");
    expect(renderedText(card)).toContain("from here");
    const buttons = elements(card, "BUTTON");
    for (const button of [buttons[0]!, buttons.at(-1)!])
      await act(async () => {
        reactPropsOf(button).onClick();
        await flushMicrotasks();
      });
    expect(actions).toEqual([{ kind: "resume" }, { kind: "cancel", entryId: "b" }]);
  });

  test("the Enter used to confirm an IME composition does not send", async () => {
    let sends = 0;
    await installRoomApi({
      send: async () => {
        sends += 1;
        return { status: "accepted" };
      },
    });
    const container = await mount();
    await editDraft(container, "中文草稿");
    await act(async () => {
      const keyDown = reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown;
      keyDown({ ...enter, nativeEvent: { isComposing: true } });
      keyDown({ ...enter, keyCode: 229 });
      await flushMicrotasks();
    });
    expect(sends).toBe(0);
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown(enter);
      await flushMicrotasks();
    });
    expect(sends).toBe(1);
  });

  test("rapid takeover clicks start one operation and allow retry after rejection", async () => {
    let rejectTakeover!: (error: Error) => void;
    let attempts = 0;
    await installRoomApi();
    const container = await mount({
      observing: true,
      onTakeOver: () => {
        attempts += 1;
        return new Promise((_resolve, reject) => {
          rejectTakeover = reject;
        });
      },
    });
    const button = findElementByProp(container, "data-cc-room-takeover");
    await act(async () => {
      reactPropsOf(button).onClick();
      reactPropsOf(button).onClick();
      await flushMicrotasks();
    });
    expect(attempts).toBe(1);
    expect(reactPropsOf(button).disabled).toBe(true);
    await act(async () => {
      rejectTakeover(new Error("CLI unavailable"));
      await flushMicrotasks();
    });
    expect(reactPropsOf(button).disabled).toBe(false);
  });

  test("a send that completes after switching rooms does not clear the new room draft", async () => {
    let resolveSend!: (value: { status: string }) => void;
    await installRoomApi({
      send: () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    });
    const container = await mount();
    await editDraft(container, "old-room draft");
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown(enter);
      await flushMicrotasks();
    });
    await render({ roomId: "next-room", sessionId: "next-session" });
    expect(reactPropsOf(findElementByProp(container, "data-cc-room-composer")).value).toBe("");
    await editDraft(container, "new-room draft");
    await act(async () => {
      resolveSend({ status: "accepted" });
      await flushMicrotasks();
    });
    expect(reactPropsOf(findElementByProp(container, "data-cc-room-composer")).value).toBe(
      "new-room draft",
    );
  });

  test("approval failures retain the card for retry and other rooms cannot clear it", async () => {
    let rejectResponse!: (error: Error) => void;
    let responses = 0;
    const receive = await installRoomApi({
      respondApproval: () => {
        responses += 1;
        return responses === 1
          ? new Promise((_resolve, reject) => {
              rejectResponse = reject;
            })
          : Promise.resolve({ status: "accepted" });
      },
    });
    const container = await mount();
    await act(async () => {
      receive.approval({
        roomId: "room",
        requestId: "same-request",
        toolName: "Bash",
        input: { command: "pwd" },
      });
      await flushMicrotasks();
      receive.resolved({ roomId: "another-room", requestId: "same-request" });
      await flushMicrotasks();
    });
    const card = findElementByProp(container, "data-cc-room-approval");
    expect(card).toBeDefined();
    const allow = elements(card, "BUTTON").find((node) => renderedText(node) === "允许");
    await act(async () => {
      reactPropsOf(allow).onClick();
      reactPropsOf(allow).onClick();
      await flushMicrotasks();
    });
    expect(responses).toBe(1);
    expect(reactPropsOf(allow).disabled).toBe(true);
    await act(async () => {
      rejectResponse(new Error("IPC failed"));
      await flushMicrotasks();
    });
    expect(findElementByProp(container, "data-cc-room-approval")).toBeDefined();
    expect(reactPropsOf(allow).disabled).toBe(false);
    await act(async () => {
      reactPropsOf(allow).onClick();
      await flushMicrotasks();
    });
    expect(responses).toBe(2);
    expect(findElementByProp(container, "data-cc-room-approval")).toBeDefined();
    await act(async () => receive.resolved({ roomId: "room", requestId: "same-request" }));
    expect(findElementByProp(container, "data-cc-room-approval")).toBeUndefined();
  });

  test("a multi-question clarification collects every answer before responding once", async () => {
    const decisions: unknown[] = [];
    const receive = await installRoomApi({
      respondApproval: async (
        _roomId: string,
        _turnId: string,
        _requestId: string,
        decision: unknown,
      ) => {
        decisions.push(decision);
        return { status: "accepted" };
      },
    });
    const container = await mount();
    const question = (text: string) => ({
      question: text,
      options: ["A", "B"],
      multiSelect: false,
    });
    await act(async () => {
      receive.approval({
        roomId: "room",
        requestId: "ask-many",
        toolName: "AskUserQuestion",
        input: {},
        askUser: { ...question("First?"), questions: [question("First?"), question("Second?")] },
      });
      await flushMicrotasks();
    });
    const card = () => findElementByProp(container, "data-cc-room-approval");
    expect(renderedText(card())).toContain("First?");
    expect(renderedText(card())).toContain("Second?");
    const click = async (node: unknown) => {
      await act(async () => {
        reactPropsOf(node).onClick();
        await flushMicrotasks();
      });
    };
    const optionButtons = () => elements(card(), "BUTTON").filter((n) => renderedText(n) === "B");
    await click(optionButtons()[0]);
    expect(decisions).toEqual([]);
    const submit = () => elements(card(), "BUTTON").find((n) => renderedText(n) === "提交回答");
    expect(reactPropsOf(submit()).disabled).toBe(true);
    const custom = elements(card(), "INPUT")[1];
    await act(async () => {
      reactPropsOf(custom).onChange({ target: { value: "My own" } });
      await flushMicrotasks();
    });
    await click(submit());
    expect(decisions).toEqual([
      { behavior: "allow", answers: { "First?": "B", "Second?": "My own" } },
    ]);
  });

  test("a remounted view restores approvals the room is still waiting on", async () => {
    const receive = await installRoomApi();
    receive.approval({
      roomId: "room",
      requestId: "missed",
      toolName: "Bash",
      input: { command: "pwd" },
    });
    const container = await mount();
    const card = findElementByProp(container, "data-cc-room-approval");
    expect(reactPropsOf(card)["data-cc-room-approval"]).toBe("missed");
  });

  test("a late control form cannot revive a withdrawn approval", async () => {
    let release!: (value: unknown) => void;
    const receive = await installRoomApi({
      approval: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const container = await mount();
    const form = { roomId: "room", requestId: "withdrawn", toolName: "Bash", input: {} };
    await act(async () => receive.approval(form));
    await act(async () => receive.resolved(form));
    await act(async () => release(form));
    expect(findElementByProp(container, "data-cc-room-approval")).toBeUndefined();
  });
});
