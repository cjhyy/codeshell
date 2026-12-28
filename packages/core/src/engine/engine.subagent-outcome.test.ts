import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextLimitError, LLMError } from "../exceptions.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
} from "../session/item-fold/index.js";
import { notificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import type { LLMResponse, Message, StreamEvent, ToolCall, ToolResultBlock } from "../types.js";
import { Engine } from "./engine.js";

/**
 * What a session learns about a sub-agent that did not finish: parent and child
 * are real Engines, with only the model client replaced.
 */
const provider = "fake-subagent-outcome";

type Turn = (
  options: CreateMessageOptions,
  call: number,
  requests: Message[][],
) => LLMResponse | Promise<LLMResponse>;
interface Scenario {
  onParent: Turn;
  onChild: Turn;
  parentRequests: Message[][];
  childRequests: Message[][];
}
const scenarios = new Map<string, Scenario>();

class SubagentOutcomeClient extends LLMClientBase {
  protected initClient(): void {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const scenario = scenarios.get(this.model)!;
    if (!options.systemPrompt.includes("Working directory:"))
      return { text: "auxiliary reply", toolCalls: [], stopReason: "end_turn" };
    const isParent = options.tools?.some((tool) => tool.name === "Agent");
    const requests = isParent ? scenario.parentRequests : scenario.childRequests;
    requests.push(structuredClone(options.messages));
    return (isParent ? scenario.onParent : scenario.onChild)(options, requests.length, requests);
  }
}
registerProvider(provider, SubagentOutcomeClient);

/** Delivers `text` the way a provider stream does, then resolves with it. */
function say(
  options: CreateMessageOptions,
  text: string,
  stopReason = "end_turn",
  toolCalls: ToolCall[] = [],
): LLMResponse {
  if (options.stream) options.onChunk?.({ type: "text", text });
  return { text, toolCalls, stopReason };
}

const FOUND = "I found two of the three bugs.";
const look = (id: string): ToolCall => ({ id, toolName: "Glob", args: { pattern: `*.${id}` } });
const refuse = (): never => {
  throw new LLMError("API error: 401 invalid api key", provider, { status: 401 });
};
/** Reports something, uses a tool, and then runs into `failure`. */
const afterOneStep =
  (failure: () => never): Turn =>
  (options, call) =>
    call === 1 ? say(options, FOUND, "tool_use", [look("one")]) : failure();

const failures: Record<string, { child: Turn; why: string; partial?: string }> = {
  "the provider refuses its next request": {
    child: afterOneStep(refuse),
    why: "Authentication failed",
    partial: FOUND,
  },
  "the provider refuses its first request": { child: refuse, why: "Authentication failed" },
  "its conversation no longer fits": {
    child: afterOneStep(() => {
      throw new ContextLimitError(provider);
    }),
    why: "Context limit exceeded",
    partial: FOUND,
  },
  "its answer is cut off": {
    child: (options, call) => say(options, `Part ${call} of the report. `, "length"),
    why: "truncated",
    partial: "Part 1 of the report. Part 2 of the report.",
  },
};

const agent = (args: Record<string, unknown> = {}): ToolCall => ({
  id: "launch",
  toolName: "Agent",
  args: { description: "find the bugs", prompt: "Find all three bugs", ...args },
});
const lastToolResult = (requests: Message[][]): ToolResultBlock =>
  requests
    .at(-1)!
    .flatMap(({ content }) =>
      typeof content === "string"
        ? []
        : content.filter((block): block is ToolResultBlock => block.type === "tool_result"),
    )
    .at(-1)!;
const agentId = (messages: Message[]): string =>
  /agent_id: (\S+)/.exec(JSON.stringify(messages))![1]!;

describe("a sub-agent that did not finish", () => {
  const roots: string[] = [];
  let threshold: string | undefined;
  const reset = () => {
    asyncAgentRegistry.reset();
    notificationQueue.reset();
  };
  beforeEach(() => {
    threshold = process.env.CODE_SHELL_AGENT_BG_MS;
    reset();
  });
  afterEach(() => {
    if (threshold === undefined) delete process.env.CODE_SHELL_AGENT_BG_MS;
    else process.env.CODE_SHELL_AGENT_BG_MS = threshold;
    reset();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    scenarios.clear();
  });

  /** The parent makes these tool calls, one at a time, and then answers. */
  async function run(onChild: Turn, ...calls: (ToolCall | ((seen: Message[]) => ToolCall))[]) {
    const root = mkdtempSync(join(tmpdir(), "engine-subagent-outcome-"));
    roots.push(root);
    const model = `${provider}-${crypto.randomUUID()}`;
    calls.unshift({
      id: "load",
      toolName: "ToolSearch",
      args: { query: "select:AgentSendInput,AgentCancel" },
    });
    const scenario: Scenario = {
      onChild,
      onParent: (options, call) => {
        const next = calls[call - 1];
        if (!next) return say(options, "All done.");
        const toolCall = typeof next === "function" ? next(options.messages) : next;
        return say(options, "", "tool_use", [toolCall]);
      },
      parentRequests: [],
      childRequests: [],
    };
    scenarios.set(model, scenario);
    const engine = new Engine({
      llm: { provider, model, apiKey: "test" } as never,
      cwd: root,
      sessionStorageDir: join(root, "sessions"),
      enabledBuiltinTools: ["Agent", "AgentSendInput", "AgentCancel", "ToolSearch", "Glob"],
      settingsScope: "isolated",
      maxTurns: 8,
      headless: true,
      permissionMode: "bypassPermissions",
    } as never);
    (engine as unknown as { hooks: { clear(): void } }).hooks.clear();
    const events: StreamEvent[] = [];
    const result = await engine.run("Get the bugs found", {
      sessionId: "s1",
      onStream: (event) => events.push(event),
    });
    expect(result.reason).toBe("completed");
    await engine.dispose();
    return { events, parent: scenario.parentRequests, child: scenario.childRequests };
  }

  /** The agent's card, in the clients that render Session items. */
  function card(events: StreamEvent[]) {
    const state = createFoldState("s1");
    const snapshot = createFoldSnapshot();
    const { runId } = events.find((event) => "runId" in event) as { runId?: string };
    events.forEach((event, index) =>
      applyFoldOps(
        snapshot,
        foldEvent(state, { event: { runId, ...event } as never, ordinal: index + 1 }),
      ),
    );
    const cards = listTurns(snapshot).flatMap(({ items }) =>
      items.flatMap((item) => (item.type === "subAgent" ? [item] : [])),
    );
    expect(cards).toHaveLength(1);
    const { status, result, error } = cards[0]!;
    return { status, result: result?.text, error: error?.text };
  }

  for (const [when, { child, why, partial }] of Object.entries(failures)) {
    it(`is reported as failed when ${when}`, async () => {
      const { events, parent } = await run(child, agent());

      const report = lastToolResult(parent);
      expect(report.is_error).toBe(true);
      expect(report.content).toContain(why);
      expect(report.content).toMatch(/^agent_id: \S+/m);
      if (partial) expect(report.content).toContain(partial);
      expect(report.content).not.toContain("completed");

      const shown = card(events);
      expect(shown.status).toBe("failed");
      expect(shown.error).toContain(why);
      if (partial) expect(shown.result).toContain(partial);
      else expect(shown.result ?? "").toBe("");
    });
  }

  it("can be sent on after a failure, and knows what it had written", async () => {
    const { parent, child } = await run(
      (options, call) =>
        call === 1
          ? say(options, FOUND, "tool_use", [look("one")])
          : call === 2
            ? refuse()
            : say(options, "The third bug is in the parser."),
      agent(),
      (seen) => ({
        id: "again",
        toolName: "AgentSendInput",
        args: { agent_id: agentId(seen), prompt: "The key works again, go on" },
      }),
    );

    expect(JSON.stringify(child[2])).toContain(FOUND);
    const report = lastToolResult(parent);
    expect(report.is_error).toBeFalsy();
    expect(report.content).toContain("The third bug is in the parser.");
  });

  it("is reported as failed when it fails after it was sent on", async () => {
    const { parent } = await run(
      (options, call) => (call === 1 ? say(options, FOUND) : refuse()),
      agent(),
      (seen) => ({
        id: "again",
        toolName: "AgentSendInput",
        args: { agent_id: agentId(seen), prompt: "Now find the third one" },
      }),
    );

    const report = lastToolResult(parent);
    expect(report.is_error).toBe(true);
    expect(report.content).toContain("Authentication failed");
    expect(asyncAgentRegistry.list().map(({ status }) => status)).toEqual(["failed"]);
  });

  for (const [how, args, limit] of [
    ["in the background", { run_in_background: true }, undefined],
    ["after it was moved to the background", {}, "20"],
  ] as const) {
    it(`is reported as failed when it fails ${how}`, async () => {
      if (limit) process.env.CODE_SHELL_AGENT_BG_MS = limit;
      const { events, parent } = await run(async (options, call) => {
        if (call === 1) return say(options, FOUND, "tool_use", [look("one")]);
        await Bun.sleep(300);
        return refuse();
      }, agent(args));

      const id = agentId(parent.at(-1)!);
      const notice = String(parent.at(-1)!.at(-1)!.content);
      expect(notice).toContain(`<agent id="${id}" status="failed">`);
      expect(notice).toContain("Authentication failed");
      expect(notice).toContain(FOUND);
      expect(notice).toContain(`AgentSendInput(agent_id="${id}"`);
      expect(card(events)).toMatchObject({ status: "failed", result: FOUND });
      expect(asyncAgentRegistry.list().map(({ status }) => status)).toEqual(["failed"]);
    });
  }

  it("is not a failure when it ran out of turns, but is not called finished either", async () => {
    const { events, parent } = await run(
      (options, call) =>
        options.tools?.length
          ? say(options, "", "tool_use", [look(String(call))])
          : say(options, FOUND),
      agent({ max_turns: 2 }),
    );

    const report = lastToolResult(parent);
    expect(report.is_error).toBeFalsy();
    expect(report.content).toContain("may not be finished");
    expect(report.content).toContain(FOUND);
    expect(card(events)).toMatchObject({
      status: "completed",
      result: expect.stringContaining("may not be finished"),
    });
  });

  it("is not called finished when it was stopped", async () => {
    const { events, parent } = await run(
      (options) => {
        say(options, FOUND);
        return new Promise((_resolve, reject) =>
          options.signal!.addEventListener("abort", () => reject(options.signal!.reason)),
        );
      },
      agent({ run_in_background: true }),
      (seen) => ({ id: "stop", toolName: "AgentCancel", args: { agent_id: agentId(seen) } }),
    );

    expect(JSON.stringify(parent)).not.toContain("background-agents-completed");
    expect(card(events)).toMatchObject({
      status: "completed",
      result: expect.stringContaining("Not finished"),
    });
  });
});
