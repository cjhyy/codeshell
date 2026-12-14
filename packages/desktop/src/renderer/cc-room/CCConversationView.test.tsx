import { afterEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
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

describe("CCConversationView latest progress", () => {
  async function renderProgress() {
    ensureMiniDom();
    let receive: (event: { roomId: string; msg: unknown }) => void = () => undefined;
    let resolveSnapshot!: (snapshot: unknown) => void;
    let cursor = 20;
    const snapshot = new Promise((resolve) => {
      resolveSnapshot = resolve;
    });
    const subscriptions: unknown[][] = [];
    const off = () => undefined;
    Object.assign(window, {
      codeshell: {
        ccRoom: {
          onApprovalRequest: () => off,
          onApprovalResolved: () => off,
          onRoomMessage: (listener: typeof receive) => {
            receive = listener;
            return off;
          },
          subscribeTranscript: async (...args: unknown[]) => {
            subscriptions.push(args);
            if (subscriptions.length === 1) return snapshot;
            return {
              active: true,
              messages: [{ role: "assistant", text: "Latest after reopening" }],
              roomCursor: cursor,
            };
          },
          unsubscribeTranscript: async () => undefined,
          roomHistoryPage: async (_roomId: string, request: { sinceSeq?: number }) => ({
            snapshotId: "snapshot",
            throughSeq: request.sinceSeq ?? 0,
            messages: [],
            complete: true,
          }),
        },
      },
    });
    const container = document.createElement("div");
    root = createRoot(container);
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
        await flushMicrotasks();
      });
    };
    await render();
    const scroller = findElementByProp(container, "data-cc-room-history") as HTMLElement;
    let height = 300;
    let top = 0;
    // MiniDOM has no layout engine; model real scrollTop clamping while the
    // component's actual effects and wheel listeners control its position.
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
    const completeSnapshot = async () => {
      await act(async () => {
        height = 1800;
        resolveSnapshot({
          active: true,
          messages: [
            { role: "user", text: "Earlier question" },
            { role: "assistant", text: "Latest progress" },
          ],
          roomCursor: cursor,
        });
        await flushMicrotasks();
      });
    };
    const append = async () => {
      await act(async () => {
        height += 250;
        receive({
          roomId: "progress-room",
          msg: { seq: ++cursor, from: "agent", type: "text", text: `Progress ${cursor}` },
        });
        await flushMicrotasks();
      });
    };
    const scrollEarlier = async () => {
      await act(async () => {
        scroller.dispatchEvent(Object.assign(new Event("wheel"), { deltaY: -120 }));
        scroller.scrollTop = 150;
        await flushMicrotasks();
      });
    };
    return { container, scroller, subscriptions, render, completeSnapshot, append, scrollEarlier };
  }

  test("opens an asynchronous recent snapshot at the end and follows only while reading latest", async () => {
    const view = await renderProgress();
    expect(view.subscriptions).toEqual([
      ["progress-room", "/repo", "progress-session", "codex", 50],
    ]);
    await view.completeSnapshot();
    expect(renderedText(view.container)).toContain("Latest progress");
    expect(view.scroller.scrollTop).toBe(1500);
    await view.append();
    expect(view.scroller.scrollTop).toBe(1750);
    await view.scrollEarlier();
    await view.append();
    expect(view.scroller.scrollTop).toBe(150);
    const jump = findElementByProp(view.container, "aria-label");
    expect(reactPropsOf(jump)["aria-label"]).toBe("回到底部");
    await act(async () => {
      reactPropsOf(jump).onClick();
      await flushMicrotasks();
    });
    expect(view.scroller.scrollTop).toBe(2000);
    await view.append();
    expect(view.scroller.scrollTop).toBe(2250);
    expect(view.subscriptions).toHaveLength(1);
  });

  test("a repeated progress click jumps without reloading and reopening follows the latest", async () => {
    const view = await renderProgress();
    await view.completeSnapshot();
    await view.scrollEarlier();
    await view.append();
    expect(view.scroller.scrollTop).toBe(150);
    await view.render(2);
    expect(view.scroller.scrollTop).toBe(1750);
    expect(view.subscriptions).toHaveLength(1);
    await view.scrollEarlier();
    await view.render(2, false);
    await view.render(2, true);
    expect(view.scroller.scrollTop).toBe(1750);
    expect(view.subscriptions).toHaveLength(2);
    expect(renderedText(view.container)).toContain("Latest after reopening");
  });
});

describe("CCConversationView transcript ownership", () => {
  test("switching foreground rooms unsubscribes A, subscribes B, then resubscribes A", async () => {
    ensureMiniDom();
    const lifecycle: string[] = [];
    const off = () => undefined;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      ccRoom: {
        onApprovalRequest: () => off,
        onApprovalResolved: () => off,
        onRoomMessage: () => off,
        subscribeTranscript: async (roomId: string) => {
          lifecycle.push(`subscribe:${roomId}`);
          return { active: true, messages: [], roomCursor: 0 };
        },
        unsubscribeTranscript: async (roomId: string) => {
          lifecycle.push(`unsubscribe:${roomId}`);
        },
        roomHistory: async () => [],
        roomHistoryPage: async (_roomId: string, request: { sinceSeq?: number }) => ({
          snapshotId: "snapshot",
          throughSeq: request.sinceSeq ?? 0,
          messages: [],
          complete: true,
        }),
        readHistory: async () => ({ messages: [] }),
        readCodexHistory: async () => ({ messages: [] }),
        send: async () => undefined,
        respondApproval: async () => undefined,
      },
    };

    const container = document.createElement("div");
    root = createRoot(container);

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
    expect(lifecycle).toEqual(["subscribe:room-a"]);

    await renderForeground("room-b");
    expect(lifecycle).toEqual(["subscribe:room-a", "unsubscribe:room-a", "subscribe:room-b"]);

    await renderForeground("room-a");
    expect(lifecycle).toEqual([
      "subscribe:room-a",
      "unsubscribe:room-a",
      "subscribe:room-b",
      "unsubscribe:room-b",
      "subscribe:room-a",
    ]);
  });

  test("observing tails history but disables the composer until explicit takeover", async () => {
    ensureMiniDom();
    let takeovers = 0;
    let sends = 0;
    const off = () => undefined;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      ccRoom: {
        onApprovalRequest: () => off,
        onApprovalResolved: () => off,
        onRoomMessage: () => off,
        subscribeTranscript: async () => ({ active: true, messages: [], roomCursor: 0 }),
        unsubscribeTranscript: async () => undefined,
        roomHistory: async () => [],
        roomHistoryPage: async (_roomId: string, request: { sinceSeq?: number }) => ({
          snapshotId: "snapshot",
          throughSeq: request.sinceSeq ?? 0,
          messages: [],
          complete: true,
        }),
        readHistory: async () => ({ messages: [] }),
        readCodexHistory: async () => ({ messages: [] }),
        send: async () => {
          sends += 1;
        },
        respondApproval: async () => undefined,
      },
    };

    const container = document.createElement("div");
    root = createRoot(container);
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
      await flushMicrotasks();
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
    ensureMiniDom();
    let sends = 0;
    const off = () => undefined;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      ccRoom: {
        onApprovalRequest: () => off,
        onApprovalResolved: () => off,
        onRoomMessage: () => off,
        subscribeTranscript: async () => ({ active: true, messages: [], roomCursor: 0 }),
        unsubscribeTranscript: async () => undefined,
        roomHistory: async () => [],
        roomHistoryPage: async (_roomId: string, request: { sinceSeq?: number }) => ({
          snapshotId: "snapshot",
          throughSeq: request.sinceSeq ?? 0,
          messages: [],
          complete: true,
        }),
        readHistory: async () => ({ messages: [] }),
        readCodexHistory: async () => ({ messages: [] }),
        send: async () => {
          sends += 1;
          return false;
        },
        respondApproval: async () => undefined,
      },
    };

    const container = document.createElement("div");
    root = createRoot(container);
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
      await flushMicrotasks();
    });

    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onChange({
        target: { value: "keep this draft" },
      });
      await flushMicrotasks();
    });
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown({
        key: "Enter",
        shiftKey: false,
        preventDefault() {},
      });
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(sends).toBe(1);
    expect(reactPropsOf(findElementByProp(container, "data-cc-room-composer")).value).toBe(
      "keep this draft",
    );
  });

  test("sends a dropped PDF as an exact local path reference", async () => {
    ensureMiniDom();
    const sentMessages: string[] = [];
    const off = () => undefined;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      ccRoom: {
        onApprovalRequest: () => off,
        onApprovalResolved: () => off,
        onRoomMessage: () => off,
        subscribeTranscript: async () => ({ active: true, messages: [], roomCursor: 0 }),
        unsubscribeTranscript: async () => undefined,
        roomHistory: async () => [],
        roomHistoryPage: async (_roomId: string, request: { sinceSeq?: number }) => ({
          snapshotId: "snapshot",
          throughSeq: request.sinceSeq ?? 0,
          messages: [],
          complete: true,
        }),
        readHistory: async () => ({ messages: [] }),
        readCodexHistory: async () => ({ messages: [] }),
        send: async (_roomId: string, text: string) => {
          sentMessages.push(text);
          return true;
        },
        respondApproval: async () => undefined,
      },
    };

    const container = document.createElement("div");
    root = createRoot(container);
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
      await flushMicrotasks();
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
      reactPropsOf(findElementByProp(container, "data-cc-room-composer")).onKeyDown({
        key: "Enter",
        shiftKey: false,
        preventDefault() {},
      });
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(sentMessages).toEqual([
      '本地文件路径（由你拖入）:\n- "/repo/My PDFs/quarterly report.pdf"',
    ]);
  });
});

function renderedText(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? node.textContent ?? "";
  return node.childNodes?.length
    ? node.childNodes.map(renderedText).join("")
    : (node.textContent ?? "");
}

describe("CCConversationView existing external subtask records", () => {
  async function renderRoom(messages: unknown[]) {
    ensureMiniDom();
    let receive: (event: { roomId: string; msg: unknown }) => void = () => undefined;
    let nativeReads = 0;
    const off = () => undefined;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionTranscript: async () => {
        nativeReads += 1;
        throw new Error("External IDs must not query native storage");
      },
      listDiskSessions: async () => {
        nativeReads += 1;
        throw new Error("External rooms must not query native storage");
      },
      ccRoom: {
        onApprovalRequest: () => off,
        onApprovalResolved: () => off,
        onRoomMessage: (listener: typeof receive) => {
          receive = listener;
          return off;
        },
        subscribeTranscript: async () => ({ active: true, messages, roomCursor: 0 }),
        unsubscribeTranscript: async () => undefined,
        roomHistory: async () => [],
        roomHistoryPage: async (_roomId: string, request: { sinceSeq?: number }) => ({
          snapshotId: "snapshot",
          throughSeq: request.sinceSeq ?? 0,
          messages: [],
          complete: true,
        }),
        send: async () => undefined,
        respondApproval: async () => undefined,
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <CCConversationView
          roomId="external-room"
          sessionId="external-session"
          cwd="/external-repo"
          mode="default"
          onBack={() => undefined}
        />,
      );
      await flushMicrotasks();
    });
    return {
      container,
      nativeReads: () => nativeReads,
      emit: async (msg: unknown) => {
        await act(async () => {
          receive({ roomId: "external-room", msg });
          await flushMicrotasks();
        });
      },
      openSubtask: async () => {
        const button = findElementByProp(container, "data-cc-subagent");
        expect(button).toBeDefined();
        await act(async () => {
          reactPropsOf(button).onClick();
          await flushMicrotasks();
        });
      },
    };
  }

  test("a real normalized history Agent tool opens its captured request without native-store fallback", async () => {
    const view = await renderRoom([
      {
        role: "assistant",
        text: "",
        tools: [
          {
            name: "Agent",
            summary: "",
            args: {
              description: "Inspect external document",
              prompt: "Verify the complete permission trail",
              subagent_type: "general-purpose",
            },
          },
        ],
      },
    ]);
    await view.openSubtask();
    expect(renderedText(view.container)).toContain("Verify the complete permission trail");
    expect(renderedText(view.container)).toContain("内部对话尚未收录");
    expect(view.nativeReads()).toBe(0);
  });

  test("real room tool events create an entry and its open detail receives the matching result", async () => {
    const view = await renderRoom([]);
    await view.emit({
      seq: 1,
      from: "agent",
      type: "tool",
      toolId: "delegate-call",
      tool: "Task",
      args: { description: "Read external document", prompt: "Check external login" },
    });
    await view.openSubtask();
    expect(renderedText(view.container)).toContain("Check external login");
    await view.emit({
      seq: 2,
      from: "agent",
      type: "tool_result",
      toolId: "delegate-call",
      summary: "Permission denied by external browser",
      isError: true,
    });
    expect(renderedText(view.container)).toContain("Permission denied by external browser");
    await view.emit({ seq: 3, from: "agent", type: "text", text: "Unrelated parent response" });
    expect(renderedText(view.container)).not.toContain("Unrelated parent response");
    expect(view.nativeReads()).toBe(0);
  });
});

describe("CCConversationView asynchronous recovery", () => {
  function elements(node: any, tag: string): any[] {
    return [
      ...(node.tagName === tag ? [node] : []),
      ...(node.childNodes ?? []).flatMap((child: any) => elements(child, tag)),
    ];
  }

  function installRoomApi(overrides: Record<string, unknown> = {}) {
    ensureMiniDom();
    const receive: Record<string, (...args: any[]) => void> = {};
    const off = () => undefined;
    Object.assign(window, {
      codeshell: {
        ccRoom: {
          onApprovalRequest: (cb: (...args: any[]) => void) => {
            receive.approval = cb;
            return off;
          },
          onApprovalResolved: (cb: (...args: any[]) => void) => {
            receive.resolved = cb;
            return off;
          },
          onTranscriptRecovery: (cb: (...args: any[]) => void) => {
            receive.recovery = cb;
            return off;
          },
          onTranscriptResumed: (cb: (...args: any[]) => void) => {
            receive.resumed = cb;
            return off;
          },
          onRoomMessage: (cb: (...args: any[]) => void) => {
            receive.message = cb;
            return off;
          },
          subscribeTranscript: async () => ({ active: true, messages: [], roomCursor: 0 }),
          unsubscribeTranscript: async () => undefined,
          roomHistory: async () => [],
          roomHistoryPage: async (_roomId: string, request: { sinceSeq?: number }) => ({
            snapshotId: "snapshot",
            throughSeq: request.sinceSeq ?? 0,
            messages: [],
            complete: true,
          }),
          readHistory: async () => ({ messages: [] }),
          readCodexHistory: async () => ({ messages: [] }),
          send: async () => true,
          respondApproval: async () => true,
          ...overrides,
        },
      },
    });
    return receive;
  }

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
      await flushMicrotasks();
      await flushMicrotasks();
    });
  }

  async function mount(props: Partial<React.ComponentProps<typeof CCConversationView>> = {}) {
    const container = document.createElement("div");
    root = createRoot(container);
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

  const enter = { key: "Enter", shiftKey: false, preventDefault() {} };

  test("room status renders once after the reply across snapshot, live replay and resume", async () => {
    const status = { seq: 3, ts: 20, from: "system", type: "status", text: "仍在等待后台任务" };
    const receive = installRoomApi({
      subscribeTranscript: async () => ({
        active: true,
        messages: [{ role: "assistant", text: "已有回复", ts: 10 }],
        roomCursor: 3,
        roomActivity: [status],
      }),
    });
    const container = await mount();
    const roles = (name: string) =>
      elements(container, "DIV").filter((node) => reactPropsOf(node).role === name);
    expect(renderedText(container)).toMatch(/已有回复.*仍在等待后台任务/);
    expect(roles("status").map(renderedText)).toContain(status.text);
    expect(roles("alert")).toEqual([]);
    await act(async () => {
      receive.message({ roomId: "room", msg: status });
      receive.resumed("room");
      await flushMicrotasks();
      receive.message({ roomId: "other", msg: { ...status, seq: 4, text: "另一个房间" } });
      receive.message({ roomId: "room", msg: { ...status, seq: 4, text: "又一次等待" } });
      receive.message({ roomId: "room", msg: { ...status, seq: 5, type: "error" } });
      await flushMicrotasks();
    });
    expect(roles("status").map(renderedText)).toEqual([status.text, "又一次等待"]);
    expect(roles("alert").map(renderedText)).toEqual([status.text]);
    expect(renderedText(container)).not.toContain("另一个房间");
  });

  test("a resumed transcript reads persisted messages even when no live event arrived", async () => {
    let persisted = false;
    const reads: number[] = [];
    const receive = installRoomApi({
      subscribeTranscript: async () => ({ active: true, messages: [], roomCursor: 5 }),
      roomHistoryPage: async (_roomId: string, { sinceSeq = 0 }: { sinceSeq?: number }) => {
        reads.push(sinceSeq);
        return {
          snapshotId: "fixture",
          throughSeq: persisted ? 6 : sinceSeq,
          messages: persisted
            ? [{ seq: 6, from: "user", type: "text", text: "persisted before disconnect" }]
            : [],
          complete: true,
        };
      },
    });
    const container = await mount();
    expect(reads).toEqual([5]);
    persisted = true;
    await act(async () => {
      receive.resumed("room");
      await flushMicrotasks();
    });
    expect(reads).toEqual([5, 5]);
    expect(renderedText(container)).toContain("persisted before disconnect");
  });

  test("typing in the composer does not re-measure the history scroll", async () => {
    installRoomApi({
      roomHistoryPage: async () => ({
        snapshotId: "snapshot",
        throughSeq: 1,
        messages: [{ seq: 1, from: "user", type: "text", text: "scroll-backlog" }],
        complete: true,
      }),
    });
    const container = await mount({ sessionId: "" });
    const history = findElementByProp(container, "data-cc-room-history") as Record<string, unknown>;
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

  test("re-entering a plain room replaces its full history instead of duplicating messages", async () => {
    installRoomApi({
      roomHistoryPage: async () => ({
        snapshotId: "snapshot",
        throughSeq: 1,
        messages: [{ seq: 1, from: "user", type: "text", text: "unique-backlog" }],
        complete: true,
      }),
    });
    const container = await mount({ sessionId: "" });
    await render({ sessionId: "", active: false });
    await render({ sessionId: "", active: true });
    expect(renderedText(container).match(/unique-backlog/g)).toHaveLength(1);
  });

  test("a failed subscription exposes retry without advancing live messages over the failed boundary", async () => {
    let recovered = false;
    const receive = installRoomApi({
      subscribeTranscript: async () => {
        if (!recovered) throw new Error("subscription unavailable");
        return {
          active: true,
          messages: [{ role: "user", text: "recovered-history" }],
          roomCursor: 1,
        };
      },
      readHistory: async () => {
        throw new Error("disk unavailable");
      },
      unsubscribeTranscript: async () => {
        throw new Error("window disconnected");
      },
    });
    const container = await mount();
    expect(renderedText(container)).toContain("subscription unavailable");
    await act(async () => {
      receive.message({
        roomId: "room",
        msg: { seq: 1, from: "user", type: "text", text: "live-message" },
      });
      await flushMicrotasks();
    });
    expect(renderedText(container)).not.toContain("live-message");
    recovered = true;
    const retry = elements(container, "BUTTON").find((node) => renderedText(node) === "重新读取");
    expect(retry).toBeDefined();
    await act(async () => {
      reactPropsOf(retry).onClick();
      await flushMicrotasks();
      await flushMicrotasks();
    });
    expect(renderedText(container)).toContain("recovered-history");
    expect(renderedText(container)).not.toContain("disk unavailable");
  });

  test("a late missing live message resumes a gap left after a frozen recovery finishes", async () => {
    let resolvePage: ((page: unknown) => void) | undefined;
    let calls = 0;
    const receive = installRoomApi({
      roomHistoryPage: async (_roomId: string, request: { sinceSeq?: number }) => {
        calls++;
        if (calls === 1)
          return { snapshotId: "initial", throughSeq: 0, messages: [], complete: true };
        if (calls === 2)
          return await new Promise((resolve) => {
            resolvePage = resolve;
          });
        return {
          snapshotId: "retry",
          throughSeq: request.sinceSeq ?? 0,
          messages: [],
          complete: true,
        };
      },
    });
    const container = await mount();
    await act(async () => {
      receive.message({
        roomId: "room",
        msg: { seq: 3, from: "agent", type: "text", text: "third-live" },
      });
      await flushMicrotasks();
    });
    expect(resolvePage).toBeDefined();
    await act(async () => {
      resolvePage!({
        snapshotId: "frozen",
        throughSeq: 1,
        messages: [{ seq: 1, from: "user", type: "text", text: "first-frozen" }],
        complete: true,
      });
      await flushMicrotasks();
    });
    expect(renderedText(container)).not.toContain("third-live");
    await act(async () => {
      receive.message({
        roomId: "room",
        msg: { seq: 2, from: "agent", type: "text", text: "second-late" },
      });
      await flushMicrotasks();
    });
    expect(renderedText(container)).toContain("second-late");
    expect(renderedText(container)).toContain("third-live");
  });

  test("leaving a view during a page response stops continuation requests", async () => {
    let resolvePage: ((page: unknown) => void) | undefined;
    let calls = 0;
    installRoomApi({
      roomHistoryPage: async () => {
        calls++;
        return await new Promise((resolve) => {
          resolvePage = resolve;
        });
      },
    });
    await mount();
    await render({ active: false });
    await act(async () => {
      resolvePage!({
        snapshotId: "frozen",
        throughSeq: 2,
        messages: [{ seq: 1 }],
        complete: false,
        nextCursor: "next",
      });
      await flushMicrotasks();
    });
    expect(calls).toBe(1);
  });

  test("a transcript recovery barrier cancels an in-flight frozen page commit", async () => {
    let resolvePage: ((page: unknown) => void) | undefined;
    const receive = installRoomApi({
      subscribeTranscript: async () => ({
        active: true,
        messages: [{ role: "user", text: "visible-before-barrier" }],
        roomCursor: 0,
      }),
      roomHistoryPage: async () =>
        await new Promise((resolve) => {
          resolvePage = resolve;
        }),
    });
    const container = await mount();
    await act(async () => {
      receive.recovery({ roomId: "room", message: "prefix rewrite requires recovery" });
      resolvePage!({
        snapshotId: "frozen",
        throughSeq: 1,
        messages: [{ seq: 1, from: "agent", type: "text", text: "must-not-commit-after-barrier" }],
        complete: true,
      });
      await flushMicrotasks();
    });
    expect(renderedText(container)).toContain("visible-before-barrier");
    expect(renderedText(container)).not.toContain("must-not-commit-after-barrier");
    expect(renderedText(container)).toContain("recovery");
  });

  test("rapid sends share one request and its acknowledgement preserves the next draft", async () => {
    let resolveSend!: (value: boolean) => void;
    let sends = 0;
    installRoomApi({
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
      resolveSend(true);
      await flushMicrotasks();
    });
    expect(reactPropsOf(composer).value).toBe("next draft");
  });

  test("the Enter used to confirm an IME composition does not send", async () => {
    let sends = 0;
    installRoomApi({
      send: async () => {
        sends += 1;
        return true;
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
  });

  test("rapid takeover clicks start one operation and allow retry after rejection", async () => {
    let rejectTakeover!: (error: Error) => void;
    let attempts = 0;
    installRoomApi();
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
    let resolveSend!: (value: boolean) => void;
    installRoomApi({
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
      resolveSend(true);
      await flushMicrotasks();
    });
    expect(reactPropsOf(findElementByProp(container, "data-cc-room-composer")).value).toBe(
      "new-room draft",
    );
  });

  test("approval failures retain the card for retry and other rooms cannot clear it", async () => {
    let rejectResponse!: (error: Error) => void;
    let responses = 0;
    const receive = installRoomApi({
      respondApproval: () => {
        responses += 1;
        return responses === 1
          ? new Promise((_resolve, reject) => {
              rejectResponse = reject;
            })
          : Promise.resolve(true);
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
    expect(findElementByProp(container, "data-cc-room-approval")).toBeUndefined();
  });

  test("a multi-question clarification collects every answer before responding once", async () => {
    const decisions: unknown[] = [];
    const receive = installRoomApi({
      respondApproval: async (_roomId: string, _requestId: string, decision: unknown) => {
        decisions.push(decision);
        return true;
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
    installRoomApi({
      subscribeTranscript: async () => ({
        active: true,
        messages: [],
        roomCursor: 0,
        approvals: [{ requestId: "missed", toolName: "Bash", input: { command: "pwd" } }],
      }),
    });
    const container = await mount();
    const card = findElementByProp(container, "data-cc-room-approval");
    expect(reactPropsOf(card)["data-cc-room-approval"]).toBe("missed");
  });
});

test("the room row shows an admission outcome and a separate expandable diagnostic", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  root = createRoot(container);
  const { MessageRow } = realConversationView;
  await act(async () => {
    root?.render(React.createElement(MessageRow, {
      item: { kind: "system_error", id: "occupied", text: "Check the original window", detail: "thread T-1 / input #7" },
    }));
  });
  const alert = findElementByProp(container, "role");
  expect(reactPropsOf(alert).role).toBe("alert");
  const details = alert.childNodes.find((node: { tagName?: string }) => node.tagName === "DETAILS");
  expect(details).toBeDefined();
  expect(details.childNodes.map(renderedText)).toEqual(["CLI 诊断", "thread T-1 / input #7"]);
  expect(reactPropsOf(details).open).toBeUndefined();
});
