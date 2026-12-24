import { describe, expect, test } from "bun:test";
import type {
  PetApi,
  PetLongTaskSnapshot,
  PetProjectionEvent,
  PetProjectionSnapshot,
} from "../../preload/types";
import type { PetChatEvent, PetDispatchCommand, PetDispatchResult } from "../../preload/pet-api";
import {
  mimiChatRows,
  type MimiChatAddedEntry,
  type MimiChatEntry,
  type MimiChatLine,
  type MimiChatPage,
} from "@cjhyy/code-shell-pet/browser";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { selectMimiChatRows } from "./mimiChatView";
import { PetStateProvider, usePetState } from "./PetStateProvider";

function snapshot(version = 0): PetProjectionSnapshot {
  return {
    version,
    generation: 0,
    workerState: "reclaimed",
    sessions: [],
    pending: [],
    observedAt: version + 1,
  };
}

describe("PetStateProvider", () => {
  test("hydrates durable long tasks, applies revisions, and exposes controls", async () => {
    ensureMiniDom();
    let taskListener: ((snapshot: PetLongTaskSnapshot) => void) | undefined;
    const task = {
      schemaVersion: 1 as const,
      id: "pet-task-0123456789abcdef01234567",
      originClientMessageId: "message-1",
      objective: "Finish the migration",
      workspacePath: "/work/app",
      sessionId: "session-1",
      status: "running" as const,
      phase: "executing" as const,
      attempt: 1,
      revision: 2,
      createdAt: 10,
      updatedAt: 20,
      artifacts: [],
      events: [],
    };
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      dispatch: async () => ({ ok: false, code: "invalid-command" }),
      getAttentionSnapshot: async () => ({ surfaceablePendingCount: 0 }),
      onAttentionEvent: () => () => {},
      setActiveSession: async () => ({ ok: true }),
      markAttentionReceipt: async () => ({ ok: true }),
      getLongTasks: async () => ({ revision: 1, observedAt: 20, tasks: [task] }),
      onLongTasksChanged: (listener) => {
        taskListener = listener;
        return () => {
          if (taskListener === listener) taskListener = undefined;
        };
      },
      controlLongTask: async ({ action }) => ({
        ok: true,
        task: { ...task, status: action === "pause" ? "paused" : task.status },
      }),
      clearTerminalLongTasks: async () => ({ revision: 3, observedAt: 40, tasks: [] }),
      clearLongTask: async () => ({ revision: 4, observedAt: 50, tasks: [] }),
    };
    let latest: ReturnType<typeof usePetState> | undefined;
    function Consumer() {
      latest = usePetState();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(
        <PetStateProvider api={api}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
    });
    expect(latest?.longTasks.tasks[0]?.status).toBe("running");
    await act(async () => {
      taskListener?.({
        revision: 2,
        observedAt: 30,
        tasks: [{ ...task, status: "waiting", waitingFor: "Approve Bash" }],
      });
    });
    expect(latest?.longTasks.tasks[0]).toMatchObject({
      status: "waiting",
      waitingFor: "Approve Bash",
    });
    let controlResult:
      | Awaited<ReturnType<NonNullable<typeof latest>["controlLongTask"]>>
      | undefined;
    await act(async () => {
      controlResult = await latest?.controlLongTask(task.id, "pause");
      await flushMicrotasks();
    });
    expect(controlResult).toMatchObject({ ok: true });
    await act(async () => {
      expect(await latest?.clearTerminalLongTasks()).toBe(true);
      await flushMicrotasks();
    });
    expect(latest?.longTasks.tasks).toEqual([]);
    expect(latest?.longTaskCleanupBusy).toBe(false);
    await act(async () => {
      expect(await latest?.clearLongTask(task.id)).toBe(true);
      await flushMicrotasks();
    });
    expect(latest?.longTaskBusyIds.has(task.id)).toBe(false);
    await act(async () => root.unmount());
    expect(taskListener).toBeUndefined();
  });

  test("does not let a stale attention snapshot overwrite the live PendingDecisionIndex count", async () => {
    ensureMiniDom();
    let resolveAttentionSnapshot:
      | ((snapshot: { surfaceablePendingCount: number }) => void)
      | undefined;
    let attentionListener: Parameters<PetApi["onAttentionEvent"]>[0] | undefined;
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      dispatch: async () => ({ ok: false, code: "invalid-command" }),
      getAttentionSnapshot: () =>
        new Promise((resolve) => {
          resolveAttentionSnapshot = resolve;
        }),
      onAttentionEvent: (listener) => {
        attentionListener = listener;
        return () => {
          if (attentionListener === listener) attentionListener = undefined;
        };
      },
      setActiveSession: async () => ({ ok: true }),
      markAttentionReceipt: async () => ({ ok: true }),
    };
    let latest: ReturnType<typeof usePetState> | undefined;
    function Consumer() {
      latest = usePetState();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(
        <PetStateProvider api={api}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
    });

    await act(async () => {
      attentionListener?.({ kind: "count", surfaceablePendingCount: 3 });
      resolveAttentionSnapshot?.({ surfaceablePendingCount: 1 });
      await flushMicrotasks();
    });

    expect(latest?.surfaceablePendingCount).toBe(3);
    await act(async () => root.unmount());
  });

  test("removes ended approval prompts and retains the live requests in a group", async () => {
    ensureMiniDom();
    let listener: Parameters<PetApi["onAttentionEvent"]>[0] | undefined;
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      dispatch: async () => ({ ok: false, code: "invalid-command" }),
      getAttentionSnapshot: async () => ({ surfaceablePendingCount: 3 }),
      onAttentionEvent: (next) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
      setActiveSession: async () => ({ ok: true }),
      markAttentionReceipt: async () => ({ ok: true }),
    };
    let latest: ReturnType<typeof usePetState> | undefined;
    function Consumer() {
      latest = usePetState();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(
        <PetStateProvider api={api}>
          <Consumer />
        </PetStateProvider>,
      );
    });
    await act(async () => {
      listener?.({
        kind: "peek",
        peek: {
          id: "bash",
          title: "等待批准 Bash",
          detail: "等待工具审批",
          receiptKeys: ["bash-receipt"],
          action: {
            type: "open_session",
            target: {
              agentSessionId: "work",
              requestId: "bash",
              snapshotVersion: 4,
              generation: 2,
            },
          },
        },
      });
      listener?.({
        kind: "peek",
        peek: {
          id: "group",
          title: "Pending",
          detail: "Needs attention",
          receiptKeys: ["group-a", "group-b"],
          action: { type: "open_pet_pending", count: 2 },
        },
      });
    });
    expect(latest?.peeks.map((peek) => peek.id)).toEqual(["bash", "group"]);

    await act(async () => {
      listener?.({ kind: "retire", receiptKeys: ["bash-receipt", "group-a"] });
    });
    expect(latest?.peeks).toMatchObject([
      { id: "group", receiptKeys: ["group-b"], action: { count: 1 } },
    ]);

    await act(async () => {
      listener?.({ kind: "retire", receiptKeys: ["group-b"] });
    });
    expect(latest?.peeks).toEqual([]);
    await act(async () => root.unmount());
  });

  test("keeps one effective listener in StrictMode and cleans it up", async () => {
    ensureMiniDom();
    const listeners = new Set<(event: PetProjectionEvent) => void>();
    let maximumListeners = 0;
    let snapshotCalls = 0;
    const api: PetApi = {
      getSnapshot: async () => {
        snapshotCalls += 1;
        return snapshot();
      },
      onProjectionEvent: (listener) => {
        listeners.add(listener);
        maximumListeners = Math.max(maximumListeners, listeners.size);
        return () => listeners.delete(listener);
      },
      openSession: async () => ({ status: "not-found" }),
      dispatch: async () => ({ ok: false, code: "invalid-command" }),
      getAttentionSnapshot: async () => ({ surfaceablePendingCount: 0 }),
      onAttentionEvent: () => () => {},
      setActiveSession: async () => ({ ok: true }),
      markAttentionReceipt: async () => ({ ok: true }),
    };
    const container = document.createElement("div");
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <React.StrictMode>
          <PetStateProvider api={api}>
            <span>shell</span>
          </PetStateProvider>
        </React.StrictMode>,
      );
      await flushMicrotasks();
    });

    expect(maximumListeners).toBe(1);
    expect(listeners.size).toBe(1);
    expect(snapshotCalls).toBeGreaterThanOrEqual(1);
    await act(async () => root.unmount());
    expect(listeners.size).toBe(0);
  });

  test("keeps retrying an early IPC startup race until the durable snapshot arrives", async () => {
    ensureMiniDom();
    let snapshotCalls = 0;
    const api: PetApi = {
      getSnapshot: async () => {
        snapshotCalls += 1;
        if (snapshotCalls < 3) throw new Error("handler not ready");
        return snapshot(7);
      },
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      dispatch: async () => ({ ok: false, code: "invalid-command" }),
      getAttentionSnapshot: async () => ({ surfaceablePendingCount: 0 }),
      onAttentionEvent: () => () => {},
      setActiveSession: async () => ({ ok: true }),
      markAttentionReceipt: async () => ({ ok: true }),
    };
    let latest: ReturnType<typeof usePetState> | undefined;
    function Consumer() {
      latest = usePetState();
      return null;
    }
    const root = createRoot(document.createElement("div"));

    await act(async () => {
      root.render(
        <PetStateProvider api={api} snapshotRetryDelay={() => 0}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flushMicrotasks();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flushMicrotasks();
    });

    expect(snapshotCalls).toBe(3);
    expect(latest?.state).toMatchObject({ status: "ready", needsSnapshot: false });
    expect(latest?.state.projection?.version).toBe(7);
    await act(async () => root.unmount());
  });

  test("recovers Pet chat identity and attention state from the same IPC startup race", async () => {
    ensureMiniDom();
    let dispatchCalls = 0;
    let attentionCalls = 0;
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      dispatch: async () => {
        dispatchCalls += 1;
        if (dispatchCalls === 1) throw new Error("handler not ready");
        return {
          ok: true,
          type: "global_status",
          version: 0,
          generation: 0,
          observedAt: 1,
          workerState: "reclaimed",
          petSessionId: "pet-recovered",
          runningCount: 0,
          queuedCount: 0,
          pendingCount: 4,
          sessions: [],
        };
      },
      getAttentionSnapshot: async () => {
        attentionCalls += 1;
        if (attentionCalls === 1) throw new Error("handler not ready");
        return { surfaceablePendingCount: 4 };
      },
      onAttentionEvent: () => () => {},
      setActiveSession: async () => ({ ok: true }),
      markAttentionReceipt: async () => ({ ok: true }),
    };
    let latest: ReturnType<typeof usePetState> | undefined;
    function Consumer() {
      latest = usePetState();
      return null;
    }
    const root = createRoot(document.createElement("div"));

    await act(async () => {
      root.render(
        <PetStateProvider api={api} snapshotRetryDelay={() => 0}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flushMicrotasks();
    });

    expect(dispatchCalls).toBe(2);
    expect(attentionCalls).toBe(2);
    expect(latest?.petSessionId).toBe("pet-recovered");
    expect(latest?.surfaceablePendingCount).toBe(4);
    await act(async () => root.unmount());
  });

  test("stays mounted across Settings content and keeps draft while receiving projection updates", async () => {
    ensureMiniDom();
    const listeners = new Set<(event: PetProjectionEvent) => void>();
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      openSession: async () => ({ status: "not-found" }),
      dispatch: async () => ({ ok: false, code: "invalid-command" }),
      getAttentionSnapshot: async () => ({ surfaceablePendingCount: 0 }),
      onAttentionEvent: () => () => {},
      setActiveSession: async () => ({ ok: true }),
      markAttentionReceipt: async () => ({ ok: true }),
    };
    let latest: ReturnType<typeof usePetState> | undefined;
    function Consumer({ page }: { page: "chat" | "settings_page" }) {
      latest = usePetState();
      return <span>{page}</span>;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = async (page: "chat" | "settings_page") => {
      await act(async () => {
        root.render(
          <PetStateProvider api={api}>
            <Consumer page={page} />
          </PetStateProvider>,
        );
        await flushMicrotasks();
      });
    };
    await render("chat");
    await act(async () => latest?.dispatch({ type: "set-chat-draft", draft: "kept" }));
    await render("settings_page");
    await act(async () => {
      for (const listener of listeners) {
        listener({
          kind: "worker-state",
          generation: 0,
          version: 1,
          observedAt: 2,
          state: "active",
        });
      }
      await flushMicrotasks();
    });

    expect(listeners.size).toBe(1);
    expect(latest?.state.chatDraft).toBe("kept");
    expect(latest?.state.projection?.workerState).toBe("active");
    await act(async () => root.unmount());
  });

  test("reads Mimi's chat and applies each write pushed after it, even during the read", async () => {
    const chat = await mountChat();
    try {
      expect(chat.reads).toEqual([{}]);
      await act(async () => {
        // Pushed while the read is in flight: the read may or may not hold it.
        chat.push(PET, [add(2, { id: "a", who: "you", text: "在吗", from: "desktop" })]);
        chat.answer({
          petSessionId: PET,
          entries: [entry(1, { id: "m1", text: "早" })],
          hasMore: false,
        });
        await flushMicrotasks();
      });
      expect(ids(chat.state)).toEqual(["m1", "a"]);
      await act(async () => {
        chat.push(PET, [
          add(3, { id: "reply:a", text: "在", answers: "a" }),
          { seq: 4, op: "set", id: "a", at: 4, patch: { input: "merged" } },
        ]);
        await flushMicrotasks();
      });
      expect(ids(chat.state)).toEqual(["m1", "a", "reply:a"]);
      expect(chat.state.chatView.entries.get("a")?.input).toBe("merged");
    } finally {
      await chat.close();
    }
  });

  test("a send shows at once, keeps its error when it fails, and goes once her chat shows it", async () => {
    const chat = await mountChat({
      chat: async () => ({ ok: false, code: "offline", message: "断网了" }),
    });
    try {
      await act(async () => {
        chat.answer({ petSessionId: PET, entries: [], hasMore: false });
        await flushMicrotasks();
      });
      let sent: Promise<void> | undefined;
      await act(async () => {
        sent = chat.state.submitChat({
          clientMessageId: "pet-1",
          message: "你好",
          draft: "你好",
          paths: [],
        });
      });
      await act(async () => {
        await sent;
        await flushMicrotasks();
      });
      expect(chat.state.chatPending).toEqual([
        {
          clientMessageId: "pet-1",
          message: "你好",
          draft: "你好",
          paths: [],
          failure: { error: "断网了", retryable: true },
        },
      ]);
      expect(chat.commands).toContainEqual({
        type: "chat",
        message: "你好",
        clientMessageId: "pet-1",
      });
      // A retry that reached her chat: the row tells the rest.
      await act(async () => {
        chat.push(PET, [add(1, { id: "pet-1", who: "you", text: "你好", from: "desktop" })]);
        await flushMicrotasks();
      });
      expect(chat.state.chatPending).toEqual([]);
      expect(ids(chat.state)).toEqual(["pet-1"]);

      await act(async () => {
        sent = chat.state.submitChat({
          clientMessageId: "pet-2",
          message: "算了",
          draft: "算了",
          paths: [],
        });
        await sent;
        await flushMicrotasks();
      });
      expect(chat.state.chatPending.map((send) => send.clientMessageId)).toEqual(["pet-2"]);
      await act(async () => chat.state.dismissChatSend("pet-2"));
      expect(chat.state.chatPending).toEqual([]);
    } finally {
      await chat.close();
    }
  });

  test("a settled failure is never offered with its old id, whatever her chat wrote", async () => {
    const chat = await mountChat({
      chat: async () => ({ ok: false, code: "worker-error", message: "额度不足", settled: true }),
    });
    const failed = () =>
      selectMimiChatRows({ view: chat.state.chatView, pending: chat.state.chatPending }).map(
        ({ id, failure }) => [id, failure && [failure.error, failure.retryable]],
      );
    try {
      await act(async () => {
        chat.answer({ petSessionId: PET, entries: [], hasMore: false });
        await flushMicrotasks();
      });
      await act(async () => {
        await chat.state.submitChat({
          clientMessageId: "pet-1",
          message: "你好",
          draft: "你好",
          paths: [],
        });
        await flushMicrotasks();
      });
      // Neither row arrived (or neither could be written).
      expect(failed()).toEqual([["pet-1", ["额度不足", false]]]);
      // Only the owner's message was written: the failure must not vanish.
      await act(async () => {
        chat.push(PET, [add(1, { id: "pet-1", who: "you", text: "你好", from: "desktop" })]);
        await flushMicrotasks();
      });
      expect(failed()).toEqual([["pet-1", ["额度不足", false]]]);
      // Her chat tells the failure itself.
      await act(async () => {
        chat.push(PET, [
          add(2, {
            id: "end:pet-1",
            who: "system",
            text: "额度不足",
            answers: "pet-1",
            error: "x",
          }),
        ]);
        await flushMicrotasks();
      });
      expect(failed()).toEqual([
        ["pet-1", undefined],
        ["end:pet-1", undefined],
      ]);
      expect(chat.state.chatPending).toEqual([]);
    } finally {
      await chat.close();
    }
  });

  test("a settled failure shows even though her chat already had the message", async () => {
    let settle!: (result: unknown) => void;
    const chat = await mountChat({
      chat: () => new Promise((resolve) => (settle = resolve)) as never,
    });
    const failed = () =>
      selectMimiChatRows({ view: chat.state.chatView, pending: chat.state.chatPending }).map(
        ({ id, failure }) => [id, failure?.error, failure?.retryable],
      );
    try {
      let sent!: Promise<unknown>;
      await act(async () => {
        chat.answer({ petSessionId: PET, entries: [], hasMore: false });
        await flushMicrotasks();
        sent = Promise.resolve(
          chat.state.submitChat({
            clientMessageId: "pet-1",
            message: "你好",
            draft: "",
            paths: [],
          }),
        );
        await flushMicrotasks();
      });
      await act(async () => {
        chat.push(PET, [add(1, { id: "pet-1", who: "you", text: "你好", from: "desktop" })]);
        await flushMicrotasks();
      });
      expect(failed()).toEqual([["pet-1", undefined, undefined]]);
      // The turn fails and its closing row could not be written.
      await act(async () => {
        settle({ ok: false, code: "worker-error", message: "额度不足", settled: true });
        await sent;
      });
      expect(failed()).toEqual([["pet-1", "额度不足", false]]);
      await act(async () => {
        chat.push(PET, [
          add(2, { id: "error:pet-1", who: "system", text: "额度不足", answers: "pet-1" }),
        ]);
        await flushMicrotasks();
      });
      expect(failed().map(([, error]) => error)).toEqual([undefined, undefined]);
      expect(chat.state.chatPending).toEqual([]);
    } finally {
      await chat.close();
    }
  });

  test("Mimi starting over in a new Session shows her new chat", async () => {
    const chat = await mountChat();
    try {
      await act(async () => {
        chat.answer({
          petSessionId: PET,
          entries: [entry(1, { id: "old", text: "旧" })],
          hasMore: false,
        });
        await flushMicrotasks();
      });
      await act(async () => {
        chat.push("pet-new", [add(1, { id: "new", text: "新" })]);
        await flushMicrotasks();
      });
      expect(chat.reads).toHaveLength(2);
      await act(async () => {
        chat.answer({
          petSessionId: "pet-new",
          entries: [entry(1, { id: "new", text: "新" })],
          hasMore: false,
        });
        await flushMicrotasks();
      });
      expect(ids(chat.state)).toEqual(["new"]);
    } finally {
      await chat.close();
    }
  });

  test("loads older rows by seq and settles when none are left", async () => {
    const chat = await mountChat();
    try {
      await act(async () => {
        chat.answer({
          petSessionId: PET,
          entries: [entry(5, { id: "e5" }), entry(6, { id: "e6" })],
          hasMore: true,
        });
        await flushMicrotasks();
      });
      let loaded: Promise<boolean> | undefined;
      await act(async () => {
        loaded = chat.state.loadOlderChat();
        await flushMicrotasks();
      });
      expect(chat.state.chatLoadingOlder).toBe(true);
      expect(chat.reads.at(-1)).toEqual({ beforeSeq: 5 });
      await act(async () => {
        chat.answer({
          petSessionId: PET,
          entries: [entry(3, { id: "e3" }), entry(4, { id: "e4" })],
          hasMore: false,
        });
        expect(await loaded).toBe(true);
        await flushMicrotasks();
      });
      expect(ids(chat.state)).toEqual(["e3", "e4", "e5", "e6"]);
      expect(chat.state.chatView.hasMore).toBe(false);
      expect(chat.state.chatLoadingOlder).toBe(false);
      let again = true;
      await act(async () => {
        again = await chat.state.loadOlderChat();
      });
      expect(again).toBe(false);
      expect(chat.reads).toHaveLength(2);
    } finally {
      await chat.close();
    }
  });

  test("the work Mimi started comes from her chat", async () => {
    const chat = await mountChat();
    try {
      await act(async () => {
        chat.answer({
          petSessionId: PET,
          entries: [
            entry(1, { id: "a", who: "you", text: "去修", from: "desktop" }),
            entry(2, {
              id: "work:d1",
              kind: "work",
              text: "修登录",
              answers: "a",
              work: { sessionId: "s-1", title: "修登录", taskId: "t1" },
            }),
          ],
          hasMore: false,
        });
        await flushMicrotasks();
      });
      expect(chat.state.delegationReceipts).toMatchObject([
        {
          originClientMessageId: "a",
          delegations: [{ clientMessageId: "work:d1", sessionId: "s-1", taskId: "t1" }],
        },
      ]);
    } finally {
      await chat.close();
    }
  });
});

const PET = "pet-chat";

function entry(
  seq: number,
  fields: Partial<MimiChatEntry> & Pick<MimiChatEntry, "id">,
): MimiChatEntry {
  return { who: "mimi", kind: "text", text: "", at: seq, seq, rev: seq, ...fields };
}

function add(
  seq: number,
  fields: Partial<MimiChatAddedEntry> & Pick<MimiChatAddedEntry, "id">,
): MimiChatLine {
  return { seq, op: "add", entry: { who: "mimi", kind: "text", text: "", at: seq, ...fields } };
}

function ids(state: ReturnType<typeof usePetState>): string[] {
  return mimiChatRows(state.chatView).map((row) => row.id);
}

/** A provider whose chat reads wait for the test to answer them. */
async function mountChat(
  options: { chat?: (command: PetDispatchCommand) => Promise<PetDispatchResult> } = {},
) {
  ensureMiniDom();
  let chatListener: ((event: PetChatEvent) => void) | undefined;
  const reads: unknown[] = [];
  const answers: Array<(page: MimiChatPage) => void> = [];
  const commands: PetDispatchCommand[] = [];
  const api: PetApi = {
    getSnapshot: async () => snapshot(),
    onProjectionEvent: () => () => {},
    openSession: async () => ({ status: "not-found" }),
    dispatch: async (command) => {
      commands.push(command);
      if (command.type === "chat" && options.chat) return options.chat(command);
      if (command.type !== "get_global_status") return { ok: false, code: "invalid-command" };
      return {
        ok: true,
        type: "global_status",
        version: 0,
        generation: 0,
        observedAt: 1,
        workerState: "active",
        petSessionId: PET,
        runningCount: 0,
        queuedCount: 0,
        pendingCount: 0,
        sessions: [],
      };
    },
    onChatEvent: (listener) => {
      chatListener = listener;
      return () => (chatListener = undefined);
    },
    readChat: (input) => {
      reads.push(input);
      return new Promise<MimiChatPage>((resolve) => answers.push(resolve));
    },
    getAttentionSnapshot: async () => ({ surfaceablePendingCount: 0 }),
    onAttentionEvent: () => () => {},
    setActiveSession: async () => ({ ok: true }),
    markAttentionReceipt: async () => ({ ok: true }),
  };
  let latest: ReturnType<typeof usePetState> | undefined;
  function Consumer() {
    latest = usePetState();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <PetStateProvider api={api} snapshotRetryDelay={() => 0}>
        <Consumer />
      </PetStateProvider>,
    );
    await flushMicrotasks();
  });
  return {
    get state() {
      return latest!;
    },
    reads,
    commands,
    answer: (page: MimiChatPage) => answers.shift()!(page),
    push: (petSessionId: string, lines: MimiChatLine[]) =>
      chatListener?.({ kind: "chat-lines", petSessionId, lines }),
    close: () => act(async () => root.unmount()),
  };
}
