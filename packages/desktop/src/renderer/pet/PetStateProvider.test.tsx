import { describe, expect, test } from "bun:test";
import type {
  PetApi,
  PetLongTaskSnapshot,
  PetProjectionEvent,
  PetProjectionSnapshot,
} from "../../preload/types";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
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

  test.each([false, true])(
    "merges buffered Pet replies once when initial history overlaps: %s",
    async (historyOverlaps) => {
      ensureMiniDom();
      let streamListener: ((envelope: any) => void) | undefined;
      let resolveTranscript: ((items: any[]) => void) | undefined;
      const testWindow = window as unknown as Record<string, unknown>;
      const originalCodeshell = testWindow.codeshell;
      testWindow.codeshell = {
        getSessionTranscript: () =>
          new Promise<any[]>((resolve) => {
            resolveTranscript = resolve;
          }),
        onStreamEvent: (listener: (envelope: any) => void) => {
          streamListener = listener;
          return () => {
            streamListener = undefined;
          };
        },
      };
      const api: PetApi = {
        getSnapshot: async () => snapshot(),
        onProjectionEvent: () => () => {},
        openSession: async () => ({ status: "not-found" }),
        dispatch: async (command) =>
          command.type === "get_global_status"
            ? {
                ok: true,
                type: "global_status",
                version: 0,
                generation: 0,
                observedAt: 1,
                workerState: "active",
                petSessionId: "pet-buffered",
                runningCount: 0,
                queuedCount: 0,
                pendingCount: 0,
                sessions: [],
              }
            : { ok: false, code: "invalid-command" },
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
          <PetStateProvider api={api}>
            <Consumer />
          </PetStateProvider>,
        );
        await flushMicrotasks();
      });

      await act(async () => {
        streamListener?.({
          sessionId: "pet-buffered",
          event: { type: "stream_request_start", messageId: "assistant-live" },
        });
        streamListener?.({
          sessionId: "pet-buffered",
          event: { type: "text_delta", text: "无需刷新" },
        });
        if (historyOverlaps) {
          streamListener?.({
            sessionId: "pet-buffered",
            event: {
              type: "assistant_message",
              messageId: "assistant-live",
              message: { role: "assistant", content: "无需刷新" },
            },
          });
          streamListener?.({
            sessionId: "pet-buffered",
            event: { type: "turn_complete", reason: "completed" },
          });
        }
        resolveTranscript?.(
          historyOverlaps
            ? [
                { kind: "user", text: "我的请求" },
                { kind: "stream", event: { type: "stream_request_start", turnNumber: 1 } },
                { kind: "stream", event: { type: "text_delta", text: "无需刷新" } },
                {
                  kind: "stream",
                  event: {
                    type: "assistant_message",
                    message: { role: "assistant", content: "无需刷新" },
                  },
                },
                { kind: "stream", event: { type: "turn_complete", reason: "completed" } },
              ]
            : [],
        );
        await flushMicrotasks();
      });

      expect(latest?.chatState.messages).toContainEqual(
        expect.objectContaining({ kind: "assistant", text: "无需刷新" }),
      );
      expect(
        latest?.chatState.messages.filter(
          (message) => message.kind === "assistant" && message.text === "无需刷新",
        ),
      ).toHaveLength(1);
      expect(latest?.chatBusy).toBe(!historyOverlaps);
      await act(async () => {
        streamListener?.({ sessionId: "pet-buffered", event: { type: "turn_complete" } });
      });
      expect(latest?.chatBusy).toBe(false);

      await act(async () => root.unmount());
      if (originalCodeshell === undefined) delete testWindow.codeshell;
      else testWindow.codeshell = originalCodeshell;
    },
  );

  test("hydrates the durable pet transcript and routes only its main stream bucket", async () => {
    ensureMiniDom();
    let streamListener: ((envelope: any) => void) | undefined;
    let chatListener: Parameters<NonNullable<PetApi["onChatEvent"]>>[0] | undefined;
    const testWindow = window as unknown as Record<string, unknown>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      getSessionTranscript: async () => [{ kind: "user", text: "durable history" }],
      onStreamEvent: (listener: (envelope: any) => void) => {
        streamListener = listener;
        return () => {
          streamListener = undefined;
        };
      },
    };
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      onChatEvent: (listener) => {
        chatListener = listener;
        return () => {
          if (chatListener === listener) chatListener = undefined;
        };
      },
      dispatch: async (command) =>
        command.type === "get_global_status"
          ? {
              ok: true,
              type: "global_status",
              version: 0,
              generation: 0,
              observedAt: 1,
              workerState: "reclaimed",
              petSessionId: "pet-one",
              runningCount: 0,
              queuedCount: 0,
              pendingCount: 0,
              sessions: [],
            }
          : { ok: false, code: "invalid-command" },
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
        <PetStateProvider api={api}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(latest?.petSessionId).toBe("pet-one");
    expect(latest?.chatState.messages[0]).toMatchObject({
      kind: "user",
      text: "durable history",
    });
    await act(async () => {
      const event = {
        kind: "user-submitted" as const,
        clientMessageId: "shared-submit",
        message: "visible in every Pet window",
        attachments: [
          {
            kind: "image" as const,
            path: ".code-shell/attachments/pet-one/photo.jpg",
            absPath: "/work/.code-shell/attachments/pet-one/photo.jpg",
            sessionId: "pet-one",
            mime: "image/jpeg",
          },
        ],
        createdAt: 3,
      };
      chatListener?.(event);
      chatListener?.(event);
    });
    expect(
      latest?.chatState.messages.filter(
        (message) => message.kind === "user" && message.clientMessageId === "shared-submit",
      ),
    ).toHaveLength(1);
    expect(
      latest?.chatState.messages.find(
        (message) => message.kind === "user" && message.clientMessageId === "shared-submit",
      ),
    ).toMatchObject({
      attachments: [{ kind: "image", absPath: "/work/.code-shell/attachments/pet-one/photo.jpg" }],
    });
    await act(async () => {
      const event = {
        kind: "delegation-started" as const,
        originClientMessageId: "shared-submit",
        createdAt: 4,
        delegations: [
          {
            clientMessageId: "shared-submit",
            task: "run the work",
            workspacePath: "/work/project",
            sessionId: "work-session",
            reusedSession: false,
          },
        ],
      };
      chatListener?.(event);
      chatListener?.(event);
    });
    expect(latest?.delegationReceipts).toEqual([
      expect.objectContaining({ originClientMessageId: "shared-submit" }),
    ]);
    await act(async () => {
      streamListener?.({ sessionId: "work-one", event: { type: "stream_request_start" } });
      streamListener?.({ sessionId: "pet-one", event: { type: "stream_request_start" } });
    });
    expect(latest?.chatBusy).toBe(true);
    await act(async () => {
      streamListener?.({ sessionId: "pet-one", event: { type: "turn_complete" } });
    });
    expect(latest?.chatBusy).toBe(false);

    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test("refreshes a completed delegated reply from durable history without duplicates", async () => {
    ensureMiniDom();
    let chatListener: Parameters<NonNullable<PetApi["onChatEvent"]>>[0] | undefined;
    let transcriptVersion = 0;
    let transcriptReads = 0;
    const testWindow = window as unknown as Record<string, unknown>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      getSessionTranscript: async () => [],
      getSessionTranscriptPage: async () => {
        transcriptReads += 1;
        return {
          items:
            transcriptVersion === 0
              ? [
                  { kind: "user", text: "检查额度" },
                  {
                    kind: "stream",
                    event: {
                      type: "assistant_message",
                      messageId: "started",
                      message: { role: "assistant", content: "任务已启动，正在处理。" },
                    },
                  },
                ]
              : [
                  { kind: "user", text: "检查额度" },
                  {
                    kind: "stream",
                    event: {
                      type: "assistant_message",
                      messageId: "started",
                      message: { role: "assistant", content: "任务已启动，正在处理。" },
                    },
                  },
                  {
                    kind: "stream",
                    event: {
                      type: "assistant_message",
                      messageId: "result",
                      message: { role: "assistant", content: "额度检查结果出来了。" },
                    },
                  },
                ],
          loadedBytes: 512 * 1024,
          hasMore: false,
        };
      },
      onStreamEvent: () => () => {},
      log: () => {},
    };
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      onChatEvent: (listener) => {
        chatListener = listener;
        return () => {
          if (chatListener === listener) chatListener = undefined;
        };
      },
      dispatch: async (command) =>
        command.type === "get_global_status"
          ? {
              ok: true,
              type: "global_status",
              version: 0,
              generation: 0,
              observedAt: 1,
              workerState: "active",
              petSessionId: "pet-one",
              runningCount: 0,
              queuedCount: 0,
              pendingCount: 0,
              sessions: [],
            }
          : { ok: false, code: "invalid-command" },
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
        <PetStateProvider api={api}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
      await flushMicrotasks();
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(latest?.petSessionId).toBe("pet-one");
    expect(transcriptReads).toBe(1);
    expect(latest?.chatState.messages.map((message) => message.text)).toEqual([
      "检查额度",
      "任务已启动，正在处理。",
    ]);

    transcriptVersion = 1;
    await act(async () => {
      chatListener?.({
        kind: "transcript-updated",
        source: "long-task-closure",
        taskId: "pet-task-0123456789abcdef01234567",
        createdAt: 42,
      });
      await flushMicrotasks();
    });
    expect(latest?.chatState.messages.map((message) => message.text)).toEqual([
      "检查额度",
      "任务已启动，正在处理。",
      "额度检查结果出来了。",
    ]);

    await act(async () => {
      chatListener?.({
        kind: "transcript-updated",
        source: "long-task-closure",
        taskId: "pet-task-0123456789abcdef01234567",
        createdAt: 43,
      });
      await flushMicrotasks();
    });
    expect(
      latest?.chatState.messages.filter(
        (message) => message.kind === "assistant" && message.text === "额度检查结果出来了。",
      ),
    ).toHaveLength(1);
    expect(transcriptReads).toBe(3);

    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test("does not collapse expanded history when a narrower completion refresh settles last", async () => {
    ensureMiniDom();
    let chatListener: Parameters<NonNullable<PetApi["onChatEvent"]>>[0] | undefined;
    const requestedBytes: number[] = [];
    const pendingReads: Array<
      (page: { items: unknown[]; loadedBytes: number; hasMore: boolean }) => void
    > = [];
    const testWindow = window as unknown as Record<string, unknown>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      getSessionTranscript: async () => [],
      getSessionTranscriptPage: async (_sessionId: string, options?: { maxBytes?: number }) => {
        requestedBytes.push(options?.maxBytes ?? 0);
        if (requestedBytes.length === 1) {
          return {
            items: [{ kind: "user" as const, text: "recent" }],
            loadedBytes: 512 * 1024,
            hasMore: true,
          };
        }
        return await new Promise((resolve) => pendingReads.push(resolve));
      },
      onStreamEvent: () => () => {},
      log: () => {},
    };
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      onChatEvent: (listener) => {
        chatListener = listener;
        return () => {
          if (chatListener === listener) chatListener = undefined;
        };
      },
      dispatch: async (command) =>
        command.type === "get_global_status"
          ? {
              ok: true,
              type: "global_status",
              version: 0,
              generation: 0,
              observedAt: 1,
              workerState: "active",
              petSessionId: "pet-race",
              runningCount: 0,
              queuedCount: 0,
              pendingCount: 0,
              sessions: [],
            }
          : { ok: false, code: "invalid-command" },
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
        <PetStateProvider api={api}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
      await flushMicrotasks();
    });

    await act(async () => {
      chatListener?.({
        kind: "transcript-updated",
        source: "long-task-closure",
        taskId: "pet-task-0123456789abcdef01234567",
        createdAt: 42,
      });
      await flushMicrotasks();
    });
    expect(requestedBytes).toEqual([512 * 1024, 512 * 1024]);

    let olderRead: Promise<boolean> | undefined;
    await act(async () => {
      olderRead = latest?.loadOlderChatHistory();
      await flushMicrotasks();
    });
    expect(requestedBytes).toEqual([512 * 1024, 512 * 1024, 1024 * 1024]);

    await act(async () => {
      pendingReads[1]?.({
        items: [
          { kind: "user", text: "older" },
          { kind: "user", text: "recent" },
        ],
        loadedBytes: 1024 * 1024,
        hasMore: false,
      });
      await olderRead;
      await flushMicrotasks();
    });
    expect(latest?.chatState.messages.map((message) => message.text)).toEqual(["older", "recent"]);

    await act(async () => {
      pendingReads[0]?.({
        items: [
          { kind: "user", text: "recent" },
          {
            kind: "stream",
            event: {
              type: "assistant_message",
              messageId: "done",
              message: { role: "assistant", content: "done" },
            },
          },
        ],
        loadedBytes: 512 * 1024,
        hasMore: true,
      });
      await flushMicrotasks();
    });
    expect(requestedBytes).toEqual([512 * 1024, 512 * 1024, 1024 * 1024, 1024 * 1024]);

    await act(async () => {
      pendingReads[2]?.({
        items: [
          { kind: "user", text: "older" },
          { kind: "user", text: "recent" },
          {
            kind: "stream",
            event: {
              type: "assistant_message",
              messageId: "done",
              message: { role: "assistant", content: "done" },
            },
          },
        ],
        loadedBytes: 1024 * 1024,
        hasMore: false,
      });
      await flushMicrotasks();
    });
    expect(latest?.chatState.messages.map((message) => message.text)).toEqual([
      "older",
      "recent",
      "done",
    ]);
    expect(latest?.chatHistoryLoadedBytes).toBe(1024 * 1024);

    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test.each(["refresh", "older"] as const)(
    "keeps a repeated submitted message and its streaming reply during a %s history read",
    async (readKind) => {
      ensureMiniDom();
      let chatListener: Parameters<NonNullable<PetApi["onChatEvent"]>>[0] | undefined;
      let streamListener: ((envelope: any) => void) | undefined;
      let resolvePage: ((page: any) => void) | undefined;
      let reads = 0;
      const initialItems = [
        { kind: "user", text: "继续", clientMessageId: "pet-first" },
        {
          kind: "stream",
          event: {
            type: "assistant_message",
            messageId: "old-reply",
            message: { role: "assistant", content: "上一个任务完成了。" },
          },
        },
      ];
      const testWindow = window as unknown as Record<string, unknown>;
      const originalCodeshell = testWindow.codeshell;
      testWindow.codeshell = {
        getSessionTranscript: async () => [],
        getSessionTranscriptPage: async () => {
          reads += 1;
          if (reads === 1) {
            return { items: initialItems, loadedBytes: 512 * 1024, hasMore: true };
          }
          return new Promise((resolve) => {
            resolvePage = resolve;
          });
        },
        onStreamEvent: (listener: (envelope: any) => void) => {
          streamListener = listener;
          return () => {
            streamListener = undefined;
          };
        },
        log: () => {},
      };
      const api: PetApi = {
        getSnapshot: async () => snapshot(),
        onProjectionEvent: () => () => {},
        openSession: async () => ({ status: "not-found" }),
        onChatEvent: (listener) => {
          chatListener = listener;
          return () => {
            chatListener = undefined;
          };
        },
        dispatch: async () => ({
          ok: true,
          type: "global_status",
          version: 0,
          generation: 0,
          observedAt: 1,
          workerState: "active",
          petSessionId: "pet-refresh",
          runningCount: 0,
          queuedCount: 0,
          pendingCount: 0,
          sessions: [],
        }),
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
      try {
        await act(async () => {
          root.render(
            <PetStateProvider api={api}>
              <Consumer />
            </PetStateProvider>,
          );
          await flushMicrotasks();
        });
        let olderRead: Promise<boolean> | undefined;
        await act(async () => {
          if (readKind === "older") olderRead = latest?.loadOlderChatHistory();
          else {
            chatListener?.({
              kind: "transcript-updated",
              source: "long-task-closure",
              taskId: "pet-task-0123456789abcdef01234567",
              createdAt: 2,
            });
          }
          await flushMicrotasks();
        });
        expect(reads).toBe(2);
        await act(async () => {
          chatListener?.({
            kind: "user-submitted",
            message: "继续",
            clientMessageId: "pet-second",
            createdAt: 3,
          });
          streamListener?.({
            sessionId: "pet-refresh",
            event: { type: "stream_request_start", messageId: "live-reply" },
          });
          streamListener?.({
            sessionId: "pet-refresh",
            event: { type: "text_delta", text: "新任务" },
          });
        });
        await act(async () => {
          resolvePage?.({
            items: initialItems,
            loadedBytes: readKind === "older" ? 1024 * 1024 : 512 * 1024,
            hasMore: false,
          });
          await olderRead;
          await flushMicrotasks();
        });
        expect(latest?.chatState.messages.map((message) => message.text)).toEqual([
          "继续",
          "上一个任务完成了。",
          "继续",
          "新任务",
        ]);
        expect(latest?.chatState.streamingAssistantId).toBe("live-reply");
        await act(async () => {
          streamListener?.({
            sessionId: "pet-refresh",
            event: { type: "text_delta", text: "正在执行。" },
          });
        });
        expect(latest?.chatState.messages.at(-1)?.text).toBe("新任务正在执行。");
      } finally {
        await act(async () => root.unmount());
        if (originalCodeshell === undefined) delete testWindow.codeshell;
        else testWindow.codeshell = originalCodeshell;
      }
    },
  );

  test("hydrates only the recent Mimi page and expands it on demand", async () => {
    ensureMiniDom();
    const requestedBytes: number[] = [];
    const testWindow = window as unknown as Record<string, unknown>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      getSessionTranscript: async () => {
        throw new Error("paged hydration should not use the legacy full reader");
      },
      getSessionTranscriptPage: async (_sessionId: string, options?: { maxBytes?: number }) => {
        requestedBytes.push(options?.maxBytes ?? 0);
        if (requestedBytes.length === 1) {
          return {
            items: [{ kind: "user", text: "recent" }],
            loadedBytes: 512 * 1024,
            hasMore: true,
          };
        }
        return {
          items: [
            { kind: "user", text: "older" },
            { kind: "user", text: "recent" },
          ],
          loadedBytes: 1024 * 1024,
          hasMore: false,
        };
      },
      onStreamEvent: () => () => {},
      log: () => {},
    };
    const api: PetApi = {
      getSnapshot: async () => snapshot(),
      onProjectionEvent: () => () => {},
      openSession: async () => ({ status: "not-found" }),
      dispatch: async (command) =>
        command.type === "get_global_status"
          ? {
              ok: true,
              type: "global_status",
              version: 0,
              generation: 0,
              observedAt: 1,
              workerState: "active",
              petSessionId: "pet-paged",
              runningCount: 0,
              queuedCount: 0,
              pendingCount: 0,
              sessions: [],
            }
          : { ok: false, code: "invalid-command" },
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
        <PetStateProvider api={api}>
          <Consumer />
        </PetStateProvider>,
      );
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(requestedBytes).toEqual([512 * 1024]);
    expect(latest?.chatState.messages.map((message) => message.text)).toEqual(["recent"]);
    expect(latest?.chatHistoryHasMore).toBe(true);
    await act(async () => {
      await latest?.loadOlderChatHistory();
      await flushMicrotasks();
    });
    expect(requestedBytes).toEqual([512 * 1024, 1024 * 1024]);
    expect(latest?.chatState.messages.map((message) => message.text)).toEqual(["older", "recent"]);
    expect(latest?.chatHistoryHasMore).toBe(false);

    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });
});
