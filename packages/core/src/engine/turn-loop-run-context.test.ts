import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../context/manager.js";
import type { Message } from "../types.js";
import { readHookReminderData } from "../session/context-messages.js";
import { Transcript } from "../session/transcript.js";
import { persistContextReminder } from "./context-reminders.js";
import { TurnLoop, type TurnLoopDeps } from "./turn-loop.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function toolPair(
  id: string,
  name: string,
  input: Record<string, unknown>,
  body: string,
): Message[] {
  return [
    { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: body }] },
  ];
}

function resultText(messages: Message[], id: string): string | undefined {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_result" && block.tool_use_id === id) {
        return typeof block.content === "string" ? block.content : undefined;
      }
    }
  }
  return undefined;
}

function contextHarness(contextManager: ContextManager, reminder: Message) {
  const transcript = Transcript.inMemory("prefix-context");
  persistContextReminder(transcript, reminder, { runContext: true, runContextStatus: "status" });
  const loop = new TurnLoop({ contextManager, transcript } as TurnLoopDeps, {
    maxTurns: 10,
    maxToolCallsPerTurn: 10,
    retainedContextMessages: [reminder],
  });
  // Exercise the real manager/loop integration without an API or tool executor.
  return Object.assign(
    loop as unknown as {
      manageContextMessages(messages: Message[]): Promise<Message[]>;
      compactMessages(messages: Message[]): Promise<Message[]>;
    },
    { reminderEvents: () => transcript.getEvents("message").map(readHookReminderData) },
  );
}

describe("TurnLoop retains marked run status during context management", () => {
  test("persisting each new large result keeps every already-sent message in place", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cs-run-context-prefix-"));
    temporaryDirectories.push(directory);
    const manager = new ContextManager({ maxTokens: 1_000_000 });
    manager.setTranscriptPath(join(directory, "session.jsonl"));
    const runStatus: Message = { role: "user", content: "DYNAMIC_SKILL_LISTING" };
    const loop = contextHarness(manager, runStatus);
    let previous: Message[] = [
      { role: "user", content: "task" },
      runStatus,
      ...toolPair("small", "Bash", {}, "already consumed small output"),
    ];
    previous = await loop.manageContextMessages(previous);

    for (const id of ["large-one", "large-two"]) {
      const next = await loop.manageContextMessages([
        ...previous,
        ...toolPair(id, "Bash", {}, "synthetic output ".repeat(4_000)),
      ]);

      expect(JSON.stringify(next.slice(0, previous.length))).toBe(JSON.stringify(previous));
      expect(next[1]).toBe(runStatus);
      expect(resultText(next, id)).toContain("<persisted-output>");
      expect(resultText(next, id)!.length).toBeLessThan(3_000);
      previous = next;
    }
    const outputFiles = readdirSync(join(directory, "tool-results"));
    expect(outputFiles.filter((name) => name.endsWith(".txt"))).toHaveLength(2);
    expect(outputFiles.filter((name) => name.endsWith(".preview.json"))).toHaveLength(2);
  });

  test("the closing report keeps the prefix while still truncating a new oversized result", async () => {
    const manager = new ContextManager({ maxTokens: 1_000_000 });
    const runStatus: Message = { role: "user", content: "DYNAMIC_MEMORY_INDEX" };
    const loop = contextHarness(manager, runStatus);
    const previous: Message[] = [
      { role: "user", content: "task" },
      runStatus,
      ...toolPair("small", "Bash", {}, "already consumed output"),
    ];
    const next = await loop.compactMessages([
      ...previous,
      ...toolPair("large", "Bash", {}, "x".repeat(40_000)),
    ]);

    expect(JSON.stringify(next.slice(0, previous.length))).toBe(JSON.stringify(previous));
    expect(next[1]).toBe(runStatus);
    expect(resultText(next, "large")).toContain("tool output truncated");
    expect(resultText(next, "large")!.length).toBeLessThanOrEqual(30_000);
    expect(await loop.compactMessages(next)).toEqual(next);
  });

  test("keeps run status in place when a repeated Read rewrites older history", async () => {
    const manager = new ContextManager({ maxTokens: 1_000_000 });
    const runStatus: Message = { role: "user", content: "DYNAMIC_CONTEXT" };
    const loop = contextHarness(manager, runStatus);
    const original: Message[] = [
      { role: "user", content: "task" },
      ...toolPair("old", "Read", { file_path: "/synthetic/a.ts" }, "old body"),
      runStatus,
      ...toolPair("new", "Read", { file_path: "/synthetic/a.ts" }, "new body"),
    ];
    const next = await loop.manageContextMessages(original);

    expect(next[3]).toBe(runStatus);
    expect(resultText(next, "old")).toContain("superseded by a newer Read");
    expect(resultText(next, "new")).toBe("new body");
  });

  test("real summary compaction excludes the reminder and reattaches it after the new summary", async () => {
    const manager = new ContextManager({ maxTokens: 10_000, compactAtRatio: 0.5 });
    const summaryInputs: string[] = [];
    manager.setSummarizeFn(async (prompt) => {
      summaryInputs.push(prompt);
      return "The previous task inspected synthetic files and recorded its decisions. Continue with the remaining work.";
    });
    const runStatus: Message = { role: "user", content: "NEVER_SUMMARIZE_THIS_DYNAMIC_CONTEXT" };
    const loop = contextHarness(manager, runStatus);
    const original: Message[] = [
      { role: "user", content: "task" },
      runStatus,
      ...Array.from(
        { length: 14 },
        (_, index): Message => ({
          role: index % 2 === 0 ? "assistant" : "user",
          content: `old message ${index}: ${"detail ".repeat(500)}`,
        }),
      ),
      ...Array.from(
        { length: 8 },
        (_, index): Message => ({
          role: index % 2 === 0 ? "assistant" : "user",
          content: `recent message ${index}`,
        }),
      ),
    ];
    const next = await loop.manageContextMessages(original);

    expect(summaryInputs).toHaveLength(1);
    expect(summaryInputs[0]).not.toContain("NEVER_SUMMARIZE_THIS_DYNAMIC_CONTEXT");
    expect(JSON.stringify(next)).toContain("<anchored-summary>");
    expect(next.length).toBeLessThan(original.length);
    expect(next.at(-1)).toBe(runStatus);
    expect(next.filter((message) => message === runStatus)).toHaveLength(1);
    // Reattached as the same status, which later runs keep instead of expiring.
    expect(loop.reminderEvents()).toEqual([
      { runContext: true, runContextStatus: "status" },
      { runContext: true, runContextStatus: "status" },
    ]);
  });
});
