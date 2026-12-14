import { describe, expect, it, spyOn } from "bun:test";
import { currentUsageOwner, withUsageOwner, type UsageOwner } from "../cost-ledger/context.js";
import { LLMError } from "../exceptions.js";
import { LLMClientBase } from "../llm/client-base.js";
import type { CreateMessageOptions } from "../llm/types.js";
import { currentModelAttemptBudget, ModelAttemptBudget } from "../llm/model-attempt-budget.js";
import { logger } from "../logging/logger.js";
import type { SessionBundle } from "../session/session-manager.js";
import { Transcript } from "../session/transcript.js";
import type { LLMResponse } from "../types.js";
import { ModelFacade } from "./model-facade.js";
import {
  OptionalAuxiliaryRequests,
  optionalAuxiliaryRequests,
} from "./optional-auxiliary-requests.js";
import { createRunUsageAccounting, wireRunModelFacade } from "./run-accounting.js";

const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };
const response = (withUsage = true): LLMResponse => ({
  text: "done",
  toolCalls: [],
  stopReason: "stop",
  ...(withUsage ? { usage } : {}),
});

/** Fully local client: no provider SDK, fetch or credentials are involved. */
class OfflineClient extends LLMClientBase {
  readonly calls: CreateMessageOptions[] = [];
  constructor(private readonly respond: (options: CreateMessageOptions) => Promise<LLMResponse>) {
    super({ provider: "openai", model: "offline-fixture" });
  }
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    this.calls.push(options);
    return this.respond(options);
  }
}

describe("ModelFacade primary cache lifecycle", () => {
  for (const method of ["call", "callWithoutStreaming"] as const)
    for (const withUsage of [true, false])
      it(`${method} records request start once after success, ${withUsage ? "with" : "without"} usage`, async () => {
        const clock = spyOn(Date, "now").mockReturnValue(1000);
        const events: string[] = [];
        const stamps: number[] = [];
        const log = spyOn(logger, "info").mockImplementation((event) => {
          if (event === "llm.request") events.push("logged");
        });
        let finish!: (value: LLMResponse) => void;
        const client = new OfflineClient(
          async () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        const transcript = Transcript.inMemory("primary-cache-success");
        const facade = new ModelFacade(client, transcript, undefined, (startedAt) => {
          stamps.push(startedAt);
          events.push("recorded");
        });
        try {
          const pending = facade[method]("system", [], []);
          expect(stamps).toEqual([]);
          clock.mockReturnValue(9000);
          events.push("provider-completed");
          finish(response(withUsage));
          expect((await pending).text).toBe("done");
          expect(stamps).toEqual([1000]);
          expect(events).toEqual(["provider-completed", "recorded", "logged"]);
          expect(client.calls.map((call) => call.stream)).toEqual([method === "call"]);
          expect(transcript.toMessages()).toEqual([{ role: "assistant", content: "done" }]);
        } finally {
          log.mockRestore();
          clock.mockRestore();
        }
      });

  it("rejects a text-only terminal carrying tools, even when the arguments parse", async () => {
    const transcript = Transcript.inMemory("contradictory");
    const client = new OfflineClient(async () => ({
      ...response(),
      toolCalls: [{ id: "uncommitted", toolName: "Write", args: { path: "a" } }],
    }));
    await expect(
      new ModelFacade(client, transcript).callWithoutStreaming("system", [], []),
    ).rejects.toThrow("incompatible model termination");
    expect(transcript.toMessages()).toEqual([]);
  });

  it("retains reasoning and tool blocks while preserving plain reply shapes", async () => {
    const transcript = Transcript.inMemory("response-shapes");
    const client = new OfflineClient(async () => ({
      ...response(),
      stopReason: "tool_calls",
      reasoningContent: "private reasoning",
      toolCalls: [{ id: "call", toolName: "Read", args: { path: "file" } }],
    }));
    await new ModelFacade(client, transcript).callWithoutStreaming("system", [], []);
    expect(transcript.toMessages()).toEqual([
      {
        role: "assistant",
        content: [
          { type: "reasoning", reasoningContent: "private reasoning" },
          { type: "text", text: "done" },
          { type: "tool_use", id: "call", name: "Read", input: { path: "file" } },
        ],
      },
    ]);
  });

  for (const method of ["call", "callWithoutStreaming"] as const)
    it(`${method} leaves cache freshness untouched on failure`, async () => {
      const stamps: number[] = [];
      const client = new OfflineClient(async () => {
        throw new Error("offline transport failure");
      });
      const transcript = Transcript.inMemory("primary-cache-failure");
      const facade = new ModelFacade(client, transcript, undefined, (at) => stamps.push(at));
      await expect(facade[method]("system", [], [])).rejects.toThrow("offline transport failure");
      expect(stamps).toEqual([]);
      expect(transcript.toMessages()).toEqual([]);
    });

  for (const method of ["call", "callWithoutStreaming"] as const)
    it(`${method} keeps the shared attempt budget out of cloneable request options`, async () => {
      let inside: ModelAttemptBudget | undefined;
      const client = new OfflineClient(async () => {
        inside = currentModelAttemptBudget();
        return response();
      });
      const facade = new ModelFacade(client, Transcript.inMemory(`budget-options-${method}`));
      const attemptBudget = new ModelAttemptBudget(3, 60_000);
      if (method === "call")
        await facade.call("system", [], [], undefined, undefined, { attemptBudget });
      else await facade.callWithoutStreaming("system", [], [], undefined, { attemptBudget });
      const { signal: _signal, onChunk: _onChunk, ...options } = client.calls[0]!;
      expect(() => structuredClone(options)).not.toThrow();
      expect(options).not.toHaveProperty("attemptBudget");
      expect(options.maxAttempts).toBe(3);
      expect(inside).toBe(attemptBudget);
    });

  it("records only the successful nonstreaming fallback, using its own request start", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1000);
    const stamps: number[] = [];
    const client = new OfflineClient(async (options) => {
      clock.mockReturnValue(options.stream ? 2000 : 9000);
      if (options.stream) throw new Error("stream unavailable");
      return response(false);
    });
    const transcript = Transcript.inMemory("primary-cache-fallback");
    const facade = new ModelFacade(client, transcript, undefined, (at) => stamps.push(at));
    try {
      await expect(facade.call("system", [], [])).rejects.toThrow("stream unavailable");
      expect(stamps).toEqual([]);
      await facade.callWithoutStreaming("system", [], []);
      expect(stamps).toEqual([2000]);
      expect(client.calls.map((call) => call.stream)).toEqual([true, false]);
      expect(transcript.toMessages()).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("wireRunModelFacade cache lifecycle", () => {
  it("does not stamp auxiliary calls even when they reuse the primary client", async () => {
    const stamps: number[] = [];
    const client = new OfflineClient(async () => response());
    const accounting = createRunUsageAccounting({
      session: { state: {} } as SessionBundle,
      sid: "shared-summary-client",
      persistExternalBilledUsage() {},
      recordGoalJudgeUsage: () => undefined,
    });
    const { modelFacade } = wireRunModelFacade({
      llmClient: client,
      auxSummaryClient: client,
      transcript: Transcript.inMemory("shared-summary-client"),
      accounting,
      onPrimaryResponse: (at) => stamps.push(at),
    });
    await modelFacade.summarize!("summarize", "synthetic content");
    expect(stamps).toEqual([]);
    expect(client.calls).toHaveLength(1);
    await modelFacade.callWithoutStreaming("system", [], []);
    expect(stamps).toHaveLength(1);
    expect(client.calls).toHaveLength(2);
  });

  for (const exhaustsBudget of [false, true])
    it(`does not stamp auxiliary summaries${exhaustsBudget ? " or budget-blocked primary calls" : ""}`, async () => {
      const stamps: number[] = [];
      const primary = new OfflineClient(async () => response(false));
      const auxiliary = new OfflineClient(async () => response());
      const accounting = createRunUsageAccounting({
        session: { state: {} } as SessionBundle,
        sid: "cache-lifecycle",
        persistExternalBilledUsage() {},
        recordGoalJudgeUsage: () => (exhaustsBudget ? "token_budget_exhausted" : undefined),
      });
      const { modelFacade } = wireRunModelFacade({
        llmClient: primary,
        auxSummaryClient: auxiliary,
        transcript: Transcript.inMemory("cache-lifecycle-wiring"),
        accounting,
        onPrimaryResponse: (at) => stamps.push(at),
      });
      expect(await modelFacade.summarize!("summarize", "synthetic content")).toBe("done");
      expect(stamps).toEqual([]);
      expect(primary.calls).toHaveLength(0);
      expect(auxiliary.calls).toHaveLength(1);
      expect(auxiliary.calls[0]).toMatchObject({
        requestVisible: false,
        usagePurpose: "tool_summary",
      });
      expect(accounting.getExternalRunUsage()).toMatchObject(usage);
      await modelFacade.call("system", [], []);
      expect(primary.calls).toHaveLength(exhaustsBudget ? 0 : 1);
      expect(stamps).toHaveLength(exhaustsBudget ? 0 : 1);
    });
});

describe("optional auxiliary request scheduling", () => {
  function owner(id: string): UsageOwner {
    return {
      ledger: { namespace: "optional-fixture-runtime" } as UsageOwner["ledger"],
      sessionId: id,
      accountingSessionId: id,
      runId: "same-run-token",
      ancestors: [],
      ancestorAccountingIds: [],
      purpose: "main",
    };
  }

  it("shares a connection, supersedes only queued work in the same run, and restores each owner", async () => {
    const route = { getAuxiliaryConnectionKey: () => "shared-fixture-connection" };
    const firstOwner = owner("first");
    const secondOwner = owner("second");
    let release!: (text: string) => void;
    const started: Array<[string, string | undefined]> = [];
    const queue = (origin: UsageOwner, name: string, purpose: "tool_summary" | "title") =>
      withUsageOwner(origin, () =>
        optionalAuxiliaryRequests.submit(route, purpose, undefined, async () => {
          started.push([name, currentUsageOwner()?.sessionId]);
          return name;
        }),
      );
    const first = withUsageOwner(firstOwner, () =>
      optionalAuxiliaryRequests.submit(route, "title", undefined, async () => {
        started.push(["active", currentUsageOwner()?.sessionId]);
        return new Promise<string>((done) => {
          release = done;
        });
      }),
    );
    const replaced = queue(firstOwner, "older summary", "tool_summary");
    const another = queue(secondOwner, "second summary", "tool_summary");
    const replacement = queue(firstOwner, "new summary", "tool_summary");
    const sameRunTitle = queue(firstOwner, "queued title", "title");

    expect(await replaced).toBeUndefined();
    expect(started).toEqual([["active", "first"]]);
    release("first title");
    expect(await Promise.all([first, another, replacement, sameRunTitle])).toEqual([
      "first title",
      "second summary",
      "new summary",
      "queued title",
    ]);
    expect(started).toEqual([
      ["active", "first"],
      ["second summary", "second"],
      ["new summary", "first"],
      ["queued title", "first"],
    ]);
  });

  it("isolates a permanent refusal by connection revision and lets the next real request recover", async () => {
    const first = { getAuxiliaryConnectionKey: () => "first-fixture-revision" };
    const updated = { getAuxiliaryConnectionKey: () => "updated-fixture-revision" };
    const clock = spyOn(Date, "now").mockReturnValue(1_000);
    try {
      let requests = 0;
      const refused = optionalAuxiliaryRequests.submit(first, "title", undefined, async () => {
        requests += 1;
        throw new LLMError("fixture authentication refusal", "openai", { status: 401 });
      });
      const held = optionalAuxiliaryRequests.submit(first, "tool_summary", undefined, async () => {
        throw new Error("cooldown must discard queued work");
      });
      expect(await refused).toBeUndefined();
      expect(await held).toBeUndefined();
      const tryAgain = (route: typeof first) =>
        optionalAuxiliaryRequests.submit(route, "title", undefined, async () => ++requests);
      expect(await tryAgain(first)).toBeUndefined();
      expect(await tryAgain(updated)).toBe(2);
      clock.mockReturnValue(62_000);
      expect(await tryAgain(first)).toBe(3);
      expect(await tryAgain(first)).toBe(4);
    } finally {
      clock.mockRestore();
    }
  });

  it("routes a client without a connection key instead of throwing", async () => {
    await expect(
      optionalAuxiliaryRequests.submit({}, "title", undefined, async () => "keyless title"),
    ).resolves.toBe("keyless title");
    const throwing = {
      getAuxiliaryConnectionKey: (): string => {
        throw new Error("fixture key failure");
      },
    };
    await expect(
      optionalAuxiliaryRequests.submit(throwing, "title", undefined, async () => "unreachable"),
    ).resolves.toBeUndefined();
  });

  it("bounds queue wait separately from a dispatched request", async () => {
    const scheduler = new OptionalAuxiliaryRequests({ queueMs: 20, runMs: 1_000 });
    const route = { getAuxiliaryConnectionKey: () => "deadline-fixture" };
    let release!: () => void;
    const slow = scheduler.submit(route, "title", undefined, async () => {
      await new Promise<void>((done) => {
        release = done;
      });
      return "slow title";
    });
    let queuedRan = false;
    const queued = scheduler.submit(route, "tool_summary", undefined, async () => {
      queuedRan = true;
      return "late";
    });
    await Bun.sleep(60);
    release();
    // The dispatched request outlives the queue deadline; the queued one expired.
    expect(await slow).toBe("slow title");
    expect(await queued).toBeUndefined();
    expect(queuedRan).toBe(false);

    const capped = new OptionalAuxiliaryRequests({ queueMs: 1_000, runMs: 20 });
    let scoped: AbortSignal | undefined;
    const hung = capped.submit(route, "title", undefined, async (signal) => {
      scoped = signal;
      return new Promise<string>(() => {});
    });
    expect(await hung).toBeUndefined();
    expect(scoped?.aborted).toBe(true);
  });

  it("cancels caller-visible work while retaining the slot until the provider settles", async () => {
    const route = { getAuxiliaryConnectionKey: () => "abort-slot-fixture" };
    const controller = new AbortController();
    let release!: (text: string) => void;
    let scopedSignal: AbortSignal | undefined;
    let providerCalls = 0;
    const active = optionalAuxiliaryRequests.submit(
      route,
      "title",
      controller.signal,
      async (signal) => {
        scopedSignal = signal;
        providerCalls += 1;
        return new Promise<string>((done) => {
          release = done;
        });
      },
    );
    const queued = optionalAuxiliaryRequests.submit(route, "tool_summary", undefined, async () => {
      providerCalls += 1;
      return "queued response";
    });
    controller.abort();
    expect(await active).toBeUndefined();
    expect(scopedSignal?.aborted).toBe(true);
    expect(providerCalls).toBe(1);
    release("late response");
    expect(await queued).toBe("queued response");
    expect(providerCalls).toBe(2);
  });
});
