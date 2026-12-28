import { describe, expect, it, spyOn } from "bun:test";
import type { LLMResponse, Message, StreamCallback, StreamEvent } from "../types.js";
import { Transcript } from "../session/transcript.js";
import { ModelFacade } from "./model-facade.js";
import { OpenAIClient } from "../llm/providers/openai.js";
import { ModelAttemptBudget } from "../llm/model-attempt-budget.js";
import { LLMError } from "../exceptions.js";
import { TurnLoop, type TurnLoopConfig, type TurnLoopDeps } from "./turn-loop.js";
import { RunToolSurface } from "../tool-system/run-tool-surface.js";
import { logger } from "../logging/logger.js";

function finalResponse(text: string): LLMResponse {
  return {
    text,
    toolCalls: [],
    stopReason: "stop",
    usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
  };
}

function makeDeps(
  eventsFromStreaming: StreamEvent[],
  replacement: LLMResponse = finalResponse("final"),
): TurnLoopDeps {
  const model = {
    async call(
      _system: string,
      _messages: Message[],
      _tools: unknown[],
      onStream?: StreamCallback,
    ): Promise<LLMResponse> {
      for (const event of eventsFromStreaming) {
        onStream?.(event);
      }
      throw new Error("stream failed");
    },
    async callWithoutStreaming(): Promise<LLMResponse> {
      return replacement;
    },
    getUsage: () => ({
      records: [],
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      requestCount: 0,
    }),
    getOutputTokens: () => 0,
    summarize: undefined,
  } as unknown as TurnLoopDeps["model"];

  const contextManager = {
    async manageAsync(messages: Message[]) {
      return messages;
    },
    manage(messages: Message[]) {
      return messages;
    },
    recordActualUsage() {},
    shouldReactiveCompact() {
      return false;
    },
  } as unknown as TurnLoopDeps["contextManager"];

  return {
    model,
    toolExecutor: {
      setLogger() {},
      getInvestigationGuard: () => undefined,
      getTaskGuard: () => undefined,
      isConcurrencySafe: () => false,
    } as unknown as TurnLoopDeps["toolExecutor"],
    contextManager,
    hooks: {
      async emit() {
        return {};
      },
    } as unknown as TurnLoopDeps["hooks"],
    transcript: {
      appendToolUse() {},
      appendToolResult() {},
      appendTurnBoundary() {},
      appendTurnStopped() {},
      appendMessage() {
        return { id: crypto.randomUUID() };
      },
    } as unknown as TurnLoopDeps["transcript"],
    systemPrompt: "sys",
    tools: [],
    sessionId: "fallback-test",
    ctxOverheadStore: { get: () => 0, set: () => {} },
  };
}

describe("TurnLoop streaming fallback messageId contract", () => {
  for (const degraded of [false, true]) {
    it(`measures tool result publication with transcript flush failure set to ${degraded}`, async () => {
      const deps = makeDeps([]);
      let first = true;
      deps.model.call = async () => {
        if (!first) return finalResponse("done");
        first = false;
        return {
          ...finalResponse(""),
          toolCalls: [{ id: "observed-read", toolName: "Read", args: { path: "private-path" } }],
          stopReason: "tool_use",
        };
      };
      const surface = new RunToolSurface();
      surface.updateCatalog([
        { name: "Read", description: "Fixture tool", inputSchema: { type: "object" } },
      ]);
      deps.runToolSurface = surface;
      deps.tools = surface.snapshot();
      deps.toolExecutor.executeSingle = async (call) => ({
        id: call.id,
        toolName: call.toolName,
        result: "private-output",
      });
      deps.transcript.flushFailed = () => degraded;
      const debug = spyOn(logger, "debug").mockImplementation(() => {});
      try {
        const loop = new TurnLoop(deps, {
          maxTurns: 2,
          maxToolCallsPerTurn: 10,
          onStream: () => {},
        });
        await loop.run([{ role: "user", content: "read fixture" }]);
        const fields = debug.mock.calls.find(([name]) => name === "tool.timing")?.[1];
        expect(fields?.toolCallId).toBe("observed-read");
        expect(fields?.outcome).toBe("completed");
        expect(typeof fields?.enqueuedAt).toBe("number");
        expect(typeof fields?.settledAt).toBe("number");
        expect(typeof fields?.publishedAt).toBe("number");
        if (degraded) expect(fields?.resultCommittedAt).toBeUndefined();
        else {
          expect(typeof fields?.resultCommittedAt).toBe("number");
          expect(Number(fields?.commitToPublishMs)).toBeGreaterThanOrEqual(0);
        }
        expect(JSON.stringify(fields)).not.toMatch(/private-path|private-output/);
      } finally {
        debug.mockRestore();
      }
    });
  }

  it("uses the stream_request_start messageId for tombstone and final assistant_message", async () => {
    const events: StreamEvent[] = [];
    const deps = makeDeps([{ type: "text_delta", text: "partial" } as StreamEvent]);
    const config: TurnLoopConfig = {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      onStream: (event) => {
        events.push(event);
      },
    };
    const loop = new TurnLoop(deps, config);

    const result = await loop.run([{ role: "user", content: "go" }]);

    const start = events.find(
      (event): event is Extract<StreamEvent, { type: "stream_request_start" }> =>
        event.type === "stream_request_start",
    );
    const tombstone = events.find(
      (event): event is Extract<StreamEvent, { type: "tombstone" }> => event.type === "tombstone",
    );
    const assistant = events.find(
      (event): event is Extract<StreamEvent, { type: "assistant_message" }> =>
        event.type === "assistant_message",
    );
    if (!start || !tombstone || !assistant) {
      throw new Error(`missing fallback events: ${events.map((event) => event.type).join(",")}`);
    }
    const messageId = start.messageId;
    if (!messageId) {
      throw new Error("stream_request_start missing messageId");
    }

    expect(result.text).toBe("final");
    expect(messageId).toMatch(/^assistant_/);
    expect(tombstone.messageId).toBe(messageId);
    expect(assistant.messageId).toBe(messageId);
    expect(assistant.message.content).toBe("final");
  });
});

it("reopens a revoked stream with the fallback provider's complete reasoning and answer exactly once", async () => {
  const events: StreamEvent[] = [];
  const deps = makeDeps(
    [
      { type: "thinking_delta", text: "failed partial reasoning" },
      { type: "text_delta", text: "failed partial answer" },
    ],
    { ...finalResponse("replacement answer"), reasoningContent: "replacement reasoning" },
  );
  const result = await new TurnLoop(deps, {
    maxTurns: 5,
    maxToolCallsPerTurn: 10,
    onStream: (event) => events.push(event),
  }).run([{ role: "user", content: "go" }]);
  expect(result.text).toBe("replacement answer");
  const revokedAt = events.findIndex((event) => event.type === "tombstone");
  const after = events
    .slice(revokedAt + 1)
    .filter((event) =>
      ["stream_request_start", "thinking_delta", "text_delta", "assistant_message"].includes(
        event.type,
      ),
    );
  const firstStart = events.find((event) => event.type === "stream_request_start");
  expect(after).toEqual([
    { type: "stream_request_start", turnNumber: 1, messageId: firstStart?.messageId },
    { type: "thinking_delta", text: "replacement reasoning" },
    { type: "text_delta", text: "replacement answer" },
    {
      type: "assistant_message",
      messageId: firstStart?.messageId,
      message: { role: "assistant", content: "replacement answer" },
    },
  ]);
});

it("does not publish fallback reasoning or text after cancellation during the replacement request", async () => {
  const events: StreamEvent[] = [];
  const controller = new AbortController();
  const deps = makeDeps([]);
  deps.model.callWithoutStreaming = async () => {
    controller.abort();
    return { ...finalResponse("too late"), reasoningContent: "too late" };
  };
  const result = await new TurnLoop(deps, {
    maxTurns: 5,
    maxToolCallsPerTurn: 10,
    signal: controller.signal,
    onStream: (event) => events.push(event),
  }).run([{ role: "user", content: "go" }]);
  expect(result.reason).toBe("aborted_streaming");
  expect(
    events.filter((event) => event.type === "thinking_delta" || event.type === "text_delta"),
  ).toEqual([]);
  expect(events.filter((event) => event.type === "stream_request_start")).toHaveLength(1);
});

it("revokes unexecuted streamed tool placeholders before committing fallback output", async () => {
  const events: StreamEvent[] = [];
  const deps = makeDeps([
    { type: "tool_use_start", toolCall: { id: "partial-tool", toolName: "Read", args: {} } },
  ]);
  await new TurnLoop(deps, {
    maxTurns: 5,
    maxToolCallsPerTurn: 10,
    onStream: (event) => events.push(event),
  }).run([{ role: "user", content: "go" }]);
  const tombstones = events.filter((event) => event.type === "tombstone");
  expect(tombstones).toHaveLength(2);
  expect(tombstones[1]).toEqual({ type: "tombstone", messageId: "partial-tool" });
  const revokedAt = events.findIndex((event) => event === tombstones[1]);
  expect(events.slice(revokedAt + 1).find((event) => event.type === "text_delta")).toEqual({
    type: "text_delta",
    text: "final",
  });
});

for (const mode of ["stream", "fallback", "continuation", "invalid", "truncated"] as const) {
  it(`publishes one resolved tool identity after a ${mode} CallTool response`, async () => {
    const events: StreamEvent[] = [];
    const wrapped = {
      id: "wrapped-read",
      toolName: "CallTool",
      args: { name: "Read", args: mode === "invalid" ? "bad JSON" : { path: "fixture.txt" } },
    };
    const direct = { id: "direct-read", toolName: "Read", args: { path: "direct.txt" } };
    const response: LLMResponse = {
      text: "",
      toolCalls: [wrapped, direct],
      stopReason: mode === "truncated" ? "length" : "tool_use",
    };
    const starts: StreamEvent[] = [
      { type: "tool_use_start", toolCall: { ...wrapped, args: {} } },
      { type: "tool_use_args_delta", toolCallId: wrapped.id, args: wrapped.args },
      { type: "tool_use_start", toolCall: direct },
      { type: "tool_use_args_delta", toolCallId: direct.id, args: direct.args },
    ];
    const deps = makeDeps(starts, response);
    const failedStream = deps.model.call;
    let attempts = 0;
    deps.model.call = async (system, messages, tools, onStream) => {
      if (tools.length === 0) return finalResponse("done");
      attempts++;
      if (mode === "fallback") return failedStream(system, messages, tools, onStream);
      if (mode === "continuation" && attempts === 1)
        return { ...finalResponse("partial"), stopReason: "length" };
      starts.forEach((event) => onStream?.(event));
      return response;
    };
    const surface = new RunToolSurface();
    surface.updateCatalog([
      { name: "Read", description: "Read fixture", inputSchema: { type: "object" } },
    ]);
    deps.runToolSurface = surface;
    deps.tools = surface.snapshot();
    const executed: string[] = [];
    deps.toolExecutor.executeSingle = async (call) => {
      executed.push(call.toolName);
      return { id: call.id, toolName: call.toolName, result: "fixture content" };
    };
    await new TurnLoop(deps, {
      maxTurns: 1,
      maxToolCallsPerTurn: 10,
      onStream: (event) => events.push(event),
    }).run([{ role: "user", content: "read" }]);

    expect(executed).toEqual(
      mode === "truncated" ? [] : mode === "invalid" ? ["Read"] : ["Read", "Read"],
    );
    const wrapperEvents = events.filter(
      (event) => event.type === "tool_use_start" && event.toolCall.id === wrapped.id,
    );
    expect(wrapperEvents).toEqual([
      {
        type: "tool_use_start",
        toolCall:
          mode === "invalid" || mode === "truncated"
            ? wrapped
            : { id: wrapped.id, toolName: "Read", args: { path: "fixture.txt" } },
      },
    ]);
    expect(
      events.some(
        (event) =>
          (event.type === "tool_use_args_delta" && event.toolCallId === wrapped.id) ||
          (event.type === "tombstone" && event.messageId === wrapped.id),
      ),
    ).toBe(false);
    expect(
      events.filter((event) => event.type === "tool_use_start" && event.toolCall.id === direct.id),
    ).toHaveLength(mode === "fallback" ? 2 : 1);
    const wrapperResult = events.find(
      (event) => event.type === "tool_result" && event.result.id === wrapped.id,
    );
    expect(wrapperResult?.type === "tool_result" && !!wrapperResult.result.isError).toBe(
      mode === "invalid" || mode === "truncated",
    );
  });
}

for (const permanent of [false, true]) {
  it(`skips transport fallback after ${permanent ? "a permanent refusal" : "the last attempt"}`, async () => {
    const deps = makeDeps([]);
    const budget = new ModelAttemptBudget(permanent ? 3 : 1, 5000);
    deps.model.createAttemptBudget = () => budget;
    deps.model.call = async (_system, _messages, _tools, onStream, _signal, recording) => {
      expect(recording?.attemptBudget).toBe(budget);
      budget.consumeAttempt();
      onStream?.({ type: "text_delta", text: "partial" });
      if (permanent) throw new LLMError("authorization refused", "openai", { status: 401 });
      throw new Error("fixture connection failed");
    };
    let fallbacks = 0;
    deps.model.callWithoutStreaming = async () => {
      fallbacks += 1;
      return finalResponse("unexpected");
    };
    const events: StreamEvent[] = [];
    const loop = new TurnLoop(deps, {
      maxTurns: 1,
      maxToolCallsPerTurn: 10,
      onStream: (event) => events.push(event),
    });
    const result = await loop.run([{ role: "user", content: "verify" }]);
    expect(fallbacks).toBe(0);
    // Nothing replaces what the user has read, so it stays.
    expect(events.some((event) => event.type === "tombstone")).toBe(false);
    expect(result.text).toBe("partial");
  });
}

it("preserves Goal time exhaustion when the model budget reserves the last milliseconds", async () => {
  const deps = makeDeps([]);
  let attempts = 0;
  deps.model.createAttemptBudget = (run) =>
    new ModelAttemptBudget(3, 5_000, 3_000, run!.deadlineAt! - run!.cleanupReserveMs!);
  deps.model.call = async (_s, _m, _t, _on, _signal, opts) => {
    opts!.attemptBudget!.consumeAttempt();
    attempts++;
    return finalResponse("unexpected");
  };
  const result = await new TurnLoop(deps, {
    maxTurns: 2,
    maxToolCallsPerTurn: 3,
    modelBudget: { cleanupReserveMs: 10_000 },
    goal: { goalId: "budget", objective: "finish", timeBudgetMs: 5_000 },
  }).run([{ role: "user", content: "test" }]);
  expect(attempts).toBe(0);
  expect(result.reason).toBe("goal_budget_exhausted");
  expect(result.goalTermination).toBe("time_budget_exhausted");
});

for (const terminal of [null, "tool_calls"]) {
  it(
    "commits only a verified OpenRouter fallback and dispatches it once, terminal=" + terminal,
    async () => {
      const deps = makeDeps([]);
      const transcript = Transcript.inMemory("sol-local");
      const wireCall = {
        index: 0,
        id: "same-id",
        type: "function",
        function: { name: "Read", arguments: '{"path":"file"}' },
      };
      const requests: boolean[] = [];
      const client = new OpenAIClient(
        {
          provider: "openai",
          providerKind: "openrouter",
          model: "openai/gpt-6.2-sol",
          apiKey: "local",
          baseUrl: "https://fixture.invalid/v1",
          reasoning: { mode: "effort", effort: "medium" },
        },
        {
          retryMaxAttempts: 2,
          fetch: async (_url, init) => {
            const body = JSON.parse(String(init?.body));
            requests.push(body.stream === true);
            if (!body.stream)
              return Response.json({
                choices: [
                  {
                    message: { role: "assistant", tool_calls: [wireCall] },
                    finish_reason: terminal,
                  },
                ],
              });
            const chunk =
              requests.length === 1
                ? { delta: { tool_calls: [wireCall] }, finish_reason: null }
                : { delta: { content: "finished" }, finish_reason: "stop" };
            return new Response(
              "data: " + JSON.stringify({ choices: [chunk] }) + "\n\ndata: [DONE]\n\n",
              { headers: { "Content-Type": "text/event-stream" } },
            );
          },
        },
        { dangerouslyAllowBrowser: true },
      );
      deps.transcript = transcript;
      deps.model = new ModelFacade(client, transcript);
      deps.tools = [{ name: "Read", description: "fixture", inputSchema: { type: "object" } }];
      const executed: string[] = [];
      deps.toolExecutor.executeSingle = async (call) => {
        executed.push(call.id);
        return { id: call.id, toolName: call.toolName, result: "fixture" };
      };
      const events: StreamEvent[] = [];
      const result = await new TurnLoop(deps, {
        maxTurns: 3,
        maxToolCallsPerTurn: 2,
        onStream: (e) => events.push(e),
      }).run([{ role: "user", content: "test" }]);
      expect(requests).toEqual(terminal ? [true, false, true] : [true, false]);
      expect(executed).toEqual(terminal ? ["same-id"] : []);
      expect(transcript.getEvents("tool_use")).toHaveLength(terminal ? 1 : 0);
      expect(
        transcript.getEvents("message").filter((e) => e.data.role === "assistant"),
      ).toHaveLength(terminal ? 2 : 0);
      expect(events.some((e) => e.type === "tombstone" && e.messageId === "same-id")).toBe(true);
      expect(result.reason).toBe(terminal ? "completed" : "model_error");
    },
  );
}
