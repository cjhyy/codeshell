import { describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { PetApi, SessionSnapshot, StreamEventEnvelope } from "../../preload/types";
import type { PetChatEvent } from "../../preload/pet-api";
import type { MimiChatEntry, MimiChatLine } from "@cjhyy/code-shell-pet/browser";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { PetStateProvider, usePetState } from "./PetStateProvider";
import { selectMimiChatRows } from "./mimiChatView";

const sessionId = "pet-reload";
const identity = { runId: "run-reload", clientMessageId: "input-reload" };
const epoch = "main-reload";

function envelope(
  seq: number,
  event: Record<string, unknown>,
  owner: Record<string, unknown> = identity,
): StreamEventEnvelope {
  return { sessionId, epoch, seq, event: { ...event, ...owner } as any };
}

const prefix = [
  envelope(1, { type: "session_started", sessionId }),
  envelope(2, { type: "stream_request_start", messageId: "reply-reload" }),
  envelope(3, { type: "text_delta", text: "before " }),
];

function owner(id: string, text: string, seq: number): MimiChatEntry {
  return { id, seq, rev: seq, at: seq, who: "you", kind: "text", text, from: "desktop" };
}

function liveSnapshot(): SessionSnapshot {
  return { epoch, events: prefix, nextSeq: 4, topLevelRunning: true };
}

/** A Mimi page reopened while `snapshot` is Main's retained stream. */
async function mount(
  snapshot: SessionSnapshot,
  entries: MimiChatEntry[] = [owner(identity.clientMessageId, "reload request", 1)],
) {
  ensureMiniDom();
  const testWindow = window as unknown as Record<string, unknown>;
  const originalCodeshell = testWindow.codeshell;
  let streamListener: ((event: StreamEventEnvelope) => void) | undefined;
  let lifecycleListener: ((event: any) => void) | undefined;
  let chatListener: ((event: PetChatEvent) => void) | undefined;
  let resolveSnapshot: ((snapshot: SessionSnapshot) => void) | undefined;
  const commands: unknown[] = [];
  testWindow.codeshell = {
    subscribeSession: () => new Promise<SessionSnapshot>((resolve) => (resolveSnapshot = resolve)),
    onStreamEvent: (listener: typeof streamListener) => {
      streamListener = listener;
      return () => (streamListener = undefined);
    },
    onAgentLifecycle: (listener: typeof lifecycleListener) => {
      lifecycleListener = listener;
      return () => (lifecycleListener = undefined);
    },
    log: () => {},
  };
  const api: PetApi = {
    getSnapshot: async () => ({
      version: 0,
      generation: 0,
      workerState: "active",
      sessions: [],
      pending: [],
      observedAt: 1,
    }),
    onProjectionEvent: () => () => {},
    openSession: async () => ({ status: "not-found" }),
    dispatch: async (command) => {
      commands.push(command);
      if (command.type === "stop_chat") return { ok: true, type: "chat_stopped", stopped: true };
      if (command.type !== "get_global_status") return { ok: false, code: "invalid-command" };
      return {
        ok: true,
        type: "global_status",
        version: 0,
        generation: 0,
        observedAt: 1,
        workerState: "active",
        petSessionId: sessionId,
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
    readChat: async () => ({ petSessionId: sessionId, entries, hasMore: false }),
    getAttentionSnapshot: async () => ({ surfaceablePendingCount: 0 }),
    onAttentionEvent: () => () => {},
    setActiveSession: async () => ({ ok: true }),
    markAttentionReceipt: async () => ({ ok: true }),
  };
  let current: ReturnType<typeof usePetState>;
  function Consumer() {
    current = usePetState();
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
  return {
    get state() {
      return current!;
    },
    rows: () =>
      selectMimiChatRows({
        view: current!.chatView,
        pending: current!.chatPending,
        draft: current!.chatDraft,
      }),
    commands,
    emit: (event: StreamEventEnvelope) => streamListener?.(event),
    exit: () => lifecycleListener?.({ type: "exited", code: 1, signal: null }),
    /** Main answers the subscription with its retained stream. */
    subscribed: async () => {
      resolveSnapshot?.(snapshot);
      await flushMicrotasks();
    },
    push: (lines: MimiChatLine[]) =>
      chatListener?.({ kind: "chat-lines", petSessionId: sessionId, lines }),
    close: async () => {
      await act(async () => root.unmount());
      if (originalCodeshell === undefined) delete testWindow.codeshell;
      else testWindow.codeshell = originalCodeshell;
    },
  };
}

describe("Mimi reload during a live reply", () => {
  test("restores what she is saying, dedupes overlapping deltas, and stops the right turn", async () => {
    const view = await mount(liveSnapshot());
    try {
      await act(async () => {
        view.emit(prefix[2]!);
        view.emit(envelope(4, { type: "text_delta", text: "during " }));
        await view.subscribed();
      });
      expect(view.state.chatBusy).toBe(true);
      expect(view.state.chatCanStop).toBe(true);
      expect(view.rows()).toEqual([
        { id: identity.clientMessageId, role: "user", text: "reload request" },
        {
          id: `draft:${identity.clientMessageId}:0`,
          role: "assistant",
          text: "before during",
          draft: true,
        },
      ]);
      await act(async () => {
        view.emit(envelope(4, { type: "text_delta", text: "during " }));
        view.emit(envelope(5, { type: "text_delta", text: "after" }));
      });
      expect(view.state.chatDraft?.segments).toEqual([
        { text: "before during after", progress: false },
      ]);
      await act(async () => {
        await view.state.stopChat();
      });
      expect(view.commands).toContainEqual({
        type: "stop_chat",
        clientMessageId: identity.clientMessageId,
      });
    } finally {
      await view.close();
    }
  });

  test("her chat replaces the draft once it shows the rows that answer the turn", async () => {
    const view = await mount(liveSnapshot());
    try {
      await act(async () => {
        await view.subscribed();
        view.emit(envelope(4, { type: "turn_complete", reason: "completed" }));
      });
      // The run is over but its rows are not written yet: the draft stays.
      expect(view.state.chatBusy).toBe(false);
      expect(view.rows().map((row) => row.id)).toEqual([
        identity.clientMessageId,
        `draft:${identity.clientMessageId}:0`,
      ]);
      await act(async () => {
        view.push([
          {
            seq: 2,
            op: "add",
            entry: {
              id: `reply:${identity.clientMessageId}`,
              who: "mimi",
              kind: "text",
              text: "before",
              answers: identity.clientMessageId,
              at: 2,
            },
          },
        ]);
      });
      expect(view.rows()).toEqual([
        { id: identity.clientMessageId, role: "user", text: "reload request" },
        { id: `reply:${identity.clientMessageId}`, role: "assistant", text: "before" },
      ]);
    } finally {
      await view.close();
    }
  });

  test("the next run's draft holds only that run, the last one being her chat's rows", async () => {
    const next = {
      runId: "run-next",
      clientMessageId: "input-next",
      previousRunId: identity.runId,
    };
    const view = await mount(liveSnapshot());
    try {
      await act(async () => {
        await view.subscribed();
        view.emit(envelope(4, { type: "turn_complete", reason: "completed" }));
        view.push([
          {
            seq: 2,
            op: "add",
            entry: {
              id: `reply:${identity.clientMessageId}`,
              who: "mimi",
              kind: "text",
              text: "before",
              answers: identity.clientMessageId,
              at: 2,
            },
          },
          { seq: 3, op: "add", entry: owner("input-next", "and then", 3) },
        ]);
        view.emit(envelope(5, { type: "session_started", sessionId }, next));
        view.emit(envelope(6, { type: "stream_request_start", messageId: "reply-next" }, next));
        view.emit(envelope(7, { type: "text_delta", text: "second" }, next));
      });
      expect(view.state.chatDraft).toEqual({
        turnId: "input-next",
        segments: [{ text: "second", progress: false }],
        confirming: false,
      });
      expect(view.rows().map((row) => row.text)).toEqual([
        "reload request",
        "before",
        "and then",
        "second",
      ]);
    } finally {
      await view.close();
    }
  });

  test.each([
    "pet-closure:work-session:completed",
    "pet-report:work-session:1",
    "pet-launch-receipt-work-session",
  ])("a turn the host started is busy but not drafted (%s)", async (clientMessageId) => {
    const internal = { runId: "run-internal", clientMessageId };
    const events = [
      envelope(1, { type: "session_started", sessionId }, internal),
      envelope(2, { type: "stream_request_start", messageId: "internal" }, internal),
      envelope(3, { type: "text_delta", text: "任务已完成。" }, internal),
    ];
    const view = await mount({ epoch, events, nextSeq: 4, topLevelRunning: true });
    try {
      await act(async () => {
        await view.subscribed();
      });
      expect(view.state.chatBusy).toBe(true);
      expect(view.state.chatDraft?.turnId).toBe(clientMessageId);
      expect(view.rows().map((row) => row.id)).toEqual([identity.clientMessageId]);
      await act(async () => {
        view.emit(envelope(4, { type: "turn_complete", reason: "completed" }, internal));
      });
      expect(view.state.chatBusy).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("after a reply tool her later words wait for the host; earlier ones stay as progress", async () => {
    const events = [
      ...prefix,
      envelope(4, {
        type: "tool_use_start",
        toolCall: { id: "delegate", toolName: "DelegateWork", args: {} },
      }),
      envelope(5, {
        type: "tool_result",
        result: { id: "delegate", toolName: "DelegateWork", result: "Delegation accepted" },
      }),
      envelope(6, { type: "stream_request_start", messageId: "after-tool" }),
      envelope(7, { type: "text_delta", text: "已经派好了" }),
    ];
    const view = await mount({ epoch, events, nextSeq: 8, topLevelRunning: true });
    try {
      await act(async () => {
        await view.subscribed();
      });
      expect(view.state.chatDraft).toEqual({
        turnId: identity.clientMessageId,
        segments: [{ text: "before", progress: true }],
        confirming: true,
      });
      expect(view.rows().map((row) => [row.id, row.progress ?? false])).toEqual([
        [identity.clientMessageId, false],
        [`draft:${identity.clientMessageId}:0`, true],
      ]);
    } finally {
      await view.close();
    }
  });

  test("a message merged into the running turn keeps the leader's draft going", async () => {
    const events = [
      ...prefix,
      envelope(
        4,
        {
          type: "steer_injected",
          id: "second-input",
          text: "再补一句",
          sessionId,
        },
        { runId: identity.runId, clientMessageId: "second-input" },
      ),
      envelope(5, { type: "stream_request_start", messageId: "second-reply" }),
      envelope(6, { type: "text_delta", text: "收到补充" }),
    ];
    const view = await mount({ epoch, events, nextSeq: 7, topLevelRunning: true }, [
      owner(identity.clientMessageId, "reload request", 1),
      owner("second-input", "再补一句", 2),
    ]);
    try {
      await act(async () => {
        await view.subscribed();
      });
      expect(view.state.chatDraft?.segments).toEqual([
        { text: "before", progress: true },
        { text: "收到补充", progress: false },
      ]);
      expect(view.state.chatBusy).toBe(true);
    } finally {
      await view.close();
    }
  });

  test("completion received while the stream is subscribed wins over the running snapshot", async () => {
    const view = await mount(liveSnapshot());
    try {
      await act(async () => {
        view.emit(envelope(4, { type: "turn_complete", reason: "completed" }));
        await view.subscribed();
      });
      expect(view.state.chatBusy).toBe(false);
      expect(view.state.chatCanStop).toBe(false);
    } finally {
      await view.close();
    }
  });

  test("worker exit while subscribing clears the replayed running snapshot", async () => {
    const view = await mount(liveSnapshot());
    try {
      await act(async () => {
        view.exit();
        await view.subscribed();
      });
      expect(view.state.chatBusy).toBe(false);
      expect(view.state.chatState.streamingAssistantId).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("an exit buffered before a replacement run does not stop the new snapshot reply", async () => {
    const next = { runId: "run-new", clientMessageId: "input-new", previousRunId: identity.runId };
    const replacement = [
      envelope(4, { type: "session_started", sessionId }, next),
      envelope(5, { type: "stream_request_start", messageId: "reply-new" }, next),
      envelope(6, { type: "text_delta", text: "replacement" }, next),
    ];
    const view = await mount(
      { epoch, events: [...prefix, ...replacement], nextSeq: 7, topLevelRunning: true },
      [owner(identity.clientMessageId, "reload request", 1), owner("input-new", "replacement", 2)],
    );
    try {
      await act(async () => {
        view.exit();
        replacement.forEach(view.emit);
        await view.subscribed();
      });
      expect(view.state.chatBusy).toBe(true);
      expect(view.state.chatCanStop).toBe(true);
      expect(view.state.chatState.streamingAssistantId).toBe("reply-new");
      expect(view.state.chatDraft).toEqual({
        turnId: "input-new",
        segments: [{ text: "replacement", progress: false }],
        confirming: false,
      });
    } finally {
      await view.close();
    }
  });

  test("a worker that exited before the reload leaves its retained prefix idle", async () => {
    const view = await mount({ ...liveSnapshot(), topLevelRunning: false });
    try {
      await act(async () => {
        await view.subscribed();
      });
      expect(view.state.chatBusy).toBe(false);
      expect(view.state.chatState.streamingAssistantId).toBeNull();
      // Until her chat says how the turn ended, what she said stays visible.
      expect(view.state.chatDraft?.segments).toEqual([{ text: "before", progress: false }]);
    } finally {
      await view.close();
    }
  });
});
