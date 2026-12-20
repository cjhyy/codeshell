import { expect, test } from "bun:test";
import type { ChatItem } from "../src/lib/streamReducer.js";
import { HubV3Fixture } from "./hub-v3.fixture.js";
import { outputChanged } from "./useLatestMessages.js";

const assistant: ChatItem = {
  kind: "assistant",
  id: "reply",
  text: "First paragraph",
  reasoning: "",
  done: false,
};
test("unchanged transport replay does not count as new output", () => {
  const tool: ChatItem = {
    kind: "tool",
    id: "tool",
    name: "Read",
    args: { path: "notes.md" },
    done: false,
  };
  for (const item of [assistant, tool, { kind: "system", id: "notice", text: "Ready" } as ChatItem])
    expect(outputChanged(item, structuredClone(item))).toBe(false);
});
test("streaming text, reasoning, results and completion remain visible changes", () => {
  expect(outputChanged(assistant, { ...assistant, text: "First paragraph\nNext paragraph" })).toBe(
    true,
  );
  expect(outputChanged(assistant, { ...assistant, reasoning: "New reasoning" })).toBe(true);
  expect(outputChanged(assistant, { ...assistant, done: true })).toBe(true);
  const tool: ChatItem = { kind: "tool", id: "tool", name: "Read", done: false };
  expect(outputChanged(tool, { ...tool, result: "Read result", done: true })).toBe(true);
  expect(outputChanged(tool, { ...tool, args: { path: "notes.md" } })).toBe(true);
});
test("new output has an identity while optimistic user echoes do not create notices", () => {
  expect(outputChanged(undefined, assistant)).toBe(true);
  expect(outputChanged(undefined, { kind: "user", id: "user", text: "My task" })).toBe(false);
  expect(
    outputChanged(
      { kind: "subagent", id: "child", agentId: "child", label: "Task", status: "running" },
      { kind: "subagent", id: "child", agentId: "child", label: "Task", status: "done" },
    ),
  ).toBe(true);
});
test("completed empty assistant placeholders match the transcript's hidden-message rule", () => {
  expect(outputChanged(undefined, { ...assistant, text: "", reasoning: "", done: true })).toBe(
    false,
  );
  expect(outputChanged(assistant, { ...assistant, text: "", reasoning: "", done: true })).toBe(
    false,
  );
  const deferred: ChatItem = {
    ...assistant,
    text: "",
    reasoning: "",
    done: true,
    reasoningDetailRef: "opaque-proof",
  };
  expect(outputChanged(undefined, deferred)).toBe(true);
  expect(outputChanged(deferred, structuredClone(deferred))).toBe(false);
});

test("v3 output follows the journal position and ignores user input and replay", () => {
  const host = new HubV3Fixture();
  host.session("one", [{ user: "Task", answer: "Reply" }]);
  const [user, reply] = host.turns.get("one")![0]!.items!;
  const row = { kind: "item" as const, id: "answer", item: reply! };
  expect(outputChanged(undefined, { ...row, item: user! })).toBe(false);
  expect(outputChanged(undefined, row)).toBe(true);
  expect(outputChanged(row, structuredClone(row))).toBe(false);
  if (row.item.type !== "agentMessage") throw Error("Expected an agent message");
  expect(
    outputChanged(row, { ...row, item: { ...row.item, text: { text: "Reply continues" } } }),
  ).toBe(true);
  expect(
    outputChanged(row, { ...row, item: { ...reply!, updatedOrdinal: reply!.updatedOrdinal + 1 } }),
  ).toBe(true);
});
