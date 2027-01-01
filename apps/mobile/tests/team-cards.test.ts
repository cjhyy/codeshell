import { expect, test } from "bun:test";
import { botTeam, type BotTranscript } from "@codeshell/web/lib/botChats";
import { teamEntryWords } from "@codeshell/web/lib/teamWords";
import {
  workOrderReasons,
  workOrderStatuses,
  type SessionItem,
  type TeamRunView,
} from "@cjhyy/code-shell-core/session-v2";
import { workTurns } from "../src/work-turns";

type Order = TeamRunView["orders"][number];
const base = { turnId: "t", ordinalInFrame: 0, status: "completed", source: { channel: "native" } };
const call = {
  ...{ ...base, type: "toolCall", itemId: "call", ordinal: 2, toolName: "SendMessageToSession" },
  args: { value: { target_session_id: "peer", message: "Check the form" } },
  result: { text: "the tool result" },
} as unknown as SessionItem;
const reply = {
  ...{ ...base, type: "subAgent", itemId: "reply", ordinal: 3, background: true },
  ...{ agentId: "session-message-1", description: "words nobody reads" },
  result: { text: "the member report" },
} as unknown as SessionItem;
const order = (fields: Partial<Order> = {}): Order => ({
  ...{ messageId: "session-message-1", turnId: "t", toolCallId: "call", member: "qa" },
  ...{ round: 1, status: "started" as const, createdAt: 1 },
  ...fields,
});
const view = (items: SessionItem[], orders: Order[] | null) => {
  const transcript: BotTranscript = {
    people: [
      { name: "owner", label: "负责人" },
      { name: "qa", label: "测试" },
    ],
    receipts: {
      leadSessionId: "lead",
      roster: [{ profileName: "owner", label: "负责人", sessionId: "lead" }],
    },
    run: orders && { version: 1, round: 1, phase: "working", members: [], orders },
  };
  const turn = { turnId: "t", status: "completed", itemsView: "full", stats: { byType: {} } };
  const state = { turns: [turn], visibleItems: items, expanded: [] };
  return workTurns(state as never, botTeam(transcript))[0]!;
};
const words = (fields: Partial<Order>) =>
  teamEntryWords(view([call], [order(fields)]).team!.get(call)!, (zh) => zh);

test("the phone places a dispatch and its report by the computer's record", () => {
  const { parts, team } = view([call, reply], [order({ status: "completed", reportedAt: 3 })]);
  expect(parts.map((part) => part.kind)).toEqual(["item", "item"]);
  expect(team!.get(call)).toMatchObject({ target: { label: "测试" }, status: "responded" });
  expect(team!.get(reply)).toMatchObject({ kind: "report", body: "the member report" });
  const plain = view([call], []);
  expect(plain.parts.map((part) => part.kind)).toEqual(["item"]);
  expect(plain.team!.get(call)!.status).toBeUndefined();
  // An older computer, or a group from before the record.
  const legacy = view([call, reply], null);
  expect(legacy.parts.map((part) => part.kind)).toEqual(["steps", "item"]);
  expect(legacy.team!.size).toBe(0);
});

test("the phone has words for every status and reason", () => {
  const shown = workOrderStatuses.map((status) => words({ status }).status);
  expect(new Set(shown).size).toBe(workOrderStatuses.length);
  for (const reason of workOrderReasons)
    expect(words({ status: "failed", reason }).detail).toMatch(/。$/);
});
