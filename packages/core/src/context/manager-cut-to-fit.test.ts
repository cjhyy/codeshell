import { describe, expect, it } from "bun:test";
import type { Message } from "../types.js";
import { estimateTokens } from "./compaction.js";
import { ContextManager, type CompactStrategy } from "./manager.js";

const user = (content: Message["content"]): Message => ({ role: "user", content });
/** Model and tool output only, so nothing in it has to be kept. */
const toolRounds = (count: number, chars: number): Message[] =>
  Array.from({ length: count }, (_, index): Message[] => [
    {
      role: "assistant",
      content: [{ type: "tool_use", id: `call-${index}`, name: "Search", input: { index } }],
    },
    user([
      {
        type: "tool_result",
        tool_use_id: `call-${index}`,
        content: `HIT-${index} `.repeat(chars / 8),
      },
    ]),
  ]).flat();

function cut(messages: Message[], maxTokens: number, options: { runStart?: Message } = {}) {
  const manager = new ContextManager({ maxTokens });
  const events: Array<{ strategy: CompactStrategy; after: number }> = [];
  manager.setOnCompact((event) => {
    if (event.strategy !== "micro") events.push(event);
  });
  const result = manager.manage(messages, { runStartMessage: options.runStart });
  return { result, text: JSON.stringify(result), events };
}

describe("history the model cannot take", () => {
  it("is left alone right up to the limit", () => {
    const messages = [user("FIRST"), ...toolRounds(20, 2_000), user("CURRENT")];
    const { result, events } = cut(messages, estimateTokens(messages));
    expect(result).toEqual(messages);
    expect(events).toEqual([]);
  });

  it("is cut until the next turn has room, not just until it fits", () => {
    const messages = [user("FIRST"), ...toolRounds(20, 2_000), user("CURRENT")];
    const maxTokens = estimateTokens(messages) - 1;
    const { result, events } = cut(messages, maxTokens);
    expect(estimateTokens(result)).toBeLessThanOrEqual(maxTokens * 0.92);
    expect(events.at(-1)!.after).toBeLessThanOrEqual(maxTokens * 0.92);
  });

  it("keeps the task of the current run even when the engine wrote it", () => {
    const task = user("<system-reminder>TASK the background job finished</system-reminder>");
    const rounds = toolRounds(24, 2_000);
    const messages = [user("FIRST"), ...rounds.slice(0, 8), task, ...rounds.slice(8)];
    const maxTokens = estimateTokens(messages) / 4;
    expect(cut(messages, maxTokens, { runStart: task }).text).toContain("TASK the background job");
  });

  it("shortens an old oversized message instead of carrying it along forever", () => {
    const paste = user([
      { type: "text", text: `PASTE-START ${"p".repeat(60_000)} PASTE-END` },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
    const messages = [user("FIRST"), { role: "assistant", content: "ok" } as Message, paste];
    messages.push(...toolRounds(20, 2_000), user("CURRENT"));
    const { result, text } = cut(messages, 10_000);
    expect(estimateTokens(result)).toBeLessThanOrEqual(9_200);
    for (const kept of ["FIRST", "PASTE-START", "PASTE-END", "chars omitted", "CURRENT"])
      expect(text).toContain(kept);
    expect(text).not.toContain("AAAA");
  });
});
