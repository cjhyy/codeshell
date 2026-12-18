/**
 * Claude Code identity for Session items: text and reasoning by API message id
 * plus the original content-block index, tools by `tool_use` id, argument
 * fragments and stops by message scope and index. Frame UUIDs identify frames,
 * never messages. Results run through the real output-delta journal and fold.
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
import { ClaudeEventTranslator } from "./event-translator.js";
import { ClaudeResumeText } from "./resume-text.js";

const SESSION = "session-claude";
const RUN = "run-host";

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
  return listTurns(snapshot).flatMap((turn) => turn.items) as any[];
}

const DELTAS = new Set(["text_delta", "thinking_delta", "tool_use_args_delta"]);

/** Deltas go through the journal; any other event flushes it first, as in production. */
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

function stream() {
  const translator = new ClaudeEventTranslator({ sessionId: SESSION });
  let frame = 0;
  const raw = (type: string, fields: Record<string, unknown> = {}, parent: string | null = null) =>
    translator.translate({
      type: "stream_event",
      uuid: `frame-${++frame}`,
      session_id: "cli",
      parent_tool_use_id: parent,
      event: { type, ...fields },
    });
  return { translator, raw };
}

const source = (itemId: string, blockIndex?: number) => ({
  channel: "externalRuntime" as const,
  itemId,
  ...(blockIndex !== undefined ? { blockIndex } : {}),
});

describe("Claude direct stream identity", () => {
  test("blocks keep message id and original index across differing frame uuids", () => {
    const { raw } = stream();
    raw("message_start", { message: { id: "msg-a", role: "assistant" } });
    const events: StreamEvent[] = [];
    const types = ["thinking", "text", "redacted_thinking", "tool_use", "text"];
    for (const [index, type] of types.entries()) {
      events.push(
        ...raw("content_block_start", {
          index,
          content_block: type === "tool_use" ? { type, id: "tool-3", name: "Read" } : { type },
        }),
      );
      if (type === "thinking")
        events.push(
          ...raw("content_block_delta", {
            index,
            delta: { type: "thinking_delta", thinking: "t" },
          }),
        );
      if (type === "text")
        for (const text of ["same", " text"])
          events.push(
            ...raw("content_block_delta", { index, delta: { type: "text_delta", text } }),
          );
      events.push(...raw("content_block_stop", { index }));
    }
    expect(events.filter((event) => event.type === "text_delta")).toEqual([
      { type: "text_delta", text: "same", itemSource: source("msg-a", 1) },
      { type: "text_delta", text: " text", itemSource: source("msg-a", 1) },
      { type: "text_delta", text: "same", itemSource: source("msg-a", 4) },
      { type: "text_delta", text: " text", itemSource: source("msg-a", 4) },
    ]);
    expect(fold(journal(events)).map((row) => [row.itemId, row.type, row.text?.text])).toEqual([
      ["msg-a:block:0", "reasoning", "t"],
      ["msg-a:block:1", "agentMessage", "same text"],
      ["tool-3", "fileRead", undefined],
      ["msg-a:block:4", "agentMessage", "same text"],
    ]);
  });

  test("a later message reuses indexes without joining the earlier one", () => {
    const { raw } = stream();
    const events: StreamEvent[] = [];
    for (const id of ["msg-1", "msg-2"]) {
      events.push(...raw("message_start", { message: { id } }));
      events.push(...raw("content_block_start", { index: 0, content_block: { type: "text" } }));
      events.push(
        ...raw("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hi" } }),
      );
      events.push(...raw("content_block_stop", { index: 0 }));
    }
    expect(fold(journal(events)).map((row) => [row.itemId, row.text.text])).toEqual([
      ["msg-1:block:0", "hi"],
      ["msg-2:block:0", "hi"],
    ]);
  });

  test("frames without a message id or block index get no fabricated identity", () => {
    const { raw, translator } = stream();
    expect(
      raw("content_block_delta", { index: 0, delta: { type: "text_delta", text: "a" } }),
    ).toEqual([{ type: "text_delta", text: "a" }]);
    raw("message_start", { message: {} });
    expect(
      raw("content_block_delta", { index: 0, delta: { type: "text_delta", text: "b" } }),
    ).toEqual([{ type: "text_delta", text: "b" }]);
    raw("message_start", { message: { id: "msg" } });
    expect(raw("content_block_delta", { delta: { type: "text_delta", text: "c" } })).toEqual([
      { type: "text_delta", text: "c" },
    ]);
    translator.beginTurn();
    expect(
      raw("content_block_delta", { index: 0, delta: { type: "text_delta", text: "d" } }),
    ).toEqual([{ type: "text_delta", text: "d" }]);
  });

  test("argument fragments and stops follow message, parent and index, never the last tool", () => {
    const { raw } = stream();
    raw("message_start", { message: { id: "root-msg" } });
    raw("message_start", { message: { id: "child-msg" } }, "task-1");
    const events: StreamEvent[] = [];
    const open = (index: number, id: string, name: string, parent: string | null = null) =>
      events.push(
        ...raw(
          "content_block_start",
          { index, content_block: { type: "tool_use", id, name, input: {} } },
          parent,
        ),
      );
    const part = (index: number, json: string, parent: string | null = null) =>
      events.push(
        ...raw(
          "content_block_delta",
          { index, delta: { type: "input_json_delta", partial_json: json } },
          parent,
        ),
      );
    const stop = (index: number, parent: string | null = null) =>
      events.push(...raw("content_block_stop", { index }, parent));
    open(1, "read-1", "Read");
    open(2, "bridge", "mcp__codeshell_tools__Read");
    open(3, "grep-3", "Grep");
    open(1, "child-read", "Read", "task-1");
    part(3, '{"pattern":');
    part(1, '{"file_path":');
    part(2, '{"secret":1}');
    part(1, '{"file_path":', "task-1");
    part(1, '"x"}', "task-1");
    part(3, '"p"}');
    part(1, '"a.ts"}');
    stop(3);
    stop(2);
    stop(1, "task-1");
    stop(1);
    const args = events.filter((event) => event.type === "tool_use_args_delta");
    expect(args).toEqual([
      {
        type: "tool_use_args_delta",
        toolCallId: "grep-3",
        args: { pattern: "p" },
        itemSource: source("grep-3"),
      },
      {
        type: "tool_use_args_delta",
        toolCallId: "child-read",
        args: { file_path: "x" },
        itemSource: source("child-read"),
      },
      {
        type: "tool_use_args_delta",
        toolCallId: "read-1",
        args: { file_path: "a.ts" },
        itemSource: source("read-1"),
      },
    ]);
    expect(events.some((event) => JSON.stringify(event).includes("bridge"))).toBe(false);
  });

  test("an index from a superseded message cannot reach the new message's tool", () => {
    const { raw } = stream();
    raw("message_start", { message: { id: "m1" } });
    raw("content_block_start", {
      index: 0,
      content_block: { type: "tool_use", id: "old", name: "Read" },
    });
    raw("content_block_delta", {
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"a":' },
    });
    raw("message_start", { message: { id: "m2" } });
    raw("content_block_start", {
      index: 0,
      content_block: { type: "tool_use", id: "new", name: "Read" },
    });
    raw("content_block_delta", {
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"b":2}' },
    });
    expect(raw("content_block_stop", { index: 0 })).toEqual([
      { type: "tool_use_args_delta", toolCallId: "new", args: { b: 2 }, itemSource: source("new") },
    ]);
  });

  test("tool types come from the shared table; spawn and todo tools stay visible", () => {
    const { raw, translator } = stream();
    raw("message_start", { message: { id: "msg" } });
    const names = [
      "Read",
      "Edit",
      "Bash",
      "Grep",
      "WebFetch",
      "mcp__other__read",
      "mcp__codeshell_tools__Read",
      "Task",
      "TodoWrite",
      "Custom",
    ];
    const starts = names.flatMap((name, index) =>
      raw("content_block_start", {
        index,
        content_block: { type: "tool_use", name, id: `call-${index}`, input: {} },
      }),
    );
    const results = translator.translate({
      type: "user",
      message: {
        content: names.map((_, index) => ({
          type: "tool_result",
          tool_use_id: `call-${index}`,
          content: [{ type: "text", text: `out-${index}` }],
          ...(index === 2 ? { is_error: true } : {}),
        })),
      },
    });
    expect(results).toHaveLength(names.length - 1);
    expect(results[0]).toEqual({
      type: "tool_result",
      result: { id: "call-0", toolName: "Read", presentation: "fileRead", result: "out-0" },
      itemSource: source("call-0"),
    });
    const rows = fold([...starts, ...results]);
    expect(rows.map((row) => [row.itemId, row.type, row.status, row.result?.text])).toEqual([
      ["call-0", "fileRead", "completed", "out-0"],
      ["call-1", "fileChange", "completed", "out-1"],
      ["call-2", "commandExecution", "failed", "out-2"],
      ["call-3", "search", "completed", "out-3"],
      ["call-4", "webSearch", "completed", "out-4"],
      ["call-5", "mcpToolCall", "completed", "out-5"],
      ["call-7", "toolCall", "completed", "out-7"],
      ["call-8", "toolCall", "completed", "out-8"],
      ["call-9", "toolCall", "completed", "out-9"],
    ]);
  });

  test("a result without its start still has the table type when the name is known", () => {
    const { translator } = stream();
    const [event] = translator.translate({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "orphan", content: "x" }] },
    });
    expect(event).toEqual({
      type: "tool_result",
      result: { id: "orphan", toolName: "unknown", presentation: "toolCall", result: "x" },
      itemSource: source("orphan"),
    });
  });
});

describe("Claude resume text identity", () => {
  const take = (resume: ClaudeResumeText, final = false, result?: string) =>
    resume.take(final, result).map((piece) => [piece.text, piece.itemSource]);

  test("a whole content array releases each text block with its original index", () => {
    const resume = new ClaudeResumeText();
    resume.observe({
      type: "assistant",
      uuid: "whole",
      message: {
        id: "msg-a",
        content: [
          { type: "text", text: "same" },
          { type: "tool_use", name: "Read", id: "tool" },
          { type: "text", text: "same" },
        ],
      },
    });
    expect(take(resume, true)).toEqual([
      ["same", source("msg-a", 0)],
      ["same", source("msg-a", 2)],
    ]);
  });

  test("raw frames, single-block envelopes and replays keep message and index", () => {
    const resume = new ClaudeResumeText();
    const frame = (uuid: string, event: Record<string, unknown>) =>
      resume.observe({ type: "stream_event", uuid, event });
    frame("f1", { type: "message_start", message: { id: "msg-r" } });
    frame("f2", { type: "content_block_start", index: 0, content_block: { type: "thinking" } });
    frame("f3", { type: "content_block_stop", index: 0 });
    frame("f4", {
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    });
    frame("f5", {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "Hi " },
    });
    expect(take(resume)).toEqual([["Hi ", source("msg-r", 1)]]);
    expect(
      frame("f5", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Hi " },
      }),
    ).toBe(false);
    resume.observe({
      type: "assistant",
      uuid: "env-1",
      message: { id: "msg-r", content: [{ type: "text", text: "Hi there" }] },
    });
    frame("f6", { type: "content_block_stop", index: 1 });
    frame("f7", { type: "message_stop" });
    expect(take(resume)).toEqual([["there", source("msg-r", 1)]]);
    frame("f8", { type: "message_start", message: { id: "msg-s" } });
    frame("f9", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    frame("f10", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "next" },
    });
    resume.observe({
      type: "assistant",
      uuid: "env-2",
      message: { id: "msg-s", content: [{ type: "text", text: "next" }] },
    });
    expect(take(resume, true)).toEqual([["next", source("msg-s", 0)]]);
    expect(
      resume.observe({ type: "assistant", uuid: "env-3", message: { id: "msg-r", content: [] } }),
    ).toBe(false);
  });

  test("standalone envelopes without frames count their blocks in order", () => {
    const resume = new ClaudeResumeText();
    const envelope = (uuid: string, block: Record<string, unknown>) =>
      resume.observe({ type: "assistant", uuid, message: { id: "msg-u", content: [block] } });
    envelope("u1", { type: "text", text: "one" });
    envelope("u2", { type: "tool_use", id: "t", name: "Read" });
    envelope("u3", { type: "text", text: "one" });
    expect(take(resume, true)).toEqual([
      ["one", source("msg-u", 0)],
      ["one", source("msg-u", 2)],
    ]);
  });

  test("a record without any message id gets no message identity, except a complete record's own uuid", () => {
    const anonymous = new ClaudeResumeText();
    anonymous.observe({
      type: "stream_event",
      uuid: "f1",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } },
    });
    expect(take(anonymous, true)).toEqual([["x", undefined]]);
    const whole = new ClaudeResumeText();
    whole.observe({
      type: "assistant",
      uuid: "record-uuid",
      message: {
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    });
    expect(take(whole, true)).toEqual([
      ["a", source("record-uuid", 0)],
      ["b", source("record-uuid", 1)],
    ]);
  });

  test("a result substitutes only a lone raw fragment and keeps that fragment's identity", () => {
    const resume = new ClaudeResumeText();
    resume.observe({
      type: "stream_event",
      uuid: "f1",
      event: { type: "message_start", message: { id: "m" } },
    });
    resume.observe({
      type: "stream_event",
      uuid: "f2",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
    });
    expect(take(resume, true, "partial reply")).toEqual([["partial reply", source("m", 0)]]);
    expect(resume.hasPublished).toBe(true);
  });

  test("complete records without an API id are separate messages keyed by their uuid", () => {
    const resume = new ClaudeResumeText();
    const record = (uuid: string, content: Record<string, unknown>[]) =>
      resume.observe({ type: "assistant", uuid, message: { role: "assistant", content } });
    const text = { type: "text", text: "same" };
    expect(record("one", [text])).toBe(true);
    expect(record("two", [text])).toBe(true);
    expect(record("one", [text])).toBe(false);
    record("three", [{ type: "thinking", thinking: "t" }, text]);
    record("four", [{ type: "tool_use", id: "t", name: "Read" }, text, text]);
    expect(take(resume, true)).toEqual([
      ["same", source("one", 0)],
      ["same", source("two", 0)],
      ["same", source("three", 1)],
      ["same", source("four", 1)],
      ["same", source("four", 2)],
    ]);
  });

  test("a record without an id never takes over an identified or raw message", () => {
    const resume = new ClaudeResumeText();
    const frame = (uuid: string, event: Record<string, unknown>) =>
      resume.observe({ type: "stream_event", uuid, event });
    resume.observe({
      type: "assistant",
      uuid: "rec",
      message: { content: [{ type: "text", text: "first" }] },
    });
    frame("f1", { type: "message_start", message: { id: "m" } });
    frame("f2", { type: "content_block_start", index: 0, content_block: { type: "text" } });
    frame("f3", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "ra" },
    });
    resume.observe({
      type: "assistant",
      uuid: "env",
      message: { content: [{ type: "text", text: "raw" }] },
    });
    frame("f4", { type: "content_block_stop", index: 0 });
    frame("f5", { type: "message_stop" });
    resume.observe({
      type: "assistant",
      uuid: "rec-2",
      message: { id: "msg-n", content: [{ type: "text", text: "named" }] },
    });
    expect(take(resume, true)).toEqual([
      ["first", source("rec", 0)],
      ["raw", source("m", 0)],
      ["named", source("msg-n", 0)],
    ]);
  });

  test("a result never collapses several raw blocks into one unidentified piece", () => {
    for (const id of ["m", undefined]) {
      const resume = new ClaudeResumeText();
      let n = 0;
      const frame = (event: Record<string, unknown>) =>
        resume.observe({ type: "stream_event", uuid: `f${++n}`, event });
      frame({ type: "message_start", message: id ? { id } : {} });
      for (const [index, text] of ["one", "two"].entries()) {
        frame({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
        frame({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
        frame({ type: "content_block_stop", index });
      }
      frame({ type: "message_stop" });
      expect(take(resume, true, "onetwo")).toEqual([
        ["one", id ? source(id, 0) : undefined],
        ["two", id ? source(id, 1) : undefined],
      ]);
      expect(resume.incomplete).toBe(false);
    }
  });

  test("a lost buffer releases nothing and reports incomplete", () => {
    const resume = new ClaudeResumeText();
    const frame = (uuid: string, event: Record<string, unknown>) =>
      resume.observe({ type: "stream_event", uuid, event });
    frame("f1", { type: "message_start", message: { id: "m" } });
    frame("f2", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    frame("f3", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "one" },
    });
    expect(take(resume)).toEqual([["one", source("m", 0)]]);
    resume.observe({
      type: "assistant",
      uuid: "b",
      message: { id: "m", content: [{ type: "text", text: "two" }] },
    });
    expect(take(resume, true)).toEqual([]);
    expect(resume.incomplete).toBe(true);
  });
});
