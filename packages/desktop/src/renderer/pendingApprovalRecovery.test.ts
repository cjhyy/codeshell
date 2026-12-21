import { expect, test } from "bun:test";
import { mainChatReducer } from "./app/mainChatLocal";
import type { QuestionProjection } from "./app/questionCards";

const question: QuestionProjection = {
  type: "ask_user",
  bucket: "room",
  multiSelect: false,
  requestId: "pending-question",
  engineSessionId: "session",
  question: "Which check should run?",
  options: [{ label: "Read only", description: "Inspect without writing" }],
};

test("duplicate approval snapshots preserve the existing question card and its answer", () => {
  const pending = mainChatReducer({}, question);
  expect(mainChatReducer(pending, question)).toBe(pending);
  const answered = mainChatReducer(pending, {
    type: "ask_user_answered",
    bucket: "room",
    requestId: question.requestId,
    answer: "Read only",
  });
  expect(mainChatReducer(answered, { ...question, question: "Stale question" })).toBe(answered);
  expect(
    mainChatReducer(answered, { ...question, requestId: "different-request" }).room!.messages,
  ).toHaveLength(2);
});

test("a republished question moves only its deadline and never reopens an answered card", () => {
  const dated = mainChatReducer(
    {},
    {
      ...question,
      expiresAt: 1_000,
      keepWaitable: true,
    },
  );
  const kept = mainChatReducer(dated, { ...question, keepWaitable: false });
  expect(kept).not.toBe(dated);
  expect(kept.room!.messages).toHaveLength(1);
  expect(kept.room!.messages[0]).toMatchObject({
    id: dated.room!.messages[0]!.id,
    question: question.question,
    expiresAt: undefined,
    keepWaitable: false,
  });
  expect(mainChatReducer(kept, { ...question, keepWaitable: false })).toBe(kept);
  const answered = mainChatReducer(dated, {
    type: "ask_user_answered",
    bucket: "room",
    requestId: question.requestId,
    answer: "Read only",
  });
  expect(mainChatReducer(answered, { ...question, keepWaitable: false })).toBe(answered);
});
