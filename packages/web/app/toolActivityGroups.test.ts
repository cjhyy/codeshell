import { describe, expect, test } from "bun:test";
import { groupToolActivity, type ActivityTool } from "./toolActivityGroups.js";
import type { ChatItem } from "../src/lib/streamReducer.js";
import { foldToolDisplayRecords, isInvisibleAssistant } from "./toolDisplayRecords.js";

const tool = (id: string, extra: Partial<ActivityTool> = {}): ActivityTool => ({
  kind: "tool",
  id,
  name: "Read",
  done: true,
  activityGroupKey: "owned/run-1/turn-1/main",
  ...extra,
});

test("only adjacent completed tools with explicit equal run/turn/source identity form one group", () => {
  const items = [
    tool("a"),
    tool("b"),
    tool("c", { activityGroupKey: "owned/run-2/turn-1/main" }),
    tool("d", { activityGroupKey: "owned/run-2/turn-1/main" }),
  ];
  const rows = groupToolActivity(items);
  expect(rows.map((row) => row.kind)).toEqual(["tool_group", "tool_group"]);
  expect(rows.flatMap((row) => (row.kind === "tool_group" ? row.items : [row]))).toEqual(items);
  expect(rows[0].id).toBe(groupToolActivity([...items.slice(0, 2), tool("new")])[0].id);
});

test("unknown identities, different agents, duplicate IDs, running and failed tools stay independent", () => {
  for (const items of [
    [tool("a", { activityGroupKey: undefined }), tool("b", { activityGroupKey: undefined })],
    [tool("a"), tool("b", { agentId: "worker" })],
    [tool("a"), tool("a")],
    [tool("a"), tool("b", { done: false }), tool("c")],
    [tool("a"), tool("b", { error: true }), tool("c")],
  ])
    expect(groupToolActivity(items)).toEqual(items);
});

test("grouping never crosses text, subagent or system/approval boundaries", () => {
  const boundaries: ChatItem[] = [
    {
      kind: "user",
      id: "u",
      text: "keep my text",
      attachments: [{ name: "keep.txt", path: "keep.txt", size: 4 }],
    },
    { kind: "assistant", id: "a", text: "answer", reasoning: "", done: true },
    { kind: "system", id: "s", text: "approval recorded" },
    { kind: "subagent", id: "sub", agentId: "worker", label: "worker", status: "running" },
  ];
  for (const boundary of boundaries) {
    const items = [tool("one"), boundary, tool("two")];
    expect(groupToolActivity(items)).toEqual(items);
  }
});

describe("display-only tool records", () => {
  const tool = (id: string, extra: Partial<ActivityTool> = {}): ActivityTool => ({
    kind: "tool",
    id,
    name: "commandExecution",
    done: true,
    detailRef: `opaque-${id}`,
    ...extra,
  });
  const empty: Extract<ChatItem, { kind: "assistant" }> = {
    kind: "assistant",
    id: "empty",
    text: "",
    reasoning: "",
    done: true,
  };
  const fold = (items: ChatItem[]) => foldToolDisplayRecords(groupToolActivity(items));

  test("unkeyed live and differently verified tools form display records without inventing identity", () => {
    const items = [
      tool("a"),
      tool("b", { activityGroupKey: "run-one" }),
      tool("c", { activityGroupKey: "run-two" }),
      tool("d", { activityGroupKey: "run-two" }),
    ];
    const original = structuredClone(items);
    expect(groupToolActivity(items).map((row) => row.kind)).toEqual(["tool", "tool", "tool_group"]);
    const rows = fold(items);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("tool_records");
    if (rows[0].kind !== "tool_records") throw new Error("expected display records");
    expect(rows[0].items).toEqual(items);
    rows[0].items.forEach((item, index) => expect(item).toBe(items[index]));
    expect(items).toEqual(original);
    expect("activityGroupKey" in rows[0]).toBe(false);
  });

  test("a lone verified group retains its existing identity and presentation", () => {
    const strict = groupToolActivity([
      tool("a", { activityGroupKey: "same" }),
      tool("b", { activityGroupKey: "same" }),
    ]);
    expect(foldToolDisplayRecords(strict)[0]).toBe(strict[0]);
  });

  test("only the existing invisible done-assistant shape can be crossed for the same agent", () => {
    const tools = [tool("a"), tool("b")];
    const rows = fold([tools[0], empty, tools[1]]);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind === "tool_records" && rows[0].items).toEqual(tools);
    for (const boundary of [
      { ...empty, done: false },
      { ...empty, text: " " },
      { ...empty, reasoning: "think" },
      { ...empty, textDetailRef: "text" },
      { ...empty, reasoningDetailRef: "reasoning" },
      { ...empty, agentId: "other" },
    ])
      expect(fold([tools[0], boundary, tools[1]])).toEqual([tools[0], boundary, tools[1]]);
    expect(isInvisibleAssistant(empty)).toBe(true);
  });

  test("errors, running tools, visible records, agents and duplicate IDs keep their boundaries", () => {
    const boundaries: ChatItem[] = [
      tool("error", { error: true }),
      tool("running", { done: false }),
      { kind: "user", id: "user", text: "Original request" },
      { kind: "assistant", id: "answer", text: "Answer", reasoning: "", done: true },
      { kind: "system", id: "approval", text: "Approval recorded" },
      { kind: "system_error", id: "failure", text: "Failure" },
      { kind: "subagent", id: "agent", agentId: "child", label: "Child", status: "running" },
    ];
    for (const boundary of boundaries) {
      const items = [tool("a"), boundary, tool("b")];
      expect(fold(items)).toEqual(items);
    }
    for (const items of [
      [tool("a"), tool("b", { agentId: "child" })],
      [tool("same"), tool("same")],
      [tool(""), tool("b")],
    ])
      expect(fold(items)).toEqual(items);
  });

  test("a single completed tool stays independently expandable and display group IDs remain stable", () => {
    const first = tool("a"),
      second = tool("b");
    expect(fold([first])).toEqual([first]);
    expect(fold([first, second])[0].id).toBe(fold([first, second, tool("c")])[0].id);
  });
});

test("an open question between completed tools stays visible outside every fold", () => {
  const question = tool("ask", {
    name: "AskUserQuestion",
    done: false,
    args: { questions: [{ question: "Ship it?" }] },
  });
  const rows = foldToolDisplayRecords(
    groupToolActivity([tool("a"), tool("b"), question, tool("c"), tool("d")]),
  );
  expect(rows.map((row) => row.kind)).toEqual(["tool_group", "tool", "tool_group"]);
  expect(rows[1]).toBe(question);
});
