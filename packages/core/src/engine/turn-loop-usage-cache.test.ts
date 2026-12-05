import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TurnLoop, type TurnLoopDeps, type TurnLoopConfig } from "./turn-loop.js";
import type { LLMResponse, Message, StreamEvent, TokenUsage, ToolCall } from "../types.js";
import { estimateTokens } from "../context/compaction.js";
import { ContextManager } from "../context/manager.js";
import { hashPromptMessages } from "./prompt-cache-diagnostics.js";
import { installPromptPrefixGuard } from "../testing/prompt-prefix-guard.js";

installPromptPrefixGuard({ beforeEach, afterEach });

/**
 * Prompt-cache visibility in the UI: the usage_update event that feeds the
 * context ring must carry the provider's cache token counts (cacheReadTokens /
 * cacheCreationTokens) so the ring's hover tooltip can show a hit rate. Before
 * this, usage_update only carried promptTokens and the cache numbers — already
 * parsed by the providers and logged — never reached the renderer.
 * See docs/todo/prompt-cache-optimization.md.
 */
function makeDeps(
  responses: LLMResponse[],
  recordCumulativeUsage?: TurnLoopDeps["recordCumulativeUsage"],
  recordActualUsage: (
    inputTokens: number,
    messageCount: number,
    messages?: Message[],
  ) => void = () => {},
  ctxOverhead = 0,
): {
  deps: TurnLoopDeps;
} {
  let i = 0;
  const call = async (_sys: string, messages: Message[]): Promise<LLMResponse> => {
    void messages;
    const r = responses[Math.min(i, responses.length - 1)]!;
    i++;
    return r;
  };
  const model = {
    call,
    callWithoutStreaming: call,
    getUsage: () => ({
      records: [],
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      requestCount: 0,
    }),
    getOutputTokens: () => 0,
    getPromptPrefixFingerprint: () => ({
      version: 1 as const,
      cacheScopeHash: "scope",
      systemHash: "system",
      toolsHash: "tools",
      configHash: "config",
    }),
    summarize: undefined,
  } as unknown as TurnLoopDeps["model"];

  const contextManager = {
    async manageAsync(m: Message[]) {
      return m;
    },
    manage(m: Message[]) {
      return m;
    },
    recordActualUsage,
    shouldReactiveCompact() {
      return false;
    },
  } as unknown as TurnLoopDeps["contextManager"];

  const hooks = {
    async emit() {
      return {};
    },
  } as unknown as TurnLoopDeps["hooks"];

  const transcript = {
    appendToolUse() {},
    appendToolResult() {},
    appendTurnBoundary() {},
    appendMessage() {
      return { id: crypto.randomUUID() };
    },
  } as unknown as TurnLoopDeps["transcript"];

  const toolExecutor = {
    setLogger() {},
    getInvestigationGuard() {
      return undefined;
    },
    getTaskGuard() {
      return undefined;
    },
    isConcurrencySafe() {
      return false;
    },
    async executeSingle(call: ToolCall) {
      return { id: call.id, toolName: call.toolName, result: "ok" };
    },
  } as unknown as TurnLoopDeps["toolExecutor"];

  const deps: TurnLoopDeps = {
    model,
    toolExecutor,
    contextManager,
    hooks,
    transcript,
    systemPrompt: "sys",
    tools: [],
    sessionId: "test",
    ctxOverheadStore: { get: () => ctxOverhead, set: () => {} },
    recordCumulativeUsage,
  };

  return { deps };
}

const respWithCache = (): LLMResponse => ({
  text: "done",
  toolCalls: [],
  stopReason: "stop",
  usage: {
    promptTokens: 1000,
    completionTokens: 20,
    totalTokens: 1020,
    cacheReadTokens: 800,
    cacheCreationTokens: 50,
  },
});

const respNoCache = (): LLMResponse => ({
  text: "done",
  toolCalls: [],
  stopReason: "stop",
  usage: { promptTokens: 1000, completionTokens: 20, totalTokens: 1020 },
});

async function runCapturingEvents(responses: LLMResponse[]): Promise<StreamEvent[]> {
  const { deps } = makeDeps(responses);
  const events: StreamEvent[] = [];
  const config: TurnLoopConfig = {
    maxTurns: 5,
    maxToolCallsPerTurn: 10,
    onStream: (e) => {
      events.push(e);
    },
  };
  const loop = new TurnLoop(deps, config);
  await loop.run([{ role: "user", content: "hi" }]);
  return events;
}

async function runCapturingEventsWithCumulative(responses: LLMResponse[]): Promise<StreamEvent[]> {
  let cumulative = {
    cumulativePromptTokens: 0,
    cumulativeCacheReadTokens: 0,
    cumulativeCacheCreationTokens: 0,
  };
  const recordCumulativeUsage = (usage: TokenUsage) => {
    cumulative = {
      cumulativePromptTokens: cumulative.cumulativePromptTokens + usage.promptTokens,
      cumulativeCacheReadTokens:
        cumulative.cumulativeCacheReadTokens + (usage.cacheReadTokens ?? 0),
      cumulativeCacheCreationTokens:
        cumulative.cumulativeCacheCreationTokens + (usage.cacheCreationTokens ?? 0),
    };
    return cumulative;
  };
  const { deps } = makeDeps(responses, recordCumulativeUsage);
  const events: StreamEvent[] = [];
  const config: TurnLoopConfig = {
    maxTurns: 5,
    maxToolCallsPerTurn: 10,
    onStream: (e) => {
      events.push(e);
    },
  };
  const loop = new TurnLoop(deps, config);
  await loop.run([{ role: "user", content: "hi" }]);
  return events;
}

describe("TurnLoop usage_update carries cache tokens", () => {
  it("keeps volatile context in place across continuations and reports the durable boundary", async () => {
    const userMessage: Message = { role: "user", content: "task" };
    const volatileMessage: Message = {
      role: "user",
      content: "<dynamicContext>git status</dynamicContext>",
    };
    const responses: LLMResponse[] = [
      {
        text: "part one",
        toolCalls: [],
        stopReason: "max_tokens",
        usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
      },
      {
        text: "part two",
        toolCalls: [],
        stopReason: "stop",
        usage: { promptTokens: 120, completionTokens: 10, totalTokens: 130 },
      },
    ];
    const { deps } = makeDeps(responses);
    const calls: Array<{ messages: Message[]; options: any }> = [];
    let responseIndex = 0;
    const call = async (
      _system: string,
      messages: Message[],
      _tools: unknown,
      _onStream: unknown,
      _signal: unknown,
      options: any,
    ): Promise<LLMResponse> => {
      calls.push({ messages: [...messages], options });
      return responses[responseIndex++]!;
    };
    (deps.model as any).call = call;
    (deps.model as any).callWithoutStreaming = call;

    await new TurnLoop(deps, {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      volatileContextMessages: [volatileMessage],
    }).run([userMessage, volatileMessage]);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.messages).toEqual([userMessage, volatileMessage]);
    expect(calls[1]!.messages.slice(0, 2)).toEqual([userMessage, volatileMessage]);
    expect(calls[1]!.messages[1]).toBe(volatileMessage);
    expect(calls[0]!.options.promptCache.stablePrefixMessageCount).toBe(1);
    expect(calls[1]!.options.promptCache.stablePrefixMessageCount).toBe(1);
  });

  it("asks the engine to sync the run context before each model request", async () => {
    const userMessage: Message = { role: "user", content: "task" };
    const contextMessage: Message = { role: "user", content: "<context>snapshot</context>" };
    const responses: LLMResponse[] = [
      {
        text: "part one",
        toolCalls: [],
        stopReason: "max_tokens",
        usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
      },
      {
        text: "part two",
        toolCalls: [],
        stopReason: "stop",
        usage: { promptTokens: 120, completionTokens: 10, totalTokens: 130 },
      },
    ];
    const { deps } = makeDeps(responses);
    const calls: Array<{ messages: Message[]; options: any }> = [];
    let responseIndex = 0;
    const call = async (
      _system: string,
      messages: Message[],
      _tools: unknown,
      _onStream: unknown,
      _signal: unknown,
      options: any,
    ): Promise<LLMResponse> => {
      calls.push({ messages: [...messages], options });
      return responses[responseIndex++]!;
    };
    (deps.model as any).call = call;
    (deps.model as any).callWithoutStreaming = call;
    let syncCalls = 0;

    await new TurnLoop(deps, {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      // The engine appends context that history lacks; here, on the first ask.
      syncRunContext: (messages) => {
        syncCalls += 1;
        if (!messages.includes(contextMessage)) messages.push(contextMessage);
      },
    }).run([userMessage]);

    expect(calls).toHaveLength(2);
    expect(syncCalls).toBe(1);
    expect(calls[0]!.messages).toEqual([userMessage, contextMessage]);
    // It is ordinary history afterwards: in place, and not a volatile boundary.
    expect(calls[1]!.messages[1]).toBe(contextMessage);
    expect(calls[0]!.options.promptCache.stablePrefixMessageCount).toBe(2);
    expect(calls[1]!.options.promptCache.stablePrefixMessageCount).toBe(calls[1]!.messages.length);
  });

  it("puts the stable prefix at the run start, or before a pending rewrite", async () => {
    const head: Message = { role: "user", content: "instructions" };
    const oldTask: Message = { role: "user", content: "earlier task" };
    const oldAnswer: Message = { role: "assistant", content: "earlier answer" };
    const task: Message = { role: "user", content: "task" };
    const volatileMessage: Message = { role: "user", content: "runtime status" };
    const responses: LLMResponse[] = [
      {
        text: "part one",
        toolCalls: [],
        stopReason: "max_tokens",
        usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
      },
      {
        text: "done",
        toolCalls: [],
        stopReason: "stop",
        usage: { promptTokens: 120, completionTokens: 10, totalTokens: 130 },
      },
    ];
    const { deps } = makeDeps(responses);
    const counts: number[] = [];
    let responseIndex = 0;
    const call = async (
      _system: string,
      _messages: Message[],
      _tools: unknown,
      _onStream: unknown,
      _signal: unknown,
      options: any,
    ): Promise<LLMResponse> => {
      counts.push(options.promptCache.stablePrefixMessageCount);
      return responses[responseIndex++]!;
    };
    (deps.model as any).call = call;
    (deps.model as any).callWithoutStreaming = call;
    // The manager only ever sees the list without the volatile message; it
    // reports the boundary by reference. Pending from the second request on.
    (deps.contextManager as any).getPendingRewriteBoundaryMessage = () =>
      counts.length > 0 ? oldAnswer : undefined;

    await new TurnLoop(deps, {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      volatileContextMessages: [volatileMessage],
      runStartMessage: task,
    }).run([head, oldTask, oldAnswer, task, volatileMessage]);

    // Run start (index of `task`), then just before the pending rewrite.
    expect(counts).toEqual([3, 2]);
  });

  it("forwards a primary diagnostic sample with the effective prefix fingerprint", async () => {
    const { deps } = makeDeps([respWithCache()]);
    const samples: any[] = [];
    deps.recordCacheReadDiagnostics = (sample) => {
      samples.push(sample);
    };

    await new TurnLoop(deps, { maxTurns: 2, maxToolCallsPerTurn: 10 }).run([
      { role: "user", content: "hi" },
    ]);

    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      requestKind: "primary",
      usage: { cacheReadTokens: 800 },
      fingerprint: {
        version: 1,
        cacheScopeHash: "scope",
        systemHash: "system",
        toolsHash: "tools",
        configHash: "config",
      },
    });
    // The chain covers the messages sent in that request: hashes only.
    // (this fixture's request is the user message plus one context message).
    const digest = { hash: expect.stringMatching(/^[0-9a-f]{16}$/), hasToolResult: false };
    expect(samples[0].messages).toEqual([
      { ...digest, role: "user" },
      { ...digest, role: "user" },
    ]);
    expect(JSON.stringify(samples[0].messages)).not.toContain("hi");
  });

  it("hashes the request messages at dispatch, not when usage is recorded", async () => {
    const { deps } = makeDeps([respWithCache()]);
    const samples: any[] = [];
    deps.recordCacheReadDiagnostics = (sample) => {
      samples.push(sample);
    };
    const realCall = deps.model.call.bind(deps.model);
    let sentChain: unknown;
    (deps.model as any).call = async (sys: string, messages: Message[], ...rest: unknown[]) => {
      sentChain = hashPromptMessages(messages);
      // Rewrite a sent message in place while the request is in flight.
      messages[0]!.content = "rewritten after dispatch";
      return (realCall as any)(sys, messages, ...rest);
    };

    await new TurnLoop(deps, { maxTurns: 2, maxToolCallsPerTurn: 10 }).run([
      { role: "user", content: "hi" },
    ]);

    expect(samples).toHaveLength(1);
    expect(samples[0].messages).toEqual(sentChain);
    expect(samples[0].messages[0].hash).toBe(
      hashPromptMessages([{ role: "user", content: "hi" }])[0]!.hash,
    );
  });

  it("does not let the no-tools max-turn summary replace the primary cache baseline", async () => {
    const { deps } = makeDeps([respWithCache()]);
    const samples: any[] = [];
    deps.recordCacheReadDiagnostics = (sample) => {
      samples.push(sample);
    };

    await new TurnLoop(deps, { maxTurns: 0, maxToolCallsPerTurn: 10 }).run([
      { role: "user", content: "hi" },
    ]);

    expect(samples).toEqual([]);
  });

  it("labels message-estimate usage updates as heuristic low confidence", () => {
    const { deps } = makeDeps([respNoCache()]);
    const events: StreamEvent[] = [];
    const loop = new TurnLoop(deps, {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      onStream: (e) => {
        events.push(e);
      },
    });

    (loop as any).emitCtxFromMessages([{ role: "user", content: "hi" }]);

    const usageUpdate = events.find((e) => e.type === "usage_update") as
      | Extract<StreamEvent, { type: "usage_update" }>
      | undefined;
    expect(usageUpdate).toBeDefined();
    expect(usageUpdate!.promptTokensSource).toBe("heuristic_estimate");
    expect(usageUpdate!.promptTokensConfidence).toBe("low");
  });

  it("labels overhead-adjusted message estimates as calibrated medium confidence", () => {
    const { deps } = makeDeps([respNoCache()], undefined, undefined, 500);
    const events: StreamEvent[] = [];
    const loop = new TurnLoop(deps, {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      onStream: (e) => {
        events.push(e);
      },
    });

    (loop as any).emitCtxFromMessages([{ role: "user", content: "hi" }]);

    const usageUpdate = events.find((e) => e.type === "usage_update") as
      | Extract<StreamEvent, { type: "usage_update" }>
      | undefined;
    expect(usageUpdate).toBeDefined();
    expect(usageUpdate!.promptTokensSource).toBe("calibrated_estimate");
    expect(usageUpdate!.promptTokensConfidence).toBe("medium");
  });

  it("records actual usage with the current messages for hybrid estimation", async () => {
    const calls: Array<{
      inputTokens: number;
      messageCount: number;
      messages?: Message[];
    }> = [];
    const { deps } = makeDeps([respNoCache()], undefined, (inputTokens, messageCount, messages) => {
      calls.push({ inputTokens, messageCount, messages: messages ? [...messages] : undefined });
    });
    const config: TurnLoopConfig = {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
    };
    const loop = new TurnLoop(deps, config);

    await loop.run([{ role: "user", content: "hi" }]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.inputTokens).toBe(1000);
    expect(calls[0]!.messages).toBeDefined();
    expect(calls[0]!.messageCount).toBe(calls[0]!.messages!.length);
    expect(calls[0]!.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("records actual usage against the volatile-stripped manager history", async () => {
    const userMessage: Message = { role: "user", content: "hi" };
    const volatileMessage: Message = {
      role: "user",
      content: "<dynamicContext>volatile git status</dynamicContext>",
    };
    const assistantText = "assistant post-anchor payload ".repeat(20);
    const actualPromptTokens = 1000;
    const contextManager = new ContextManager({ maxTokens: 1_000_000 });
    const anchors: ReturnType<ContextManager["recordActualUsage"]>[] = [];
    const { deps } = makeDeps(
      [
        {
          text: assistantText,
          toolCalls: [],
          stopReason: "stop",
          usage: {
            promptTokens: actualPromptTokens,
            completionTokens: 20,
            totalTokens: actualPromptTokens + 20,
          },
        },
      ],
      undefined,
      (inputTokens, messageCount, messages) => {
        anchors.push(contextManager.recordActualUsage(inputTokens, messageCount, messages));
      },
    );
    const loop = new TurnLoop(deps, {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      volatileContextMessages: [volatileMessage],
    });

    const result = await loop.run([userMessage, volatileMessage]);
    const managerVisibleHistory = result.messages.filter((message) => message !== volatileMessage);
    const assistantMessage = managerVisibleHistory[managerVisibleHistory.length - 1]!;
    const checked = contextManager.checkLimits(managerVisibleHistory);

    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({
      promptTokens: actualPromptTokens,
      messageCount: 1,
      estimateAtAnchor: estimateTokens([userMessage]),
    });
    expect(assistantMessage).toEqual({ role: "assistant", content: assistantText });
    expect(checked.tokens).toBe(actualPromptTokens + estimateTokens([assistantMessage]));
    expect(checked.promptTokensSource).toBe("anchor_delta");
  });

  it("forwards cacheReadTokens and cacheCreationTokens from the response usage", async () => {
    const events = await runCapturingEvents([respWithCache()]);
    const usageUpdate = events.find((e) => e.type === "usage_update") as
      | Extract<StreamEvent, { type: "usage_update" }>
      | undefined;
    expect(usageUpdate).toBeDefined();
    expect(usageUpdate!.promptTokens).toBe(1000);
    expect(usageUpdate!.cacheReadTokens).toBe(800);
    expect(usageUpdate!.cacheCreationTokens).toBe(50);
    expect(usageUpdate!.promptTokensSource).toBe("provider_usage");
    expect(usageUpdate!.promptTokensConfidence).toBe("high");
    expect(usageUpdate!.singleTurnPromptTokens).toBe(1000);
    expect(usageUpdate!.singleTurnCacheReadTokens).toBe(800);
    expect(usageUpdate!.singleTurnCacheCreationTokens).toBe(50);
    expect(usageUpdate!.singleTurnCacheHitRate).toBeCloseTo(0.8, 5);
  });

  it("omits cache fields when the provider reported none", async () => {
    const events = await runCapturingEvents([respNoCache()]);
    const usageUpdate = events.find((e) => e.type === "usage_update") as
      | Extract<StreamEvent, { type: "usage_update" }>
      | undefined;
    expect(usageUpdate).toBeDefined();
    expect(usageUpdate!.promptTokens).toBe(1000);
    expect(usageUpdate!.cacheReadTokens).toBeUndefined();
    expect(usageUpdate!.cacheCreationTokens).toBeUndefined();
    expect(usageUpdate!.singleTurnCacheHitRate).toBeUndefined();
  });

  it("emits whole-session cumulative fields from the monotonic recorder", async () => {
    const events = await runCapturingEventsWithCumulative([respWithCache()]);
    const usageUpdate = events.find((e) => e.type === "usage_update") as
      | Extract<StreamEvent, { type: "usage_update" }>
      | undefined;
    expect(usageUpdate).toBeDefined();
    expect(usageUpdate!.cumulativePromptTokens).toBe(1000);
    expect(usageUpdate!.cumulativeCacheReadTokens).toBe(800);
    expect(usageUpdate!.cumulativeCacheCreationTokens).toBe(50);
    expect(usageUpdate!.cumulativeCacheHitRate).toBeCloseTo(0.8, 5);
    expect(usageUpdate!.sessionPromptTokens).toBe(1000);
  });

  it("sums continuation responses into the current single-turn metric", async () => {
    const events = await runCapturingEvents([
      {
        ...respWithCache(),
        text: "part one",
        stopReason: "max_tokens",
      },
      {
        text: "part two",
        toolCalls: [],
        stopReason: "stop",
        usage: {
          promptTokens: 200,
          completionTokens: 10,
          totalTokens: 210,
          cacheReadTokens: 100,
          cacheCreationTokens: 0,
        },
      },
    ]);
    const usageUpdates = events.filter(
      (e): e is Extract<StreamEvent, { type: "usage_update" }> =>
        e.type === "usage_update" && e.singleTurnPromptTokens !== undefined,
    );
    expect(usageUpdates.length).toBeGreaterThanOrEqual(2);
    const finalUpdate = usageUpdates[usageUpdates.length - 1]!;
    expect(finalUpdate.singleTurnPromptTokens).toBe(1200);
    expect(finalUpdate.singleTurnCacheReadTokens).toBe(900);
    expect(finalUpdate.singleTurnCacheCreationTokens).toBe(50);
    expect(finalUpdate.singleTurnCacheHitRate).toBeCloseTo(0.75, 5);
  });

  it("accumulates tool steps and continuations across the whole user run", async () => {
    const events = await runCapturingEvents([
      {
        ...respWithCache(),
        toolCalls: [{ id: "read-1", toolName: "Read", args: {} }],
        stopReason: "tool_use",
      },
      { ...respWithCache(), text: "part one", stopReason: "max_tokens" },
      {
        ...respWithCache(),
        text: "part two",
        usage: {
          promptTokens: 200,
          completionTokens: 10,
          totalTokens: 210,
          cacheReadTokens: 100,
          cacheCreationTokens: 0,
        },
      },
    ]);
    const updates = events.filter(
      (event): event is Extract<StreamEvent, { type: "usage_update" }> =>
        event.type === "usage_update" && event.singleTurnPromptTokens !== undefined,
    );
    expect(updates.map((event) => event.singleTurnPromptTokens)).toEqual([1000, 2000, 2200]);
    expect(updates.at(-1)).toMatchObject({
      promptTokens: 200,
      singleTurnPromptTokens: 2200,
      singleTurnCacheReadTokens: 1700,
      singleTurnCacheCreationTokens: 100,
    });
    expect(updates.at(-1)!.singleTurnCacheHitRate).toBeCloseTo(1700 / 2200, 5);
  });

  it("emits accumulated usage for uncached continuations with unchanged prompt size", async () => {
    const events = await runCapturingEvents([
      { ...respNoCache(), text: "part one", stopReason: "max_tokens" },
      { ...respNoCache(), text: "part two" },
    ]);
    const updates = events.filter(
      (event): event is Extract<StreamEvent, { type: "usage_update" }> =>
        event.type === "usage_update" && event.singleTurnPromptTokens !== undefined,
    );
    expect(updates.map((event) => event.singleTurnPromptTokens)).toEqual([1000, 2000]);
    expect(updates.at(-1)).toMatchObject({
      promptTokens: 1000,
      singleTurnCacheReadTokens: 0,
      singleTurnCacheCreationTokens: 0,
    });
  });

  it("retains usage when the same user run re-enters its loop for background completion", async () => {
    const { deps } = makeDeps([respWithCache(), respWithCache()]);
    const events: StreamEvent[] = [];
    const loop = new TurnLoop(deps, {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      onStream: (event) => events.push(event),
    });
    const first = await loop.run([{ role: "user", content: "start" }]);
    await loop.run([
      ...first.messages,
      { role: "user", content: "<system-reminder>Background work completed.</system-reminder>" },
    ]);
    const updates = events.filter(
      (event): event is Extract<StreamEvent, { type: "usage_update" }> =>
        event.type === "usage_update" && event.singleTurnPromptTokens !== undefined,
    );
    expect(updates.map((event) => event.singleTurnPromptTokens)).toEqual([1000, 2000]);
  });

  it("starts the next user run at zero while keeping session totals cumulative", async () => {
    let cumulativePromptTokens = 0;
    const { deps } = makeDeps([respWithCache()], (usage) => ({
      cumulativePromptTokens: (cumulativePromptTokens += usage.promptTokens),
      cumulativeCacheReadTokens: 0,
      cumulativeCacheCreationTokens: 0,
    }));
    const events: StreamEvent[] = [];
    const config: TurnLoopConfig = {
      maxTurns: 5,
      maxToolCallsPerTurn: 10,
      onStream: (event) => events.push(event),
    };
    const first = await new TurnLoop(deps, config).run([{ role: "user", content: "first" }]);
    await new TurnLoop(deps, config).run([...first.messages, { role: "user", content: "second" }]);
    const updates = events.filter(
      (event): event is Extract<StreamEvent, { type: "usage_update" }> =>
        event.type === "usage_update" && event.singleTurnPromptTokens !== undefined,
    );
    expect(updates.map((event) => event.singleTurnPromptTokens)).toEqual([1000, 1000]);
    expect(updates.map((event) => event.cumulativePromptTokens)).toEqual([1000, 2000]);
  });

  it("includes the final max-turn summary in the emitted user-run usage", async () => {
    const { deps } = makeDeps([
      {
        ...respWithCache(),
        toolCalls: [{ id: "read-1", toolName: "Read", args: {} }],
        stopReason: "tool_use",
      },
      respWithCache(),
    ]);
    const events: StreamEvent[] = [];
    const result = await new TurnLoop(deps, {
      maxTurns: 1,
      maxToolCallsPerTurn: 10,
      onStream: (event) => events.push(event),
    }).run([{ role: "user", content: "start" }]);
    const updates = events.filter(
      (event): event is Extract<StreamEvent, { type: "usage_update" }> =>
        event.type === "usage_update" && event.singleTurnPromptTokens !== undefined,
    );
    expect(result.reason).toBe("max_turns");
    expect(updates.at(-1)).toMatchObject({
      singleTurnPromptTokens: 2000,
      singleTurnCacheReadTokens: 1600,
      singleTurnCacheCreationTokens: 100,
    });
  });
});
