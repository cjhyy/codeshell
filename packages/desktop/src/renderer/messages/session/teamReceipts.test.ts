import { expect, test } from "bun:test";
import { user, done, project, result, type Frame } from "../../../../scripts/session-items-fixture";
import { teamEntries, teamProgress } from "./teamReceipts";

const team = {
  name: "Release",
  leadSessionId: "s",
  roster: ["s", "web", "qa"].map((id) => ({ profileName: id, label: id, sessionId: id })),
  steps: [
    { members: ["web", "qa"], task: "Evaluate the risk" },
    { members: ["web"], task: "Write a summary" },
  ],
};

function dispatch(id: string, to: string, status = "started"): Frame[] {
  return [
    {
      type: "tool_use_start",
      toolCall: {
        id,
        toolName: "SendMessageToSession",
        args: { target_session_id: to, message: "Check" },
      },
    },
    result(
      id,
      status === "inline"
        ? `Message session-message-${id} completed in "${to}" (${to}).\n\nOK`
        : `Message session-message-${id} accepted by "${to}" (${to}); status: ${status}.`,
    ),
  ];
}

function report(id: string, from: string, status = "completed"): Frame {
  return {
    type: "background_agent_completed",
    agentId: "session-message-" + id,
    workKind: "agent",
    description: `Reply to message session-message-${id} from Session ${from}: Check`,
    status,
    originClientMessageId: "request",
    enqueuedAt: 1000,
    finalText: "OK",
  };
}

function feed(...frames: Frame[]) {
  // SessionClient presents turns chronologically, reversing the wire page.
  const turns = project([user("goal"), ...frames])
    .open.turns.slice()
    .reverse();
  return {
    turns,
    visibleItems: turns.flatMap((turn) => turn.items ?? []),
    hasOlder: false,
    hasNewer: false,
  };
}

const pair = [
  ...dispatch("a", "qa", "queued (not yet confirmed started)"),
  ...dispatch("b", "web"),
  done("waiting"),
];

test("jump targets are unique to the dispatch and actor, independent of report order", () => {
  const matches = (...frames: Frame[]) => {
    const state = feed(...frames);
    return Array.from(teamEntries(state.visibleItems, team).values()).map((e) => e.paired);
  };
  expect(matches(...pair, report("b", "web"), report("a", "qa", "cancelled"))).toEqual([
    "cancelled",
    "reply",
    "reply",
    "cancelled",
  ]);
  expect(matches(...pair, report("a", "web"))).toEqual([undefined, undefined, undefined]);
  const items = feed(...pair, report("a", "qa")).visibleItems;
  const repeated = items.find((item) => item.type === "toolCall")!;
  const entries = teamEntries([...items, { ...repeated, itemId: "other" }], team);
  expect(Array.from(entries.values()).some((e) => e.paired)).toBe(false);
});

test("team reports match a message and its assignee even with reversed delivery and repeated roles", () => {
  const first = teamProgress(feed(...pair, report("b", "web")), team)!;
  expect(first.reports).toBe(1);
  expect(first.total).toBe(3);
  expect(first.assignments.map((d) => [d.status, d.step])).toEqual([
    ["queued", 0],
    ["reply", 0],
  ]);
  const second = teamProgress(
    feed(
      ...dispatch("a", "qa", "inline"),
      ...dispatch("b", "web", "inline"),
      ...dispatch("c", "web"),
      done("waiting"),
      report("c", "web", "cancelled"),
    ),
    team,
  )!;
  expect(second.assignments.map((d) => d.step)).toEqual([0, 0, 1]);
  expect(second.reports).toBe(2);
  expect(second.cancelled).toBe(1);
  expect(second.failed).toBe(0);
  const failed = teamProgress(feed(...pair, report("a", "qa", "failed")), team)!;
  expect(failed).toMatchObject({ cancelled: 0, failed: 1, reports: 0, leadReplied: false });
});

test("a matching name, reply for another member, unrelated id or previous request never counts", () => {
  const page = feed(...pair, report("b", "qa"), report("foreign", "web"));
  expect(teamProgress(page, team)?.reports).toBe(0);
  expect(
    teamProgress(
      feed(...pair, user("another goal", "other"), done("unassigned"), report("b", "web")),
      team,
    ),
  ).toBeUndefined();
  expect(teamProgress(feed(done("web and qa are done"), report("a", "web")), team)).toBeUndefined();
});

test("receiving the last report does not imply the lead has replied", () => {
  const flexible = { ...team, steps: undefined };
  const complete = [...pair, report("a", "qa"), report("b", "web")];
  expect(teamProgress(feed(...complete), flexible)).toMatchObject({
    total: 2,
    reports: 2,
    leadReplied: false,
  });
  const wake = {
    type: "session_started",
    sessionId: "s",
    runId: "wake",
    trigger: "background_wake",
    backgroundWorkIds: ["session-message-b"],
  } as const;
  const after = (answer: Frame) =>
    teamProgress(feed(...complete, wake, { ...answer, runId: "wake" }), flexible)?.leadReplied;
  expect(after(done("Here is the decision"))).toBe(true);
  expect(after(done(" "))).toBe(false);
  expect(after(done("Still waiting", { completionKind: "background_wait" }))).toBe(false);
  expect(after(done("Partial", { reason: "aborted_streaming" }))).toBe(false);
  expect(
    teamProgress(feed(...dispatch("a", "qa", "inline"), done("OK")), flexible)?.leadReplied,
  ).toBe(true);
});

test("an explicitly refused target is not counted as a report owed by that person", () => {
  const page = feed(
    dispatch("x", "qa")[0]!,
    result("x", "Error: target Session is not in the host-authorized project list"),
    ...dispatch("sent", "web", "inline"),
    done("ready"),
  );
  expect(teamProgress(page, { ...team, steps: undefined })).toMatchObject({
    total: 1,
    reports: 1,
    failed: 0,
    assignments: [{ sessionId: "web", status: "reply" }],
  });
});

test("attempts rejected before dispatch do not block progress or consume a step", () => {
  const page = feed(
    ...dispatch("a", "qa", "inline"),
    dispatch("early", "qa")[0]!,
    result("early", "Error: Step 1: send once to each assigned Session and wait for all replies."),
    ...dispatch("b", "web", "inline"),
    dispatch("busy", "web")[0]!,
    result("busy", "Error: Wait for this member's reply before following up."),
    ...dispatch("c", "web", "inline"),
    done("ready"),
  );
  expect(teamProgress(page, team)).toMatchObject({
    total: 3,
    planned: true,
    reports: 3,
    failed: 0,
  });
  const failed = feed(
    dispatch("bad", "qa")[0]!,
    result("bad", "Error: lost receipt"),
    done("hold"),
  );
  expect(teamProgress(failed, team)?.failed).toBe(1);
});

test("partial or inconsistent data cannot label a plan or an unseen activity", () => {
  const page = feed(...pair, report("a", "qa"));
  expect(teamProgress({ ...page, hasNewer: true }, team)).toBeUndefined();
  expect(
    teamProgress({ ...page, turns: page.turns.map((t) => ({ ...t, itemsView: "summary" })) }, team),
  ).toBeUndefined();
  for (const value of [
    teamProgress({ ...page, hasOlder: true }, team),
    teamProgress(page, { ...team, unavailable: 1 }),
    teamProgress(page, { ...team, steps: undefined, restored: true }),
    teamProgress(feed(...dispatch("a", "qa"), ...dispatch("b", "qa"), done("two messages")), team),
  ]) {
    expect(value?.total).toBe(2);
    expect(value?.planned).toBe(false);
    expect(value?.assignments.some((delivery) => delivery.step !== undefined)).toBe(false);
  }
});

test("lead notes and replies stay in activity without advancing the step", () => {
  const request = "team-ask-11111111-3333-4444-5555-666666666666";
  const state = feed(...pair, {
    type: "background_agent_completed",
    agentId: request, workKind: "agent",
    description: "Team note from Session web: Internal question",
    originClientMessageId: "request", status: "completed", enqueuedAt: 2000,
    finalText: "Which definition?",
  }, {
    type: "tool_use_start",
    toolCall: { id: "answer", toolName: "CallTool",
      args: { name: "TeamControl", args: { action: "reply", request_id: request, message: "v3" } } },
  }, result("answer", "Reply delivered to Session web. Wait for their final result."), done("waiting"));
  const entries = teamEntries(state.visibleItems, team);
  expect([...entries.values()].flatMap(e => e.coordination ?? [])).toEqual(["ask", "answer"]);
  expect(teamProgress(state, team, entries)?.reports).toBe(0);
});
