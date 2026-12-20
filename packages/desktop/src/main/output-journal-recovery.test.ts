import type { StreamEvent } from "@cjhyy/code-shell-core";
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { SessionOutputJournal, SessionOutputCoverageStore } from "@cjhyy/code-shell-core/internal";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionSnapshotStore } from "./SessionSnapshotStore.js";
import {
  cleanupHistoryFixtures,
  hostItems,
  reference,
} from "../../../host/src/services/session-history-pages.fixture.js";

// The Desktop reads every Session through the Host v3 reader, not a renderer journal fold.
afterEach(cleanupHistoryFixtures);

test("the Host v3 read recovers output evicted from the snapshot and survives Main restart", () => {
  const root = sessionsRoot();
  const id = `journal-main-${Date.now()}-${Math.floor(Math.random() * 1e8)}`;
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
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
    expect(snapshots.get(id).events).toHaveLength(2);
    const before = hostItems(root, id);
    expect(before.map((item) => [item.type, item.status])).toEqual([
      ["agentMessage", "completed"],
      ["toolCall", "completed"],
      ["agentMessage", "inProgress"],
    ]);
    expect(before).toMatchObject([
      { text: { text: Array.from({ length: 8 }, (_, index) => `汉🙂${index}`).join("") } },
      { toolName: "Read", result: { text: "data" } },
      { text: { text: "after the tool" } },
    ]);
    // A Main restart drops every snapshot; the Host reads the same durable items.
    const restarted = new SessionSnapshotStore({
      coverage: new SessionOutputCoverageStore(() => root),
    });
    expect(restarted.get(id).events).toEqual([]);
    expect(hostItems(root, id)).toEqual(before);
  } finally {
    rmSync(join(root, id), { recursive: true, force: true });
  }
});

test("the Host v3 read keeps an older same-run Goal reply inside its run", () => {
  const root = sessionsRoot();
  const id = `goal-replay-${crypto.randomUUID()}`;
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  try {
    const run = { runId: "run", clientMessageId: "input" };
    manager.startSessionRun(session.state, run.runId);
    const writer = new SessionOutputJournal(root, id, run.runId, session.transcript.lastEvent?.id);
    // The admitted input carries its run, as the Engine's echo writes it.
    writer.append({ type: "session_user_message", text: "start", ...run });
    writer.append({ type: "session_started", sessionId: id, promptTokens: 0, ...run });
    writer.append({ type: "stream_request_start", turnNumber: 1, ...run });
    writer.append({ type: "text_delta", text: "question", ...run });
    writer.append({ type: "session_user_message", sessionId: id, text: "answer", clientMessageId: "reply" });
    writer.append({ type: "text_delta", text: "next", ...run });
    writer.append({ type: "turn_complete", reason: "completed", ...run });
    const items = hostItems(root, id);
    expect(items.map((item) => item.turnId)).toEqual(Array(4).fill(items[0]!.turnId));
    expect(items).toMatchObject([
      { type: "userMessage", text: { text: "start" } },
      { type: "agentMessage", text: { text: "question" } },
      { type: "userMessage", text: { text: "answer" }, clientMessageId: "reply" },
      { type: "agentMessage", text: { text: "next" } },
    ]);
  } finally {
    rmSync(join(root, id), { recursive: true, force: true });
  }
});

test.each(["native", "external"])("live and indexed %s output keep the same boundaries", (source) => {
  const root = sessionsRoot();
  const id = `paged-${crypto.randomUUID()}`;
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  const run = { runId: "run", clientMessageId: "input" };
  manager.startSessionRun(session.state, run.runId);
  const writer = new SessionOutputJournal(root, id, run.runId, session.transcript.lastEvent?.id);
  // Live: the same fold applied to each event as it is published.
  const state = createFoldState(id);
  const live = createFoldSnapshot();
  let ordinal = 0;
  const send = (payload: StreamEvent, legacy = false) => {
    const event = { ...run, ...payload };
    const journaled = (legacy ? { ...event, runId: undefined } : event) as StreamEvent;
    const outputCursor = writer.append(journaled);
    applyFoldOps(live, foldEvent(state, { event: { ...journaled, outputCursor }, ordinal: ++ordinal }));
  };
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
    const liveItems = listTurns(live).flatMap((turn) => turn.items);
    expect(liveItems.filter((item) => item.type === "contextCompaction")).toHaveLength(
      source === "native" ? 1 : 0,
    );
    // Indexed: the production Host reader over the journal, and a whole-journal fold.
    const indexed = hostItems(root, id);
    expect(indexed).toEqual(liveItems);
    expect(listTurns(reference({ root } as never, id)).flatMap((turn) => turn.items)).toEqual(indexed);
    expect(indexed.every((item) => item.status !== "inProgress")).toBe(true);
  } finally {
    rmSync(join(root, id), { recursive: true, force: true });
  }
});

test("a native automatic summary reaches the live controller and the Host v3 read keeps its boundary", async () => {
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
    expect(
      hostItems(root, id).filter(
        (item) => item.type === "contextCompaction" && item.strategy === "summary",
      ),
    ).toHaveLength(seen.length);
  } finally {
    await engine.dispose();
    rmSync(join(root, id), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
