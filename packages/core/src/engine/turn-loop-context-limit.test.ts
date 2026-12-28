import { describe, expect, it } from "bun:test";
import { ContextManager } from "../context/manager.js";
import { ContextLimitError } from "../exceptions.js";
import { markContextMessage } from "../session/context-messages.js";
import type { LLMResponse, Message, StreamEvent } from "../types.js";
import { TurnLoop, type TurnLoopConfig, type TurnLoopDeps } from "./turn-loop.js";

function makeDeps(script: Array<LLMResponse | Error>): {
  deps: TurnLoopDeps;
  callArgs: Message[][];
  calls: () => number;
} {
  let i = 0;
  const callArgs: Message[][] = [];
  const call = async (_sys: string, messages: Message[]): Promise<LLMResponse> => {
    callArgs.push(messages.map((message) => ({ ...message })));
    const next = script[Math.min(i, script.length - 1)]!;
    i++;
    if (next instanceof Error) throw next;
    return next;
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
    summarize: undefined,
  } as unknown as TurnLoopDeps["model"];

  const deps: TurnLoopDeps = {
    model,
    toolExecutor: {
      setLogger() {},
      getInvestigationGuard: () => undefined,
      getTaskGuard: () => undefined,
      isConcurrencySafe: () => false,
    } as unknown as TurnLoopDeps["toolExecutor"],
    contextManager: new ContextManager({ maxTokens: 1_000_000 }),
    hooks: {
      async emit() {
        return {};
      },
    } as unknown as TurnLoopDeps["hooks"],
    transcript: {
      appendToolUse() {},
      appendToolResult() {},
      appendTurnBoundary() {},
      appendMessage() {
        return { id: crypto.randomUUID() };
      },
    } as unknown as TurnLoopDeps["transcript"],
    systemPrompt: "sys",
    tools: [],
    sessionId: "ctx-limit-test",
    ctxOverheadStore: { get: () => 0, set: () => {} },
  };

  return { deps, callArgs, calls: () => i };
}

const config: TurnLoopConfig = { maxTurns: 5, maxToolCallsPerTurn: 10 };

const done = (text = "done"): LLMResponse => ({
  text,
  toolCalls: [],
  stopReason: "stop",
  usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
});

const history: Message[] = [
  { role: "user", content: "round-0 user seed" },
  { role: "assistant", content: "round-1 assistant" },
  { role: "user", content: "round-1 user followup" },
  { role: "assistant", content: "round-2 assistant" },
  { role: "user", content: "current request" },
];

describe("TurnLoop context-limit recovery", () => {
  it("drops the oldest reply, not what the user asked for, and retries", async () => {
    const { deps, callArgs, calls } = makeDeps([new ContextLimitError("fake"), done("recovered")]);
    const loop = new TurnLoop(deps, config);

    const result = await loop.run(history);

    expect(result.reason).toBe("completed");
    expect(result.text).toBe("recovered");
    expect(calls()).toBe(2);

    expect(JSON.stringify(callArgs[0])).toContain("round-1 assistant");
    const retryPayload = JSON.stringify(callArgs[1]);
    expect(retryPayload).not.toContain("round-1 assistant");
    expect(retryPayload).toContain("round-0 user seed");
    expect(retryPayload).toContain("round-2 assistant");
    expect(retryPayload).toContain("current request");
    expect(retryPayload).toContain("Earlier messages were removed");
  });

  it("re-syncs the run context after dropping rounds, before the retry", async () => {
    const { deps, callArgs } = makeDeps([new ContextLimitError("fake"), done("recovered")]);
    const snapshot: Message = { role: "user", content: "RUN CONTEXT SNAPSHOT" };
    // Stands in for the context ledger: resend when history no longer has it.
    const syncRunContext = (messages: Message[]): void => {
      if (!messages.includes(snapshot)) messages.push(snapshot);
    };
    markContextMessage(snapshot, { kind: "ledger", eventId: "event-1", emission: "snapshot" });
    const seeded: Message[] = [...history.slice(0, 2), snapshot, ...history.slice(2)];
    const result = await new TurnLoop(deps, { ...config, syncRunContext }).run(seeded);

    expect(result.reason).toBe("completed");
    const withSnapshot = (request: Message[]): number =>
      request.filter((message) => message.content === snapshot.content).length;
    expect(withSnapshot(callArgs[0]!)).toBe(1);
    // The dropped round took the snapshot with it; the retry carries it again.
    expect(JSON.stringify(callArgs[1])).not.toContain("round-1 assistant");
    expect(withSnapshot(callArgs[1]!)).toBe(1);
    expect(callArgs[1]!.at(-1)!.content).toBe(snapshot.content);
  });

  it("returns prompt_too_long and emits an error after three failed recovery attempts", async () => {
    const events: StreamEvent[] = [];
    const { deps, calls } = makeDeps([
      new ContextLimitError("fake"),
      new ContextLimitError("fake"),
      new ContextLimitError("fake"),
      new ContextLimitError("fake"),
    ]);
    const loop = new TurnLoop(deps, {
      ...config,
      onStream: (event) => {
        events.push(event);
      },
    });

    const result = await loop.run(history);

    expect(result.reason).toBe("prompt_too_long");
    expect(calls()).toBe(4);
    expect(events).toContainEqual({
      type: "error",
      error: "Context limit exceeded after 3 recovery attempts",
    });
  });
});
