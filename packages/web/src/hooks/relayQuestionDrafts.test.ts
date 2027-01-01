import { expect, test } from "bun:test";
import { RelayQuestionDrafts } from "./relayQuestionDrafts.js";
import type { PendingApproval } from "./pendingApproval.js";

const lead = { hostId: "host", projectId: "project", teamId: "launch", sessionId: "lead" };
const card: PendingApproval = {
  sessionId: "worker",
  requestId: "question",
  connectionId: "connection",
  generation: 3,
  relayedBy: lead,
  toolName: "__ask_user__",
  risk: "low",
  pathScoped: false,
  summary: "Which case?",
  description: "Check this",
};

test("a restored relay can recover typed text only for the same question and member", () => {
  const store = new RelayQuestionDrafts();
  store.forQuestion(card)!.edit("  one\ntwo ");
  for (const change of [
    { sessionId: "other" },
    { connectionId: "new" },
    { generation: 4 },
    { requestId: "different" },
    { summary: "Changed" },
    { options: ["yes"] },
    ...Object.keys(lead).map((key) => ({ relayedBy: { ...lead, [key]: "changed" } })),
  ])
    expect(store.forQuestion({ ...card, ...change })!.read()).toBe("");
  expect(new RelayQuestionDrafts().forQuestion(card)!.read()).toBe("");
  store.resolve({ ...card, generation: 4 });
  expect(store.forQuestion({ ...card, expiresAt: 1234 })!.read()).toBe("  one\ntwo ");
  store.resolve(card);
  expect(store.forQuestion(card)!.read()).toBe("");
});

test("empty answers are cleared and decisions have no text draft", () => {
  const store = new RelayQuestionDrafts();
  const active = store.forQuestion(card)!;
  active.edit("partial");
  active.edit("");
  expect(active.read()).toBe("");
  for (const change of [
    { relayedBy: undefined },
    { roomId: "room" },
    { optionsOnly: true },
    { toolName: "Bash" },
    { parameters: "{}" },
    { tooLong: true },
  ])
    expect(store.forQuestion({ ...card, ...change })).toBeUndefined();
});
