import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message, LLMResponse } from "../types.js";
import type { PromptCacheStrategy } from "../llm/prompt-cache.js";
import { PromptCacheRouteMemory, promptCacheSnapshotPolicy } from "./prompt-cache-route.js";
import { TurnLoop, type TurnLoopDeps } from "./turn-loop.js";
import { installPromptPrefixGuard } from "../testing/prompt-prefix-guard.js";

installPromptPrefixGuard({ beforeEach, afterEach });

const HYBRID = { provider: "openai", model: "gpt-5.6-sol" };
const MINUTE = 60_000;

describe("local snapshot policy", () => {
  const direct = { ...HYBRID, model: "gpt-6.2-sol", baseUrl: "https://api.openai.com/v1" };
  const router = {
    provider: "openai",
    providerKind: "openrouter" as const,
    model: "openai/gpt-6.2-sol",
    baseUrl: "https://openrouter.ai/api/v1",
  };

  test("known GPT routes use a longer idle window without changing the request policy", () => {
    const routes = new PromptCacheRouteMemory();
    const before = routes.policy(router);
    for (const config of [direct, router, { ...router, model: "~openai/gpt-5.6-sol" }]) {
      expect(promptCacheSnapshotPolicy(config).idleMs).toBe(30 * MINUTE);
    }
    expect(routes.policy(router)).toEqual(before);
    expect(routes.ttlMs(router)).toBe(5 * MINUTE);
  });

  test("unknown endpoints, other models and explicit overrides stay conservative", () => {
    for (const config of [
      HYBRID,
      { ...HYBRID, baseUrl: "https://proxy.example/v1" },
      { ...router, baseUrl: "https://openrouter.ai.example/api/v1" },
      { ...router, providerKind: "openai" as const },
      { ...router, model: "openai/gpt-5.5" },
      { ...router, model: "anthropic/claude" },
      { ...direct, promptCaching: "provider-managed" as const },
      { ...direct, promptCaching: "openai-implicit" as const },
      { provider: "anthropic", model: "claude" },
    ]) {
      expect(promptCacheSnapshotPolicy(config).idleMs).toBe(5 * MINUTE);
    }
    expect(promptCacheSnapshotPolicy({ ...HYBRID, promptCaching: "openai-hybrid" }).idleMs).toBe(
      30 * MINUTE,
    );
  });

  test("a route change under the same key invalidates the snapshot without exposing settings", () => {
    const config = { ...router, modelKey: "same-id", apiKey: "fixture-only" };
    const first = promptCacheSnapshotPolicy(config);
    expect(first).toEqual({ route: expect.stringMatching(/^[0-9a-f]{64}$/), idleMs: 30 * MINUTE });
    expect(promptCacheSnapshotPolicy({ ...config, apiKey: "other-key" })).toEqual(first);
    for (const patch of [{ baseUrl: direct.baseUrl }, { model: "openai/gpt-6.1" }]) {
      expect(promptCacheSnapshotPolicy({ ...config, ...patch }).route).not.toBe(first.route);
    }
  });
});

describe("PromptCacheRouteMemory", () => {
  test("a reported implicit fallback sticks for the route: no tail placement, implicit TTL", () => {
    const routes = new PromptCacheRouteMemory();
    expect(routes.usesExplicitBreakpoints(HYBRID)).toBe(true);
    expect(routes.ttlMs(HYBRID)).toBe(30 * MINUTE);

    expect(routes.observe(HYBRID, "openai-hybrid")).toBe(false);
    expect(routes.observe(HYBRID, undefined)).toBe(false);
    expect(routes.observe(HYBRID, "openai-implicit")).toBe(true);
    // Reported once; later observations change nothing.
    expect(routes.observe(HYBRID, "openai-implicit")).toBe(false);

    expect(routes.usesExplicitBreakpoints(HYBRID)).toBe(false);
    expect(routes.ttlMs(HYBRID)).toBe(5 * MINUTE);
    expect(routes.policy(HYBRID).strategy).toBe("openai-implicit");
    // Tool discovery does not depend on the cache fields.
    expect(routes.policy(HYBRID).toolDiscovery).toBe(
      new PromptCacheRouteMemory().policy(HYBRID).toolDiscovery,
    );
  });

  test("other routes and implicit-only routes are unaffected", () => {
    const routes = new PromptCacheRouteMemory();
    routes.observe(HYBRID, "openai-implicit");
    const otherEndpoint = { ...HYBRID, baseUrl: "https://gateway.example/v1" };
    expect(routes.usesExplicitBreakpoints(otherEndpoint)).toBe(true);
    // A route configured implicit never records a "fallback".
    const implicitRoute = { provider: "openai", model: "gpt-5.5" };
    expect(routes.observe(implicitRoute, "openai-implicit")).toBe(false);
  });
});

function done(): LLMResponse {
  return {
    text: "",
    toolCalls: [{ id: "c1", toolName: "Read", args: {} }],
    stopReason: "tool_use",
    usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 },
  };
}

describe("TurnLoop follows the client's effective cache strategy", () => {
  test("observes provider fallback once without rewriting the pending prefix", async () => {
    let strategy: PromptCacheStrategy = "openai-hybrid";
    const requests: Message[][] = [];
    let calls = 0;
    const call = async (_system: string, messages: Message[]): Promise<LLMResponse> => {
      requests.push([...messages]);
      calls++;
      // The endpoint rejected explicit fields during the first request.
      strategy = "openai-implicit";
      return calls >= 3 ? { ...done(), toolCalls: [], stopReason: "stop" } : done();
    };
    const fallbacks: number[] = [];
    const deps = {
      model: {
        call,
        callWithoutStreaming: call,
        getOutputTokens: () => 0,
        getEffectivePromptCacheStrategy: () => strategy,
      },
      toolExecutor: {
        setLogger() {},
        getInvestigationGuard: () => undefined,
        getTaskGuard: () => undefined,
        isConcurrencySafe: () => false,
        executeSingle: async (c: { id: string; toolName: string }) => ({
          id: c.id,
          toolName: c.toolName,
          result: "ok",
        }),
      },
      contextManager: {
        manageAsync: async (m: Message[]) => m,
        manage: (m: Message[]) => m,
        recordActualUsage: () => undefined,
        shouldReactiveCompact: () => false,
      },
      hooks: { emit: async () => ({}) },
      transcript: {
        appendToolUse() {},
        appendToolResult() {},
        appendTurnBoundary() {},
        appendTurnStopped() {},
        appendMessage() {
          return { id: crypto.randomUUID() };
        },
      },
      systemPrompt: "sys",
      tools: [],
      sessionId: "route-test",
      ctxOverheadStore: { get: () => 0, set: () => {} },
    } as unknown as TurnLoopDeps;

    const task: Message = { role: "user", content: "task" };
    const result = await new TurnLoop(deps, {
      maxTurns: 5,
      maxToolCallsPerTurn: 5,
      onPromptCacheFallback: () => fallbacks.push(calls),
    }).run([task]);

    expect(result.reason).toBe("completed");
    expect(requests.length).toBe(3);
    expect(requests.every((request) => request[0] === task)).toBe(true);
    expect(fallbacks).toEqual([1]);
  });
});
