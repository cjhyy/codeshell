import { searchEntries, searchResults } from "../src/conversation-search";
import { describe, expect, test } from "bun:test";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import {
  commandTerminal,
  fileDiffLines,
  itemTitle,
  stepsTitle,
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
  test("a turn shows every reply it has and counts the ones it lacks", () => {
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
    // Two steps nobody placed: the full record is offered, not a guess.
    expect([all.missing, all.unplaced]).toEqual([0, true]);
    expect(all.parts.map((part) => part.id)).toEqual(["A", "B", "C"]);
    // An older computer sends only the last one.
    const one = view(replies.slice(2));
    expect(one.missing).toBe(2);
    expect(turnSummary({ ...one.turn, durationMs: 18_000 }, t)).toBe("已执行 18s");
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

  test("the steps between two replies are one group, and the replies keep their places", () => {
    const t: PhoneTranslate = (key, args) => phoneTranslate("zh", key, args);
    const at = <T extends SessionItem["type"]>(type: T, itemId: string, ordinal: number, f = {}) =>
      item(type, { itemId, ordinal, updatedOrdinal: ordinal, ...f });
    const items = [
      at("userMessage", "ask", 1, { text: text("问") }),
      at("agentMessage", "A", 2, { text: text("A") }),
      at("commandExecution", "c1", 3),
      at("commandExecution", "c2", 4, { status: "failed" }),
      at("agentMessage", "B", 5, { text: text("B") }),
      at("fileRead", "r", 6),
      at("agentMessage", "C", 7, { text: text("C") }),
    ];
    const [view] = workTurns({
      turns: [
        {
          turnId: "t1",
          status: "completed",
          firstUserItemId: "ask",
          itemsView: "full",
          stats: { operations: 3, subAgents: 0, backgroundRunning: 0, byType: { agentMessage: 3 } },
        },
      ],
      visibleItems: items,
      expanded: [],
    } as never);
    expect(view!.first?.itemId).toBe("ask");
    expect(
      view!.parts.map((part) => (part.kind === "item" ? part.id : stepsTitle(part, t))),
    ).toEqual(["A", "执行 2 条命令 · 1 步失败", "B", "读取 1 次", "C"]);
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

test("a browser handed over is not folded into the steps around it", () => {
  const stats = { operations: 2, subAgents: 0, backgroundRunning: 0, byType: { toolCall: 2 } };
  const turn = { turnId: "t1", ordinal: 0, updatedOrdinal: 3, status: "completed", stats };
  const takeover = { id: "h", reason: "login", state: "waiting" };
  const items = [
    item("commandExecution", { itemId: "ls", ordinal: 1 }),
    item("toolCall", { itemId: "hand", ordinal: 2, browser: { takeover } }),
  ];
  const state = { turns: [turn], visibleItems: items, expanded: [] };
  const [view] = workTurns(state as unknown as Parameters<typeof workTurns>[0]);
  expect(view!.parts.map((part) => [part.kind, part.id])).toEqual([
    ["steps", "ls"],
    ["item", "hand"],
  ]);
});
