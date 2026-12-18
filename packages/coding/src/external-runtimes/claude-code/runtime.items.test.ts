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

function fakeClaude(body: string): string {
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
send({ type: "system", subtype: "init" });
${body}
send({ type: "result", subtype: "success" });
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

async function run(resume: boolean): Promise<StreamEvent[]> {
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
    command: fakeClaude(MESSAGE),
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
