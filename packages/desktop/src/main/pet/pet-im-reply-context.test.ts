import { describe, expect, test } from "bun:test";
import type { MimiChatEntry } from "@cjhyy/code-shell-pet/browser";
import { recentChatLines } from "./pet-im-reply-context.js";

describe("recentChatLines", () => {
  test("the last ten lines of the owner and Mimi, notices included, each cut short", () => {
    const rows: Array<Partial<MimiChatEntry>> = [
      ...Array.from({ length: 9 }, (_, index) => ({
        who: "you" as const,
        kind: "text" as const,
        text: `第 ${index} 句`,
      })),
      { who: "mimi", kind: "progress", text: "正在查" },
      { who: "system", kind: "divider", text: "" },
      { who: "mimi", kind: "notice", text: "早报" },
      { who: "mimi", kind: "text", text: "长".repeat(1_000) },
    ];
    const lines = recentChatLines({
      petSessionId: "pet",
      entries: rows as MimiChatEntry[],
      hasMore: false,
    });
    expect(lines).toHaveLength(10);
    expect(lines[0]).toEqual({ who: "you", text: "第 1 句" });
    expect(lines[8]).toEqual({ who: "mimi", text: "早报" });
    expect(lines[9]!.text).toHaveLength(400);
  });
});
