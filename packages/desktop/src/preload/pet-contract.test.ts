import { describe, expect, test } from "bun:test";
import { createPetApi, type PetProjectionEvent, type PetProjectionSnapshot } from "./pet-api";

describe("Pet preload contract", () => {
  test("gets a snapshot and gives every subscriber an isolated removable listener", async () => {
    const handlers = new Map<string, Set<(event: unknown, payload: unknown) => void>>();
    const invoked: Array<{ channel: string; payload: unknown }> = [];
    const snapshot: PetProjectionSnapshot = {
      version: 0,
      generation: 0,
      workerState: "reclaimed",
      sessions: [],
      pending: [],
      observedAt: 1,
    };
    const ipc = {
      sent: [] as Array<{ channel: string; payload: unknown }>,
      invoke: async (channel: string, payload?: unknown) => {
        invoked.push({ channel, payload });
        if (channel === "pet:get-snapshot") return snapshot;
        if (channel === "pet:chat-read")
          return { petSessionId: "pet-one", entries: [], hasMore: false };
        if (channel === "pet:chat-image") return null;
        if (channel === "pet:get-attention") return { surfaceablePendingCount: 2 };
        if (channel === "pet:set-active-session") return { ok: true };
        if (channel === "pet:attention-receipt") return { ok: true };
        if (channel === "pet:work-inbox-dismissed-get") {
          return { revision: 2, dismissedIds: ["completed:session-a"] };
        }
        if (channel === "pet:work-inbox-dismissed-update") {
          expect(payload).toEqual({ action: "add", ids: ["other:session-b"] });
          return {
            revision: 3,
            dismissedIds: ["completed:session-a", "other:session-b"],
          };
        }
        if (channel === "pet:long-tasks-get") {
          return { revision: 1, observedAt: 5, tasks: [] };
        }
        if (channel === "pet:long-task-control") {
          expect(payload).toEqual({ taskId: "pet-task-0123456789abcdef01234567", action: "pause" });
          return { ok: false, code: "not-found", message: "gone" };
        }
        if (channel === "pet:long-tasks-clear-terminal") {
          expect(payload).toBeUndefined();
          return { revision: 2, observedAt: 6, tasks: [] };
        }
        if (channel === "pet:long-task-clear") {
          expect(payload).toEqual({ taskId: "pet-task-0123456789abcdef01234567" });
          return { revision: 3, observedAt: 7, tasks: [] };
        }
        if (channel === "pet:session-archive") {
          expect(payload).toBe("session-one");
          return { ok: true };
        }
        if (channel === "pet:widget-visible-get") return false;
        if (channel === "pet:widget-visible") return { ok: true };
        if (channel === "pet:widget-surface") return { ok: true };
        if (channel === "pet:widget-expanded") return { ok: true };
        if (channel === "pet:widget-open-overview") return { ok: true };
        if (channel === "pet:dispatch") {
          expect(payload).toEqual({ type: "get_global_status" });
          return { ok: true, type: "global_status", petSessionId: "pet-one" };
        }
        expect(channel).toBe("pet:open-session");
        expect(payload).toEqual({ agentSessionId: "work-a", snapshotVersion: 1, generation: 0 });
        return { status: "not-found" };
      },
      send(channel: string, payload?: unknown) {
        this.sent.push({ channel, payload });
      },
      on: (channel: string, handler: (event: unknown, payload: unknown) => void) => {
        const channelHandlers = handlers.get(channel) ?? new Set();
        channelHandlers.add(handler);
        handlers.set(channel, channelHandlers);
      },
      removeListener: (channel: string, handler: (event: unknown, payload: unknown) => void) => {
        handlers.get(channel)?.delete(handler);
      },
    };
    const api = createPetApi(ipc);
    const first: PetProjectionEvent[] = [];
    const second: PetProjectionEvent[] = [];
    const chatMessages: string[] = [];
    const offFirst = api.onProjectionEvent((event) => first.push(event));
    api.onProjectionEvent((event) => second.push(event));
    const offChat = api.onChatEvent?.((event) => {
      if (event.kind !== "chat-lines") return;
      for (const line of event.lines) if (line.op === "add") chatMessages.push(line.entry.text);
    });
    const delta: PetProjectionEvent = {
      kind: "reset",
      version: 1,
      generation: 0,
      observedAt: 2,
    };

    for (const handler of handlers.get("pet:projection-event") ?? []) handler({}, delta);
    offFirst();
    for (const handler of handlers.get("pet:projection-event") ?? []) {
      handler({}, { ...delta, version: 2 });
    }
    for (const handler of handlers.get("pet:chat-event") ?? []) {
      handler(
        {},
        {
          kind: "chat-lines",
          petSessionId: "pet-one",
          lines: [
            {
              seq: 1,
              op: "add",
              entry: { id: "client-one", who: "you", kind: "text", text: "delegate this", at: 3 },
            },
          ],
        },
      );
    }
    offChat?.();

    expect(await api.getSnapshot()).toEqual(snapshot);
    expect(await api.readChat?.()).toEqual({
      petSessionId: "pet-one",
      entries: [],
      hasMore: false,
    });
    await api.readChat?.({ beforeSeq: 9 });
    expect(invoked.filter((call) => call.channel === "pet:chat-read")).toEqual([
      { channel: "pet:chat-read", payload: {} },
      { channel: "pet:chat-read", payload: { beforeSeq: 9 } },
    ]);
    await api.readChatImage?.({ seq: 9, path: "/w/shot.png" });
    expect(invoked.at(-1)).toEqual({
      channel: "pet:chat-image",
      payload: { seq: 9, path: "/w/shot.png" },
    });
    expect(
      await api.openSession({ agentSessionId: "work-a", snapshotVersion: 1, generation: 0 }),
    ).toEqual({ status: "not-found" });
    expect(await api.dispatch({ type: "get_global_status" })).toMatchObject({
      ok: true,
      petSessionId: "pet-one",
    });
    expect(first.map((event) => event.version)).toEqual([1]);
    expect(second.map((event) => event.version)).toEqual([1, 2]);
    expect(handlers.get("pet:projection-event")?.size).toBe(1);
    expect(chatMessages).toEqual(["delegate this"]);
    expect(handlers.get("pet:chat-event")?.size).toBe(0);
    expect(await api.getAttentionSnapshot()).toEqual({ surfaceablePendingCount: 2 });
    expect(await api.setActiveSession("work-a")).toEqual({ ok: true });
    expect(await api.markAttentionReceipt(["receipt"], "dismissed")).toEqual({ ok: true });
    expect(await api.getDismissedWorkItemIds()).toEqual({
      revision: 2,
      dismissedIds: ["completed:session-a"],
    });
    expect(
      await api.updateDismissedWorkItemIds({
        action: "add",
        ids: ["other:session-b"],
      }),
    ).toEqual({
      revision: 3,
      dismissedIds: ["completed:session-a", "other:session-b"],
    });
    const inboxSnapshots: number[] = [];
    const offInbox = api.onDismissedWorkItemIdsChanged((value) =>
      inboxSnapshots.push(value.revision),
    );
    for (const handler of handlers.get("pet:work-inbox-dismissed-changed") ?? []) {
      handler({}, { revision: 4, dismissedIds: [] });
    }
    offInbox();
    for (const handler of handlers.get("pet:work-inbox-dismissed-changed") ?? []) {
      handler({}, { revision: 5, dismissedIds: [] });
    }
    expect(inboxSnapshots).toEqual([4]);
    expect(await api.getLongTasks?.()).toEqual({ revision: 1, observedAt: 5, tasks: [] });
    expect(
      await api.controlLongTask?.({
        taskId: "pet-task-0123456789abcdef01234567",
        action: "pause",
      }),
    ).toEqual({ ok: false, code: "not-found", message: "gone" });
    expect(await api.clearTerminalLongTasks?.()).toEqual({
      revision: 2,
      observedAt: 6,
      tasks: [],
    });
    expect(await api.clearLongTask?.("pet-task-0123456789abcdef01234567")).toEqual({
      revision: 3,
      observedAt: 7,
      tasks: [],
    });
    const taskRevisions: number[] = [];
    const offTasks = api.onLongTasksChanged?.((value) => taskRevisions.push(value.revision));
    for (const handler of handlers.get("pet:long-tasks-changed") ?? []) {
      handler({}, { revision: 2, observedAt: 6, tasks: [] });
    }
    offTasks?.();
    expect(taskRevisions).toEqual([2]);
    expect(await api.archiveSession?.("session-one")).toEqual({ ok: true });
    expect(await api.getWidgetVisibility()).toBe(false);
    expect(await api.setWidgetVisible(true)).toEqual({ ok: true });
    expect(await api.setWidgetSurface("expanded")).toEqual({ ok: true });
    expect(await api.setWidgetExpanded(true)).toEqual({ ok: true });
    api.moveWidget({ x: 320, y: 180 });
    api.showWidgetContextMenu?.();
    expect(ipc.sent).toEqual([
      { channel: "pet:widget-move", payload: { x: 320, y: 180 } },
      { channel: "pet:widget-context-menu", payload: undefined },
    ]);
    expect(await api.openWidgetOverview()).toEqual({ ok: true });
    const externalTarget = {
      agentSessionId: "thread-1",
      snapshotVersion: 4,
      generation: 2,
      external: { cli: "codex" as const, cwd: "/tmp/project", sessionId: "thread-1" },
    };
    expect(await api.openWidgetOverview(externalTarget)).toEqual({ ok: true });
    expect(invoked).toContainEqual({
      channel: "pet:widget-open-overview",
      payload: externalTarget,
    });
    let overviewOpenCount = 0;
    const offOverview = api.onWidgetOpenOverview(() => {
      overviewOpenCount += 1;
    });
    for (const handler of handlers.get("pet:widget-open-overview") ?? []) handler({}, undefined);
    offOverview();
    for (const handler of handlers.get("pet:widget-open-overview") ?? []) handler({}, undefined);
    expect(overviewOpenCount).toBe(1);
    const prompts: unknown[] = [];
    const offPrompt = api.onWidgetOpenOverview((target) => prompts.push(target));
    for (const payload of [
      { prompt: "看看这个窗口" },
      { prompt: "  " },
      { prompt: "x".repeat(900) },
    ])
      for (const handler of handlers.get("pet:widget-open-overview") ?? []) handler({}, payload);
    offPrompt();
    expect(prompts).toEqual([{ prompt: "看看这个窗口" }, { prompt: "x".repeat(500) }]);
    const visibility: boolean[] = [];
    const offVisibility = api.onWidgetVisibilityChanged((visible) => visibility.push(visible));
    for (const handler of handlers.get("pet:widget-visibility-changed") ?? []) handler({}, false);
    offVisibility();
    expect(visibility).toEqual([false]);
  });

  test("Mimi presence goes through the single owner's channels and ignores malformed broadcasts", async () => {
    const invoked: Array<{ channel: string; payload: unknown }> = [];
    const handlers = new Map<string, Set<(event: unknown, payload: unknown) => void>>();
    const snapshot = {
      visible: true,
      mode: "moving" as const,
      size: 200,
      effectiveMode: "moving" as const,
      shown: "moving" as const,
      movingAvailable: true,
      previewing: false,
    };
    const api = createPetApi({
      invoke: async (channel, payload) => {
        invoked.push({ channel, payload });
        return snapshot;
      },
      send: () => {},
      on: (channel, listener) => {
        const set = handlers.get(channel) ?? new Set();
        set.add(listener);
        handlers.set(channel, set);
      },
      removeListener: (channel, listener) => handlers.get(channel)?.delete(listener),
    });
    expect(await api.getPresence?.()).toEqual(snapshot);
    expect(await api.setPresence?.({ mode: "docked" })).toEqual(snapshot);
    await api.previewPresence?.();
    await api.retryPresence?.();
    expect(invoked).toEqual([
      { channel: "mimi:presence-get", payload: undefined },
      { channel: "mimi:presence-set", payload: { mode: "docked" } },
      { channel: "mimi:presence-preview", payload: undefined },
      { channel: "mimi:presence-retry", payload: undefined },
    ]);
    const received: unknown[] = [];
    const off = api.onPresenceChanged?.((value) => received.push(value));
    for (const handler of handlers.get("mimi:presence-changed") ?? []) {
      handler({}, snapshot);
      handler({}, { visible: "yes" });
      handler({}, null);
    }
    off?.();
    for (const handler of handlers.get("mimi:presence-changed") ?? []) handler({}, snapshot);
    expect(received).toEqual([snapshot]);
  });

  test("bubble mouse reports use their own IPC channel", () => {
    const sent: unknown[] = [];
    const api = createPetApi({
      invoke: async () => undefined,
      send: (channel, payload) => sent.push({ channel, payload }),
      on: () => {},
      removeListener: () => {},
    });
    api.reportBubbleInteractive?.(true);
    api.reportBubbleInteractive?.(false);
    expect(sent).toEqual([
      { channel: "pet:bubble-interactive", payload: true },
      { channel: "pet:bubble-interactive", payload: false },
    ]);
  });

  test("bubble open requests keep send only with a prompt and drop malformed ones", () => {
    const handlers = new Map<string, Set<(event: unknown, payload: unknown) => void>>();
    const api = createPetApi({
      invoke: async () => undefined,
      send: () => {},
      on: (channel, listener) => {
        const set = handlers.get(channel) ?? new Set();
        set.add(listener);
        handlers.set(channel, set);
      },
      removeListener: (channel, listener) => handlers.get(channel)?.delete(listener),
    });
    const received: unknown[] = [];
    api.onBubbleOpen?.((request) => received.push(request));
    for (const handler of handlers.get("pet:bubble-open") ?? []) {
      handler({}, { panel: "chat", prompt: "看看这个窗口", send: true });
      handler({}, { panel: "chat", prompt: "草稿", send: "yes" });
      handler({}, { panel: "chat", send: true });
      handler({}, { panel: "elsewhere", prompt: "x", send: true });
    }
    expect(received).toEqual([
      { panel: "chat", prompt: "看看这个窗口", send: true },
      { panel: "chat", prompt: "草稿" },
      { panel: "chat" },
    ]);
  });
});
