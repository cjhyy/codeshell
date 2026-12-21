/**
 * Fixtures are the SHAPES MEASURED from real `claude 2.1.220`
 * (`--output-format stream-json --include-partial-messages`), not invented ones.
 * A fixture that does not match the wire is how a translator test passes while
 * the translator is wrong.
 */
import { describe, expect, test } from "bun:test";
import { ClaudeEventTranslator } from "./event-translator.js";

function translator() {
  return new ClaudeEventTranslator({ sessionId: "sess-a" });
}

const INIT = {
  type: "system",
  subtype: "init",
  session_id: "72b26192-fdde-4dfa-8055-2ec9982abbad",
  tools: [],
};
const MESSAGE_START = { type: "stream_event", event: { type: "message_start" } };
const textDelta = (text: string) => ({
  type: "stream_event",
  event: { type: "content_block_delta", delta: { type: "text_delta", text } },
});
// Raw content-block events carry the block's `index` on the wire; tool
// fragments and stops are associated through it.
const toolStart = (id: string, name: string, index = 0) => ({
  type: "stream_event",
  event: {
    type: "content_block_start",
    index,
    content_block: { type: "tool_use", id, name, input: {}, caller: { type: "direct" } },
  },
});
const inputDelta = (partial: string, index = 0) => ({
  type: "stream_event",
  event: {
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json: partial },
  },
});
const blockStop = (index: number) => ({
  type: "stream_event",
  event: { type: "content_block_stop", index },
});
const BLOCK_STOP = blockStop(0);
const source = (itemId: string) => ({ channel: "externalRuntime", itemId });
const toolResult = (id: string, content: string, isError = false) => ({
  type: "user",
  message: {
    role: "user",
    content: [{ tool_use_id: id, type: "tool_result", content, is_error: isError }],
  },
});
const result = (subtype: string, isError = false) => ({
  type: "result",
  subtype,
  is_error: isError,
  terminal_reason: "completed",
});

describe("ClaudeEventTranslator", () => {
  test("system/init keeps the business session id and records Claude's resume id separately", () => {
    const t = translator();
    const events = t.translate(INIT);
    expect(events).toEqual([{ type: "session_started", sessionId: "sess-a", promptTokens: 0 }]);
    expect(t.runtimeSessionId).toBe(INIT.session_id);
  });

  test("session_started fires only once", () => {
    const t = translator();
    t.translate(INIT);
    expect(t.translate(INIT)).toEqual([]);
  });

  test("message_start opens a stream request and turns increment", () => {
    const t = translator();
    expect(t.translate(MESSAGE_START)).toEqual([{ type: "stream_request_start", turnNumber: 1 }]);
    expect(t.translate(MESSAGE_START)).toEqual([{ type: "stream_request_start", turnNumber: 2 }]);
  });

  test("text deltas stream through", () => {
    const t = translator();
    expect(t.translate(textDelta("I"))).toEqual([{ type: "text_delta", text: "I" }]);
    expect(t.translate(textDelta("'ll run that."))).toEqual([
      { type: "text_delta", text: "'ll run that." },
    ]);
  });

  test("the assistant message is ignored so text is not doubled", () => {
    // `assistant` repeats the full message text the deltas already delivered.
    const t = translator();
    t.translate(textDelta("hello"));
    const events = t.translate({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
    });
    expect(events).toEqual([]);
  });

  test("a native tool call produces a start, buffered args, and a result", () => {
    const t = translator();
    expect(t.translate(toolStart("toolu_1", "Bash"))).toEqual([
      {
        type: "tool_use_start",
        toolCall: { id: "toolu_1", toolName: "Bash", args: {}, presentation: "commandExecution" },
        itemSource: source("toolu_1"),
      },
    ]);
    // Arguments arrive as JSON fragments; nothing is emitted until they parse.
    expect(t.translate(inputDelta('{"command": "echo hi'))).toEqual([]);
    expect(t.translate(inputDelta('", "description": "Echo hi'))).toEqual([]);
    expect(t.translate(inputDelta('"}'))).toEqual([]);
    expect(t.translate(BLOCK_STOP)).toEqual([
      {
        type: "tool_use_args_delta",
        toolCallId: "toolu_1",
        args: { command: "echo hi", description: "Echo hi" },
        itemSource: source("toolu_1"),
      },
    ]);
    expect(t.translate(toolResult("toolu_1", "hi"))).toEqual([
      {
        type: "tool_result",
        result: { id: "toolu_1", toolName: "Bash", presentation: "commandExecution", result: "hi" },
        itemSource: source("toolu_1"),
      },
    ]);
  });

  test("a truncated argument fragment does not fail the turn", () => {
    const t = translator();
    t.translate(toolStart("toolu_2", "Bash"));
    t.translate(inputDelta('{"command": "unterminated'));
    expect(t.translate(BLOCK_STOP)).toEqual([]);
  });

  test("a tool error is marked as one", () => {
    const t = translator();
    t.translate(toolStart("toolu_3", "Bash"));
    expect(t.translate(toolResult("toolu_3", "boom", true))).toEqual([
      {
        type: "tool_result",
        result: {
          id: "toolu_3",
          toolName: "Bash",
          presentation: "commandExecution",
          result: "boom",
          isError: true,
        },
        itemSource: source("toolu_3"),
      },
    ]);
  });

  test("a CodeShell Host Tool gets NO card from this side", () => {
    // §15.2: ToolExecutor already emits the lifecycle. A second card from here
    // would show one operation twice, from two unsynchronised sources.
    const t = translator();
    expect(t.translate(toolStart("toolu_9", "mcp__codeshell_tools__Panel"))).toEqual([]);
    t.translate(inputDelta('{"action": "list"}'));
    expect(t.translate(BLOCK_STOP)).toEqual([]);
    expect(t.translate(toolResult("toolu_9", "quickChat"))).toEqual([]);
  });

  test("a THIRD-PARTY mcp tool still gets a card", () => {
    // Other servers have no CodeShell-side lifecycle, so suppressing them would
    // lose the card entirely.
    const t = translator();
    const events = t.translate(toolStart("toolu_8", "mcp__figma__get_file"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "tool_use_start" });
  });

  test("a suppressed tool's arg deltas do not leak into the next tool", () => {
    const t = translator();
    t.translate(toolStart("toolu_a", "mcp__codeshell_tools__Panel", 0));
    t.translate(inputDelta('{"action":"list"}', 0));
    t.translate(blockStop(0));
    t.translate(toolStart("toolu_b", "Bash", 1));
    t.translate(inputDelta('{"command":"ls"}', 1));
    expect(t.translate(blockStop(1))).toEqual([
      {
        type: "tool_use_args_delta",
        toolCallId: "toolu_b",
        args: { command: "ls" },
        itemSource: source("toolu_b"),
      },
    ]);
  });

  test.each([
    ["success", false, "completed"],
    ["error_max_turns", false, "max_turns"],
    ["error_during_execution", false, "model_error"],
    ["success", true, "model_error"],
  ])("result subtype %p (is_error=%p) maps to %p", (subtype, isError, expected) => {
    // max_turns must not be reported as a model error — that sends a reader
    // looking for an outage that never happened.
    const t = translator();
    expect(t.translate(result(subtype, isError))).toEqual([
      { type: "turn_complete", reason: expected as never },
    ]);
  });

  test("a duplicate result closes the turn only once", () => {
    const t = translator();
    expect(t.translate(result("success"))).toHaveLength(1);
    expect(t.translate(result("success"))).toEqual([]);
  });

  test("child and unrelated results cannot claim the root terminal", () => {
    const t = new ClaudeEventTranslator({ sessionId: "session" });
    t.beginTurn();
    t.translate({ type: "system", subtype: "init", session_id: "root" });
    expect(t.translate({ ...result("success"), parent_tool_use_id: "task" })).toEqual([]);
    expect(t.translate({ ...result("success"), session_id: "child" })).toEqual([]);
    const failure = { ...result("error_during_execution", true), session_id: "root" };
    expect(t.translate(failure)).toEqual([{ type: "turn_complete", reason: "model_error" }]);
    expect(t.translate(failure)).toEqual([]);
  });

  test("a second turn reports its own terminal event", () => {
    const t = translator();
    expect(t.translate(result("success"))).toHaveLength(1);
    t.beginTurn();
    expect(t.translate(result("success"))).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
  });

  test("result preserves usage and execution error detail", () => {
    const t = translator();
    expect(
      t.translate({
        ...result("error_during_execution", true),
        result: "permission denied",
        usage: {
          input_tokens: 20,
          output_tokens: 3,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 2,
        },
      }),
    ).toEqual([
      {
        type: "usage_update",
        // Anthropic's counters are disjoint; the whole prompt is their sum.
        promptTokens: 32,
        singleTurnPromptTokens: 32,
        completionTokens: 3,
        cacheReadTokens: 10,
        singleTurnCacheReadTokens: 10,
        cacheCreationTokens: 2,
        singleTurnCacheCreationTokens: 2,
        promptTokensSource: "provider_usage",
        promptTokensConfidence: "high",
      },
      { type: "error", error: "permission denied" },
      { type: "turn_complete", reason: "model_error" },
    ]);
  });

  test("promptTokens includes cache reads and writes, like the native Anthropic client", () => {
    // E10: new input 20 + cache read 100 + cache write 2 is a 122-token prompt.
    // Reporting only the uncached 20 understates context and budget by 6x.
    const t = translator();
    const events = t.translate({
      ...result("success"),
      usage: {
        input_tokens: 20,
        output_tokens: 7,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 2,
      },
    });
    expect(events[0]).toEqual({
      type: "usage_update",
      promptTokens: 122,
      singleTurnPromptTokens: 122,
      completionTokens: 7,
      cacheReadTokens: 100,
      singleTurnCacheReadTokens: 100,
      cacheCreationTokens: 2,
      singleTurnCacheCreationTokens: 2,
      promptTokensSource: "provider_usage",
      promptTokensConfidence: "high",
    });
  });

  test("absent cache counters are omitted and do not change promptTokens", () => {
    const t = translator();
    const [usage] = t.translate({
      ...result("success"),
      usage: { input_tokens: 20, output_tokens: 7 },
    });
    expect(usage).toEqual({
      type: "usage_update",
      promptTokens: 20,
      singleTurnPromptTokens: 20,
      completionTokens: 7,
      promptTokensSource: "provider_usage",
      promptTokensConfidence: "high",
    });
  });

  test("a multi-request turn anchors context on the last request and accounts the aggregate", () => {
    // `result.usage` sums every model request in the `claude -p` process. As the
    // context size that overstates the prompt N-fold, because each request
    // re-reads the cache; the last top-level request's own prompt is the context,
    // while the aggregate is this submission's accounting (singleTurn*).
    const t = translator();
    const start = (usage: Record<string, number>, parent: string | null = null) => ({
      type: "stream_event",
      parent_tool_use_id: parent,
      event: { type: "message_start", message: { usage } },
    });
    t.translate(
      start({ input_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 2 }),
    );
    t.translate(
      start({ input_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 }),
    );
    // A sub-agent's request is not this conversation's context.
    t.translate(start({ input_tokens: 999, cache_read_input_tokens: 0 }, "toolu_task"));
    const [usage] = t.translate({
      ...result("success"),
      usage: {
        input_tokens: 20,
        output_tokens: 7,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 2,
      },
    });
    expect(usage).toEqual({
      type: "usage_update",
      promptTokens: 60,
      singleTurnPromptTokens: 122,
      completionTokens: 7,
      cacheReadTokens: 50,
      singleTurnCacheReadTokens: 100,
      cacheCreationTokens: 0,
      singleTurnCacheCreationTokens: 2,
      promptTokensSource: "provider_usage",
      promptTokensConfidence: "high",
    });

    // Turn-scoped: the next turn must not reuse the previous request's anchor.
    t.beginTurn();
    const [next] = t.translate({
      ...result("success"),
      usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 60 },
    });
    expect(next).toMatchObject({ promptTokens: 65, singleTurnPromptTokens: 65 });
  });

  test("a superseded result's usage is added to the turn's aggregate", () => {
    // Measured with claude 2.1.328: each `result.usage` covers only the requests
    // since the previous `result` of the process, not the process so far. A
    // process that works again after a `result` (a background shell finished)
    // therefore reports its main work in the FIRST result.
    const t = translator();
    t.translate({
      ...result("success"),
      usage: {
        input_tokens: 4,
        output_tokens: 221,
        cache_read_input_tokens: 47089,
        cache_creation_input_tokens: 22836,
      },
    });
    t.reopenTurn();
    t.translate({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 2,
            cache_read_input_tokens: 35171,
            cache_creation_input_tokens: 2876,
          },
        },
      },
    });
    const [usage] = t.translate({
      ...result("success"),
      usage: {
        input_tokens: 2,
        output_tokens: 100,
        cache_read_input_tokens: 35171,
        cache_creation_input_tokens: 2876,
      },
    });
    expect(usage).toMatchObject({
      type: "usage_update",
      // Context: the last request alone.
      promptTokens: 38049,
      cacheReadTokens: 35171,
      cacheCreationTokens: 2876,
      // Accounting: both results.
      singleTurnPromptTokens: 69929 + 38049,
      singleTurnCacheReadTokens: 47089 + 35171,
      singleTurnCacheCreationTokens: 22836 + 2876,
      completionTokens: 321,
    });

    // Turn-scoped: nothing carries into the next submission.
    t.beginTurn();
    const [next] = t.translate({
      ...result("success"),
      usage: { input_tokens: 5, output_tokens: 1 },
    });
    expect(next).toMatchObject({ singleTurnPromptTokens: 5, completionTokens: 1 });
  });

  test("thinking deltas become the native thinking stream event", () => {
    // E15: dropping these made Claude's thinking disappear from the UI.
    const t = translator();
    expect(
      t.translate({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Weighing the options" },
        },
      }),
    ).toEqual([{ type: "thinking_delta", text: "Weighing the options" }]);
    // The signature is an opaque integrity token, not text for the user.
    expect(
      t.translate({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "EqQBCkYIBRgCKkA" },
        },
      }),
    ).toEqual([]);
  });

  test("unknown and malformed lines are ignored rather than throwing", () => {
    const t = translator();
    expect(t.translate({ type: "rate_limit_event", rate_limit_info: {} })).toEqual([]);
    expect(t.translate({ type: "some_future_type" })).toEqual([]);
    expect(t.translate({ type: "stream_event" })).toEqual([]);
    expect(t.translate(null)).toEqual([]);
    expect(t.translate("not an object")).toEqual([]);
    expect(t.translate({})).toEqual([]);
  });
});
