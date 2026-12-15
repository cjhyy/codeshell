import type { StreamEvent } from "@cjhyy/code-shell-core";
import { createEventCoalescer } from "../renderer/streamCoalescer.js";
import { applyTranscriptStreamEvent } from "../renderer/transcripts.js";
import { INITIAL_STATE, type MessagesReducerState } from "../renderer/types.js";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { SessionOutputJournal, SessionOutputCoverageStore } from "@cjhyy/code-shell-core/internal";
import { registerSessionTranscriptIpc } from "./session-transcript-ipc.js";
import { SessionSnapshotStore } from "./SessionSnapshotStore.js";
import { recoverDesktopOutputJournal } from "../renderer/app/outputJournalRecovery.js";

test("actual Main IPC recovers output evicted from the snapshot and survives Main restart", async () => {
  const root = sessionsRoot();
  const id = `journal-main-${Date.now()}-${Math.floor(Math.random() * 1e8)}`;
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  for (let index = 0; index < 3; index++)
    session.transcript.appendMessage("assistant", `legacy-${index}:` + "中".repeat(220000));
  manager.startSessionRun(session.state, "run");
  const writer = new SessionOutputJournal(
    root,
    id,
    "run",
    session.transcript.getEvents().at(-1)!.id,
  );
  const snapshots = new SessionSnapshotStore({
    maxPerSession: 2,
    coverage: new SessionOutputCoverageStore(() => root),
  });
  const handlers = new Map<string, (...args: any[]) => any>();
  registerSessionTranscriptIpc({
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
  });
  const publish = (event: any) =>
    snapshots.append(id, { ...event, outputCursor: writer.append(event) });
  try {
    publish({ type: "session_user_message", text: "question", clientMessageId: "client" });
    publish({ type: "session_started", sessionId: id, runId: "run", promptTokens: 0 });
    publish({ type: "stream_request_start", turnNumber: 1, messageId: "reply" });
    for (let index = 0; index < 8; index++) publish({ type: "text_delta", text: `汉🙂${index}` });
    publish({ type: "tool_use_start", toolCall: { id: "read", toolName: "Read", args: {} } });
    publish({ type: "tool_result", result: { id: "read", result: "data" } });
    publish({ type: "text_delta", text: "after ", timestamp: 42 });
    publish({ type: "text_delta", text: "the tool", timestamp: 43 });
    const recover = (store: SessionSnapshotStore) =>
      recoverDesktopOutputJournal({
        read: (options) =>
          handlers.get("sessions:outputJournal")!({}, id, { ...options, maxFrames: 3 }),
        snapshot: async () => store.get(id) as any,
        canContinue: () => true,
        latestObservedCursor: () => undefined,
      });
    const before = await recover(snapshots);
    expect(before?.state.messages.filter((item) => item.kind === "assistant")).toHaveLength(5);
    expect(before?.state.messages.slice(-3)).toEqual([
      expect.objectContaining({
        kind: "assistant",
        text: Array.from({ length: 8 }, (_, index) => `汉🙂${index}`).join(""),
        done: true,
      }),
      expect.objectContaining({ kind: "tool", id: "read", result: "data" }),
      expect.objectContaining({
        kind: "assistant",
        text: "after the tool",
        createdAt: 42,
        done: false,
      }),
    ]);
    expect(before?.outputCursor).toBe(snapshots.get(id).outputCursor);
    const restarted = new SessionSnapshotStore({
      coverage: new SessionOutputCoverageStore(() => root),
    });
    const after = await recover(restarted);
    expect(after?.outputCursor).toBe(before?.outputCursor);
    expect(after?.snapshot.epoch).not.toBe(before?.snapshot.epoch);
    expect(after?.state.messages.filter((item) => item.kind === "turn_end")).toEqual([]);
    await expect(handlers.get("sessions:outputJournal")!({}, "../outside", {})).rejects.toThrow(
      "invalid desktop sessionId",
    );
  } finally {
    rmSync(join(root, id), { recursive: true, force: true });
  }
});

test("a new Session whose journal appears before the snapshot is read again, not reported lost", async () => {
  const root = sessionsRoot();
  const id = `journal-race-${Date.now()}-${Math.floor(Math.random() * 1e8)}`;
  const manager = new SessionManager(root);
  const snapshots = new SessionSnapshotStore({
    coverage: new SessionOutputCoverageStore(() => root),
  });
  const handlers = new Map<string, (...args: any[]) => any>();
  registerSessionTranscriptIpc({
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
  });
  const reads: string[] = [];
  let writer: SessionOutputJournal | undefined;
  try {
    const recovered = await recoverDesktopOutputJournal({
      read: async (options) => {
        const page = await handlers.get("sessions:outputJournal")!({}, id, options);
        reads.push(page.status);
        return page;
      },
      snapshot: async () => {
        if (!writer) {
          // The first read ran before the Session existed. The runtime creates
          // it and commits its journal now, but its first frames have not
          // reached Main's live stream yet (an external runtime buffers them).
          const session = manager.create(root, "fixture", "fixture", id);
          manager.startSessionRun(session.state, "run");
          writer = new SessionOutputJournal(
            root,
            id,
            "run",
            session.transcript.getEvents().at(-1)!.id,
          );
          writer.append({ type: "session_user_message", text: "question", clientMessageId: "c" });
        }
        return snapshots.get(id) as any;
      },
      canContinue: () => true,
      latestObservedCursor: () => undefined,
    });
    expect(reads[0]).toBe("unavailable");
    expect(reads).toContain("ok");
    expect(recovered?.state.messages).toEqual([
      expect.objectContaining({ kind: "user", text: "question", clientMessageId: "c" }),
    ]);
  } finally {
    rmSync(join(root, id), { recursive: true, force: true });
  }
});

test("a committed journal that is still unreadable when read again is reported lost", async () => {
  const unavailable = { version: 1, status: "unavailable", frames: [], complete: false } as const;
  let reads = 0;
  await expect(
    recoverDesktopOutputJournal({
      read: async () => {
        reads++;
        return unavailable as any;
      },
      snapshot: async () =>
        ({
          epoch: "epoch",
          events: [],
          nextSeq: 1,
          topLevelRunning: false,
          outputJournalIdentity: "a".repeat(64),
        }) as any,
      canContinue: () => true,
      latestObservedCursor: () => undefined,
    }),
  ).rejects.toThrow("Output recovery journal is unavailable");
  expect(reads).toBe(2);
});

test("recovery appends the snapshot's uncommitted live deltas exactly once", async () => {
  const root = sessionsRoot();
  const id = `journal-tail-${Date.now()}-${Math.floor(Math.random() * 1e8)}`;
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  session.transcript.appendMessage("user", "question");
  manager.startSessionRun(session.state, "run");
  const writer = new SessionOutputJournal(
    root,
    id,
    "run",
    session.transcript.getEvents().at(-1)!.id,
  );
  const snapshots = new SessionSnapshotStore({
    coverage: new SessionOutputCoverageStore(() => root),
  });
  const handlers = new Map<string, (...args: any[]) => any>();
  registerSessionTranscriptIpc({
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
  });
  const durable = (event: any) =>
    snapshots.append(id, { ...event, outputCursor: writer.append(event) });
  const live = (text: string) => snapshots.append(id, { type: "text_delta", text });
  const recover = () =>
    recoverDesktopOutputJournal({
      read: (options) => handlers.get("sessions:outputJournal")!({}, id, options),
      snapshot: async () => snapshots.get(id) as any,
      canContinue: () => true,
      latestObservedCursor: () => undefined,
    });
  try {
    durable({ type: "session_started", sessionId: id, runId: "run", promptTokens: 0 });
    durable({ type: "stream_request_start", turnNumber: 1, messageId: "reply" });
    // Committed: live deltas, then their merged run and a checkpoint.
    live("Hello ");
    live("there");
    const committed = writer.append({ type: "text_delta", text: "Hello there" });
    snapshots.append(id, { type: "output_checkpoint", outputCursor: committed });
    // Uncommitted: only in the snapshot's live tail.
    live(", still ");
    live("streaming");
    expect(snapshots.get(id).liveTail).toEqual([
      { type: "text_delta", text: ", still " },
      { type: "text_delta", text: "streaming" },
    ]);
    const recovered = await recover();
    const reply = recovered?.state.messages.filter((item) => item.kind === "assistant");
    expect(reply?.map((item) => (item as { text: string }).text)).toEqual([
      "Hello there, still streaming",
    ]);
    expect(recovered?.outputCursor).toBe(committed);
  } finally {
    rmSync(join(root, id), { recursive: true, force: true });
  }
});

test("cold Desktop replay uses the owning frame of an older same-run Goal reply", async () => {
  const root = sessionsRoot();
  const id = `goal-replay-${crypto.randomUUID()}`;
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  try {
    const run = { runId: "run", clientMessageId: "input" };
    manager.startSessionRun(session.state, run.runId);
    const writer = new SessionOutputJournal(root, id, run.runId, session.transcript.lastEvent?.id);
    writer.append({ type: "session_user_message", text: "start", clientMessageId: "input" });
    writer.append({ type: "session_started", sessionId: id, promptTokens: 0, ...run });
    writer.append({ type: "stream_request_start", turnNumber: 1, ...run });
    writer.append({ type: "text_delta", text: "question", ...run });
    writer.append({ type: "session_user_message", sessionId: id, text: "answer", clientMessageId: "reply" });
    writer.append({ type: "text_delta", text: "next", ...run });
    writer.append({ type: "turn_complete", reason: "completed", ...run });
    const handlers = new Map<string, (...args: any[]) => any>();
    registerSessionTranscriptIpc({ handle: (channel, listener) => handlers.set(channel, listener) });
    const cold = new SessionSnapshotStore({ coverage: new SessionOutputCoverageStore(() => root) });
    const recovered = await recoverDesktopOutputJournal({
      read: (options) => handlers.get("sessions:outputJournal")!({}, id, { ...options, maxFrames: 2 }),
      snapshot: async () => cold.get(id) as any,
      canContinue: () => true,
      latestObservedCursor: () => undefined,
    });
    expect(recovered?.state.messages.filter((m) => m.kind === "user" || m.kind === "assistant"))
      .toMatchObject([{ text: "start" }, { text: "question" }, { text: "answer" }, { text: "next" }]);
  } finally {
    rmSync(join(root, id), { recursive: true, force: true });
  }
});

test.each(["native", "external"])("live and paged %s output keep the same boundaries", async (source) => {
  const root = sessionsRoot();
  const id = `paged-${crypto.randomUUID()}`;
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  const run = { runId: "run", clientMessageId: "input" };
  manager.startSessionRun(session.state, run.runId);
  const writer = new SessionOutputJournal(root, id, run.runId, session.transcript.lastEvent?.id);
  const handlers = new Map<string, (...args: any[]) => any>();
  registerSessionTranscriptIpc({ handle: (channel, listener) => handlers.set(channel, listener) });
  const cold = new SessionSnapshotStore({ coverage: new SessionOutputCoverageStore(() => root) });
  let live = INITIAL_STATE;
  const coalescer = createEventCoalescer((events) => {
    for (const event of events) live = applyTranscriptStreamEvent(live, event);
  });
  const send = (payload: StreamEvent, legacy = false) => {
    const event = { ...run, ...payload };
    const outputCursor = writer.append(legacy ? { ...event, runId: undefined } : event);
    coalescer.push({ ...event, outputCursor });
  };
  const display = (state: MessagesReducerState) => state.messages.map((row) => {
    switch (row.kind) {
      case "assistant":
      case "thinking":
        return [row.kind, row.text, row.done];
      case "user":
        return [row.kind, row.text, row.injected];
      case "tool":
        return [row.kind, row.id, row.status, row.result];
      case "turn_usage":
        return [row.kind, row.promptTokens];
      case "context_boundary":
        return [row.kind, row.strategy, row.before, row.after];
      default:
        return [row.kind];
    }
  });
  try {
    send({ type: "session_user_message", text: "start" });
    send({ type: "session_started", sessionId: id, promptTokens: 0 });
    send({ type: "stream_request_start", turnNumber: 1, messageId: "m1" });
    send({ type: "text_delta", text: "first" });
    if (source === "external") {
      for (const i of [1, 2]) {
        send({ type: "session_user_message", sessionId: id, text: "choice " + i, clientMessageId: "choice-" + i }, i === 1);
        send({ type: "thinking_delta", text: "consider" });
        send({ type: "text_delta", text: "reply " });
        send({ type: "text_delta", text: String(i) });
      }
    } else {
      const progress = (attempt: number, phase: "started" | "completed" | "failed") =>
        send({ type: "output_checkpoint", autoCompact: { sessionId: id, attempt, phase } });
      progress(1, "started");
      send({ type: "context_compact", strategy: "summary", before: 5000, after: 1000 });
      progress(1, "completed");
      progress(2, "started");
      progress(2, "failed");
      // A crash or Stop can leave a start without a matching finish in history.
      progress(3, "started");
      send({ type: "stream_request_start", turnNumber: 2, messageId: "m2" });
    }
    send({ type: "tool_use_start", toolCall: { id: "t", toolName: "Read", args: {} } });
    send({ type: "tool_result", result: { id: "t", toolName: "Read", result: "ok" } });
    if (source === "native") send({ type: "stream_request_start", turnNumber: 3, messageId: "m3" });
    send({ type: "text_delta", text: "last" });
    send({ type: "usage_update", promptTokens: 40, singleTurnPromptTokens: 40 });
    send({ type: "turn_complete", reason: "completed" });
    coalescer.flush();
    expect(live.messages.filter((row) => row.kind === "context_boundary")).toHaveLength(source === "native" ? 1 : 0);
    for (const maxFrames of [1, 2, 5]) {
      const recovered = await recoverDesktopOutputJournal({
        read: (options) => handlers.get("sessions:outputJournal")!({}, id, { ...options, maxFrames }),
        snapshot: async () => cold.get(id) as any,
        canContinue: () => true,
        latestObservedCursor: () => undefined,
      });
      expect(display(recovered!.state)).toEqual(display(live));
      expect(recovered?.state.streamingAssistantId).toBeNull();
      expect(recovered?.state.outputCursor).toBe(live.outputCursor);
    }
  } finally {
    coalescer.discard();
    rmSync(join(root, id), { recursive: true, force: true });
  }
});

test("a native automatic summary reaches the live controller but never reopens on cold IPC recovery", async () => {
  const { Engine, LLMClientBase, registerProvider } = await import("@cjhyy/code-shell-core");
  const { advanceAutoCompaction } = await import("../renderer/app/autoCompaction.js");
  const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const cwd = mkdtempSync(join(tmpdir(), "live-compact-"));
  const root = sessionsRoot();
  const id = "compact-" + crypto.randomUUID();
  const provider = "desktop-auto-summary-fixture";
  let live: import("../renderer/app/autoCompaction.js").AutoCompaction = new Map();
  const seen: boolean[] = [];
  const progress: StreamEvent[] = [];
  let round = 0;
  class SummaryClient extends LLMClientBase {
    protected initClient() {}
    async createMessage(
      options: import("@cjhyy/code-shell-core").CreateMessageOptions,
    ): Promise<import("@cjhyy/code-shell-core").LLMResponse> {
      const usage = { promptTokens: 5000, completionTokens: 1, totalTokens: 5001 };
      if (options.systemPrompt.includes("conversation summarizer")) {
        seen.push(live.get(id)?.active === true);
        return { text: "condensed context ".repeat(12), toolCalls: [], stopReason: "stop", usage };
      }
      if (options.systemPrompt.includes("Working directory:") && ++round <= 10)
        return {
          text: "large assistant history payload ".repeat(220),
          toolCalls: [{ id: "t" + round, toolName: "MissingTool", args: {} }],
          stopReason: "tool_use",
          usage,
        };
      return { text: "done", toolCalls: [], stopReason: "stop", usage };
    }
  }
  registerProvider(provider, SummaryClient);
  mkdirSync(join(cwd, ".code-shell"));
  writeFileSync(
    join(cwd, ".code-shell", "settings.json"),
    JSON.stringify({
      context: { compactAtRatio: 0.28, summarizeAtRatio: 0.99, microcompactFloorRatio: 0.28 },
    }),
  );
  const engine = new Engine({
    cwd,
    sessionStorageDir: root,
    enabledBuiltinTools: [],
    headless: true,
    preset: "general",
    maxContextTokens: 10_000,
    llm: { provider, model: "fixture", apiKey: "fixture" } as never,
  });
  try {
    const result = await engine.run("finish this long task", {
      sessionId: id,
      cwd,
      onStream(event) {
        live = advanceAutoCompaction(live, id, { sessionId: id, event });
        if (event.type === "output_checkpoint" && event.autoCompact) progress.push(event);
      },
    });
    expect(result.reason).toBe("completed");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(progress).toHaveLength(seen.length * 2);
    expect(progress.every((event) => !!event.outputCursor)).toBe(true);
    expect(live.has(id)).toBe(false);
    const handlers = new Map<string, (...args: any[]) => any>();
    registerSessionTranscriptIpc({
      handle: (channel, listener) => handlers.set(channel, listener),
    });
    const cold = new SessionSnapshotStore({ coverage: new SessionOutputCoverageStore(() => root) });
    const recovered = await recoverDesktopOutputJournal({
      read: (options) =>
        handlers.get("sessions:outputJournal")!({}, id, { ...options, maxFrames: 5 }),
      snapshot: async () => cold.get(id) as any,
      canContinue: () => true,
      latestObservedCursor: () => undefined,
    });
    expect(
      recovered?.state.messages.filter(
        (item) => item.kind === "context_boundary" && item.strategy === "summary",
      ),
    ).toHaveLength(seen.length);
    expect(recovered?.state).not.toHaveProperty("autoCompact");
  } finally {
    await engine.dispose();
    rmSync(join(root, id), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
