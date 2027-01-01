import { searchEntries, searchResults } from "../src/conversation-search";
import { describe, expect, test } from "bun:test";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import {
  commandTerminal,
  fileDiffLines,
  itemTitle,
  turnSummary,
  workItemKind,
  workTurns,
} from "../src/work-turns";

type Of<T extends SessionItem["type"]> = Extract<SessionItem, { type: T }>;
const base = {
  itemId: "i1",
  turnId: "t1",
  ordinal: 1,
  ordinalInFrame: 0,
  updatedOrdinal: 1,
  status: "completed",
  source: { kind: "native" },
} as const;
const text = (value: string) => ({ text: value });
const item = <T extends SessionItem["type"]>(type: T, fields: object = {}) =>
  ({ ...base, type, ...fields }) as unknown as Of<T>;

describe("work item drawing by type", () => {
  test("a folded turn shows every reply it has and counts the ones it lacks", () => {
    const t: PhoneTranslate = (key, args) => phoneTranslate("zh", key, args);
    const stats = {
      operations: 2,
      subAgents: 0,
      backgroundRunning: 0,
      byType: { agentMessage: 3 },
    };
    const replies = ["A", "B", "C"].map((itemId) =>
      item("agentMessage", { itemId, text: text(itemId) }),
    );
    const view = (visibleItems: SessionItem[], expanded: string[] = []) =>
      workTurns({
        turns: [{ turnId: "t1", status: "completed", stats }],
        visibleItems,
        expanded,
      } as never)[0]!;
    const all = view(replies);
    expect(all.items).toEqual(replies);
    expect(turnSummary(all.turn, t, all.missing)).toBe("2 个操作");
    // An older computer sends only the last one.
    const one = view(replies.slice(2));
    expect(one.missing).toBe(2);
    expect(turnSummary(one.turn, t, one.missing)).toContain("还有 2 段较早的回复");
    expect(view(replies.slice(2), ["t1"]).missing).toBe(0);
  });

  test("a compaction says whether earlier messages were summarized or deleted", () => {
    const t: PhoneTranslate = (key, args) => phoneTranslate("zh", key, args);
    const boundary = (strategy: string) =>
      itemTitle(item("contextCompaction", { boundary: "compact", strategy }), t);
    expect(boundary("summary")).toBe("上下文已压缩");
    expect(boundary("snip")).toBe("已从上下文删掉较早的内容");
  });

  test("each of the six styled kinds and the generic fallback come from the type alone", () => {
    expect(workItemKind(item("userMessage", { text: text("你好") }))).toBe("message");
    expect(workItemKind(item("agentMessage", { text: text("好的") }))).toBe("message");
    expect(workItemKind(item("commandExecution"))).toBe("command");
    expect(workItemKind(item("fileChange", { scope: "tool" }))).toBe("fileChange");
    expect(workItemKind(item("subAgent", { agentKind: "native", description: "d" }))).toBe(
      "subAgent",
    );
    // Questions and approvals keep the request card inside the generic row.
    for (const type of [
      "question",
      "approval",
      "fileRead",
      "search",
      "webSearch",
      "mcpToolCall",
      "toolCall",
      "todoList",
      "reasoning",
      "notice",
    ] as const)
      expect(workItemKind(item(type))).toBe("generic");
  });

  test("messages inside an opened turn fold to one line; tools keep their drawing", () => {
    expect(workItemKind(item("agentMessage", { text: text("中间") }), true)).toBe("generic");
    expect(workItemKind(item("commandExecution"), true)).toBe("command");
    expect(workItemKind(item("fileChange", { scope: "turn" }), true)).toBe("fileChange");
  });

  test("a command reads as a terminal: prompt, output or error, then exit code or signal", () => {
    expect(
      commandTerminal(
        item("commandExecution", {
          command: text("bun test"),
          result: text("3 pass"),
          exitCode: 0,
        }),
      ),
    ).toEqual({ command: "bun test", output: "3 pass", footer: "exit 0" });
    expect(
      commandTerminal(
        item("commandExecution", {
          command: text("sleep 9"),
          error: text("killed"),
          signal: "SIGTERM",
        }),
      ),
    ).toEqual({ command: "sleep 9", output: "killed", footer: "SIGTERM" });
    // A summary row without its body draws nothing invented.
    expect(commandTerminal(item("commandExecution"))).toEqual({
      command: undefined,
      output: undefined,
      footer: undefined,
    });
  });

  test("a file diff is classified per line; a deferred diff has nothing to draw yet", () => {
    expect(
      fileDiffLines({
        path: "a.ts",
        status: "modified",
        diff: text("--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n same\n"),
      }),
    ).toEqual([
      { kind: "meta", text: "--- a/a.ts" },
      { kind: "meta", text: "+++ b/a.ts" },
      { kind: "hunk", text: "@@ -1 +1 @@" },
      { kind: "del", text: "-old" },
      { kind: "add", text: "+new" },
      { kind: "ctx", text: " same" },
    ]);
    expect(
      fileDiffLines({ path: "b.ts", diffDeferred: true, added: 3, removed: 1 }),
    ).toBeUndefined();
  });
});

test("conversation search only indexes visible top-level messages and operations", () => {
  const t: PhoneTranslate = (key, args) => phoneTranslate("zh", key, args);
  const entries = searchEntries(
    [
      item("userMessage", { itemId: "u", text: text("Read report") }),
      item("agentMessage", { itemId: "a", text: text("Report is ready") }),
      item("commandExecution", { itemId: "cmd", command: text("cat report.txt") }),
      item("agentMessage", { itemId: "nested", parentItemId: "x", text: text("nested report") }),
      item("reasoning", { itemId: "other", text: text("new report") }),
    ],
    t,
  );
  expect(searchResults(entries, "all", " REPORT ").map((r) => r.id)).toEqual(["cmd", "a", "u"]);
  expect(searchResults(entries, "searchReplies", "Ready")).toMatchObject([
    { id: "a", index: 10, length: 5 },
  ]);
  expect(searchResults(entries, "searchRequests", "cat")).toHaveLength(0);
  expect(searchResults(entries, "searchActions", "report").map((r) => r.id)).toEqual(["cmd"]);
});
