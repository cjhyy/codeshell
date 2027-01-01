import { expect, test } from "bun:test";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { WorkSelection } from "./mobileSessionReads.js";
import { botReceiptIds, withBotMessages } from "./useBotMessages.js";

const roster = {
  leadSessionId: "lead",
  roster: [
    { profileName: "owner", label: "负责人", sessionId: "lead" },
    { profileName: "qa", label: "测试", sessionId: "peer" },
  ],
};
const final = {
  type: "agentMessage",
  itemId: "final",
  turnId: "a",
  text: { text: "final" },
} as SessionItem;
const full = { ...final, text: { text: "full text" } } as SessionItem;
const reply = {
  source: { channel: "native" },
  type: "subAgent",
  itemId: "reply",
  turnId: "a",
  background: true,
  status: "completed",
  agentId: "session-message-1",
  description: "Reply to message session-message-1 from Session peer: test",
  result: { text: "member report" },
} as SessionItem;

test("folded mobile groups surface only identified top-level receipts without replacing expanded text", () => {
  const selection = {
    sessionId: "lead",
    phase: "ready",
    session: {
      phase: "ready",
      visibleItems: [full],
      items: [
        { ...reply, itemId: "nested", parentItemId: "child" },
        {
          ...reply,
          itemId: "stranger",
          description: "Reply to message session-message-1 from Session other: test",
        },
        { ...reply, itemId: "pending", status: "inProgress" },
        { ...reply, itemId: "wrong-id", agentId: "session-message-2" },
        reply,
        final,
      ],
    },
  } as WorkSelection;
  expect(withBotMessages(selection, roster)?.session?.visibleItems).toEqual([reply, full]);
  expect(withBotMessages(selection, roster)?.session?.visibleItems.at(-1)).toBe(full);
  expect(selection.session?.visibleItems).toEqual([full]);
  expect(withBotMessages(selection)).toBe(selection);
  expect(withBotMessages(selection, { ...roster, leadSessionId: "other" })).toBe(selection);
  for (const phase of ["loading", "denied", "error", "disconnected"] as const) {
    const changed = { ...selection, phase };
    expect(withBotMessages(changed, roster)).toBe(changed);
  }
});

test("deferred member results are requested once by verified address, excluding other work", () => {
  const deferred = { ...reply, result: undefined } as SessionItem;
  const rows = [
    {
      ...deferred,
      itemId: "other",
      description: "Reply to message session-message-1 from Session stranger: hello",
    },
    { ...deferred, itemId: "nested", parentItemId: "x" },
    { ...deferred, itemId: "busy", status: "inProgress" },
    { ...reply, itemId: "complete" },
    deferred,
    { type: "toolCall", itemId: "unrelated", toolName: "Bash", args: { value: {} } },
    {
      type: "toolCall",
      itemId: "dispatch",
      toolName: "CallTool",
      args: { value: { name: "SendMessageToSession" } },
    },
  ] as SessionItem[];
  expect(botReceiptIds(rows, roster)).toEqual(["dispatch", "reply"]);
  const many = Array.from({ length: 80 }, (_, i) => ({ ...deferred, itemId: String(i) }));
  expect(botReceiptIds(many, roster)).toHaveLength(8);
});
