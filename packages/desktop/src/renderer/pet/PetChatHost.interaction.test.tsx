import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createPetLongTask } from "@cjhyy/code-shell-pet";
import {
  createPetApi,
  type PetApi,
  type PetChatEvent,
  type PetCommand,
} from "../../preload/pet-api";
import { HostedMimiChat } from "../../host/composition/mimi-chat";
import { HostedMimiDispatch } from "../../host/composition/mimi-dispatch";
import { hostedMimiSessionDirectory } from "../../host/composition/mimi-session-directory-host";
import { connectMimiChatBroadcast } from "../../main/pet/mimi-chat-broadcast";
import { PetDispatchService, type PetDispatchCommand } from "../../main/pet/pet-dispatch-service";
import { registerPetIpc } from "../../main/pet/pet-ipc";
import { mimiChatEntryFromAdd, normalizeMimiChatEntryInput } from "../../shared/mimi-chat";
import { projectDiskSessionState } from "../../../../server/src/disk-session-list";
import type {
  MimiChatAddedEntry,
  MimiChatChange,
  MimiChatEntry,
  MimiChatLine,
} from "../../shared/mimi-chat";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { DialogProvider } from "../ui/DialogProvider";
import { PetChatHost } from "./PetChatHost";
import { PetDesktopWindow } from "./PetDesktopWindow";
import { PetStateProvider, usePetState } from "./PetStateProvider";
import { PetWorldPane } from "./PetWorldPane";

function elements(node: Node, tagName: string): HTMLElement[] {
  return [
    ...((node as HTMLElement).tagName === tagName ? [node as HTMLElement] : []),
    ...Array.from(node.childNodes).flatMap((child) => elements(child, tagName)),
  ];
}

function propsOf(node: HTMLElement): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, any>)[key] : {};
}

function renderedText(node: Node): string {
  if (node.nodeType === 3) return (node as Text).data;
  return node.childNodes.length
    ? Array.from(node.childNodes).map(renderedText).join("")
    : (node.textContent ?? "");
}

let lineSeq = 0;
function add(
  fields: Partial<MimiChatAddedEntry> & Pick<MimiChatAddedEntry, "id">,
): Extract<MimiChatLine, { op: "add" }> {
  lineSeq += 1;
  return {
    seq: lineSeq,
    op: "add",
    entry: { who: "mimi", kind: "text", text: "", at: lineSeq, ...fields },
  };
}

function enterEvent(isComposing = false, keyCode = 13, shiftKey = false) {
  return {
    key: "Enter",
    keyCode,
    shiftKey,
    nativeEvent: { isComposing },
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

describe("Mimi chat interactions", () => {
  let container: HTMLElement;
  let root: Root;
  let originalCodeshell: unknown;
  let originalScrollIntoView: typeof HTMLElement.prototype.scrollIntoView;
  let api: PetApi;
  let latest: ReturnType<typeof usePetState>;
  let chatListener: ((event: PetChatEvent) => void) | undefined;
  let sent: Array<Extract<PetCommand, { type: "chat" }>>;

  beforeEach(() => {
    ensureMiniDom();
    originalCodeshell = window.codeshell;
    originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = () => {};
    sent = [];
    api = {
      getSnapshot: async () => ({
        version: 1,
        generation: 0,
        workerState: "active",
        sessions: [],
        pending: [],
        observedAt: 1,
      }),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      dispatch: async (command) => {
        if (command.type === "get_global_status") {
          return {
            ok: true,
            type: "global_status",
            version: 1,
            generation: 0,
            observedAt: 1,
            workerState: "active",
            petSessionId: "pet-input-test",
            runningCount: 0,
            queuedCount: 0,
            pendingCount: 0,
            sessions: [],
          };
        }
        if (command.type === "chat") {
          sent.push(command);
          return { ok: true, type: "chat", petSessionId: "pet-input-test", result: null };
        }
        return { ok: false, code: "invalid-command" };
      },
      onChatEvent: (listener) => {
        chatListener = listener;
        return () => {
          chatListener = undefined;
        };
      },
      readChat: async () => ({ petSessionId: "pet-input-test", entries: [], hasMore: false }),
      getAttentionSnapshot: async () => ({ surfaceablePendingCount: 0 }),
      onAttentionEvent: () => () => {},
      setActiveSession: async () => ({ ok: true }),
      markAttentionReceipt: async () => ({ ok: true }),
      setWidgetSurface: async () => ({ ok: true }),
    };
    (window as unknown as Record<string, unknown>).codeshell = { pet: api };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.removeChild(container);
    (window as unknown as Record<string, unknown>).codeshell = originalCodeshell;
    if (originalScrollIntoView) HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  /** Lines Mimi's chat just wrote, as every window receives them. */
  const push = (...lines: MimiChatLine[]) =>
    chatListener?.({ kind: "chat-lines", petSessionId: "pet-input-test", lines });

  async function mount(
    surface: "host" | "widget" | "workbench",
    onOpenSession = (_request: unknown) => {},
    defaultModelKey: string | null = null,
  ) {
    function Consumer() {
      latest = usePetState();
      return surface !== "widget" ? (
        <>
          {surface === "workbench" && (
            <DialogProvider>
              <PetWorldPane
                projection={latest.state.projection}
                status={latest.state.status}
                now={2}
              />
            </DialogProvider>
          )}
          <PetChatHost
            defaultProjectPath={null}
            defaultModelKey={defaultModelKey}
            modelOptions={[]}
            onOpenSession={onOpenSession}
          />
        </>
      ) : (
        <PetDesktopWindow />
      );
    }
    await act(async () => {
      root.render(
        <PetStateProvider api={api}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
    });
    expect(latest.petSessionId).toBe("pet-input-test");
    if (surface === "widget") {
      const toggle = elements(container, "BUTTON").find(
        (node) => node.getAttribute("data-pet-action") === "chat",
      )!;
      await act(async () => propsOf(toggle).onKeyDown(enterEvent()));
    }
  }

  test("the workbench and independent widget show one merged follower before and after reload", async () => {
    const listeners = new Set<(event: PetChatEvent) => void>();
    api.onChatEvent = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const mountWindows = async (key: string) => {
      await act(async () => {
        root.render(
          <React.Fragment key={key}>
            <section>
              <PetStateProvider api={api}>
                <PetChatHost
                  defaultProjectPath={null}
                  defaultModelKey={null}
                  modelOptions={[]}
                  onOpenSession={() => {}}
                />
              </PetStateProvider>
            </section>
            <section>
              <PetStateProvider api={api}>
                <PetDesktopWindow />
              </PetStateProvider>
            </section>
          </React.Fragment>,
        );
        await flushMicrotasks();
      });
      const toggle = elements(container, "BUTTON").find(
        (node) => node.getAttribute("data-pet-action") === "chat",
      )!;
      await act(async () => propsOf(toggle).onKeyDown(enterEvent()));
      expect(listeners.size).toBe(2);
    };
    const send = async (...lines: MimiChatLine[]) => {
      await act(async () => {
        for (const receive of listeners)
          receive({ kind: "chat-lines", petSessionId: "pet-input-test", lines });
        await flushMicrotasks();
      });
    };
    const check = (label: string) => {
      expect(container.childNodes.length).toBe(2);
      for (const surface of Array.from(container.childNodes)) {
        const text = renderedText(surface);
        expect(text.split("追加这一条")).toHaveLength(2);
        expect(text.split(label)).toHaveLength(2);
      }
    };
    await mountWindows("live");
    const row = add({ id: "follow", who: "you", text: "追加这一条", input: "queued" });
    await send(row);
    check("已排队");
    const seq = ++lineSeq;
    const merged: MimiChatLine = {
      seq,
      op: "set",
      id: "follow",
      at: seq,
      patch: { input: "merged" },
    };
    await send(merged, merged);
    check("已合并到这次回复");
    api.readChat = async () => ({
      petSessionId: "pet-input-test",
      entries: [{ ...mimiChatEntryFromAdd(row), rev: seq, input: "merged" }],
      hasMore: false,
    });
    await mountWindows("reload");
    await send(row, merged);
    check("已合并到这次回复");
    expect(renderedText(container)).not.toContain("已排队");
  });

  test("an image Mimi sent from a work folder shows in her chat", async () => {
    const path = "/no-repo/mac-desktop.png";
    const asked: unknown[] = [];
    api.readChat = async () => ({
      petSessionId: "pet-input-test",
      hasMore: false,
      entries: [
        {
          id: "closure",
          who: "mimi",
          kind: "text",
          text: "截图来了",
          at: 1,
          seq: 7,
          rev: 7,
          attachments: [{ kind: "image", name: "mac-desktop.png", path, mime: "image/png" }],
        },
      ],
    });
    api.readChatImage = async (input) => {
      asked.push(input);
      return "data:image/png;base64,AA==";
    };
    await act(async () => {
      root.render(
        <PetStateProvider api={api}>
          <PetChatHost
            defaultProjectPath={null}
            defaultModelKey={null}
            modelOptions={[]}
            onOpenSession={() => {}}
          />
        </PetStateProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => flushMicrotasks());
    expect(asked[0]).toEqual({ seq: 7, path });
    const shown = elements(container, "IMG").filter(
      (node) => propsOf(node).alt === "mac-desktop.png",
    );
    expect(shown.length).toBeGreaterThan(0);
    expect(propsOf(shown[0]!).src).toBe("data:image/png;base64,AA==");
  });

  test("moving Mimi reports and opens the pending approval before its catalog row loads", async () => {
    const snapshot = await api.getSnapshot();
    snapshot.pending.push({
      agentSessionId: "work",
      requestId: "pending-read",
      routeGeneration: 7,
      workerGeneration: snapshot.generation,
      kind: "tool_approval",
      title: "允许读取",
      toolName: "Read",
      createdAt: 2,
      status: "pending",
    });
    api.getSnapshot = async () => snapshot;
    const task = createPetLongTask({
      id: "work-task",
      originClientMessageId: "mimi-input",
      objective: "Review",
      sessionId: "work",
      workspacePath: null,
      at: 1,
    });
    api.getLongTasks = async () => ({
      revision: 1,
      observedAt: 4,
      tasks: [{ ...task, status: "running", updatedAt: 3 }],
    });
    api.onLongTasksChanged = () => () => {};
    const counts: unknown[] = [];
    api.reportBubbleAttention = (attention) => counts.push(attention);
    let open!: Parameters<NonNullable<PetApi["onBubbleOpen"]>>[0];
    api.onBubbleOpen = (listener) => {
      open = listener;
      return () => {};
    };
    const targets: unknown[] = [];
    api.openWidgetOverview = async (target) => {
      targets.push(target);
      return { ok: true };
    };
    await act(async () => {
      root.render(
        <PetStateProvider api={api}>
          <PetDesktopWindow variant="bubble" />
        </PetStateProvider>,
      );
      await flushMicrotasks();
    });
    expect(counts.at(-1)).toEqual({ running: 0, needsAction: 1, unread: 0 });
    await act(async () => open({ panel: "activity" }));
    const item = elements(container, "BUTTON").find((node) =>
      renderedText(node).includes("允许读取"),
    );
    await act(async () => propsOf(item!).onClick());
    expect(targets).toEqual([
      {
        agentSessionId: "work",
        snapshotVersion: snapshot.version,
        generation: snapshot.generation,
        requestId: "pending-read",
        routeGeneration: 7,
      },
    ]);
  });

  test("the header hint stays on one line while an unavailable model warning shows in full", async () => {
    const hint = () =>
      elements(container, "P").find((node) =>
        ["一起理清思路", "Make room for ideas", "当前模型不适用", "This model is unavailable"].some(
          (text) => renderedText(node).includes(text),
        ),
      )!;
    await mount("host");
    // A wrapped ordinary hint pushed the composer past the chat at 390×600.
    expect(hint().getAttribute("class")?.split(" ")).toContain("truncate");
    expect(hint().getAttribute("role")).toBeNull();
    await act(async () => root.render(<></>));
    await mount("host", () => {}, "external-runtime/codex-app-server/orchard/orchard-spark");
    const warning = hint();
    expect(renderedText(warning)).toMatch(/当前模型不适用于 Mimi|unavailable for Mimi/);
    expect(warning.getAttribute("class")?.split(" ")).not.toContain("truncate");
    expect(warning.getAttribute("role")).toBe("status");
    // The composer stays reachable to keep a draft; sending waits for another model.
    expect(propsOf(elements(container, "TEXTAREA")[0]!).disabled).toBeFalsy();
    const send = elements(container, "BUTTON").filter((node) =>
      ["发送", "Send"].includes(renderedText(node).trim()),
    );
    expect(send).toHaveLength(1);
    expect(propsOf(send[0]!).disabled).toBe(true);
  });

  test("workbench Ask Mimi keeps the draft and sends only selected source identities once", async () => {
    const getSnapshot = api.getSnapshot;
    let shownChat = "pet-input-test";
    api.readChat = async () => ({ petSessionId: shownChat, entries: [], hasMore: false });
    api.getSnapshot = async () => ({
      ...(await getSnapshot()),
      sessions: ["same", "extra", "over"].map((agentSessionId) => ({
        agentSessionId,
        title: "原生标题",
        runState: "dormant",
        queueDepth: 0,
        pendingDecisionCount: 0,
        lastActivityAt: 1,
        freshness: { source: "disk", workerState: "reclaimed", observedAt: 1 },
      })),
    });
    api.getRecentSessions = async () => ({
      refreshedAt: 2,
      sinceDays: 1,
      sources: { claude: { enabled: true }, codex: { enabled: true } },
      sessions: (["claude", "codex"] as const).map((source) => ({
        source,
        sessionId: "same",
        cwd: "/synthetic/private-cwd",
        title: "外部标题",
        lastActiveAt: 1,
      })),
    });
    api.getDismissedWorkItemIds = async () => ({ dismissedIds: [], revision: 0 });
    api.onDismissedWorkItemIdsChanged = () => () => {};
    const dispatch = api.dispatch;
    api.dispatch = async (command) => {
      if (command.type === "chat" && command.recentSessions) {
        sent.push(command);
        return {
          ok: true,
          type: "chat",
          petSessionId: "pet-input-test",
          result: { reason: "completed" },
          referenceStatus: { unavailable: 1, partial: 1, truncated: 1 },
        };
      }
      return dispatch(command);
    };
    await mount("workbench");
    const input = elements(container, "TEXTAREA")[0]!;
    let focused = false;
    input.focus = () => {
      focused = true;
    };
    const click = async (attr: string, value: string) => {
      const button = elements(container, "BUTTON").find(
        (node) => node.getAttribute(attr) === value,
      );
      expect(button).toBeDefined();
      await act(async () => {
        propsOf(button!).onClick();
        await flushMicrotasks();
      });
    };
    await act(async () => propsOf(input).onChange({ target: { value: "我的原稿" } }));
    await click("data-pet-rail-view", "recent");
    await click("data-pet-recent-ask", "codeshell:same");
    expect(focused).toBe(true);
    expect(latest.state.chatReferences).toHaveLength(1);
    await click("data-pet-recent-ask", "claude:same");
    await click("data-pet-recent-ask", "claude:same");
    await click("data-pet-recent-ask", "codex:same");
    await click("data-pet-recent-ask", "codeshell:extra");
    await click("data-pet-recent-ask", "codeshell:over");
    expect(latest.state.chatReferences).toHaveLength(4);
    expect(renderedText(container)).toContain("每条消息最多引用 4 个会话");
    expect(propsOf(input).value).toBe("我的原稿");
    expect(sent).toEqual([]);
    await click("data-pet-remove-reference", "claude:same");
    await click("data-pet-remove-reference", "codeshell:extra");
    await act(async () => {
      propsOf(input).onKeyDown(enterEvent());
      await flushMicrotasks();
    });
    expect(sent).toEqual([
      expect.objectContaining({
        message: "我的原稿",
        recentSessions: {
          petSessionId: "pet-input-test",
          references: [
            { source: "codeshell", sessionId: "same" },
            { source: "codex", sessionId: "same" },
          ],
        },
      }),
    ]);
    expect(renderedText(container)).toContain("1 个会话无法读取");
    expect(renderedText(container)).toContain("1 个会话只有部分可读内容");
    expect(renderedText(container)).toContain("1 个会话的摘录已缩短");
    await act(async () => {
      propsOf(input).onChange({ target: { value: "下一轮" } });
    });
    await act(async () => {
      propsOf(input).onKeyDown(enterEvent());
      await flushMicrotasks();
    });
    expect(sent[1]?.message).toBe("下一轮");
    expect(sent[1]?.recentSessions).toBeUndefined();
    await click("data-pet-recent-ask", "codeshell:same");
    await act(async () => {
      propsOf(input).onChange({ target: { value: "换会话前写的草稿" } });
      shownChat = "replacement-mimi";
      chatListener?.({ kind: "chat-lines", petSessionId: shownChat, lines: [] });
      await flushMicrotasks();
    });
    expect(latest.state.chatReferences).toEqual([]);
    expect(propsOf(input).value).toBe("换会话前写的草稿");
    expect(renderedText(container)).toContain("已切换 Mimi 会话");
    expect(sent).toHaveLength(2);
  });

  async function referenceJourney(
    mode: string,
    publication: "empty" | "nonempty" | "broadcast" = "empty",
  ) {
    const sessionId = "pet-input-test";
    const commands: Array<Extract<PetCommand, { type: "chat" }>> = [];
    const reads: string[] = [];
    const runs: Record<string, any>[] = [];
    const rows: MimiChatEntry[] = [];
    const history = new Map([[sessionId, rows]]);
    const channels = new Map<string, (event: unknown, value: unknown) => void>();
    const changes = new Set<(change: MimiChatChange) => void>();
    const route: string[][] = [];
    const disconnect = connectMimiChatBroadcast(changes, {
      windows: () => [
        {
          isDestroyed: () => false,
          webContents: {
            send: (channel, payload) => {
              route.push(["broadcast", (payload as MimiChatChange).petSessionId]);
              channels.get(channel)?.({}, structuredClone(payload));
            },
          },
        },
      ],
    });
    const readEntered = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const lateReply = Promise.withResolvers<void>();
    const replyHeld = Promise.withResolvers<void>();
    let current = sessionId;
    let attempts = 0;
    let allowClaude = true;
    let holdReply = mode === "out-of-order";
    let holdPage: Promise<void> | undefined;
    const catalog = ["synthetic.v1", "same"].map((id) =>
      projectDiskSessionState(id, 1, { origin: "desktop", parentSessionId: null, title: id }),
    );
    const list = async ({ sessionId }: { sessionId?: string }) => ({
      sessions: catalog.filter((row) => !sessionId || row.id === sessionId),
      nextCursor: null,
    });
    const snapshot = await api.getSnapshot();
    const aggregator = {
      getSnapshot: () => ({
        ...snapshot,
        sessions: catalog.map((row) => ({
          agentSessionId: row.id,
          title: row.title ?? row.id,
          runState: "dormant" as const,
          queueDepth: 0,
          pendingDecisionCount: 0,
          lastActivityAt: 1,
          freshness: { source: "disk" as const, workerState: "reclaimed" as const, observedAt: 1 },
        })),
      }),
      resolveNavigation: async () => ({ status: "not-found" as const }),
      subscribe: () => () => {},
    };
    api.getSnapshot = async () => aggregator.getSnapshot();
    const readPage = async () => {
      const page = {
        petSessionId: current,
        entries: [...(history.get(current) ?? [])],
        hasMore: false,
      };
      route.push(["page", current]);
      const pendingPage = holdPage;
      holdPage = undefined;
      await pendingPage;
      return page;
    };
    api.readChat = readPage;
    api.getRecentSessions = async () => ({
      refreshedAt: 2,
      sinceDays: 1,
      sources: { claude: { enabled: true }, codex: { enabled: true } },
      sessions: (["claude", "codex"] as const).map((source) => ({
        source,
        sessionId: "same",
        title: source,
        cwd: "/synthetic/private",
        lastActiveAt: 1,
      })),
    });
    api.getDismissedWorkItemIds = async () => ({ dismissedIds: [], revision: 0 });
    api.onDismissedWorkItemIdsChanged = () => () => {};
    const manager = new PetDispatchService({
      metadata: { ensure: async () => ({ petSessionId: current }) },
      aggregator,
      hostCwd: "/synthetic",
      sessionsDirectory: hostedMimiSessionDirectory(list, async ({ query }) => {
        if (query.action !== "describe") throw Error("unexpected discovery");
        reads.push(query.session_id);
        const source =
          query.session_id === "cc:same"
            ? "claude"
            : query.session_id === "codex:same"
              ? "codex"
              : "codeshell";
        if (source === "claude" && mode.startsWith("delayed")) {
          readEntered.resolve();
          await releaseRead.promise;
          return { action: "describe", session: null };
        }
        if (source === "claude" && (!allowClaude || mode === "out-of-order"))
          return { action: "describe", session: null };
        return {
          action: "describe",
          session: {
            source,
            sessionId: "same",
            title: source,
            cwd: "/synthetic/private",
            updatedAt: 1,
            availability: "readable",
            initialRequest:
              mode === "out-of-order" ? null : { text: "FIRST-" + source, truncated: false },
            latestRequest: null,
            latestResult: { text: "SECRET-" + source, truncated: mode === "out-of-order" },
            openSteps: null,
          },
        };
      }),
      worker: {
        requestWorker: async (method, params) => {
          expect(method).toBe("agent/run");
          runs.push(params);
          return mode === "accepted-failure" && runs.length === 1
            ? { ok: false, message: "synthetic refusal" }
            : { ok: true, result: { reason: "completed", text: "done" } };
        },
      },
    });
    // Exercise the admission and failure-row methods with in-memory writes.
    const hostChat = Object.create(HostedMimiChat.prototype) as HostedMimiChat;
    Object.assign(hostChat, {
      deps: { changed: (change: MimiChatChange) => changes.forEach((notify) => notify(change)) },
    });
    const publish = (id: string, lines: MimiChatLine[]) => {
      if (publication === "broadcast") hostChat["publish"](id, { lines });
      else chatListener?.({ kind: "chat-lines", petSessionId: id, lines });
    };
    const remember = (id: string, line: ReturnType<typeof add>) => {
      const entries = history.get(id) ?? [];
      entries.push(mimiChatEntryFromAdd(line));
      history.set(id, entries);
    };
    const write = (entry: unknown) => {
      const line = add(normalizeMimiChatEntryInput(entry)!);
      remember(current, line);
      publish(current, [line]);
    };
    Object.assign(hostChat, { appendQuietly: async (entries: object[]) => entries.forEach(write) });
    const host = Object.create(HostedMimiDispatch.prototype) as HostedMimiDispatch;
    Object.assign(host, {
      replies: {
        chat: {
          owner: hostChat.owner.bind(hostChat),
          finishTurn: async (end: Parameters<HostedMimiChat["finishTurn"]>[0]) => {
            if ("ok" in end.result && end.result.ok) return;
            for (const entry of await hostChat["turnRows"](end)) write(entry);
          },
        },
      },
    });
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const unregister = registerPetIpc({
      ipcMain: {
        handle: (channel, handler) => handlers.set(channel, handler),
        removeHandler: (channel) => handlers.delete(channel),
      },
      aggregator,
      windows: () => [],
      chat: { read: readPage },
      dispatcher: {
        dispatch: (command: PetDispatchCommand) =>
          command.type === "chat"
            ? host["desktopTurn"](manager, command)
            : manager.dispatch(command),
      },
    });
    const wire = createPetApi({
      invoke: async (channel, payload) => {
        if (payload?.type === "chat") commands.push(structuredClone(payload));
        return structuredClone(await handlers.get(channel)!({}, structuredClone(payload)));
      },
      on: (channel: string, handler: (event: unknown, value: unknown) => void) =>
        channels.set(channel, handler),
      send() {},
      removeListener: (channel: string) => channels.delete(channel),
    } as never);
    if (publication === "broadcast") {
      api.readChat = wire.readChat;
      api.onChatEvent = wire.onChatEvent;
    }
    const standard = api.dispatch;
    api.dispatch = async (command) => {
      if (command.type === "get_global_status") {
        route.push(["global", current]);
        return wire.dispatch(command);
      }
      if (command.type !== "chat") return standard(command);
      sent.push(command);
      const attempt = ++attempts;
      if (mode === "offline" && attempt === 1) throw Error("not admitted");
      const answer = await wire.dispatch(command);
      if (holdReply) {
        holdReply = false;
        replyHeld.resolve();
        await lateReply.promise;
      }
      return answer;
    };
    await mount("workbench");
    const input = elements(container, "TEXTAREA")[0]!;
    input.focus = () => {};
    const click = async (name: string | null, key: string) => {
      const button = elements(container, "BUTTON").find((node) =>
        name ? node.getAttribute(name) === key : renderedText(node) === key,
      );
      expect(button).toBeDefined();
      await act(async () => {
        propsOf(button!).onClick();
        await flushMicrotasks();
      });
    };
    await click("data-pet-rail-view", "recent");
    return {
      commands,
      reads,
      runs,
      rows,
      route,
      manager,
      dispose: () => {
        disconnect();
        unregister();
      },
      wire,
      readEntered,
      releaseRead,
      replyHeld,
      lateReply,
      revokeClaude: () => {
        allowClaude = false;
      },
      holdNextReply: () => {
        holdReply = true;
      },
      switchTo: (id: string, until?: Promise<void>, oldMessageId?: string) =>
        act(async () => {
          current = id;
          holdPage = until;
          const lines =
            publication === "empty" ? [] : [add({ id: "seed", text: "new conversation" })];
          if (oldMessageId)
            lines.push(
              add({
                id: oldMessageId,
                who: "you",
                from: "desktop",
                text: "old question",
                hadSessionReferences: true,
              }),
              add({
                id: "error:" + oldMessageId,
                who: "system",
                answers: oldMessageId,
                text: "old failure",
                error: "worker-error",
              }),
            );
          for (const line of lines) remember(id, line);
          publish(id, lines);
          await flushMicrotasks();
        }),
      draft: (text: string) =>
        act(async () => propsOf(input).onChange({ target: { value: text } })),
      send: () =>
        act(async () => {
          propsOf(input).onKeyDown(enterEvent());
          await flushMicrotasks();
        }),
      ask: (key: string) => click("data-pet-recent-ask", key),
      click: (text: string) => click(null, text),
      owner: (index: number) =>
        elements(container, "DIV").find(
          (node) => node.getAttribute("id") === "pet-chat-origin-" + sent[index]?.clientMessageId,
        )!,
    };
  }

  test("reference journey keeps same-ID origins separate, handles old dotted IDs, and clears the next request", async () => {
    const h = await referenceJourney("mixed");
    try {
      await h.draft("compare");
      for (const key of ["codeshell:synthetic.v1", "codeshell:same", "claude:same", "codex:same"])
        await h.ask(key);
      expect(h.commands).toEqual([]);
      await h.send();
      expect(h.commands[0]?.recentSessions?.references).toHaveLength(4);
      expect(JSON.stringify(h.commands)).not.toContain("title");
      expect([...h.reads].sort()).toEqual(["cc:same", "codex:same", "cs:same"]);
      const rows = JSON.parse(h.runs[0]?.profileParams.sessionReferenceContext).sessions;
      expect(rows.map((row) => [row.id, row.availability])).toEqual([
        ["cs:synthetic.v1", "unavailable"],
        ["cs:same", "readable"],
        ["cc:same", "readable"],
        ["codex:same", "readable"],
      ]);
      expect(h.runs[0]?.task).toBe("compare");
      expect(renderedText(container)).toContain("1 个会话无法读取");
      expect(renderedText(container)).not.toContain("SECRET-");
      expect(JSON.stringify(h.rows)).not.toContain("SECRET-");
      await h.draft("plain");
      await h.send();
      expect(h.runs[1]?.profileParams.sessionReferenceContext).toBeUndefined();
      expect(h.reads).toHaveLength(3);
      await h.switchTo("other-mimi");
      expect(await h.wire.dispatch(h.commands[0]!)).toMatchObject({
        ok: false,
        code: "invalid-command",
      });
      expect(h.rows).toHaveLength(2);
    } finally {
      h.dispose();
    }
  });

  test.each(["offline", "accepted-failure"])(
    "%s retry preserves references and leaves the Codex draft alone",
    async (mode) => {
      const h = await referenceJourney(mode);
      try {
        await h.draft("what changed?");
        await h.ask("claude:same");
        await h.send();
        await h.draft("next draft");
        await h.ask("codex:same");
        h.revokeClaude();
        await h.click(mode === "offline" ? "重新发送" : "再发一次");
        expect(sent).toHaveLength(2);
        expect(sent[1]?.message).toBe(sent[0]?.message);
        expect(latest.state.chatDraft).toBe("next draft");
        expect(latest.state.chatReferences[0]?.source).toBe("codex");
        expect(sent[1]?.clientMessageId === sent[0]?.clientMessageId).toBe(mode === "offline");
        expect(sent[1]?.recentSessions).toEqual(sent[0]?.recentSessions);
        expect(h.reads).toEqual(mode === "offline" ? ["cc:same"] : ["cc:same", "cc:same"]);
        expect(JSON.stringify(h.runs.at(-1))).not.toContain("SECRET-claude");
        expect(h.runs.at(-1)?.profileParams.sessionReferenceContext).toContain("unavailable");
        expect(JSON.stringify(h.rows)).not.toMatch(/SECRET-|\/synthetic\/private|"references":/);
      } finally {
        h.dispose();
      }
    },
  );

  test.each(["offline", "accepted-failure"])(
    "%s retry uses the newly displayed Mimi chat after a live switch",
    async (mode) => {
      const h = await referenceJourney(mode, "broadcast");
      try {
        const next = "pet-next-test";
        await h.switchTo(next);
        expect(h.route).toEqual([
          ["page", "pet-input-test"],
          ["global", "pet-input-test"],
          ["broadcast", next],
          ["page", next],
        ]);
        expect(latest.petSessionId).toBe("pet-input-test");
        expect(latest.state.chatReferenceSessionId).toBe(next);
        expect(await h.manager.getSessionId()).toBe(next);
        expect(renderedText(container)).toContain("new conversation");
        await h.draft("inspect");
        await h.ask("claude:same");
        await h.send();
        expect(sent[0]?.recentSessions).toEqual({
          petSessionId: next,
          references: [{ source: "claude", sessionId: "same" }],
        });
        expect(
          latest.state.chatReferenceInputs.get(next)?.get(sent[0]!.clientMessageId!)?.selection,
        ).toEqual(sent[0]?.recentSessions);
        await h.draft("next pending");
        await h.ask("codex:same");
        h.revokeClaude();
        await h.click(mode === "offline" ? "重新发送" : "再发一次");
        expect(sent).toHaveLength(2);
        expect(sent[1]?.message).toBe(sent[0]?.message);
        expect(sent[1]?.recentSessions).toEqual(sent[0]?.recentSessions);
        expect(sent[1]?.clientMessageId === sent[0]?.clientMessageId).toBe(mode === "offline");
        expect(h.commands).toEqual(mode === "offline" ? [sent[1]!] : sent);
        expect(h.reads).toEqual(mode === "offline" ? ["cc:same"] : ["cc:same", "cc:same"]);
        expect(h.runs.at(-1)?.profileParams.sessionReferenceContext).toContain("unavailable");
        expect(JSON.stringify(h.runs.at(-1))).not.toContain("SECRET-claude");
        expect(renderedText(h.owner(1))).toContain("1 个会话无法读取");
        expect(latest.state.chatDraft).toBe("next pending");
        expect(latest.state.chatReferences.map(({ source }) => source)).toEqual(["codex"]);
      } finally {
        h.dispose();
      }
    },
  );

  test.each(["offline", "accepted-failure"])(
    "%s retry waits for the replacement chat and rejects same-ID rows from another chat",
    async (mode) => {
      const h = await referenceJourney(mode, "broadcast");
      const page = Promise.withResolvers<void>();
      try {
        await h.switchTo("pet-next-test");
        await h.draft("question in Y");
        await h.ask("claude:same");
        await h.send();
        const label = mode === "offline" ? "重新发送" : "再发一次";
        await h.switchTo("pet-third-test", page.promise, sent[0]?.clientMessageId);
        expect(latest.state.chatReferenceSessionId).toBe("pet-next-test");
        const originalCommands = h.commands.length;
        await h.click(label);
        expect(sent).toHaveLength(1);
        expect(h.commands).toHaveLength(originalCommands);
        await act(async () => {
          page.resolve();
          await flushMicrotasks();
        });
        expect(latest.state.chatReferenceSessionId).toBe("pet-third-test");
        expect(renderedText(container)).toContain("old question");
        expect(renderedText(container)).toContain("请重新选择原消息引用的会话");
        expect(elements(container, "BUTTON").some((button) => renderedText(button) === label)).toBe(
          false,
        );
        await h.switchTo("pet-input-test");
        expect(elements(container, "BUTTON").some((button) => renderedText(button) === label)).toBe(
          false,
        );
        await h.switchTo("pet-next-test");
        await h.click(label);
        expect(sent).toHaveLength(2);
        expect(sent[1]?.recentSessions).toEqual(sent[0]?.recentSessions);
      } finally {
        page.resolve();
        h.dispose();
      }
    },
  );

  test("late feedback for the switched-to chat stays off a same-ID historical row", async () => {
    const h = await referenceJourney("accepted-failure", "broadcast");
    try {
      await h.switchTo("pet-next-test");
      h.revokeClaude();
      h.holdNextReply();
      await h.draft("question in Y");
      await h.ask("claude:same");
      await h.send();
      await h.replyHeld.promise;
      await h.switchTo("pet-input-test", undefined, sent[0]?.clientMessageId);
      await act(async () => {
        h.lateReply.resolve();
        await flushMicrotasks();
      });
      expect(renderedText(container)).not.toContain("1 个会话无法读取");
      expect(renderedText(container)).toContain("请重新选择原消息引用的会话");
      await h.switchTo("pet-next-test");
      expect(renderedText(h.owner(0))).toContain("1 个会话无法读取");
      await h.click("再发一次");
      expect(h.commands.map((command) => command.recentSessions)).toEqual([
        sent[0]?.recentSessions,
        sent[0]?.recentSessions,
      ]);
    } finally {
      h.lateReply.resolve();
      h.dispose();
    }
  });

  test.each(["delayed-text", "delayed", "delayed-send"])(
    "%s keeps the unreadable result on the original question",
    async (mode) => {
      const h = await referenceJourney(mode);
      try {
        await h.draft("one");
        await h.ask("claude:same");
        await h.send();
        await h.readEntered.promise;
        await h.draft("two");
        if (mode === "delayed") await h.ask("codex:same");
        if (mode === "delayed-send") await h.send();
        await act(async () => {
          h.releaseRead.resolve();
          await flushMicrotasks();
        });
        expect(h.reads).toEqual(["cc:same"]);
        expect(h.runs[0]?.task).toBe("one");
        expect(h.runs[0]?.profileParams.sessionReferenceContext).toContain("unavailable");
        expect(latest.state.chatDraft).toBe(mode === "delayed-send" ? "" : "two");
        if (mode === "delayed") expect(latest.state.chatReferences[0]?.source).toBe("codex");
        if (mode === "delayed-send")
          expect(h.runs[1]?.profileParams.sessionReferenceContext).toBeUndefined();
        expect(renderedText(container)).toContain("1 个会话无法读取");
      } finally {
        h.dispose();
      }
    },
  );

  test("out-of-order reference feedback stays with each message across a session switch", async () => {
    const h = await referenceJourney("out-of-order");
    try {
      await h.draft("one");
      await h.ask("claude:same");
      await h.send();
      await h.replyHeld.promise;
      await h.draft("two");
      await h.ask("codex:same");
      await h.send();
      await h.switchTo("other-mimi");
      await h.draft("other draft");
      await act(async () => {
        h.lateReply.resolve();
        await flushMicrotasks();
      });
      expect(renderedText(container)).not.toContain("1 个会话无法读取");
      expect(renderedText(container)).not.toContain("1 个会话只有部分可读内容");
      expect(latest.state.chatDraft).toBe("other draft");
      await h.switchTo("pet-input-test");
      expect(renderedText(h.owner(0))).toContain("1 个会话无法读取");
      expect(renderedText(h.owner(0))).not.toContain("1 个会话只有部分可读内容");
      expect(renderedText(h.owner(1))).toContain("1 个会话只有部分可读内容");
      expect(renderedText(h.owner(1))).toContain("1 个会话的摘录已缩短");
      expect(latest.state.chatDraft).toBe("other draft");
    } finally {
      h.dispose();
    }
  });

  test.each(["referenced", "plain"])(
    "reloaded %s failure only retries when it can recover the original selection",
    async (kind) => {
      const h = await referenceJourney("accepted-failure");
      try {
        await h.draft("original question");
        if (kind === "referenced") await h.ask("claude:same");
        await h.send();
        if (kind === "referenced")
          expect(h.rows[0]).toMatchObject({
            hadSessionReferences: true,
            text: "original question",
          });
        await act(async () => root.unmount());
        root = createRoot(container);
        await mount("workbench");
        if (kind === "referenced") {
          expect(renderedText(container)).toContain("请重新选择原消息引用的会话");
          expect(sent).toHaveLength(1);
        } else {
          await h.click("再发一次");
          expect(sent).toHaveLength(2);
          expect(sent[1]?.message).toBe("original question");
          expect(sent[1]?.recentSessions).toBeUndefined();
        }
      } finally {
        h.dispose();
      }
    },
  );

  test("keeps Chinese candidate confirmation in the main draft and submits the confirmed text once", async () => {
    await mount("host");
    const input = elements(container, "TEXTAREA")[0]!;
    await act(async () => propsOf(input).onChange({ target: { value: "中文输入" } }));
    for (const event of [enterEvent(true), enterEvent(false, 229), enterEvent(false, 13, true)]) {
      await act(async () => propsOf(input).onKeyDown(event));
      expect(sent).toHaveLength(0);
      expect(propsOf(input).value).toBe("中文输入");
      expect(event.defaultPrevented).toBe(false);
    }
    const submit = enterEvent();
    await act(async () => {
      propsOf(input).onKeyDown(submit);
      await flushMicrotasks();
    });
    expect(submit.defaultPrevented).toBe(true);
    expect(sent.map((command) => command.message)).toEqual(["中文输入"]);
    expect(propsOf(input).value).toBe("");
    expect(renderedText(container)).toContain("中文输入");
  });

  test("prepares a suggested prompt without sending or erasing the draft and attachments", async () => {
    await mount("host");
    const input = elements(container, "TEXTAREA")[0]!;
    let focused = false;
    input.focus = () => {
      focused = true;
    };
    await act(async () => {
      latest.dispatch({ type: "set-chat-draft", draft: "我的补充要求" });
      latest.dispatch({ type: "set-chat-path-attachments", paths: ["/tmp/project-notes.md"] });
    });
    const suggestion = elements(container, "BUTTON").find(
      (node) => propsOf(node)["data-pet-chat-suggestion"] === "plan",
    )!;
    expect(suggestion).toBeTruthy();
    await act(async () => propsOf(suggestion).onClick());
    expect(latest.state.chatDraft).toStartWith("我的补充要求\n\n");
    expect(latest.state.chatDraft).toContain("我想开始一个新任务");
    expect(latest.state.chatPathAttachments).toEqual(["/tmp/project-notes.md"]);
    expect(sent).toHaveLength(0);
    expect(focused).toBe(true);
  });

  test("prevents the widget form from submitting Chinese candidate confirmation", async () => {
    await mount("widget");
    const input = elements(container, "INPUT")[0]!;
    const form = elements(container, "FORM")[0]!;
    await act(async () => propsOf(input).onChange({ target: { value: "中文输入" } }));
    const pressEnter = async (event: ReturnType<typeof enterEvent>) => {
      await act(async () => {
        propsOf(input).onKeyDown(event);
        // Browser forms submit on uncancelled Enter; MiniDOM has no default actions.
        if (!event.defaultPrevented) propsOf(form).onSubmit({ preventDefault() {} });
        await flushMicrotasks();
      });
    };
    for (const event of [enterEvent(true), enterEvent(false, 229)]) {
      await pressEnter(event);
      expect(event.defaultPrevented).toBe(true);
      expect(sent).toHaveLength(0);
      expect(propsOf(input).value).toBe("中文输入");
    }
    await pressEnter(enterEvent());
    expect(sent.map((command) => command.message)).toEqual(["中文输入"]);
    expect(propsOf(input).value).toBe("");
    expect(renderedText(container)).toContain("中文输入");
  });

  test("keeps the conversation and working Session directly visible after compaction", async () => {
    const opened: unknown[] = [];
    await mount("host", (request) => {
      opened.push(request);
    });
    await act(async () => {
      push(
        add({ id: "task-input", who: "you", text: "帮我处理这个任务", from: "desktop" }),
        add({ id: "reply:task-input", text: "正在安排执行。", answers: "task-input" }),
        add({
          id: "work:task-input",
          kind: "work",
          text: "处理任务",
          answers: "task-input",
          work: { sessionId: "new-work-session", title: "处理任务", workspace: "/work/app" },
        }),
      );
      await flushMicrotasks();
    });
    expect(renderedText(container)).toContain("帮我处理这个任务");
    expect(renderedText(container)).toContain("正在安排执行。");
    expect(elements(container, "DETAILS").filter((node) => !propsOf(node).open)).toHaveLength(0);
    const openButton = elements(container, "BUTTON").find((node) =>
      renderedText(node).includes("打开 Session"),
    )!;
    expect(openButton).toBeDefined();
    expect(propsOf(openButton).disabled).toBeFalsy();
    await act(async () => propsOf(openButton).onClick());
    expect(opened).toEqual([
      { agentSessionId: "new-work-session", snapshotVersion: 1, generation: 0 },
    ]);
  });

  test("keeps the reader's scroll position and offers a return to the latest reply", async () => {
    let forcedScrolls = 0;
    HTMLElement.prototype.scrollIntoView = () => {
      forcedScrolls += 1;
    };
    await mount("host");
    let replies = 0;
    const write = (text: string) => {
      replies += 1;
      push(add({ id: `a${replies}`, text, answers: "u1" }));
    };
    await act(async () => {
      push(add({ id: "u1", who: "you", text: "old question", from: "desktop" }));
      write("first paragraph");
    });
    const scroller = elements(container, "DIV").find(
      (node) => typeof propsOf(node).onScroll === "function",
    )!;
    Object.defineProperties(scroller, {
      scrollTop: { value: 100, writable: true, configurable: true },
      scrollHeight: { value: 2000, writable: true, configurable: true },
      clientHeight: { value: 400, writable: true, configurable: true },
    });
    await act(async () => propsOf(scroller).onScroll({ currentTarget: scroller }));
    const before = forcedScrolls;
    await act(async () => write("a longer answer arrives"));
    expect(forcedScrolls).toBe(before);
    const latestButton = elements(container, "BUTTON").find(
      (node) => renderedText(node) === "回到最新消息",
    )!;
    expect(latestButton).toBeDefined();
    await act(async () => propsOf(latestButton).onClick());
    expect(forcedScrolls).toBe(before + 1);
    await act(async () => write("another paragraph"));
    expect(forcedScrolls).toBe(before + 2);
  });

  test("shows a failed run and can restore its input without erasing a newer draft", async () => {
    const originalDispatch = api.dispatch;
    api.dispatch = async (command) =>
      command.type !== "chat"
        ? originalDispatch(command)
        : {
            ok: true,
            type: "chat",
            petSessionId: "pet-input-test",
            result: {
              reason: "prompt_too_long",
              text: "Prompt is too long. Start a new conversation.",
            },
          };
    await mount("host");
    const input = elements(container, "TEXTAREA")[0]!;
    await act(async () => propsOf(input).onChange({ target: { value: "My request" } }));
    await act(async () => {
      propsOf(input).onKeyDown(enterEvent());
      await flushMicrotasks();
    });
    expect(renderedText(container)).toContain("Prompt is too long");
    expect(elements(container, "BUTTON").some((node) => renderedText(node) === "重新发送")).toBe(
      false,
    );
    await act(async () => propsOf(input).onChange({ target: { value: "New context" } }));
    const restore = elements(container, "BUTTON").find(
      (node) => renderedText(node) === "恢复到输入框",
    )!;
    await act(async () => propsOf(restore).onClick());
    expect(propsOf(input).value).toBe("New context\n\nMy request");
  });

  test("retains dropped files and referenced send intents across settings remounts", async () => {
    const originalDispatch = api.dispatch;
    let fail = true;
    api.dispatch = async (command) => {
      if (command.type !== "chat") return originalDispatch(command);
      sent.push(command);
      return fail
        ? { ok: false, code: "worker-error", message: "Connection lost" }
        : {
            ok: true,
            type: "chat",
            petSessionId: "pet-input-test",
            result: { reason: "completed" },
          };
    };
    await mount("host");
    const input = elements(container, "TEXTAREA")[0]!;
    await act(async () => {
      propsOf(input).onChange({ target: { value: "Read the attached spec" } });
      latest.dispatch({
        type: "add-chat-reference",
        reference: {
          source: "claude",
          sessionId: "during-retry",
          title: "Original referenced work",
        },
      });
    });
    const section = elements(container, "SECTION").find(
      (node) => node.getAttribute("data-pet-manager-chat") === "true",
    )!;
    await act(async () =>
      propsOf(section).onDrop({
        preventDefault() {},
        dataTransfer: { getData: () => "/tmp/spec.pdf", files: [] },
      }),
    );
    await mount("host");
    expect(renderedText(container)).toContain("spec.pdf");
    expect(renderedText(container)).toContain("Original referenced work");
    const remountedInput = elements(container, "TEXTAREA")[0]!;
    expect(propsOf(remountedInput).value).toBe("Read the attached spec");
    await act(async () => {
      propsOf(remountedInput).onKeyDown(enterEvent());
      await flushMicrotasks();
    });
    await mount("host");
    expect(renderedText(container)).toContain("Connection lost");
    fail = false;
    const retry = elements(container, "BUTTON").find((node) => renderedText(node) === "重新发送")!;
    await act(async () => {
      propsOf(retry).onClick();
      await flushMicrotasks();
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]!.recentSessions?.references).toEqual([
      { source: "claude", sessionId: "during-retry" },
    ]);
    expect(sent[1]).toEqual(sent[0]);
    expect(latest.chatPending.map((send) => send.clientMessageId)).toEqual([
      sent[0]!.clientMessageId,
    ]);
    expect(renderedText(container)).not.toContain("Connection lost");
  });

  test("keeps sends in flight across navigation and stops only the captured reply", async () => {
    const originalDispatch = api.dispatch;
    let resolveChat!: (result: any) => void;
    const stops: unknown[] = [];
    api.dispatch = async (command) => {
      if (command.type === "stop_chat") {
        stops.push(command);
        return { ok: true, type: "chat_stopped", stopped: true };
      }
      if (command.type !== "chat") return originalDispatch(command);
      sent.push(command);
      return new Promise((resolve) => {
        resolveChat = resolve;
      });
    };
    await mount("host");
    const input = elements(container, "TEXTAREA")[0]!;
    await act(async () => propsOf(input).onChange({ target: { value: "Do work" } }));
    await act(async () => {
      propsOf(input).onKeyDown(enterEvent());
      await flushMicrotasks();
    });
    await mount("host");
    expect(latest.chatBusy).toBe(true);
    const stop = elements(container, "BUTTON").find((node) => renderedText(node) === "停止回复")!;
    await act(async () => {
      propsOf(stop).onClick();
      await flushMicrotasks();
    });
    expect(stops).toEqual([{ type: "stop_chat", clientMessageId: sent[0]!.clientMessageId }]);
    expect(latest.chatBusy).toBe(false);
    await act(async () => {
      resolveChat({
        ok: true,
        type: "chat",
        petSessionId: "pet-input-test",
        result: { reason: "aborted_streaming" },
      });
      await flushMicrotasks();
    });
    expect(renderedText(container)).toContain("本轮回复已停止");
  });

  test("keeps live activity after an unknown send outcome and ignores unrelated terminals", async () => {
    let streamListener: ((envelope: any) => void) | undefined;
    (window.codeshell as any).onStreamEvent = (listener: typeof streamListener) => {
      streamListener = listener;
      return () => {
        streamListener = undefined;
      };
    };
    const originalDispatch = api.dispatch;
    let resolveSend!: (result: any) => void;
    api.dispatch = async (command) =>
      command.type === "chat"
        ? new Promise((resolve) => {
            resolveSend = resolve;
          })
        : originalDispatch(command);
    await mount("host");
    let sending!: Promise<void>;
    await act(async () => {
      sending = latest.submitChat({
        clientMessageId: "active-input",
        message: "work",
        draft: "work",
        paths: [],
      });
      await flushMicrotasks();
      streamListener?.({
        sessionId: "pet-input-test",
        event: {
          type: "session_started",
          sessionId: "pet-input-test",
          promptTokens: 0,
          runId: "active-run",
          clientMessageId: "active-input",
        },
      });
      streamListener?.({
        sessionId: "pet-input-test",
        event: {
          type: "stream_request_start",
          turnNumber: 1,
          runId: "active-run",
          clientMessageId: "active-input",
        },
      });
    });
    await act(async () => {
      resolveSend({ ok: false, code: "worker-error", message: "Response wait expired" });
      await sending;
    });
    expect(latest.chatBusy).toBe(true);
    await act(async () => {
      streamListener?.({
        sessionId: "pet-input-test",
        event: {
          type: "turn_complete",
          reason: "completed",
          runId: "old-run",
          clientMessageId: "old-input",
        },
      });
      streamListener?.({
        sessionId: "pet-input-test",
        event: { type: "error", error: "child failed", agentId: "child", runId: "child-run" },
      });
    });
    expect(latest.chatBusy).toBe(true);
    await act(async () =>
      streamListener?.({
        sessionId: "pet-input-test",
        event: {
          type: "turn_complete",
          reason: "completed",
          runId: "active-run",
          clientMessageId: "active-input",
        },
      }),
    );
    expect(latest.chatBusy).toBe(false);
  });

  test.each(["exited", "gave_up"] as const)(
    "clears a streamed reply after worker %s and recovers an incomplete retry",
    async (type) => {
      let streamListener: ((envelope: any) => void) | undefined;
      let lifecycleListener: ((event: any) => void) | undefined;
      Object.assign(window.codeshell, {
        onStreamEvent: (listener: typeof streamListener) => {
          streamListener = listener;
          return () => {
            streamListener = undefined;
          };
        },
        onAgentLifecycle: (listener: typeof lifecycleListener) => {
          lifecycleListener = listener;
          return () => {
            lifecycleListener = undefined;
          };
        },
      });
      const originalDispatch = api.dispatch;
      let resolveSend!: (result: any) => void;
      api.dispatch = async (command) => {
        if (command.type !== "chat") return originalDispatch(command);
        sent.push(command);
        if (sent.length === 1)
          return new Promise((resolve) => {
            resolveSend = resolve;
          });
        return {
          ok: true,
          type: "chat",
          petSessionId: "pet-input-test",
          result:
            sent.length === 2
              ? {
                  reason: "replay_incomplete",
                  text: "This input was already accepted, but no final result was saved.",
                }
              : { reason: "completed" },
        };
      };
      await mount("host");
      let sending!: Promise<void>;
      await act(async () => {
        sending = latest.submitChat({
          clientMessageId: "crashed-input",
          message: "work",
          draft: "work",
          paths: [],
        });
        await flushMicrotasks();
        streamListener?.({
          sessionId: "pet-input-test",
          event: {
            type: "session_started",
            sessionId: "pet-input-test",
            promptTokens: 0,
            runId: "crashed-run",
            clientMessageId: "crashed-input",
          },
        });
        streamListener?.({
          sessionId: "pet-input-test",
          event: {
            type: "stream_request_start",
            turnNumber: 1,
            runId: "crashed-run",
            clientMessageId: "crashed-input",
          },
        });
        streamListener?.({
          sessionId: "pet-input-test",
          event: {
            type: "text_delta",
            text: "partial reply",
            runId: "crashed-run",
            clientMessageId: "crashed-input",
          },
        });
      });
      expect(latest.chatBusy).toBe(true);
      await act(async () => {
        lifecycleListener?.({ type, code: 1 });
        resolveSend({
          ok: false,
          code: "worker-error",
          message: "the agent worker exited before responding",
        });
        await sending;
      });
      expect(latest.chatBusy).toBe(false);
      expect(latest.chatState.streamingAssistantId).toBeNull();
      expect(renderedText(container)).toContain("the agent worker exited before responding");
      expect(elements(container, "BUTTON").some((node) => renderedText(node) === "停止回复")).toBe(
        false,
      );
      const retry = elements(container, "BUTTON").find(
        (node) => renderedText(node) === "重新发送",
      )!;
      await act(async () => {
        propsOf(retry).onClick();
        await flushMicrotasks();
      });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);
      expect(latest.chatPending.map((send) => send.clientMessageId)).toEqual(["crashed-input"]);
      expect(renderedText(container)).toContain("no final result was saved");
      expect(elements(container, "BUTTON").some((node) => renderedText(node) === "重新发送")).toBe(
        false,
      );
      const restore = elements(container, "BUTTON").find(
        (node) => renderedText(node) === "恢复到输入框",
      )!;
      await act(async () => propsOf(restore).onClick());
      const restoredInput = elements(container, "TEXTAREA")[0]!;
      expect(propsOf(restoredInput).value).toBe("work");
      await act(async () => {
        propsOf(restoredInput).onKeyDown(enterEvent());
        await flushMicrotasks();
      });
      expect(sent).toHaveLength(3);
      expect(sent[2]?.clientMessageId).not.toBe(sent[0]?.clientMessageId);
      expect(sent[2]?.message).toBe(sent[0]?.message);
      expect(latest.chatBusy).toBe(false);
      await act(async () => root.unmount());
      expect(lifecycleListener).toBeUndefined();
    },
  );

  test("a crashed worker's late RPC failure cannot clear a replacement worker's reply", async () => {
    let streamListener: ((envelope: any) => void) | undefined;
    let lifecycleListener: ((event: any) => void) | undefined;
    Object.assign(window.codeshell, {
      onStreamEvent: (listener: typeof streamListener) => {
        streamListener = listener;
        return () => {
          streamListener = undefined;
        };
      },
      onAgentLifecycle: (listener: typeof lifecycleListener) => {
        lifecycleListener = listener;
        return () => {
          lifecycleListener = undefined;
        };
      },
    });
    const originalDispatch = api.dispatch;
    const replies = new Map<string, (result: any) => void>();
    api.dispatch = async (command) =>
      command.type !== "chat"
        ? originalDispatch(command)
        : new Promise((resolve) => {
            replies.set(command.clientMessageId!, resolve);
          });
    await mount("host");
    const start = (clientMessageId: string, previousRunId?: string) => {
      streamListener?.({
        sessionId: "pet-input-test",
        event: {
          type: "session_started",
          sessionId: "pet-input-test",
          promptTokens: 0,
          runId: clientMessageId,
          clientMessageId,
          previousRunId,
        },
      });
      streamListener?.({
        sessionId: "pet-input-test",
        event: {
          type: "stream_request_start",
          turnNumber: 1,
          runId: clientMessageId,
          clientMessageId,
        },
      });
    };
    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => {
      first = latest.submitChat({
        clientMessageId: "old",
        message: "old",
        draft: "old",
        paths: [],
      });
      await flushMicrotasks();
      start("old");
    });
    await act(async () => {
      lifecycleListener?.({ type: "exited", code: 1 });
    });
    await act(async () => {
      second = latest.submitChat({
        clientMessageId: "new",
        message: "new",
        draft: "new",
        paths: [],
      });
      await flushMicrotasks();
      start("new", "old");
      replies.get("old")!({
        ok: false,
        code: "worker-error",
        message: "the agent worker exited before responding",
      });
      await first;
    });
    expect(latest.chatBusy).toBe(true);
    expect(
      latest.chatPending.filter((send) => send.failure).map((send) => send.clientMessageId),
    ).toEqual(["old"]);
    await act(async () => {
      replies.get("new")!({ ok: true, type: "chat", result: { reason: "completed" } });
      await second;
    });
    expect(latest.chatBusy).toBe(false);
  });
});
