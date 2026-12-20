import { expect, test } from "bun:test";
import { appendAskUserMessage, INITIAL_STATE, markAskUserAnswered } from "./types";

const question = {
  requestId: "pending-question",
  engineSessionId: "session",
  question: "Which check should run?",
  options: [{ label: "Read only", description: "Inspect without writing" }],
};

test("duplicate approval snapshots preserve the existing question card and its answer", () => {
  const pending = appendAskUserMessage(INITIAL_STATE, question);
  expect(appendAskUserMessage(pending, question)).toBe(pending);
  const answered = markAskUserAnswered(pending, question.requestId, "Read only");
  expect(appendAskUserMessage(answered, { ...question, question: "Stale question" })).toBe(
    answered,
  );
  expect(
    appendAskUserMessage(answered, { ...question, requestId: "different-request" }).messages,
  ).toHaveLength(2);
});

test("a republished question moves only its deadline and never reopens an answered card", () => {
  const dated = appendAskUserMessage(INITIAL_STATE, {
    ...question,
    expiresAt: 1_000,
    keepWaitable: true,
  });
  const kept = appendAskUserMessage(dated, { ...question, keepWaitable: false });
  expect(kept).not.toBe(dated);
  expect(kept.messages).toHaveLength(1);
  expect(kept.messages[0]).toMatchObject({
    id: dated.messages[0]!.id,
    question: question.question,
    expiresAt: undefined,
    keepWaitable: false,
  });
  expect(appendAskUserMessage(kept, { ...question, keepWaitable: false })).toBe(kept);
  const answered = markAskUserAnswered(dated, question.requestId, "Read only");
  expect(appendAskUserMessage(answered, { ...question, keepWaitable: false })).toBe(answered);
});
