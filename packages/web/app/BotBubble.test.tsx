import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  workOrderReasons,
  workOrderStatuses,
  type SessionItem,
  type TeamRunView,
} from "@cjhyy/code-shell-core/session-v2";
import { botTeam, groupInfo, type BotChat, type BotTranscript } from "../src/lib/botChats.js";
import { teamRunLine } from "../src/lib/teamWords.js";
import { BotBubble } from "./BotWorkspace.js";
import { hubSessionRows } from "./hub-session/rows.js";
import type { HubSessionFeed } from "./hub-session/types.js";

type Order = TeamRunView["orders"][number];
const base = {
  ...{ turnId: "t", ordinalInFrame: 0, status: "completed", source: { channel: "native" } },
};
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
  ...{ round: 1, status: "started", createdAt: 1 },
  ...fields,
});
const run = (orders: Order[], fields: Partial<TeamRunView> = {}): TeamRunView => ({
  ...{ version: 1, round: 1, phase: "working", members: [], orders },
  ...fields,
});
const transcript = (value: BotTranscript["run"]): BotTranscript => ({
  people: [
    { name: "owner", label: "负责人" },
    { name: "qa", label: "测试" },
  ],
  receipts: {
    leadSessionId: "lead",
    roster: [{ profileName: "owner", label: "负责人", sessionId: "lead" }],
  },
  run: value,
});
function draw(items: SessionItem[], value: BotTranscript["run"]) {
  const chat = transcript(value);
  const feed = {
    ...{ hostId: "h", sessionId: "lead", generation: "g", phase: "ready", items },
    turns: [{ turnId: "t", ordinal: 1, status: "completed", itemsView: "full", stats: {} }],
  } as unknown as HubSessionFeed;
  const rows = hubSessionRows(feed, botTeam(chat));
  return {
    kinds: rows.map((row) => row.kind),
    html: rows
      .map((row) =>
        row.kind === "item"
          ? renderToStaticMarkup(
              <BotBubble item={row.item} entry={row.team} chat={chat}>
                raw
              </BotBubble>,
            )
          : "",
      )
      .join(""),
  };
}
const zh = (text: string) => text;

test("the record makes cards of a dispatch and its report, by name and with its state", () => {
  const done = order({ status: "completed", reportedAt: 3 });
  const { kinds, html } = draw([call, reply], run([done]));
  expect(kinds).toEqual(["item", "item"]);
  expect(html).toContain("负责人 → 测试");
  expect(html).toContain('data-team-status="responded"');
  expect(html).toContain('data-kind="reply"');
  expect(html).toContain("the member report");
  for (const text of ["the tool result", "words nobody reads"]) expect(html).not.toContain(text);
  // Finished inside the call: there is only the tool result, and it stays as it is.
  expect(draw([call], run([done])).html).toContain("the tool result");
});

test("every status and reason has words, in both languages", () => {
  const words = workOrderStatuses.map(
    (status) =>
      /data-team-status="(\w+)">([^<]+)</.exec(draw([call], run([order({ status })])).html)!,
  );
  expect(new Set(words.map((match) => match[1])).size).toBe(workOrderStatuses.length);
  expect(new Set(words.map((match) => match[2])).size).toBe(workOrderStatuses.length);
  for (const reason of workOrderReasons) {
    const { html } = draw([call], run([order({ status: "refused", reason })]));
    expect(html).toMatch(/data-team-detail="\w+">[^<]{6,}/);
  }
});

test("no matching order is a plain card, no record is an ordinary tool record", () => {
  const plain = draw([call], run([]));
  expect(plain.html).toContain('data-kind="plain"');
  expect(plain.html).toContain("Check the form");
  expect(plain.html).not.toContain("data-team-status");
  const legacy = draw([call, reply], null);
  expect(legacy.kinds).toEqual(["steps", "item"]);
  expect(legacy.html).not.toContain("bc-exchange");
  expect(legacy.html).toContain("bc-process");
});

test("the group's progress line needs no transcript", () => {
  const steps = [["qa"], ["web"]];
  const orders = [order({ messageId: "b", member: "web", step: 1 })];
  const working = run(orders, { steps: { total: 2, finished: 1 } });
  expect(teamRunLine(working, steps, zh)).toBe("步骤 1/2 · 回报 1/2 · 1 项执行中");
  const line = (phase: TeamRunView["phase"]) => teamRunLine({ ...working, phase }, steps, zh);
  expect(line("blocked")).toStartWith("本轮派单已中断");
  expect(line("reports_complete")).toStartWith("成员回报已收齐");
  expect(line("replied")).toStartWith("回报收齐，团长已回复");
  expect(line("idle")).toBeUndefined();
  expect(teamRunLine(undefined, steps, zh)).toBeUndefined();
  const info = (value: BotTranscript["run"]) =>
    groupInfo({ ...transcript(value), steps } as unknown as BotChat, [], [], zh);
  expect(info(working)).toMatchObject({ finished: 1 });
  expect(info(null)).toMatchObject({
    finished: 0,
    progress: "没有可核实的团队记录，因此不显示派单进度。",
  });
});
