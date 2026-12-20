import { describe, expect, test } from "bun:test";
import { TranscriptStreamEvents } from "./transcript-stream-events.js";

const ext = (itemId: string, blockIndex?: number) => ({
  channel: "externalRuntime",
  itemId,
  ...(blockIndex === undefined ? {} : { blockIndex }),
});

describe("TranscriptStreamEvents", () => {
  test("Claude records keep the message id and the original block index across records", () => {
    const stream = new TranscriptStreamEvents("claude-code");
    const thinking = stream.events({
      type: "assistant",
      message: { id: "msg_1", content: [{ type: "thinking", thinking: "plan" }] },
    });
    const text = stream.events({
      type: "assistant",
      message: { id: "msg_1", content: [{ type: "text", text: "Hi" }] },
    });
    const tool = stream.events({
      type: "assistant",
      message: {
        id: "msg_1",
        stop_reason: "end_turn",
        content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a" } }],
      },
    });
    expect(thinking).toEqual([
      { type: "thinking_delta", text: "plan", itemSource: ext("msg_1", 0) },
    ]);
    expect(text).toEqual([{ type: "text_delta", text: "Hi", itemSource: ext("msg_1", 1) }]);
    expect(tool[0]).toMatchObject({
      type: "tool_use_start",
      toolCall: { id: "toolu_1", toolName: "Read", args: { file_path: "a" } },
      itemSource: ext("toolu_1"),
    });
    expect(tool[1]).toEqual({ type: "turn_complete", reason: "completed" });
    // The result names the tool it answers.
    expect(
      stream.events({
        type: "user",
        uuid: "u-2",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "body" }] },
      }),
    ).toEqual([
      {
        type: "tool_result",
        result: { id: "toolu_1", toolName: "Read", presentation: "fileRead", result: "body" },
        itemSource: ext("toolu_1"),
      },
    ]);
  });

  test("a Claude record without an API id is its own uuid; prompts keep theirs", () => {
    const stream = new TranscriptStreamEvents("claude-code");
    expect(
      stream.events({
        type: "assistant",
        uuid: "rec-9",
        message: {
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b" },
          ],
        },
      }),
    ).toEqual([
      { type: "text_delta", text: "a", itemSource: ext("rec-9", 0) },
      { type: "text_delta", text: "b", itemSource: ext("rec-9", 1) },
    ]);
    expect(stream.events({ type: "user", uuid: "u-1", message: { content: "go" } })).toEqual([
      { type: "session_user_message", text: "go", itemSource: ext("u-1") },
    ]);
    expect(
      stream.events({ type: "user", uuid: "u-3", message: { content: "<command-name>/x" } }),
    ).toEqual([]);
  });

  test("Codex rollout records use call ids and keep the whole output", () => {
    const stream = new TranscriptStreamEvents("codex");
    const output = "x".repeat(10_000);
    stream.events({
      type: "response_item",
      payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{bad" },
    });
    expect(
      stream.events({
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c1", output },
      }),
    ).toEqual([
      {
        type: "tool_result",
        result: { id: "c1", toolName: "exec_command", result: output },
        itemSource: ext("c1"),
      },
    ]);
    expect(stream.events({ type: "event_msg", payload: { type: "task_complete" } })).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
    expect(stream.events({ type: "event_msg", payload: { type: "token_count" } })).toEqual([]);
  });
});
