import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../context/manager.js";
import { HookRegistry } from "../hooks/registry.js";
import { LLMClientBase } from "../llm/client-base.js";
import { Transcript } from "../session/transcript.js";
import type { LLMResponse, StreamEvent } from "../types.js";
import { ModelFacade } from "./model-facade.js";
import { TurnLoop, type TurnLoopDeps } from "./turn-loop.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

class Client extends LLMClientBase {
  constructor(private readonly responses: LLMResponse[]) {
    super({ provider: "openai", model: "asked", reasoning: { effort: "high" } } as never);
  }
  protected initClient(): void {}
  async createMessage(): Promise<LLMResponse> {
    return this.responses.shift()!;
  }
}
const reply = (model?: string, tool = false): LLMResponse => ({
  text: tool ? "" : "done",
  model,
  toolCalls: tool ? [{ id: "read", toolName: "Read", args: {} }] : [],
  stopReason: tool ? "tool_use" : "stop",
  usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
});

async function models(...responses: LLMResponse[]) {
  const directory = mkdtempSync(join(tmpdir(), "turn-model-"));
  directories.push(directory);
  const transcript = new Transcript(join(directory, "transcript.jsonl"));
  const events: StreamEvent[] = [];
  transcript.appendMessage("user", "go");
  const loop = new TurnLoop(
    {
      model: new ModelFacade(new Client(responses), transcript),
      contextManager: new ContextManager({ maxTokens: 1_000_000 }),
      hooks: new HookRegistry(),
      transcript,
      systemPrompt: "fixture",
      tools: [],
      sessionId: "turn-model",
      ctxOverheadStore: { get: () => 0, set: () => {} },
      toolExecutor: {
        setLogger() {},
        getInvestigationGuard: () => undefined,
        getTaskGuard: () => undefined,
        isConcurrencySafe: () => false,
        executeSingle: async (call: { id: string; toolName: string }) => ({
          id: call.id,
          toolName: call.toolName,
          result: "read",
        }),
      } as unknown as TurnLoopDeps["toolExecutor"],
    },
    { maxTurns: 4, maxToolCallsPerTurn: 10, onStream: (event) => void events.push(event) },
  );
  expect((await loop.run(transcript.toMessages())).reason).toBe("completed");
  const live = events.flatMap((event) => (event.type === "turn_model" ? [event.id] : []));
  const kept = transcript.getEvents("turn_model").map((event) => event.data.id);
  expect(kept).toEqual(live);
  expect(JSON.stringify(transcript.toMessages())).not.toContain("asked");
  return live;
}

test("the asked model is recorded at once and replaced by the one the provider reports", async () => {
  expect(await models(reply("answered", true), reply("answered"))).toEqual(["asked", "answered"]);
  expect(await models(reply("first", true), reply("second"))).toEqual(["asked", "first", "second"]);
  // Nothing reported, or the same model: what was asked stands.
  expect(await models(reply(undefined, true), reply("asked"))).toEqual(["asked"]);
});
