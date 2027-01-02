import { expect, test } from "bun:test";
import type { SessionItem, TeamRunView } from "@cjhyy/code-shell-core/session-v2";
import { act } from "react";
import type { SessionClient, TeamScope } from "../session/client.js";
import type { BotChat } from "../lib/botChats.js";
import { flushMicrotasks, renderHook } from "../test-utils/renderHook.js";
import type { WorkSelection } from "./mobileSessionReads.js";
import { botReceiptIds, useBotMessages, withBotMessages } from "./useBotMessages.js";

const order = (id: string, status = "completed", reportedAt: number | undefined = 3) =>
  ({
    ...{ messageId: id, turnId: "a", toolCallId: "call-" + id, member: "qa" },
    ...{ round: 1, status, createdAt: 1, ...(reportedAt && { reportedAt }) },
  }) as TeamRunView["orders"][number];
const run = (...orders: TeamRunView["orders"]): TeamRunView => ({
  ...{ version: 1, round: 1, phase: "working", members: [] },
  orders,
});
const scope: TeamScope = {
  leadSessionId: "lead",
  roster: [
    { profileName: "owner", label: "负责人", sessionId: "lead" },
    { profileName: "qa", label: "测试", sessionId: "peer" },
  ],
  run: run(order("session-message-1")),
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
  description: "words nobody reads",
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
          agentId: "session-message-9",
          description: "session-message-1, answered by Session peer",
        },
        { ...reply, itemId: "pending", status: "inProgress" },
        { ...reply, itemId: "wrong-id", agentId: "session-message-2" },
        reply,
        final,
      ],
    },
  } as WorkSelection;
  expect(withBotMessages(selection, scope)?.session?.visibleItems).toEqual([reply, full]);
  expect(withBotMessages(selection, scope)?.session?.visibleItems.at(-1)).toBe(full);
  expect(selection.session?.visibleItems).toEqual([full]);
  expect(withBotMessages(selection)).toBe(selection);
  expect(withBotMessages(selection, { ...scope, leadSessionId: "other" })).toBe(selection);
  // A team without a record has no cards, so its history stays as it was.
  expect(withBotMessages(selection, { ...scope, run: null })).toBe(selection);
  for (const phase of ["loading", "denied", "error", "disconnected"] as const) {
    const changed = { ...selection, phase };
    expect(withBotMessages(changed, scope)).toBe(changed);
  }
});

const dispatch = {
  ...{ source: { channel: "native" }, type: "toolCall", itemId: "dispatch", turnId: "a" },
  ...{ status: "completed", toolName: "CallTool" },
  args: { value: { name: "SendMessageToSession", args: { message: "test" } } },
} as unknown as SessionItem;

test("deferred member results are requested once by their recorded order, excluding other work", () => {
  const deferred = { ...reply, result: undefined } as SessionItem;
  const rows = [
    { ...deferred, itemId: "other", agentId: "session-message-9" },
    { ...deferred, itemId: "nested", parentItemId: "x" },
    { ...deferred, itemId: "busy", status: "inProgress" },
    { ...reply, itemId: "complete" },
    deferred,
    { ...dispatch, itemId: "unrelated", toolName: "Bash", args: { value: {} } },
    dispatch,
  ] as SessionItem[];
  expect(botReceiptIds(rows, scope)).toEqual(["dispatch", "reply"]);
  expect(botReceiptIds(rows, { ...scope, run: null })).toEqual([]);
  const many = Array.from({ length: 80 }, (_, i) => ({ ...deferred, itemId: String(i) }));
  expect(botReceiptIds(many, scope)).toHaveLength(8);
});

test("a report is read once the record names it, and a team without a record reads nothing", async () => {
  const deferred = { ...reply, result: undefined } as SessionItem;
  const turn = { turnId: "a", status: "completed", itemsView: "summary" };
  const asked: string[][] = [];
  const view = {
    listItems: async () => ({ data: [deferred] }),
    readItems: async ({ itemIds }: { itemIds: string[] }) => void asked.push(itemIds),
  };
  const client = {
    ...{ authorityEpoch: Symbol(), selectedSessionId: "lead", current: view },
  } as unknown as SessionClient;
  const selection = {
    ...{ sessionId: "lead", bound: true, phase: "ready" },
    session: {
      ...{ phase: "ready", items: [], visibleItems: [], expanded: [] },
      turns: [{ ...turn, stats: { subAgents: 1, backgroundRunning: 0 } }],
    },
  } as unknown as WorkSelection;
  const people = [
    { name: "owner", label: "负责人" },
    { name: "qa", label: "测试" },
  ];
  let record: TeamScope["run"] = null;
  const { rerender, unmount } = await renderHook(() =>
    useBotMessages(client, selection, {
      people,
      receipts: { leadSessionId: "lead", roster: [] },
      run: record,
    } as unknown as BotChat),
  );
  const settle = async () => {
    await rerender();
    await act(async () => flushMicrotasks());
  };
  try {
    await settle();
    expect(asked).toEqual([]);
    record = run(order("session-message-1", "started", undefined));
    await settle();
    expect(asked).toEqual([["reply"]]);
    // Nothing about this turn changed.
    record = { ...record, version: 2 };
    await settle();
    expect(asked).toHaveLength(1);
  } finally {
    await unmount();
  }
});
