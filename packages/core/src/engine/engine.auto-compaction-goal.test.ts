import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse, TokenUsage } from "../types.js";
import { Engine } from "./engine.js";

const provider = "fake-auto-compaction-goal";
const MAIN_USAGE: TokenUsage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const COMPACTION_USAGE: TokenUsage = {
  promptTokens: 80_000,
  completionTokens: 20_000,
  totalTokens: 100_000,
};

type Scenario = {
  responses: LLMResponse[];
  mainCalls: number;
  summaryCalls: number;
  judgeCalls: number;
  mainCallsAtFirstSummary?: number;
  onFirstSummary?: () => void;
  judgePrompts: string[];
  mainTokens: number;
  summaryTokens: number;
  auxiliaryTokens: number;
  auxiliaryTokensAtJudge?: number;
};

const scenarios = new Map<string, Scenario>();

function response(text: string, toolCallId?: string, usage = MAIN_USAGE): LLMResponse {
  return {
    text,
    toolCalls: toolCallId
      ? [{ id: toolCallId, toolName: "MissingTool", args: { attempt: toolCallId } }]
      : [],
    stopReason: toolCallId ? "tool_use" : "stop",
    usage,
  };
}

function compactionResponses(): LLMResponse[] {
  const earlyPayload = "large assistant history payload ".repeat(220);
  return [
    ...Array.from({ length: 10 }, (_, index) =>
      response(`${earlyPayload}${index}`, `missing-${index}`, {
        promptTokens: index < 9 ? 2_000 : 5_000,
        completionTokens: 1,
        totalTokens: index < 9 ? 2_001 : 5_001,
      }),
    ),
    response("finished after compaction", undefined, {
      promptTokens: 5_000,
      completionTokens: 1,
      totalTokens: 5_001,
    }),
  ];
}

class AutoCompactionGoalClient extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const scenario = scenarios.get(this.model);
    if (!scenario) throw new Error(`missing auto-compaction scenario: ${this.model}`);

    if (options.systemPrompt.includes("conversation summarizer")) {
      scenario.summaryCalls++;
      scenario.mainCallsAtFirstSummary ??= scenario.mainCalls;
      if (scenario.summaryCalls === 1) scenario.onFirstSummary?.();
      const summary = response(
        `A factual compacted history summary. ${"condensed context ".repeat(12)}`,
        undefined,
        COMPACTION_USAGE,
      );
      scenario.summaryTokens += summary.usage!.totalTokens;
      this.recordUsage(summary.usage!, options);
      return summary;
    }

    if (options.systemPrompt.includes("目标完成度裁判")) {
      scenario.judgeCalls++;
      scenario.auxiliaryTokensAtJudge ??= scenario.auxiliaryTokens;
      scenario.judgePrompts.push(JSON.stringify(options.messages));
      const verdict = response('{"met":true,"waiting":false,"gaps":""}', undefined, MAIN_USAGE);
      this.recordUsage(verdict.usage!, options);
      return verdict;
    }

    if (!options.systemPrompt.includes("Working directory:")) {
      const auxiliary = response("auxiliary response long enough to be harmless");
      scenario.auxiliaryTokens += auxiliary.usage!.totalTokens;
      this.recordUsage(auxiliary.usage!, options);
      return auxiliary;
    }

    const result = scenario.responses[Math.min(scenario.mainCalls, scenario.responses.length - 1)]!;
    scenario.mainCalls++;
    scenario.mainTokens += result.usage!.totalTokens;
    this.recordUsage(result.usage!, options);
    return result;
  }
}

registerProvider(provider, AutoCompactionGoalClient);

describe("Engine auto-compaction Goal accounting", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    scenarios.clear();
  });

  function setup(name: string, responses: LLMResponse[], isSubAgent = false) {
    const root = mkdtempSync(join(tmpdir(), `engine-auto-compact-goal-${name}-`));
    roots.push(root);
    mkdirSync(join(root, ".code-shell"), { recursive: true });
    writeFileSync(
      join(root, ".code-shell", "settings.json"),
      JSON.stringify({
        context: {
          compactAtRatio: 0.28,
          summarizeAtRatio: 0.99,
          microcompactFloorRatio: 0.28,
        },
      }),
    );
    const model = `${provider}-${name}-${Date.now()}-${Math.random()}`;
    const scenario: Scenario = {
      responses,
      mainCalls: 0,
      summaryCalls: 0,
      judgeCalls: 0,
      judgePrompts: [],
      mainTokens: 0,
      summaryTokens: 0,
      auxiliaryTokens: 0,
    };
    scenarios.set(model, scenario);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd: root,
      sessionStorageDir: join(root, "sessions"),
      enabledBuiltinTools: [],
      preset: "general",
      headless: true,
      isSubAgent,
      maxContextTokens: 10_000,
    });
    (engine as any).hooks.clear();
    return { engine, root, model, scenario };
  }

  it("accounts auto-compaction primary-model usage against the Goal budget", async () => {
    const { engine, root, scenario } = setup("accounting", compactionResponses());

    const result = await engine.run("complete a long bounded task", {
      sessionId: "auto-compact-accounting",
      cwd: root,
      goal: { objective: "finish the long task", tokenBudget: 1_000_000 },
    });

    expect(result.reason).toBe("completed");
    expect(scenario.summaryCalls).toBeGreaterThan(0);
    // Only sub-agents, continued by a new Engine, record automatic compaction.
    const transcript = engine.getSessionManager().resume(result.sessionId!).transcript;
    expect(transcript.getEvents("context_checkpoint")).toHaveLength(0);
    expect(scenario.judgeCalls).toBe(1);
    expect(engine.getSessionManager().resume(result.sessionId!).state).toMatchObject({
      cacheUsageVersion: 1,
      cumulativePromptTokens: scenario.responses
        .slice(0, scenario.mainCalls)
        .reduce((total, response) => total + response.usage!.promptTokens, 0),
    });
    expect(scenario.judgePrompts[0]).toContain("最近的完整对话");
    // Tool summaries are hidden from the foreground request list but are real
    // billed calls and therefore part of the returned usage and Goal budget.
    expect(result.usage.totalTokens).toBeGreaterThanOrEqual(
      scenario.mainTokens +
        scenario.summaryTokens +
        scenario.auxiliaryTokensAtJudge! +
        MAIN_USAGE.totalTokens,
    );
  });

  it("does not issue the main request after compaction exhausts the Goal budget", async () => {
    const { engine, root, scenario } = setup("budget-stop", compactionResponses());

    const result = await engine.run("complete a tightly bounded task", {
      sessionId: "auto-compact-budget-stop",
      cwd: root,
      goal: { objective: "finish without exceeding budget", tokenBudget: 50_000 },
    });

    expect(scenario.summaryCalls).toBeGreaterThan(0);
    expect(scenario.mainCallsAtFirstSummary).toBeDefined();
    expect(scenario.mainCalls).toBe(scenario.mainCallsAtFirstSummary!);
    expect(result.reason).toBe("goal_budget_exhausted");
    expect(result.goalTermination).toBe("token_budget_exhausted");
  });

  it("keeps normal Goal usage accounting unchanged when compaction does not run", async () => {
    const normalUsage: TokenUsage = {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    };
    const { engine, root, scenario } = setup("normal-goal", [
      response("normal completion", undefined, normalUsage),
    ]);

    const result = await engine.run("complete a short task", {
      sessionId: "normal-goal-accounting",
      cwd: root,
      goal: { objective: "finish the short task", tokenBudget: 100 },
    });

    expect(result.reason).toBe("completed");
    expect(scenario.summaryCalls).toBe(0);
    expect(engine.getSessionManager().resume(result.sessionId!).state.cumulativePromptTokens).toBe(
      normalUsage.promptTokens,
    );
    expect(result.usage.totalTokens).toBeGreaterThanOrEqual(
      normalUsage.totalTokens + MAIN_USAGE.totalTokens,
    );
  });

  it("continues normally after auto-compaction when no Goal is active", async () => {
    const { engine, root, scenario } = setup("no-goal", compactionResponses());

    const result = await engine.run("complete a long ordinary task", {
      sessionId: "auto-compact-no-goal",
      cwd: root,
    });

    expect(result.reason).toBe("completed");
    expect(scenario.summaryCalls).toBeGreaterThan(0);
    expect(scenario.mainCalls).toBeGreaterThan(scenario.mainCallsAtFirstSummary!);
  });

  it("accepts and revokes follow-ups during a summary, then injects the survivors in order", async () => {
    const { engine, root, scenario } = setup("queued", compactionResponses());
    const sessionId = "auto-compact-queued";
    const accepted: boolean[] = [];
    const trace: string[] = [];
    let boundaries = 0;
    let runId: string | undefined;
    const attempts: unknown[] = [];
    scenario.onFirstSummary = () => {
      trace.push("summarizing");
      attempts.push("in summary call");
      for (const id of ["first", "withdrawn", "second"]) {
        accepted.push(engine.enqueueSteer(sessionId, id, id, "input-" + id).accepted);
      }
      accepted.push(engine.unsteer(sessionId, "withdrawn"));
    };
    const result = await engine.run("complete a long ordinary task", {
      sessionId,
      cwd: root,
      onStream: (event) => {
        if (event.type === "session_started") runId = event.runId;
        if (event.type === "output_checkpoint" && event.autoCompact)
          attempts.push([event.runId, event.autoCompact]);
        if (event.type === "context_compact" && event.strategy === "summary") {
          if (++boundaries === 1) trace.push("first summary complete");
        }
        if (event.type === "steer_injected") trace.push(event.sessionId + "/" + event.id);
        if (event.type === "turn_complete") trace.push(event.reason);
      },
    });
    expect(result.reason).toBe("completed");
    expect(accepted).toEqual([true, true, true, true]);
    // Multiple model steps can each trigger a real summary in one run.
    expect(boundaries).toBe(scenario.summaryCalls);
    expect(runId).toBeTruthy();
    expect(boundaries).toBeGreaterThan(1);
    expect(attempts).toEqual(
      Array.from({ length: boundaries }, (_, i) => [
        [runId, { sessionId, attempt: i + 1, phase: "started" }],
        ...(i === 0 ? ["in summary call"] : []),
        [runId, { sessionId, attempt: i + 1, phase: "completed" }],
      ]).flat(),
    );
    expect(trace).toEqual([
      "summarizing",
      "first summary complete",
      sessionId + "/first",
      sessionId + "/second",
      "completed",
    ]);
    const transcript = engine.getSessionManager().resume(sessionId).transcript;
    expect(
      transcript.getEvents("message").flatMap(({ data }) => (data.steerId ? [data.steerId] : [])),
    ).toEqual(["first", "second"]);
  });

  for (const outcome of ["failed", "cancelled", "child"] as const) {
    it("pairs real summary attempts on " + outcome, async () => {
      const { engine, root, scenario } = setup(outcome, compactionResponses(), outcome === "child");
      const abort = new AbortController();
      const phases: string[] = [];
      let atStop: string[] | undefined;
      scenario.onFirstSummary = () => {
        if (outcome === "failed") throw new Error("synthetic summary failure");
        if (outcome === "cancelled") {
          abort.abort();
          // The client has not returned yet and will ignore cancellation.
          atStop = phases.slice();
        }
      };
      await engine.run("long bounded task", {
        sessionId: "auto-compact-" + outcome,
        cwd: root,
        signal: abort.signal,
        onStream: (event) => {
          if (event.type === "output_checkpoint" && event.autoCompact)
            phases.push(event.autoCompact.attempt + "/" + event.autoCompact.phase);
          if (event.type === "context_compact" && event.strategy === "summary")
            phases.push("boundary");
        },
      });
      expect(scenario.summaryCalls).toBeGreaterThan(0);
      if (outcome === "child") expect(phases.filter((phase) => phase !== "boundary")).toEqual([]);
      else if (outcome === "cancelled") {
        expect(atStop).toEqual(["1/started", "1/cancelled"]);
        expect(phases).toEqual(atStop);
      } else {
        expect(phases.slice(0, 2)).toEqual(["1/started", "1/failed"]);
        expect(phases.filter((phase) => phase.endsWith("/started"))).toHaveLength(
          scenario.summaryCalls,
        );
        expect(phases.filter((phase) => phase.endsWith("/completed"))).toHaveLength(
          scenario.summaryCalls - 1,
        );
      }
    });
  }
});
