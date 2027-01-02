import { expect, test } from "bun:test";
import { buildItemHandoff, MAX_HANDOFF_CHARS } from "../shared/session-handoff";

type Items = Parameters<typeof buildItemHandoff>[0];
const user = (id: string, text: string, clientMessageId?: string) => ({
  type: "userMessage",
  id,
  text: { text },
  clientMessageId,
});
const agent = (id: string, text: string, parentItemId?: string) => ({
  type: "agentMessage",
  id,
  text: { text },
  parentItemId,
});

test("the input being sent is not echoed back in its own handoff", () => {
  const handoff = buildItemHandoff(
    [user("u1", "earlier", "c1"), agent("a1", "answer"), user("u2", "now", "c2")] as Items,
    "c2",
  );
  expect(handoff).toContain("USER: earlier");
  expect(handoff).toContain("ASSISTANT: answer");
  expect(handoff).not.toContain("USER: now");
});

test("subagent items stay out and an empty conversation has no handoff", () => {
  expect(buildItemHandoff([agent("a1", "child", "parent")] as Items, "c")).toBeUndefined();
  expect(buildItemHandoff([user("u1", "only", "c")] as Items, "c")).toBeUndefined();
});

test("a forwarded summary comes ahead of the tail and is never trimmed away", () => {
  const long = "x".repeat(MAX_HANDOFF_CHARS / 4);
  const handoff = buildItemHandoff(
    [
      user("u0", "first " + long, "c0"),
      { type: "contextCompaction", id: "s", transferSummary: { text: "what happened" } },
      ...Array.from({ length: 8 }, (_, i) => agent(`a${i}`, `tail ${i} ${long}`)),
    ] as Items,
    "c9",
  )!;
  const summary = handoff.indexOf("BACKGROUND SUMMARY OF THE PREVIOUS SESSION: what happened");
  expect(summary).toBeGreaterThan(-1);
  expect(summary).toBeLessThan(handoff.indexOf("ASSISTANT: tail"));
  expect(handoff).toContain("ASSISTANT: tail 7");
  expect(handoff).not.toContain("USER: first");
  expect(handoff.length).toBeLessThan(MAX_HANDOFF_CHARS + 1_000);
});
