import type { MemoryCursor } from "../services/memory-closure.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateMessageOptions } from "../llm/types.js";
import { ModelPool } from "../llm/model-pool.js";
import { MemoryManager } from "../session/memory.js";
import type { SettingsManager } from "../settings/manager.js";
import type { ToolContext } from "../tool-system/context.js";
import type { ToolRegistry } from "../tool-system/registry.js";
import { Transcript } from "../session/transcript.js";
import type { TokenUsage } from "../types.js";
import { AuxiliaryPipeline, type EngineLlmClient } from "./auxiliary-pipeline.js";
import { auxPromptCacheScope } from "../llm/aux-prompt-cache.js";
import { SESSION_TRANSCRIPT_SYSTEM_PROMPT } from "../services/session-transcript-prompt.js";

let root: string;
let previousHome: string | undefined;
let previousCodeShellHome: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "memory-prompt-cache-"));
  previousHome = process.env.HOME;
  previousCodeShellHome = process.env.CODE_SHELL_HOME;
  process.env.HOME = root;
  process.env.CODE_SHELL_HOME = join(root, ".code-shell");
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousCodeShellHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousCodeShellHome;
  rmSync(root, { recursive: true, force: true });
});

const sessionId = "memory-prompt-cache-session";
const usage: TokenUsage = { promptTokens: 20, completionTokens: 10, totalTokens: 30 };
const sharedScope = auxPromptCacheScope(sessionId, "session-transcript");

const text = (options: CreateMessageOptions) =>
  options.messages.map((message) => message.content as string);

function turn(index: number) {
  return {
    role: index % 2 ? ("assistant" as const) : ("user" as const),
    content: `TURN_${index} ${"x".repeat(900)}`,
  };
}

function setup(cacheStrategy = "openai-hybrid", extracted: unknown[] = []) {
  const calls: CreateMessageOptions[] = [];
  const client = {
    getPromptCacheConfigIdentity: () => ({ cacheStrategy }),
    createMessage: async (options: CreateMessageOptions) => {
      calls.push(options);
      const system = options.systemPrompt;
      return {
        text: system.includes("write decision")
          ? JSON.stringify({ action: "NOOP" })
          : JSON.stringify(extracted),
        toolCalls: [],
        stopReason: "stop",
        usage,
      };
    },
  } as EngineLlmClient;
  const pipeline = new AuxiliaryPipeline({
    config: () => ({ llm: { provider: "fixture", model: "memory-fixture" } }),
    settings: () =>
      ({
        invalidate: () => {},
        get: () => ({ memories: { autoExtract: true } }),
      }) as unknown as SettingsManager,
    modelPool: () => new ModelPool([]),
    toolRegistry: () => ({}) as ToolRegistry,
    toolContext: () => ({}) as ToolContext,
  });
  const transcript = Transcript.inMemory(sessionId);
  let length = 0;
  const grow = (count: number) => {
    for (let offset = 0; offset < count; offset++) {
      const { role, content } = turn(length++);
      transcript.appendMessage(role, content);
    }
  };
  grow(14);
  let cursor: MemoryCursor | undefined;
  return {
    calls,
    grow,
    run: () =>
      pipeline.runMemoryClosure({
        events: transcript.getEvents(),
        sessionId: sessionId,
        cwd: root,
        primaryClient: client,
        trigger: "run-end",
        readCursor: () => cursor,
        writeCursor: (value) => {
          cursor = value;
        },
      }),
  };
}

describe("memory pipeline prompt cache", () => {
  test("extraction sends the transcript as a stable prefix under the session-transcript scope", async () => {
    const fixture = setup();
    await fixture.run();

    expect(fixture.calls).toHaveLength(1);
    const extraction = fixture.calls[0]!;
    expect(extraction.systemPrompt).toBe(SESSION_TRANSCRIPT_SYSTEM_PROMPT);
    expect(extraction.messages.length).toBeGreaterThan(2);
    expect(extraction.messages.every((message) => message.role === "user")).toBe(true);
    // The breakpoint lands on the last stable message; only the final
    // message, the task, is outside the settled prefix.
    expect(extraction.promptCache?.stablePrefixMessageCount).toBe(extraction.messages.length - 1);
    expect(extraction.promptCache?.scopeId).toBe(sharedScope);
    expect(extraction.promptCache?.scopeKind).toBe("auxiliary");
    // The run ended on an assistant answer, so the whole transcript is stable.
    const stableCount = extraction.promptCache!.stablePrefixMessageCount!;
    const stable = text(extraction).slice(0, stableCount).join("");
    expect(stable).toContain("TURN_0 ");
    expect(stable).toEndWith(`TURN_13 ${"x".repeat(900)}`);
    expect(stable).not.toContain("## Task");
    expect(text(extraction).at(-1)).toStartWith("\n\n## Task: memory extraction");
    expect(text(extraction).at(-1)).toContain("## Existing Memories");
    expect(sharedScope).not.toBe(sessionId);
    expect(auxPromptCacheScope("other-session", "session-transcript")).not.toBe(sharedScope);
  });

  test.each(["provider-managed", "openai-implicit"])(
    "a %s route keeps one user message per call under the same scope",
    async (strategy) => {
      const fixture = setup(strategy);
      await fixture.run();

      expect(fixture.calls).toHaveLength(1);
      const call = fixture.calls[0]!;
      expect(call.messages).toHaveLength(1);
      expect(call.promptCache?.stablePrefixMessageCount).toBeUndefined();
      expect(call.promptCache?.scopeId).toBe(sharedScope);
      // Conversation first, then the task and its volatile lists, so implicit
      // prefix caching sees the same bytes up to the task on the next run.
      const extraction = text(call)[0]!;
      const taskStart = extraction.indexOf("## Task");
      expect(extraction.indexOf("TURN_0 ")).toBeLessThan(extraction.indexOf("TURN_13 "));
      expect(extraction.indexOf("TURN_13 ")).toBeLessThan(taskStart);
      expect(taskStart).toBeLessThan(extraction.indexOf("## Existing Memories"));
    },
  );

  test("the next segment keeps the session cache scope and extracts only fresh turns", async () => {
    const fixture = setup();
    await fixture.run();
    // The store changes between runs, as it does after every real extraction.
    new MemoryManager({ projectDir: root, scope: "dream" }).save({
      type: "project",
      name: "added between runs",
      description: "volatile existing memory",
      content: "body",
    });
    fixture.grow(4);
    await fixture.run();

    expect(fixture.calls).toHaveLength(2);
    const next = fixture.calls[1]!;
    expect(next.systemPrompt).toBe(fixture.calls[0]!.systemPrompt);
    expect(next.promptCache?.scopeId).toBe(sharedScope);
    const settled = text(next).slice(0, next.promptCache!.stablePrefixMessageCount).join("");
    expect(settled).not.toContain("TURN_0 ");
    expect(settled).toContain("TURN_14 ");
    expect(settled).toContain("TURN_17 ");
    expect(text(fixture.calls[1]!).at(-1)).toContain("added between runs");
    expect(text(fixture.calls[1]!).slice(0, -1).join("")).not.toContain("added between runs");
  });

  test("the write decision sends the catalogue as stable messages under its own scope", async () => {
    const dream = new MemoryManager({ projectDir: root, scope: "dream" });
    for (let index = 0; index < 24; index++) {
      dream.save({
        type: "project",
        name: `stored topic ${index}`,
        description: `stored description ${index} ${"d".repeat(80)}`,
        content: `stored body ${index}`,
        origin: "auto",
      });
    }
    const fixture = setup("openai-hybrid", [
      { type: "project", scope: "project", name: "fresh", description: "d", content: "c" },
    ]);
    await fixture.run();

    expect(fixture.calls).toHaveLength(2);
    const decision = fixture.calls[1]!;
    expect(decision.systemPrompt).toContain("write decision");
    expect(decision.promptCache).toEqual({
      scopeId: auxPromptCacheScope(sessionId, "memory-write-decision"),
      scopeKind: "auxiliary",
      stablePrefixMessageCount: decision.messages.length - 1,
    });
    expect(decision.messages.length).toBeGreaterThan(2);
    const stable = text(decision).slice(0, -1).join("");
    expect(stable).toContain("stored topic 0");
    expect(stable).not.toContain("fresh");
    expect(text(decision).at(-1)).toContain("Candidate:");
  });
});
