import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager } from "../session/memory.js";
import { memoryFlagTool, memoryReadTool } from "../tool-system/builtin/memory.js";
import type { ToolContext } from "../tool-system/context.js";
import { ToolRegistry } from "../tool-system/registry.js";
import type { ToolCall } from "../types.js";
import { recordSession, sessionsSinceLastDream } from "./auto-dream.js";
import { MEMORY_TOOL_NAMES, runDreamConsolidation } from "./dream-consolidation.js";
import { runDueDream } from "./memory-orchestrator.js";

let baseDir: string;
let projectDir: string;
beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), "dream-review-"));
  projectDir = join(baseDir, "project");
});
afterEach(() => rmSync(baseDir, { recursive: true, force: true }));

const store = () => new MemoryManager({ baseDir, projectDir, scope: "dream" });
function seed(
  name: string,
  origin: "auto" | "manual" = "auto",
  createdAt = "2026-01-01T00:00:00Z",
) {
  store().save({
    type: "project",
    name,
    description: name,
    content: `${name} body`,
    origin,
    createdAt,
  });
  return store().find(name)!;
}
const context = () => ({ cwd: projectDir, memoryBaseDir: baseDir }) as ToolContext;
const flag = (name: string, reason = "The port is 4100 now") =>
  memoryFlagTool({ scope: "dream", name, reason }, context());

/** One round of tool calls, then the closing summary. Returns the first prompt. */
async function dream(toolCalls: ToolCall[] = [], endless = false) {
  const toolRegistry = new ToolRegistry({ builtinTools: [...MEMORY_TOOL_NAMES] });
  let prompt = "";
  let calls = 0;
  await runDreamConsolidation({
    llmClient: {
      createMessage: async (request: { messages: { content: string }[] }) => {
        prompt ||= request.messages[0]!.content;
        return endless || (!calls++ && toolCalls.length)
          ? { text: "", toolCalls, stopReason: "tool_calls" }
          : { text: "done", toolCalls: [], stopReason: "stop" };
      },
    } as never,
    toolRegistry,
    toolContext: { ...context(), toolRegistry } as ToolContext,
    projectDir,
    baseDir,
  });
  return prompt;
}

test("a flag is a note: content, provenance and counters stay, and reading keeps it", async () => {
  const before = seed("port");
  expect(await flag("port", "  The port\n is 4100 now ")).toContain("Flagged");
  store().recordRecall("port");
  const after = store().find("port")!;
  expect(after.reviewReason).toBe("The port is 4100 now");
  expect(after).toMatchObject({
    id: before.id,
    content: before.content,
    origin: "auto",
    updateCount: before.updateCount,
    updatedAt: before.updatedAt,
  });
});

test("a memory the user saved is not flagged; the model is told to speak up instead", async () => {
  seed("mine", "manual");
  expect(await flag("mine")).toContain("Tell the user");
  expect(store().find("mine")!.reviewReason).toBeUndefined();
  expect(await flag("gone")).toContain("Error: no memory named");
  expect(await flag("mine", " ")).toContain("reason is required");
});

test("reading points to the flag only where it applies", async () => {
  seed("port");
  seed("mine", "manual");
  const read = (name: string, extra = {}) =>
    memoryReadTool({ scope: "dream", name }, { ...context(), ...extra } as ToolContext);
  expect(await read("port")).toContain("MemoryFlag");
  expect(await read("mine")).not.toContain("MemoryFlag");
  // The consolidation loop can fix it right there and has no such tool.
  expect(await read("port", { __dreamLoop: true })).not.toContain("MemoryFlag");
});

test("consolidation gets the reports first and settles each one once", async () => {
  const entry = seed("port");
  seed("quiet");
  await flag("port");
  const prompt = await dream([
    {
      id: "1",
      toolName: "MemorySave",
      args: {
        scope: "dream",
        id: entry.id,
        name: "port",
        type: "project",
        description: "port",
        content: "The port is 4100",
      },
    },
  ]);
  const reported = prompt.slice(prompt.indexOf("Check these FIRST"));
  expect(reported).toContain(`(id:${entry.id}, scope:dream, location:project): The port is 4100`);
  expect(reported).not.toContain("quiet");
  expect(store().find("port")).toMatchObject({ content: "The port is 4100" });
  expect(store().find("port")!.reviewReason).toBeUndefined();

  // A report that did not hold is dropped too, instead of returning every time.
  await flag("quiet");
  await dream();
  expect(store().find("quiet")!.reviewReason).toBeUndefined();
  expect(await dream()).not.toContain("Check these FIRST");
});

test("a report on an entry still too new to delete waits for the next pass", async () => {
  seed("copy", "auto", new Date().toISOString());
  await flag("copy", "Duplicates port");
  await dream([
    {
      id: "1",
      toolName: "MemoryDelete",
      args: { scope: "dream", location: "project", name: "copy" },
    },
  ]);
  expect(store().find("copy")!.reviewReason).toBe("Duplicates port");
});

test("reports survive a consolidation that ran out of rounds", async () => {
  seed("port");
  await flag("port");
  await dream(
    [{ id: "1", toolName: "MemoryList", args: { scope: "dream", location: "project" } }],
    true,
  );
  expect(store().find("port")!.reviewReason).toBe("The port is 4100 now");
});

test("two sessions closing together consolidate once, and a failure stays due", async () => {
  seed("port");
  for (let index = 0; index < 5; index++) recordSession(baseDir);
  let runs = 0;
  const due = (runDream: () => Promise<boolean>) =>
    runDueDream({ projectDir, baseDir, sessionId: "s", runDream });
  expect(
    await due(async () => {
      throw new Error("provider down");
    }),
  ).toBe(false);
  expect(sessionsSinceLastDream(baseDir)).toBe(5);

  const gate = Promise.withResolvers<void>();
  const run = async () => {
    runs++;
    await gate.promise;
    return true;
  };
  const both = [due(run), due(run)];
  while (!runs) await Bun.sleep(1);
  await Bun.sleep(30);
  gate.resolve();
  expect((await Promise.all(both)).sort()).toEqual([false, true]);
  expect(runs).toBe(1);
  expect(await due(run)).toBe(false);
});
