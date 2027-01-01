/**
 * Both production inputs of the Claude runtime — a direct stream and a proved
 * resume — publish text with the CLI message id and original block index,
 * driven by a FAKE `claude` executable. Never run the real CLI here.
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import { ClaudeCodeRuntime } from "./runtime.js";

const dirs: string[] = [];
const runtimes: ClaudeCodeRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeClaude(body: string, { init = true, result = "" } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-claude-items-"));
  dirs.push(dir);
  const command = join(dir, "claude.mjs");
  writeFileSync(
    command,
    `#!${process.execPath}
const send = (record) => console.log(JSON.stringify({ session_id: "root", ...record }));
let n = 0;
const frame = (type, fields, parent = null) =>
  send({ type: "stream_event", uuid: "frame-" + ++n, parent_tool_use_id: parent, event: { type, ...fields } });
${init ? 'send({ type: "system", subtype: "init" });' : ""}
${body}
send({ type: "result", subtype: "success"${result ? `, result: ${JSON.stringify(result)}` : ""} });
`,
  );
  chmodSync(command, 0o755);
  return command;
}

/** One message: equal text in blocks 0 and 2 around a Read call at block 1. */
const MESSAGE = `
frame("message_start", { message: { id: "msg-1" } });
frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "same" } });
frame("content_block_stop", { index: 0 });
frame("content_block_start", { index: 1, content_block: { type: "tool_use", id: "read-1", name: "Read", input: {} } });
frame("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"file_path":"a"}' } });
frame("content_block_stop", { index: 1 });
frame("content_block_start", { index: 2, content_block: { type: "text", text: "" } });
frame("content_block_delta", { index: 2, delta: { type: "text_delta", text: "same" } });
frame("content_block_stop", { index: 2 });
send({ type: "assistant", uuid: "env", message: { id: "msg-1", content: [
  { type: "text", text: "same" },
  { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "a" } },
  { type: "text", text: "same" },
] } });
frame("message_stop", {});
send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read-1", content: "body" }] } });
`;

const at = (blockIndex: number) => ({
  channel: "externalRuntime" as const,
  itemId: "msg-1",
  blockIndex,
});

async function run(
  resume: boolean,
  body = MESSAGE,
  options: Parameters<typeof fakeClaude>[1] = {},
): Promise<StreamEvent[]> {
  const runtime = new ClaudeCodeRuntime({
    cwd: process.cwd(),
    businessSessionId: "sess-claude-items",
    bridge: {
      url: "http://127.0.0.1:9/mcp",
      token: "fake-token",
      tokenEnvVar: "CODESHELL_FAKE_BRIDGE_TOKEN",
      close: async () => {},
    },
    exposedToolNames: [],
    command: fakeClaude(body, options),
    ...(resume ? { resumeRuntimeSessionId: "root" } : {}),
  });
  runtimes.push(runtime);
  const events: StreamEvent[] = [];
  await (
    await runtime.send({ text: "go" }, (event) => events.push(event))
  ).done;
  return events;
}

test.each([
  ["direct", false],
  ["resumed", true],
])("a %s stream keeps message and block identity for text and tools", async (_, resume) => {
  const events = await run(resume as boolean);
  expect(events.filter((event) => event.type === "text_delta")).toEqual([
    { type: "text_delta", text: "same", itemSource: at(0) },
    { type: "text_delta", text: "same", itemSource: at(2) },
  ]);
  const tool = { channel: "externalRuntime" as const, itemId: "read-1" };
  expect(events.filter((event) => event.type.startsWith("tool_"))).toEqual([
    {
      type: "tool_use_start",
      toolCall: { id: "read-1", toolName: "Read", args: {}, presentation: "fileRead" },
      itemSource: tool,
    },
    {
      type: "tool_use_args_delta",
      toolCallId: "read-1",
      args: { file_path: "a" },
      itemSource: tool,
    },
    {
      type: "tool_result",
      result: { id: "read-1", toolName: "Read", presentation: "fileRead", result: "body" },
      itemSource: tool,
    },
  ]);
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
});

/**
 * Two complete records without an API id (one replayed), then a raw message
 * with a tool call and a thinking block between its two text blocks.
 */
const RECORDS = `
const record = (uuid, content) =>
  send({ type: "assistant", uuid, parent_tool_use_id: null, message: { role: "assistant", content } });
record("rec-1", [{ type: "thinking", thinking: "t" }, { type: "text", text: "same" }]);
record("rec-2", [{ type: "text", text: "same" }]);
record("rec-1", [{ type: "thinking", thinking: "t" }, { type: "text", text: "same" }]);
frame("message_start", { message: { id: "msg-2" } });
frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "one" } });
frame("content_block_stop", { index: 0 });
frame("content_block_start", { index: 1, content_block: { type: "tool_use", id: "read-2", name: "Read", input: {} } });
frame("content_block_stop", { index: 1 });
frame("content_block_start", { index: 2, content_block: { type: "thinking", thinking: "" } });
frame("content_block_stop", { index: 2 });
frame("content_block_start", { index: 3, content_block: { type: "text", text: "" } });
frame("content_block_delta", { index: 3, delta: { type: "text_delta", text: "two" } });
frame("content_block_stop", { index: 3 });
frame("message_stop", {});
`;

/** Only raw frames: two text blocks of one message around a tool call. */
const RAW_ONLY = `
frame("message_start", { message: { id: "msg-3" } });
frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "one" } });
frame("content_block_stop", { index: 0 });
frame("content_block_start", { index: 1, content_block: { type: "tool_use", id: "read-3", name: "Read", input: {} } });
frame("content_block_stop", { index: 1 });
frame("content_block_start", { index: 2, content_block: { type: "text", text: "" } });
frame("content_block_delta", { index: 2, delta: { type: "text_delta", text: "two" } });
frame("content_block_stop", { index: 2 });
frame("message_stop", {});
`;

const texts = (events: StreamEvent[]) =>
  events.flatMap((event) =>
    event.type === "text_delta"
      ? [[event.text, event.itemSource?.itemId, event.itemSource?.blockIndex]]
      : [],
  );

test("a first turn streams long unframed output beyond the resume buffer", async () => {
  const events = await run(
    false,
    `
frame("message_start", { message: { id: "msg-1" } });
for (let i = 0; i < 192; i++) {
  frame("content_block_delta", {
    index: 0, delta: { type: "text_delta", text: i + "-汉🙂" + "x".repeat(48 * 1024) }
  });
}
`,
  );
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
  const chunks = texts(events);
  expect(chunks).toHaveLength(192);
  for (const [i, chunk] of chunks.entries()) {
    expect(chunk).toEqual([i + "-汉🙂" + "x".repeat(48 * 1024), "msg-1", 0]);
  }
});

test("a first turn fills a missing suffix from an envelope after block stop", async () => {
  const events = await run(
    false,
    `
frame("message_start", { message: { id: "msg-1" } });
frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "prefix" } });
frame("content_block_stop", { index: 0 });
frame("message_stop", {});
send({ type: "assistant", message: { id: "msg-1", content: [{ type: "text", text: "prefix and suffix" }] } });
`,
  );
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
  expect(texts(events)).toEqual([
    ["prefix", "msg-1", 0],
    [" and suffix", "msg-1", 0],
  ]);
});

test("a first turn streams many small deltas without repeating the envelope or result", async () => {
  const events = await run(
    false,
    `
frame("message_start", { message: { id: "msg-1" } });
frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
for (let i = 0; i < 4100; i++) {
  frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "x" } });
}
send({ type: "assistant", message: { id: "msg-1", content: [{ type: "text", text: "x".repeat(4100) }] } });
frame("content_block_stop", { index: 0 });
frame("message_stop", {});
`,
    { result: "x".repeat(4100) },
  );
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
  expect(
    texts(events)
      .map(([text]) => text)
      .join(""),
  ).toBe("x".repeat(4100));
});

test.each([
  ["init", true],
  ["the final result", false],
])("a resume confirmed by %s keeps record and block identity", async (_, init) => {
  const options = { init: init as boolean, result: "sameoneother" };
  const records = await run(true, RECORDS, options);
  expect(texts(records)).toEqual([
    ["same", "rec-1", 1],
    ["same", "rec-2", 0],
    ["one", "msg-2", 0],
    ["two", "msg-2", 3],
  ]);
  expect(records.filter((event) => event.type === "turn_complete")).toEqual([
    { type: "turn_complete", reason: "completed" },
  ]);
  const raw = await run(true, RAW_ONLY, { ...options, result: "onetwo" });
  expect(texts(raw)).toEqual([
    ["one", "msg-3", 0],
    ["two", "msg-3", 2],
  ]);
  expect(raw.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
});

test("a turn records the model the CLI reports, without an effort", async () => {
  const reported = 'send({ type: "system", subtype: "init", model: "claude-opus-5-6" });';
  const events = await run(false, reported + MESSAGE, { init: false });
  expect(events.filter((event) => event.type === "turn_model")).toEqual([
    { type: "turn_model", id: "claude-opus-5-6" },
  ]);
  const unknown = await run(false);
  expect(unknown.some((event) => event.type === "turn_model")).toBe(false);
});
