/**
 * Codex app-server items become typed Session items: the CLI's own item id,
 * the external channel, the shared presentation table, and command output on
 * its private path. Each case runs the translator output through the real
 * output-delta journal and item fold, so an id that merges two items or a tag
 * that hides content fails here rather than in a client.
 */
import { describe, expect, test } from "bun:test";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import { OutputDeltaJournal } from "@cjhyy/code-shell-core/internal";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
  parseFoldState,
  serializeFoldState,
} from "@cjhyy/code-shell-core/session-v2";
import { CodexEventTranslator, type CodexCommandOutputChunk } from "./event-translator.js";
import { parseCodexFileChanges } from "./file-changes.js";

const SESSION = "session-codex";
const THREAD = "thread-codex";
const TURN = "turn-codex";
const RUN = "run-host";
const OUTPUT = "item/commandExecution/outputDelta";
const source = (itemId: string) => ({ channel: "externalRuntime" as const, itemId });

function start(turnId = TURN) {
  const chunks: CodexCommandOutputChunk[] = [];
  const translator = new CodexEventTranslator({
    sessionId: SESSION,
    threadId: THREAD,
    onCommandOutput: (chunk) => chunks.push({ ...chunk }),
  });
  const emit = (method: string, fields: Record<string, unknown> = {}) =>
    translator.translate({ method, params: { threadId: THREAD, turnId, ...fields } });
  emit("turn/started", { turn: { id: turnId } });
  return { chunks, emit, translator };
}

/** Fold with a JSON restart of the fold state after every event. */
function fold(events: StreamEvent[]) {
  let state = createFoldState(SESSION);
  const snapshot = createFoldSnapshot();
  let ordinal = 0;
  const all = [
    { type: "session_started", sessionId: SESSION, promptTokens: 0 } as StreamEvent,
    ...events,
  ];
  for (const event of all) {
    applyFoldOps(
      snapshot,
      foldEvent(state, { event: { ...event, runId: RUN }, ordinal: ++ordinal }),
    );
    state = parseFoldState(serializeFoldState(state), SESSION);
  }
  return { state, items: listTurns(snapshot).flatMap((turn) => turn.items) as any[] };
}

const DELTAS = new Set(["text_delta", "thinking_delta", "tool_use_args_delta"]);

/** The journal coalesces adjacent text deltas exactly as production does. */
function journal(events: StreamEvent[]): StreamEvent[] {
  const committed: StreamEvent[] = [];
  const writer = new OutputDeltaJournal({
    commit(batch) {
      committed.push(...(batch as StreamEvent[]));
      return batch.map((_, index) => String(index));
    },
    publish() {},
  });
  for (const event of events) {
    if (DELTAS.has(event.type)) writer.push({ ...event, runId: RUN } as never);
    else {
      writer.flush();
      committed.push(event);
    }
  }
  writer.flush();
  return committed;
}

const command = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "commandExecution",
  command: "printf out",
  cwd: "/work",
  status: "inProgress",
  ...extra,
});

describe("Codex text and reasoning identity", () => {
  test("deltas carry the item id on the external channel; equal text in two items stays two items", () => {
    const { emit } = start();
    const events = [
      ...emit("item/reasoning/summaryTextDelta", { itemId: "rs", delta: "think", summaryIndex: 0 }),
      ...["msg-1", "msg-1", "msg-2"].flatMap((itemId) =>
        emit("item/agentMessage/delta", { itemId, delta: "same" }),
      ),
    ];
    expect(events).toEqual([
      {
        type: "thinking_delta",
        text: "think",
        itemSource: source("rs"),
      },
      ...["msg-1", "msg-1", "msg-2"].map((itemId) => ({
        type: "text_delta" as const,
        text: "same",
        itemSource: source(itemId),
      })),
    ]);
    const rows = fold(journal(events)).items;
    expect(rows.map((row) => [row.type, row.itemId, row.text.text, row.source.channel])).toEqual([
      ["reasoning", "rs", "think", "externalRuntime"],
      ["agentMessage", "msg-1", "samesame", "externalRuntime"],
      ["agentMessage", "msg-2", "same", "externalRuntime"],
    ]);
  });

  test("a delta without an item id is not given a fabricated identity", () => {
    const { emit } = start();
    expect(emit("item/agentMessage/delta", { delta: "anon" })).toEqual([
      { type: "text_delta", text: "anon" },
    ]);
  });

  test("a file-tracker replay followed by the driver replay shows each item once", () => {
    const { emit } = start();
    const tracked: StreamEvent[] = [
      {
        type: "thinking_delta",
        text: "plan",
        itemSource: { channel: "fileTracker", itemId: "rs" },
      },
      { type: "text_delta", text: "answer", itemSource: { channel: "fileTracker", itemId: "msg" } },
    ];
    const driven = [
      ...emit("item/reasoning/textDelta", { itemId: "rs", delta: "plan", contentIndex: 0 }),
      ...emit("item/agentMessage/delta", { itemId: "msg", delta: "answer" }),
    ];
    expect(
      fold([...tracked, ...driven]).items.map((row) => [row.type, row.itemId, row.text.text]),
    ).toEqual([
      ["reasoning", "rs", "plan"],
      ["agentMessage", "msg", "answer"],
    ]);
  });
});

describe("Codex agentMessage completion", () => {
  const completed = (id: string, text?: string) => ({
    item: { id, type: "agentMessage", ...(text !== undefined ? { text } : {}) },
  });

  test("completion adds only the unstreamed suffix and is idempotent", () => {
    const { emit } = start();
    const events = [
      ...emit("item/agentMessage/delta", { itemId: "msg", delta: "Hel" }),
      ...emit("item/completed", completed("msg", "Hello")),
      ...emit("item/completed", completed("msg", "Hello")),
      ...emit("item/agentMessage/delta", { itemId: "msg", delta: "lo" }),
    ];
    expect(events).toEqual([
      {
        type: "text_delta",
        text: "Hel",
        itemSource: source("msg"),
      },
      { type: "text_delta", text: "lo", itemSource: source("msg") },
    ]);
    expect(fold(events).items.map((row) => [row.itemId, row.text.text])).toEqual([
      ["msg", "Hello"],
    ]);
  });

  test("a completion that matches the stream adds nothing", () => {
    const { emit } = start();
    emit("item/agentMessage/delta", { itemId: "msg", delta: "done" });
    expect(emit("item/completed", completed("msg", "done"))).toEqual([]);
  });

  test("a completion delivered alone keeps its text", () => {
    const { emit } = start();
    const events = emit("item/completed", completed("only", "whole reply"));
    expect(events).toEqual([
      {
        type: "text_delta",
        text: "whole reply",
        itemSource: source("only"),
      },
    ]);
    expect(fold(events).items.map((row) => [row.type, row.itemId, row.text.text])).toEqual([
      ["agentMessage", "only", "whole reply"],
    ]);
  });

  test("a completion that disagrees with the stream settles the item to the final text", () => {
    const { emit } = start();
    const events = [
      ...emit("item/agentMessage/delta", { itemId: "msg", delta: "draft" }),
      ...emit("item/completed", completed("msg", "final")),
    ];
    expect(events.at(-1)).toEqual({
      type: "assistant_message",
      message: { role: "assistant", content: [{ type: "text", text: "final" }] },
      itemSource: source("msg"),
    });
    expect(fold(events).items.map((row) => [row.itemId, row.text.text])).toEqual([
      ["msg", "final"],
    ]);
  });

  test("completions of a finished turn and items without text stay silent", () => {
    const { emit } = start();
    expect(emit("item/completed", completed("empty"))).toEqual([]);
    emit("turn/completed", { turn: { id: TURN, status: "completed" } });
    expect(emit("item/completed", completed("late", "late text"))).toEqual([]);
  });
});

describe("Codex tool presentation", () => {
  test("start and result carry the shared table's type, the real call id and the external channel", () => {
    const { emit } = start();
    const started = emit("item/started", { item: command("cmd-1") });
    expect(started).toEqual([
      {
        type: "tool_use_start",
        toolCall: {
          id: "cmd-1",
          toolName: "commandExecution",
          args: { command: "printf out", cwd: "/work" },
          presentation: "commandExecution",
        },
        itemSource: source("cmd-1"),
      },
    ]);
    const output = "x".repeat(70_000);
    const ended = emit("item/completed", {
      item: command("cmd-1", { status: "completed", aggregatedOutput: output }),
    });
    expect(ended).toEqual([
      {
        type: "tool_result",
        result: {
          id: "cmd-1",
          toolName: "commandExecution",
          presentation: "commandExecution",
          result: output,
        },
        itemSource: source("cmd-1"),
      },
    ]);
  });

  test("results seen without a start keep their type, MCP keeps its server", () => {
    const { emit } = start();
    const types = [
      "commandExecution",
      "fileChange",
      "webSearch",
      "mcpToolCall",
      "dynamicToolCall",
      "imageView",
    ];
    const events = types.flatMap((type, index) =>
      emit("item/completed", {
        item: {
          id: `tool-${index}`,
          type,
          status: "completed",
          output: "out",
          ...(type === "mcpToolCall" ? { server: "docs", tool: "lookup" } : {}),
        },
      }),
    );
    expect(
      events.map((event) => event.type === "tool_result" && event.result.presentation),
    ).toEqual([
      "commandExecution",
      "fileChange",
      "webSearch",
      "mcpToolCall",
      "toolCall",
      "toolCall",
    ]);
    expect(fold(events).items.map((row) => [row.itemId, row.type, row.status])).toEqual(
      types.map((_, index) => [
        `tool-${index}`,
        ["commandExecution", "fileChange", "webSearch", "mcpToolCall", "toolCall", "toolCall"][
          index
        ],
        "completed",
      ]),
    );
    const mcp = emit("item/started", {
      item: { id: "mcp-live", type: "mcpToolCall", server: "docs", tool: "lookup", arguments: {} },
    });
    expect(mcp[0]).toMatchObject({
      type: "tool_use_start",
      toolCall: { toolName: "mcp__docs__lookup", serverName: "docs", presentation: "mcpToolCall" },
    });
    expect(fold(mcp).items[0]).toMatchObject({ type: "mcpToolCall", server: "docs" });
  });

  test("a sub-agent call without Core lifecycle events stays a visible generic tool", () => {
    const { emit } = start();
    const events = [
      ...emit("item/started", {
        item: { id: "collab", type: "collabAgentToolCall", tool: "spawnAgent", prompt: "go" },
      }),
      ...emit("item/completed", {
        item: { id: "collab", type: "collabAgentToolCall", status: "completed", result: "ok" },
      }),
    ];
    expect(fold(events).items.map((row) => [row.itemId, row.type, row.status])).toEqual([
      ["collab", "toolCall", "completed"],
    ]);
  });

  test("fileChange keeps every file's raw diff; failures and nonzero exits stay errors", () => {
    const { emit } = start();
    const changes = [
      { path: "a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
      { path: "new.ts", kind: { type: "add" }, diff: "one\ntwo\n" },
    ];
    const [patch] = emit("item/completed", {
      item: { id: "patch", type: "fileChange", status: "completed", changes },
    });
    expect(patch).toMatchObject({ type: "tool_result", result: { presentation: "fileChange" } });
    const raw = patch!.type === "tool_result" ? patch.result.result : undefined;
    expect(parseCodexFileChanges(raw)?.map((file) => file.diff)).toEqual(
      changes.map((change) => change.diff),
    );
    // The same change list, structured once, so a history reader needs no Codex parser.
    expect(patch!.type === "tool_result" && patch.result.fileChanges).toEqual([
      {
        path: "a.ts",
        status: "modified",
        diff: changes[0]!.diff,
        diffFormat: "unified",
        added: 1,
        removed: 1,
      },
      {
        path: "new.ts",
        status: "added",
        diff: changes[1]!.diff,
        diffFormat: "content",
        added: 2,
        removed: 0,
      },
    ]);
    const [exit] = emit("item/completed", {
      item: command("exit", { status: "completed", aggregatedOutput: "boom", exitCode: 2 }),
    });
    const [failed] = emit("item/completed", {
      item: { id: "web", type: "webSearch", status: "failed", query: "q" },
    });
    expect(exit).toMatchObject({
      result: { result: "boom", error: "Command exited with code 2.", isError: true },
    });
    expect(failed).toMatchObject({ result: { error: "webSearch failed.", isError: true } });
    const rows = fold([patch!, exit!, failed!]).items;
    expect(rows.map((row) => [row.itemId, row.type, row.status])).toEqual([
      ["patch", "fileChange", "completed"],
      ["exit", "commandExecution", "failed"],
      ["web", "webSearch", "failed"],
    ]);
  });

  test("bridge-owned calls still produce nothing", () => {
    const { emit } = start();
    const item = { id: "host", type: "mcpToolCall", server: "codeshell_tools", tool: "Read" };
    expect(emit("item/started", { item })).toEqual([]);
    expect(emit("item/completed", { item: { ...item, status: "completed", result: "x" } })).toEqual(
      [],
    );
  });

  test("a sensitive result is still withheld before the fold", () => {
    const { emit } = start();
    const [event] = emit("item/completed", {
      item: command("secret", { status: "completed", aggregatedOutput: "token-body" }),
    });
    if (event?.type !== "tool_result") throw new Error("expected a result");
    const sensitive = { ...event, result: { ...event.result, sensitive: true as const } };
    const row = fold([sensitive]).items[0];
    expect(row).toMatchObject({ itemId: "secret", withheld: true });
    expect(JSON.stringify(row)).not.toContain("token-body");
  });
});

describe("Codex command output", () => {
  test("only open, visible commands of the active turn on this thread stream, offsets in UTF-16 units", () => {
    const { chunks, emit } = start();
    const opened = [
      ...emit("item/started", { item: command("a") }),
      ...emit("item/started", { item: command("b") }),
    ];
    emit("item/started", { item: { id: "patch", type: "fileChange", changes: [] } });
    emit("item/started", {
      item: { id: "host", type: "mcpToolCall", server: "codeshell_tools", tool: "Bash" },
    });
    const sent: StreamEvent[] = [];
    const out = (itemId: string, delta: unknown, extra: Record<string, unknown> = {}) =>
      sent.push(...emit(OUTPUT, { itemId, delta, ...extra }));
    out("a", "🚲");
    out("b", "x");
    out("a", "n", { threadId: "other-thread" });
    out("a", "n", { threadId: undefined });
    out("a", "n", { turnId: "other-turn" });
    out("a", "n", { turnId: undefined });
    out("missing", "n");
    out("patch", "n");
    out("host", "n");
    out("a", 7);
    out("a", "");
    out("a", "中");
    emit("item/started", { item: command("a") });
    out("a", "!");
    emit("item/completed", {
      item: command("a", { status: "completed", aggregatedOutput: "🚲中!", exitCode: 0 }),
    });
    out("a", "after");
    out("b", "y");
    emit("turn/completed", { turn: { id: TURN, status: "completed" } });
    out("b", "late");
    expect(sent).toEqual([]);
    expect(chunks).toEqual([
      { threadId: THREAD, turnId: TURN, itemId: "a", offset: 0, delta: "🚲" },
      { threadId: THREAD, turnId: TURN, itemId: "b", offset: 0, delta: "x" },
      { threadId: THREAD, turnId: TURN, itemId: "a", offset: 2, delta: "中" },
      { threadId: THREAD, turnId: TURN, itemId: "a", offset: 3, delta: "!" },
      { threadId: THREAD, turnId: TURN, itemId: "b", offset: 1, delta: "y" },
    ]);
    expect(opened).toHaveLength(2);
  });

  test("an error or a new turn ends the previous turn's streams", () => {
    const first = start();
    first.emit("item/started", { item: command("a") });
    first.emit("error", { error: { message: "boom" } });
    first.emit(OUTPUT, { itemId: "a", delta: "late" });
    expect(first.chunks).toEqual([]);

    const second = start("turn-1");
    second.emit("item/started", { item: command("a") });
    second.emit(OUTPUT, { itemId: "a", delta: "one" });
    second.translator.translate({
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "turn-2" } },
    });
    second.translator.translate({
      method: OUTPUT,
      params: { threadId: THREAD, turnId: "turn-2", itemId: "a", delta: "stale" },
    });
    expect(second.chunks.map((chunk) => chunk.delta)).toEqual(["one"]);
  });

  test("output never becomes text, arguments or a second result", () => {
    const { chunks, emit } = start();
    const events = [
      ...emit("item/started", { item: command("a") }),
      ...emit(OUTPUT, { itemId: "a", delta: "partial" }),
      ...emit("item/completed", {
        item: command("a", { status: "completed", aggregatedOutput: "partial" }),
      }),
    ];
    expect(events.map((event) => event.type)).toEqual(["tool_use_start", "tool_result"]);
    expect(chunks).toHaveLength(1);
    const rows = fold([...events, ...events]).items;
    expect(rows.map((row) => [row.type, row.itemId, row.status, row.result.text])).toEqual([
      ["commandExecution", "a", "completed", "partial"],
    ]);
    expect(rows[0].args.value).toEqual({ command: "printf out", cwd: "/work" });
  });

  test("a throwing consumer does not break translation", () => {
    const translator = new CodexEventTranslator({
      sessionId: SESSION,
      threadId: THREAD,
      onCommandOutput: () => {
        throw new Error("consumer failed");
      },
    });
    const emit = (method: string, fields: Record<string, unknown> = {}) =>
      translator.translate({ method, params: { threadId: THREAD, turnId: TURN, ...fields } });
    emit("turn/started", { turn: { id: TURN } });
    emit("item/started", { item: command("a") });
    expect(emit(OUTPUT, { itemId: "a", delta: "x" })).toEqual([]);
    expect(emit("item/agentMessage/delta", { itemId: "m", delta: "ok" })).toHaveLength(1);
  });
});

describe("Codex command settlement", () => {
  const settled = (id: string, exitCode: number | null, extra: Record<string, unknown> = {}) =>
    command(id, {
      status: exitCode === 0 ? "completed" : "failed",
      exitCode,
      durationMs: 12,
      aggregatedOutput: "output",
      ...extra,
    });

  test.each([0, 2])("exit code %i and duration stay out of the arguments", (exitCode) => {
    const { emit } = start();
    const events = [
      ...emit("item/started", { item: command("c", { exitCode: null, durationMs: null }) }),
      ...emit("item/completed", { item: settled("c", exitCode) }),
    ];
    expect(events.map((event) => event.type)).toEqual(["tool_use_start", "tool_result"]);
    expect(events[0]).toMatchObject({
      toolCall: { args: { command: "printf out", cwd: "/work" } },
    });
    const result = events[1]!.type === "tool_result" ? events[1]!.result : undefined;
    expect(result?.result).toBe("output");
    expect(result?.isError === true).toBe(exitCode !== 0);
    if (exitCode) expect(result?.error).toBe("Command exited with code 2.");
    const [row] = fold(events).items;
    expect(row.args.value).toEqual({ command: "printf out", cwd: "/work" });
    expect(row.status).toBe(exitCode === 0 ? "completed" : "failed");
  });

  test("an argument that only settles at completion is still reported once", () => {
    const { emit } = start();
    const events = [
      ...emit("item/started", { item: command("c") }),
      ...emit("item/completed", { item: settled("c", 0, { command: "printf changed" }) }),
    ];
    expect(events.filter((event) => event.type === "tool_use_args_delta")).toEqual([
      {
        type: "tool_use_args_delta",
        toolCallId: "c",
        args: { command: "printf changed", cwd: "/work" },
        itemSource: source("c"),
      },
    ]);
    expect(fold(events).items[0].args.value.command).toBe("printf changed");
  });

  test.each([true, false])(
    "a completed command stays completed when its start is replayed (seen start: %p)",
    (seenStart) => {
      const { chunks, emit } = start();
      const events: StreamEvent[] = [];
      if (seenStart) {
        events.push(...emit("item/started", { item: command("c") }));
        emit(OUTPUT, { itemId: "c", delta: "out" });
      }
      events.push(...emit("item/completed", { item: settled("c", 0) }));
      const before = chunks.length;
      const replayed = emit("item/started", { item: command("c") });
      emit(OUTPUT, { itemId: "c", delta: "late" });
      events.push(...emit("item/started", { item: command("next") }));
      emit(OUTPUT, { itemId: "next", delta: "fresh" });
      expect(replayed).toEqual([]);
      expect(chunks.slice(before)).toEqual([
        { threadId: THREAD, turnId: TURN, itemId: "next", offset: 0, delta: "fresh" },
      ]);
      expect(fold([...events, ...replayed]).items.map((row) => [row.itemId, row.status])).toEqual([
        ["c", "completed"],
        ["next", "inProgress"],
      ]);
    },
  );

  test("the next turn may reuse a completed command id", () => {
    const { chunks, translator } = start("turn-1");
    const emit = (turnId: string, method: string, fields: Record<string, unknown> = {}) =>
      translator.translate({ method, params: { threadId: THREAD, turnId, ...fields } });
    emit("turn-1", "item/completed", { item: settled("c", 0) });
    emit("turn-1", "turn/completed", { turn: { id: "turn-1", status: "completed" } });
    emit("turn-2", "turn/started", { turn: { id: "turn-2" } });
    expect(emit("turn-2", "item/started", { item: command("c") })).toHaveLength(1);
    emit("turn-2", OUTPUT, { itemId: "c", delta: "again" });
    expect(chunks).toEqual([
      { threadId: THREAD, turnId: "turn-2", itemId: "c", offset: 0, delta: "again" },
    ]);
  });
});

describe("Codex settled commands within one long turn", () => {
  test("every command settled in the turn stays closed, however far back", () => {
    const { chunks, emit } = start();
    const ids = Array.from({ length: 600 }, (_, j) => `job-${j}`);
    for (const id of ids) {
      emit("item/started", { item: command(id) });
      emit("item/completed", { item: command(id, { status: "completed", exitCode: 0 }) });
    }
    for (const id of ["job-0", "job-1", "job-256", "job-300", "job-599"]) {
      expect(emit("item/started", { item: command(id) })).toEqual([]);
      emit(OUTPUT, { itemId: id, delta: "late" });
    }
    expect(emit("item/started", { item: command("fresh") })).toHaveLength(1);
    emit(OUTPUT, { itemId: "fresh", delta: "new" });
    expect(chunks).toEqual([
      { threadId: THREAD, turnId: TURN, itemId: "fresh", offset: 0, delta: "new" },
    ]);
  });

  test("replays never take one of the 64 live stream slots", () => {
    const { chunks, emit } = start();
    for (let j = 0; j < 320; j++) {
      emit("item/started", { item: command(`old-${j}`) });
      emit("item/completed", { item: command(`old-${j}`, { status: "completed" }) });
    }
    for (let j = 0; j < 64; j++) {
      emit("item/started", { item: command(`old-${j}`) });
      emit(OUTPUT, { itemId: `old-${j}`, delta: "late" });
    }
    for (let j = 0; j < 65; j++) {
      emit("item/started", { item: command(`live-${j}`) });
      emit(OUTPUT, { itemId: `live-${j}`, delta: "L" });
    }
    expect(chunks.map((chunk) => chunk.itemId)).toEqual(
      Array.from({ length: 64 }, (_, j) => `live-${j}`),
    );
    emit("item/completed", { item: command("live-0", { status: "completed" }) });
    emit("item/started", { item: command("live-65") });
    emit(OUTPUT, { itemId: "live-65", delta: "L" });
    expect(chunks.at(-1)?.itemId).toBe("live-65");
  });
});

describe("Codex terminals that name another turn", () => {
  test.each([
    ["completed", "turn/completed", { turn: { id: "earlier", status: "completed" } }],
    ["interrupted", "turn/completed", { turn: { id: "earlier", status: "interrupted" } }],
    ["error", "error", { turnId: "earlier", willRetry: false, error: { message: "prior" } }],
  ] as const)("a %s terminal of another turn leaves the live turn intact", (_, method, fields) => {
    const { chunks, emit, translator } = start();
    emit("item/started", { item: command("done") });
    emit("item/completed", { item: command("done", { status: "completed" }) });
    emit("item/started", { item: command("a") });
    emit(OUTPUT, { itemId: "a", delta: "one" });
    expect(translator.translate({ method, params: { threadId: THREAD, ...fields } })).toEqual([]);
    expect(emit("item/started", { item: command("done") })).toEqual([]);
    emit(OUTPUT, { itemId: "a", delta: "two" });
    expect(chunks.map((chunk) => [chunk.offset, chunk.delta])).toEqual([
      [0, "one"],
      [3, "two"],
    ]);
    expect(emit("turn/completed", { turn: { id: TURN, status: "completed" } })).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
    // The other turn was tombstoned: its own late start cannot reactivate it.
    expect(
      translator.translate({
        method: "turn/started",
        params: { threadId: THREAD, turn: { id: "earlier" } },
      }),
    ).toEqual([]);
  });

  test("a terminal without a turn id still ends the live turn", () => {
    const { chunks, emit, translator } = start();
    emit("item/started", { item: command("a") });
    expect(
      translator.translate({
        method: "turn/completed",
        params: { threadId: THREAD, turn: { status: "completed" } },
      }),
    ).toEqual([{ type: "turn_complete", reason: "completed" }]);
    emit(OUTPUT, { itemId: "a", delta: "late" });
    expect(chunks).toEqual([]);
  });

  test("the next turn started on the same translator is still accepted", () => {
    const { chunks, translator } = start();
    const next = translator.translate({
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "turn-next" } },
    });
    expect(next.map((event) => event.type)).toEqual(["stream_request_start"]);
    translator.translate({
      method: "item/started",
      params: { threadId: THREAD, turnId: "turn-next", item: command("a") },
    });
    translator.translate({
      method: OUTPUT,
      params: { threadId: THREAD, turnId: "turn-next", itemId: "a", delta: "x" },
    });
    expect(chunks.map((chunk) => chunk.turnId)).toEqual(["turn-next"]);
  });
});
