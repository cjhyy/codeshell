import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextLimitError } from "../exceptions.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse, Message, StreamEvent, ToolCall } from "../types.js";
import { Engine } from "./engine.js";

/**
 * What history looks like after a compaction that did not work out: driven
 * through a real Engine, with only the model client replaced.
 */
const provider = "fake-compaction-failure";
const ROUNDS = 12;
/** The seeded history is about 22.6k tokens. */
const UNDER_LIMIT = 25_000;
const OVER_LIMIT = 20_000;
const ROOMY = 1_000_000;

interface Scenario {
  onSummary: (options: CreateMessageOptions, call: number) => LLMResponse;
  onMain?: (options: CreateMessageOptions, call: number) => LLMResponse;
  summaryPrompts: string[];
  mainRequests: Message[][];
}
const scenarios = new Map<string, Scenario>();

const reply = (text: string, stopReason = "end_turn", toolCalls: ToolCall[] = []): LLMResponse => ({
  text,
  toolCalls,
  stopReason,
});

class CompactionFailureClient extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const scenario = scenarios.get(this.model)!;
    if (options.systemPrompt.includes("conversation summarizer")) {
      scenario.summaryPrompts.push(String(options.messages[0]!.content));
      return scenario.onSummary(options, scenario.summaryPrompts.length);
    }
    if (!options.systemPrompt.includes("Working directory:")) return reply("auxiliary reply");
    scenario.mainRequests.push(structuredClone(options.messages));
    return scenario.onMain?.(options, scenario.mainRequests.length) ?? reply("ok");
  }
}
registerProvider(provider, CompactionFailureClient);

const failures: Record<string, Scenario["onSummary"]> = {
  "the service is unavailable": () => {
    throw new Error("503 upstream unavailable");
  },
  "the summary is cut off": () => reply("partial ".repeat(500), "length"),
};
const SUMMARY = "SUMMARY-OF-EARLIER-WORK " + "condensed context ".repeat(12);

const all = Array.from({ length: ROUNDS }, (_, index) => index);
const visible = (messages: Message[] | undefined): number[] => {
  const text = JSON.stringify(messages ?? []);
  return all.filter((index) => text.includes(`USERFACT-${index} `));
};
const allMention = (requests: Message[][], text: string): boolean[] =>
  requests.map((request) => JSON.stringify(request).includes(text));
const compactions = (events: StreamEvent[]): string[] =>
  events.flatMap((event) => (event.type === "context_compact" ? [event.strategy] : []));

describe("a compaction that could not be written", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    scenarios.clear();
  });

  function setup(
    onSummary: Scenario["onSummary"],
    options: { isSubAgent?: boolean; maxTurns?: number; onMain?: Scenario["onMain"] } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "engine-compaction-failure-"));
    roots.push(root);
    const model = `${provider}-${crypto.randomUUID()}`;
    const scenario: Scenario = {
      onSummary,
      onMain: options.onMain,
      summaryPrompts: [],
      mainRequests: [],
    };
    scenarios.set(model, scenario);
    const makeEngine = (maxContextTokens: number): Engine => {
      const engine = new Engine({
        llm: { provider, model, apiKey: "test" } as never,
        cwd: root,
        sessionStorageDir: join(root, "sessions"),
        enabledBuiltinTools: [],
        settingsScope: "isolated",
        maxContextTokens,
        maxTurns: options.maxTurns ?? 20,
        headless: true,
        permissionMode: "bypassPermissions",
        isSubAgent: options.isSubAgent === true,
      } as never);
      (engine as unknown as { hooks: { clear(): void } }).hooks.clear();
      return engine;
    };
    const seed = (engine: Engine, chars = 2_750): void => {
      const { transcript } = engine.getSessionManager().create(root, model, provider, "s1");
      for (const index of all) {
        transcript.appendMessage("user", `USERFACT-${index} ${"u".repeat(chars)}`);
        transcript.appendMessage("assistant", `REPLYFACT-${index} ${"a".repeat(chars)}`);
      }
    };
    const run = async (engine: Engine, task: string, signal?: AbortSignal) => {
      const events: StreamEvent[] = [];
      const first = scenario.mainRequests.length;
      const result = await engine.run(task, {
        sessionId: "s1",
        signal,
        onStream: (event) => events.push(event),
      });
      return { result, events, requests: scenario.mainRequests.slice(first) };
    };
    return { scenario, makeEngine, seed, run };
  }

  for (const isSubAgent of [false, true]) {
    const who = isSubAgent ? "sub-agent" : "session";

    for (const [why, onSummary] of Object.entries(failures)) {
      it(`keeps a ${who}'s history when ${why}`, async () => {
        const { scenario, makeEngine, seed, run } = setup(onSummary, { isSubAgent });
        const engine = makeEngine(UNDER_LIMIT);
        seed(engine);

        const first = await run(engine, "Q1");
        expect(first.result.reason).toBe("completed");
        expect(scenario.summaryPrompts.length).toBeGreaterThan(0);
        expect(visible(first.requests[0])).toEqual(all);
        expect(compactions(first.events)).toEqual([]);

        // Neither the live cache nor the disk keeps a shortened version.
        expect(visible((await run(engine, "Q2")).requests[0])).toEqual(all);
        expect(visible((await run(makeEngine(ROOMY), "Q3")).requests[0])).toEqual(all);
      });
    }

    it(`keeps a ${who}'s history when Stop lands while the summary is being written`, async () => {
      const stop = new AbortController();
      // The provider ignores the cancellation and still delivers its summary.
      const { scenario, makeEngine, seed, run } = setup(
        (_options, call) => {
          if (call === 1) stop.abort();
          return reply(SUMMARY);
        },
        { isSubAgent },
      );
      const engine = makeEngine(UNDER_LIMIT);
      seed(engine);

      const stopped = await run(engine, "Q1", stop.signal);
      expect(stopped.result.reason).toBe("aborted_streaming");
      expect(scenario.summaryPrompts).toHaveLength(1);
      expect(stopped.requests).toEqual([]);
      expect(compactions(stopped.events)).toEqual([]);

      expect(visible((await run(makeEngine(ROOMY), "Q2")).requests[0])).toEqual(all);
    });
  }

  it("works from the whole history again after Stop interrupted a summary", async () => {
    const stop = new AbortController();
    const { scenario, makeEngine, seed, run } = setup((_options, call) => {
      if (call === 1) stop.abort();
      return reply(SUMMARY);
    });
    const engine = makeEngine(UNDER_LIMIT);
    seed(engine);
    await run(engine, "Q1", stop.signal);

    const { requests } = await run(engine, "Q2");
    const summarized: Message = { role: "user", content: scenario.summaryPrompts[1] ?? "" };
    expect(visible([summarized, ...requests[0]!])).toEqual(all);
  });

  for (const [why, onSummary] of Object.entries(failures)) {
    it(`reports a manual compaction as failed when ${why}`, async () => {
      const { scenario, makeEngine, seed, run } = setup(onSummary);
      const engine = makeEngine(ROOMY);
      seed(engine);

      await expect(engine.forceCompact("s1")).rejects.toThrow();
      expect(scenario.summaryPrompts).toHaveLength(1);

      expect(visible((await run(engine, "Q1")).requests[0])).toEqual(all);
    });
  }

  it("leaves a conversation whole when its summary would not be any shorter", async () => {
    const { scenario, makeEngine, seed, run } = setup(() => reply(SUMMARY.repeat(10)));
    const engine = makeEngine(ROOMY);
    seed(engine, 10);

    const { before, after, strategy } = await engine.forceCompact("s1");
    expect(scenario.summaryPrompts).toHaveLength(1);
    expect({ after, strategy }).toEqual({ after: before, strategy: "no compaction needed" });
    expect(visible((await run(engine, "Q1")).requests[0])).toEqual(all);
  });

  it("writes the summary a manual compaction asks for however often it failed before", async () => {
    let healthy = false;
    const { makeEngine, seed, run } = setup(() => {
      if (!healthy) throw new Error("503 upstream unavailable");
      return reply(SUMMARY);
    });
    const engine = makeEngine(UNDER_LIMIT);
    seed(engine);
    for (let index = 0; index < 3; index++)
      await expect(engine.forceCompact("s1")).rejects.toThrow();

    healthy = true;
    const compacted = await engine.forceCompact("s1");
    expect(compacted.strategy).toBe("summary");
    const { requests } = await run(engine, "Q1");
    expect(allMention(requests, "SUMMARY-OF-EARLIER-WORK")).toEqual([true]);
  });

  describe("when history no longer fits the model", () => {
    /** Tool rounds large enough to push the run's own request out of the recent tail. */
    const busy: Scenario["onMain"] = (_options, call) =>
      call <= 7
        ? reply("w".repeat(12_000), "tool_use", [
            { id: `call-${call}`, toolName: "MissingTool", args: { attempt: call } },
          ])
        : reply("done");

    it("cuts, but keeps the first request, the current one and says where the rest is", async () => {
      const { scenario, makeEngine, seed, run } = setup(failures["the service is unavailable"]!, {
        onMain: busy,
      });
      const engine = makeEngine(OVER_LIMIT);
      seed(engine);

      const { result, events, requests } = await run(engine, "CURRENT-REQUEST please");
      expect(result.reason).toBe("completed");
      expect(scenario.summaryPrompts.length).toBeGreaterThan(0);
      const always = Array(8).fill(true);
      expect(allMention(requests, "CURRENT-REQUEST please")).toEqual(always);
      expect(allMention(requests, "USERFACT-0 ")).toEqual(always);
      expect(allMention(requests, join("sessions", "s1", "transcript.jsonl"))).toEqual(always);
      for (const request of requests) expect(visible(request).length).toBeLessThan(ROUNDS);
      expect(compactions(events)).not.toContain("summary");
      expect(compactions(events).length).toBeGreaterThan(0);
    });

    it("keeps a summary that was already written", async () => {
      const { makeEngine, seed, run } = setup(
        (_options, call) => {
          if (call === 1) return reply(SUMMARY);
          throw new Error("503 upstream unavailable");
        },
        { onMain: busy },
      );
      const engine = makeEngine(OVER_LIMIT);
      seed(engine);

      const { events, requests } = await run(engine, "CURRENT-REQUEST please");
      expect(compactions(events)[0]).toBe("summary");
      expect(compactions(events).slice(1).length).toBeGreaterThan(0);
      const always = Array(8).fill(true);
      expect(allMention(requests, "SUMMARY-OF-EARLIER-WORK")).toEqual(always);
      expect(allMention(requests, "CURRENT-REQUEST please")).toEqual(always);
    });
  });

  it("does not let an old summary stand in for newer steps at the turn limit", async () => {
    const steps = 8;
    const { scenario, makeEngine, seed, run } = setup(() => reply(SUMMARY), {
      maxTurns: steps,
      // The last step alone takes the history past the compaction line again.
      onMain: (_options, call) =>
        call <= steps
          ? reply(`STEP-${call} ${"w".repeat(call === steps ? 20_000 : 1_500)}`, "tool_use", [
              { id: `call-${call}`, toolName: "MissingTool", args: {} },
            ])
          : reply("closing report"),
    });
    const engine = makeEngine(OVER_LIMIT);
    seed(engine);

    const { result, requests } = await run(engine, "Q1");
    expect(result.reason).toBe("max_turns");
    // Each step reaches the closing report itself, or the summary it is given.
    const known = JSON.stringify(requests.at(-1)) + scenario.summaryPrompts.join();
    for (let step = 1; step <= steps; step++) expect(known).toContain(`STEP-${step} `);
  });

  describe("when the provider refuses the request as too long", () => {
    const refuse =
      (times: number): Scenario["onMain"] =>
      (_options, call) => {
        if (call <= times) throw new ContextLimitError(provider);
        return reply("ok");
      };

    it("summarizes once before dropping anything", async () => {
      const { scenario, makeEngine, seed, run } = setup(() => reply(SUMMARY), {
        onMain: refuse(1),
      });
      const engine = makeEngine(ROOMY);
      seed(engine);

      const { result, events, requests } = await run(engine, "CURRENT-REQUEST please");
      expect(result.reason).toBe("completed");
      expect(scenario.summaryPrompts).toHaveLength(1);
      expect(allMention(requests, "SUMMARY-OF-EARLIER-WORK")).toEqual([false, true]);
      expect(allMention(requests, "CURRENT-REQUEST please")).toEqual([true, true]);
      expect(compactions(events)).toEqual(["summary"]);
    });

    it("bounds the summary request it makes for that", async () => {
      const { scenario, makeEngine, seed, run } = setup(() => reply(SUMMARY), {
        onMain: refuse(1),
      });
      const engine = makeEngine(ROOMY);
      seed(engine);

      const { requests } = await run(engine, "Q1");
      const refused = JSON.stringify(requests[0]).length;
      expect(scenario.summaryPrompts[0]!.length).toBeLessThan(refused / 2);
    });

    it("drops old rounds visibly when no summary can be written", async () => {
      const { scenario, makeEngine, seed, run } = setup(failures["the service is unavailable"]!, {
        onMain: refuse(3),
      });
      const engine = makeEngine(ROOMY);
      seed(engine);

      const { result, events, requests } = await run(engine, "CURRENT-REQUEST please");
      expect(result.reason).toBe("completed");
      expect(scenario.summaryPrompts).toHaveLength(1);
      const always = Array(4).fill(true);
      expect(allMention(requests, "CURRENT-REQUEST please")).toEqual(always);
      expect(allMention(requests, "USERFACT-0 ")).toEqual(always);
      const sizes = requests.map((request) => JSON.stringify(request).length);
      expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
      expect(allMention([requests[3]!], join("sessions", "s1", "transcript.jsonl"))).toEqual([
        true,
      ]);
      expect(compactions(events)).toEqual(["emergency", "emergency", "emergency"]);
    });

    it("keeps history for the next message when no attempt was accepted", async () => {
      const { makeEngine, seed, run } = setup(failures["the service is unavailable"]!, {
        onMain: refuse(4),
      });
      const engine = makeEngine(ROOMY);
      seed(engine);

      expect((await run(engine, "Q1")).result.reason).toBe("prompt_too_long");
      expect(visible((await run(engine, "Q2")).requests[0])).toEqual(all);
    });

    it("ends as stopped, not failed, when Stop lands during recovery", async () => {
      const stop = new AbortController();
      const { makeEngine, seed, run } = setup(failures["the service is unavailable"]!, {
        onMain: (_options, call) => {
          if (call === 1) throw new ContextLimitError(provider);
          if (call === 2) {
            stop.abort();
            throw new DOMException("Request cancelled", "AbortError");
          }
          return reply("ok");
        },
      });
      const engine = makeEngine(ROOMY);
      seed(engine);

      const stopped = await run(engine, "Q1", stop.signal);
      expect(stopped.result.reason).toBe("aborted_streaming");
      expect(stopped.events.some((event) => event.type === "error")).toBe(false);
      expect(visible((await run(engine, "Q2")).requests[0])).toEqual(all);
    });
  });
});
