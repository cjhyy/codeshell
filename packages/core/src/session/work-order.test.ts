import { describe, expect, test } from "bun:test";
import {
  advanceWorkOrder,
  arbitrateDispatch,
  awaitsMoreReports,
  dispatchRefusals,
  dispatchRefusalText,
  roundIsSettled,
  roundMemberState,
  roundPhase,
  roundProgress,
  workOrderStatuses,
  type DispatchRequest,
  type RoundOrder,
  type TeamRound,
  type WorkOrderChange,
} from "./work-order.js";

const members = ["web", "qa", "ops"];
const steps = [["web", "qa"], ["ops"]];
const order = (targetSessionId: string, fields: Partial<RoundOrder> = {}): RoundOrder => ({
  messageId: `m-${targetSessionId}`,
  targetSessionId,
  step: 0,
  sourceRunId: "run-1",
  status: "started",
  reported: false,
  ...fields,
});
const done = (target: string, fields: Partial<RoundOrder> = {}) =>
  order(target, { status: "completed", reported: true, ...fields });
const request = (
  targetSessionId: string,
  fields: Partial<DispatchRequest> = {},
): DispatchRequest => ({
  targetSessionId,
  sourceRunId: "run-1",
  trigger: "user",
  allowed: members,
  ...fields,
});
const fixed = (...orders: RoundOrder[]): TeamRound => ({ members, steps, orders });
const free = (...orders: RoundOrder[]): TeamRound => ({
  members,
  orders: orders.map(({ step: _, ...rest }) => rest),
});
const later = { sourceRunId: "run-2" };
const wake = { ...later, trigger: "wake" as const };
const broken = { status: "failed", reason: "run_failed" } as const;

/** name, team, request, verdict ("accepted" or the reason), step, opens a round */
const table: [string, TeamRound, DispatchRequest, string, number?, boolean?][] = [
  ["first of a step", fixed(), request("web"), "accepted", 0],
  ["parallel in one step", fixed(order("web")), request("qa"), "accepted", 0],
  ["the same member twice", fixed(order("web")), request("web"), "already_sent", 0],
  ["already reported", fixed(done("web")), request("web"), "already_sent", 0],
  ["a later step early", fixed(order("web")), request("ops"), "not_in_step", 0],
  ["one result is not enough", fixed(done("web"), order("qa")), request("ops"), "not_in_step", 0],
  [
    "completed but not yet received",
    fixed(done("web"), order("qa", { status: "completed" })),
    request("ops"),
    "not_in_step",
    0,
  ],
  ["the next step", fixed(done("web"), done("qa")), request("ops"), "accepted", 1],
  ["the next step on a wake", fixed(done("web"), done("qa")), request("ops", wake), "accepted", 1],
  [
    "all steps done",
    fixed(done("web"), done("qa"), done("ops", { step: 1 })),
    request("web"),
    "steps_finished",
  ],
  [
    "all steps done, on a wake",
    fixed(done("web"), done("qa"), done("ops", { step: 1 })),
    request("web", wake),
    "steps_finished",
  ],
  [
    "all steps done, next input",
    fixed(done("web"), done("qa"), done("ops", { step: 1 })),
    request("web", later),
    "accepted",
    0,
    true,
  ],
  [
    "next input while a member works",
    fixed(done("web"), order("qa")),
    request("web", later),
    "already_sent",
    0,
  ],
  ["outside the team", fixed(), request("x", { allowed: ["x"] }), "outside_team", 0],
  ["not offered", fixed(), request("web", { allowed: ["qa"] }), "not_allowed", 0],
  ["not offered comes first", fixed(order("web", broken)), request("x"), "not_allowed", 0],
  ["failure blocks at once", fixed(order("web", broken)), request("qa"), "round_blocked", 0],
  ["a wake stays blocked", fixed(order("web", broken)), request("qa", wake), "round_blocked", 0],
  [
    "next input leaves a blocked round",
    fixed(order("web", broken), order("qa")),
    request("qa", later),
    "accepted",
    0,
    true,
  ],
  [
    "an undelivered order blocks",
    fixed(order("web", { status: "refused", reason: "member_unavailable" })),
    request("qa"),
    "round_blocked",
    0,
  ],
  [
    "a refusal by the rules does not",
    fixed(order("ops", { status: "refused", reason: "not_in_step" })),
    request("web"),
    "accepted",
    0,
  ],
  [
    "a step peer is missing",
    fixed(),
    request("web", { allowed: ["web"] }),
    "step_member_unavailable",
    0,
  ],
  ["free: any member", free(order("web")), request("ops"), "accepted"],
  ["free: follow-up too early", free(order("web")), request("web"), "awaiting_reply"],
  ["free: follow-up", free(done("web")), request("web"), "accepted"],
  ["free: next input", free(done("web")), request("web", later), "accepted", undefined, true],
  [
    "free: next input while busy",
    free(order("web")),
    request("qa", later),
    "accepted",
    undefined,
    false,
  ],
];

describe("arbitrateDispatch", () => {
  for (const [name, team, asked, verdict, step, opensRound = false] of table)
    test(name, () => {
      expect(arbitrateDispatch(team, asked)).toEqual({
        opensRound,
        ...(step !== undefined && { step }),
        ...(verdict === "accepted"
          ? { status: "accepted" }
          : { status: "refused", reason: verdict }),
      } as never);
    });
});

test("what the model reads about a refusal", () => {
  expect(Object.fromEntries(dispatchRefusals.map((r) => [r, dispatchRefusalText(r, 1)]))).toEqual({
    team_unverified:
      "This Host has no verifiable record of the team. Nothing was sent. Ask the user to start a new group chat.",
    outside_team: "Session is outside the team.",
    not_allowed: "target Session is not in the host-authorized project list",
    not_in_step: "Step 2: send once to each assigned Session and wait for all replies.",
    already_sent: "Step 2: send once to each assigned Session and wait for all replies.",
    awaiting_reply: "Wait for this member's reply before following up.",
    step_member_unavailable:
      "A required workflow Session is unavailable. Do not substitute another Session.",
    round_blocked: "Workflow blocked. Report the failed step to the user.",
    steps_finished: "Workflow finished. Summarize the results without sending again.",
  });
});

test("a deliberate withdrawal reopens just the unstarted assignment", () => {
  const pull = {
    kind: "finished",
    status: "cancelled",
    reason: "withdrawn",
    reported: true,
  } as const;
  expect(advanceWorkOrder({ status: "started" }, pull)).toBeUndefined();
  expect(advanceWorkOrder({ status: "queued" }, pull)?.reason).toBe("withdrawn");
  const team = fixed(
    done("qa"),
    order("web", { status: "cancelled", reason: "withdrawn", reported: true }),
  );
  expect(roundProgress(team)).toMatchObject({
    blocked: false,
    finished: 0,
    unassigned: 1,
    pending: [],
  });
  expect(arbitrateDispatch(team, request("web")).status).toBe("accepted");
  expect(arbitrateDispatch(team, request("ops")).status).toBe("refused");
  expect(roundMemberState(team, "web")).toBe("idle");
});

test("progress counts only completed and received steps, and what is still out", () => {
  expect(roundProgress(fixed(done("web"), order("qa")))).toEqual({
    blocked: false,
    finished: 0,
    total: 2,
    unassigned: 0,
    pending: ["m-qa"],
  });
  expect(roundProgress(fixed(done("web"), done("qa")))).toMatchObject({
    finished: 1,
    unassigned: 1,
    pending: [],
  });
  // A lost worker never answers, so nobody waits for it.
  expect(
    roundProgress(fixed(order("web", { status: "failed", reason: "worker_lost" }))),
  ).toMatchObject({ blocked: true, pending: [] });
});

test("an answer settles a round only when nothing is out and no step is left", () => {
  expect(roundIsSettled(fixed())).toBe(false);
  expect(roundIsSettled(fixed(done("web"), order("qa")))).toBe(false);
  expect(roundIsSettled(fixed(done("web"), done("qa")))).toBe(false);
  expect(roundIsSettled(fixed(done("web"), done("qa"), done("ops", { step: 1 })))).toBe(true);
  expect(roundIsSettled(fixed(order("web", { ...broken, reported: true })))).toBe(true);
  expect(roundIsSettled(free(done("web")))).toBe(true);
  expect(roundIsSettled(free(order("web")))).toBe(false);
});

test("the phase people see follows the same progress", () => {
  const refused = order("ops", { status: "refused", reason: "not_in_step" });
  const phases: [TeamRound, string, boolean?][] = [
    [fixed(), "idle"],
    [fixed(refused), "idle"],
    [fixed(order("web"), refused), "working"],
    [fixed(done("web"), done("qa")), "working"],
    [fixed(done("web"), done("qa"), done("ops", { step: 1 })), "reports_complete"],
    [fixed(done("web"), done("qa"), done("ops", { step: 1 })), "replied", true],
    [free(done("web"), order("qa", { status: "completed" })), "working"],
    [free(done("web")), "reports_complete"],
    [fixed(done("web"), order("qa", broken)), "blocked"],
    [fixed(order("web", { ...broken, reported: true })), "blocked", true],
  ];
  for (const [team, phase, replied = false] of phases)
    expect(roundPhase(team, replied)).toBe(phase);
});

test("a member shows its latest order of the round", () => {
  const state = (...orders: RoundOrder[]) => roundMemberState(free(...orders), "web");
  const undelivered = { status: "refused", reason: "member_unavailable" } as const;
  expect(state(order("qa"))).toBe("idle");
  expect(state(order("web", { status: "refused", reason: "already_sent" }))).toBe("idle");
  expect(state(order("web", { status: "accepted" }))).toBe("queued");
  expect(state(order("web", { status: "queued" }))).toBe("queued");
  expect(state(order("web"))).toBe("running");
  expect(state(order("web", { status: "completed" }))).toBe("finished");
  expect(state(done("web"))).toBe("reported");
  expect(state(done("web"), order("web"))).toBe("running");
  expect(state(order("web", { asking: true }))).toBe("waiting");
  // Only the latest order counts, and one that ended asks nothing.
  expect(state(order("web", { asking: true }), order("web"))).toBe("running");
  expect(state(order("web", { status: "completed", asking: true }))).toBe("finished");
  expect(state(order("web", broken))).toBe("failed");
  expect(state(order("web", undelivered))).toBe("failed");
  expect(state(order("web", { status: "cancelled", reason: "stopped" }))).toBe("cancelled");
});

test("a lead-only step batches only its own successful replies while more are out", () => {
  const reply = (id: string, fields: object = {}) =>
    ({ messageId: `m-${id}`, targetSessionId: id, status: "completed", ...fields }) as never;
  const lead = (...orders: RoundOrder[]) => ({ ...fixed(...orders), leadOnly: true });
  const out = lead(order("web"), order("qa"));
  expect(awaitsMoreReports(lead(order("web")), [reply("web")])).toBe(false);
  expect(awaitsMoreReports(out, [])).toBe(false);
  expect(awaitsMoreReports(out, [reply("web")])).toBe(true);
  expect(awaitsMoreReports(out, [reply("web"), reply("web")])).toBe(true);
  expect(awaitsMoreReports(out, [reply("qa")])).toBe(true);
  // Done, but its own reply is still on the way to the lead.
  const ended = lead(order("web"), order("qa", { status: "completed" }));
  expect(awaitsMoreReports(ended, [reply("web")])).toBe(true);
  for (const other of [
    reply("qa"),
    reply("qa", { status: "failed", reason: "run_failed" }),
    reply("qa", { status: "cancelled", reason: "stopped" }),
    reply("qa", { messageId: "old" }),
    reply("qa", { messageId: "m-web" }),
    reply("ops"),
  ])
    expect(awaitsMoreReports(out, [reply("web"), other])).toBe(false);
  expect(awaitsMoreReports(lead(done("web"), order("qa")), [reply("web")])).toBe(false);
  const lost = order("qa", { status: "failed", reason: "worker_lost" });
  expect(awaitsMoreReports(lead(order("web"), lost), [reply("web")])).toBe(false);
  expect(awaitsMoreReports(fixed(order("web"), order("qa")), [reply("web")])).toBe(false);
  const loose = { ...free(order("web"), order("qa")), leadOnly: true };
  expect(awaitsMoreReports(loose, [reply("web")])).toBe(false);
});

describe("advanceWorkOrder", () => {
  const completed: WorkOrderChange = { kind: "finished", status: "completed" };
  const lost: WorkOrderChange = { kind: "finished", status: "failed", reason: "worker_lost" };
  const status = (from: Parameters<typeof advanceWorkOrder>[0], change: WorkOrderChange) => {
    const next = advanceWorkOrder(from, change);
    return next && [next.status, next.reason, ...next.times];
  };

  test("moves forward, and may skip", () => {
    expect(status({ status: "accepted" }, { kind: "queued" })).toEqual([
      "queued",
      undefined,
      "queuedAt",
    ]);
    expect(status({ status: "accepted" }, completed)).toEqual([
      "completed",
      undefined,
      "finishedAt",
    ]);
    expect(
      status({ status: "accepted" }, { kind: "refused", reason: "admission_refused" }),
    ).toEqual(["refused", "admission_refused", "finishedAt"]);
  });

  test("a late event never moves the status back", () => {
    expect(status({ status: "started" }, { kind: "queued" })).toEqual([
      "started",
      undefined,
      "queuedAt",
    ]);
    expect(status({ status: "completed" }, { kind: "started" })).toEqual([
      "completed",
      undefined,
      "startedAt",
    ]);
    expect(
      status({ status: "queued" }, { kind: "refused", reason: "member_unavailable" }),
    ).toBeUndefined();
  });

  test("a final status stays, except that a real result corrects a presumed loss", () => {
    expect(status({ status: "completed" }, lost)).toBeUndefined();
    expect(status({ status: "cancelled", reason: "stopped" }, completed)).toBeUndefined();
    const gone = { status: "failed", reason: "worker_lost" } as const;
    expect(status(gone, completed)).toEqual(["completed", undefined, "finishedAt"]);
    expect(status(gone, lost)).toBeUndefined();
    expect(status({ status: "refused", reason: "not_allowed" }, completed)).toBeUndefined();
  });

  test("a question opens only on a started order and never outlives it", () => {
    const from = (value: (typeof workOrderStatuses)[number], change: WorkOrderChange) =>
      advanceWorkOrder({ status: value }, change);
    const asked: WorkOrderChange = { kind: "asked" };
    expect(from("started", asked)).toEqual({ status: "started", times: [], asking: true });
    for (const other of workOrderStatuses)
      if (other !== "started") expect(from(other, asked)).toBeUndefined();
    expect(from("started", { kind: "answered" })).toEqual({
      status: "started",
      times: [],
      asking: false,
    });
    for (const end of [completed, lost, { ...lost, status: "cancelled", reason: "stopped" }])
      expect(from("started", end as WorkOrderChange)).toMatchObject({ asking: false });
    // A late earlier event says nothing about the question.
    expect(from("started", { kind: "queued" })).not.toHaveProperty("asking");
  });
});
