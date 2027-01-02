/**
 * Work orders: one durable record per dispatch, decided and stored by the Host.
 *
 * Everything here is pure. The Host calls these functions inside its own
 * transaction, and tests call them over plain arrays. No clock, no storage and
 * no text from a model or a Session decides anything.
 */
import { z } from "zod";
import { sessionIdSchema } from "./session-id-schema.js";

export const workOrderStatuses = [
  "accepted",
  "queued",
  "started",
  "completed",
  "failed",
  "cancelled",
  "refused",
] as const;
export type WorkOrderStatus = (typeof workOrderStatuses)[number];

/** Who dispatched. Each one moves only its own orders; only a team's are arbitrated. */
export type WorkOrderIssuer = "team_lead" | "mimi";

/** Decided before anything is sent. The round goes on. */
export const dispatchRefusals = [
  "team_unverified",
  "outside_team",
  "not_allowed",
  "not_in_step",
  "already_sent",
  "awaiting_reply",
  "step_member_unavailable",
  "round_blocked",
  "steps_finished",
] as const;
export type DispatchRefusal = (typeof dispatchRefusals)[number];
/** An accepted order that provably never reached its member. The round is blocked. */
export const undeliveredReasons = ["member_unavailable", "admission_refused"] as const;
export const failureReasons = ["start_failed", "run_failed", "no_reply", "worker_lost"] as const;
export const cancelReasons = ["stopped", "source_cancelled", "withdrawn"] as const;
export type WorkOrderReason =
  | DispatchRefusal
  | (typeof undeliveredReasons)[number]
  | (typeof failureReasons)[number]
  | (typeof cancelReasons)[number];
export const workOrderReasons = [
  ...dispatchRefusals,
  ...undeliveredReasons,
  ...failureReasons,
  ...cancelReasons,
] as const;

/** One order of the round that is being judged. */
export interface RoundOrder {
  messageId: string;
  targetSessionId: string;
  /** Counted from 0. Absent in a team without fixed steps. */
  step?: number;
  sourceRunId?: string;
  status: WorkOrderStatus;
  reason?: WorkOrderReason;
  /** The lead has this order's result. */
  reported: boolean;
  /** The member waits for the lead's answer to a question about this order. */
  asking?: boolean;
}

export interface TeamRound {
  members: readonly string[];
  steps?: readonly (readonly string[])[];
  /** Members answer only to the lead, which reads one step's replies together. */
  leadOnly?: boolean;
  /** Orders of the current round only. */
  orders: readonly RoundOrder[];
}

export interface RoundProgress {
  blocked: boolean;
  /** Steps whose every member reported a completed run. 0 without fixed steps. */
  finished: number;
  /** 0 without fixed steps. */
  total: number;
  /** Members of the current step without an order. */
  unassigned: number;
  /** Released orders whose result the lead does not have yet. */
  pending: string[];
}

const includes = (values: readonly string[], value: string | undefined) =>
  value !== undefined && values.includes(value);

export const isOpenWorkOrder = (status: WorkOrderStatus) =>
  status === "accepted" || status === "queued" || status === "started";

/** Refused by the arbitration itself, so it never counted as an assignment. */
const neverReleased = ({ status, reason }: RoundOrder) =>
  (status === "refused" && !includes(undeliveredReasons, reason)) ||
  (status === "cancelled" && reason === "withdrawn");

/** A lost worker, or an undelivered order, has no result that could still arrive. */
const withoutReport = ({ status, reason }: RoundOrder) =>
  status === "refused" ||
  reason === "worker_lost" ||
  reason === "start_failed" ||
  reason === "source_cancelled";

const pendingReport = (order: RoundOrder) =>
  isOpenWorkOrder(order.status) || (!order.reported && !withoutReport(order));

export function roundProgress({ steps, orders }: TeamRound): RoundProgress {
  const released = orders.filter((order) => !neverReleased(order));
  const blocked = released.some(({ status }) =>
    ["failed", "cancelled", "refused"].includes(status),
  );
  const pending = released.filter(pendingReport).map(({ messageId }) => messageId);
  if (!steps) return { blocked, finished: 0, total: 0, unassigned: 0, pending };
  const done = (members: readonly string[], step: number) =>
    members.every((member) =>
      released.some(
        (order) =>
          order.step === step &&
          order.targetSessionId === member &&
          order.status === "completed" &&
          order.reported,
      ),
    );
  let finished = 0;
  while (finished < steps.length && done(steps[finished]!, finished)) finished++;
  const unassigned = (steps[finished] ?? []).filter(
    (member) =>
      !released.some((order) => order.step === finished && order.targetSessionId === member),
  ).length;
  return { blocked, finished, total: steps.length, unassigned, pending };
}

/**
 * Whether the lead need not wake yet: every member of a lead-only step has its
 * order, all of `received` is good news about them, and more is still out.
 * `team` is the round before `received`. Anything else wakes the lead at once.
 */
export function awaitsMoreReports(team: TeamRound, received: readonly WorkOrderReport[]): boolean {
  const { blocked, unassigned, pending } = roundProgress(team);
  if (!team.leadOnly || !team.steps || blocked || unassigned || !received.length) return false;
  const expected = received.every(
    ({ messageId, targetSessionId, status }) =>
      status === "completed" &&
      pending.includes(messageId) &&
      team.orders.some(
        (order) => order.messageId === messageId && order.targetSessionId === targetSessionId,
      ),
  );
  return expected && new Set(received.map(({ messageId }) => messageId)).size < pending.length;
}

export interface DispatchRequest {
  targetSessionId: string;
  sourceRunId: string;
  /** Only an input of a person can open a round. An automatic wake never does. */
  trigger: "user" | "wake";
  /** Members this turn may address. */
  allowed: readonly string[];
}

export type DispatchRuling = {
  /** Start the next round before storing this order. */
  opensRound: boolean;
  /** The step this order belongs to, or was judged against. */
  step?: number;
} & ({ status: "accepted" } | { status: "refused"; reason: DispatchRefusal });

/** The next round starts with the first dispatch of a new input, once the last one is over. */
function opensRound(team: TeamRound, request: DispatchRequest): boolean {
  if (request.trigger !== "user" || !team.orders.length) return false;
  if (team.orders.some(({ sourceRunId }) => sourceRunId === request.sourceRunId)) return false;
  const { blocked, finished, total, pending } = roundProgress(team);
  return blocked || (total ? finished === total : !pending.length);
}

/** Decide one dispatch. The same team and request always get the same answer. */
export function arbitrateDispatch(current: TeamRound, request: DispatchRequest): DispatchRuling {
  const opens = opensRound(current, request);
  const team = opens ? { ...current, orders: [] } : current;
  const { members, steps, orders } = team;
  const { targetSessionId: target, allowed } = request;
  const progress = roundProgress(team);
  const group = steps?.[progress.finished];
  const base = { opensRound: opens, ...(group && { step: progress.finished }) };
  const refuse = (reason: DispatchRefusal): DispatchRuling => ({
    ...base,
    status: "refused",
    reason,
  });
  if (!allowed.includes(target)) return refuse("not_allowed");
  if (progress.blocked) return refuse("round_blocked");
  if (!members.includes(target)) return refuse("outside_team");
  if (steps && !group) return refuse("steps_finished");
  const mine = orders.filter((order) => order.targetSessionId === target && !neverReleased(order));
  if (group && !group.includes(target)) return refuse("not_in_step");
  if (group && mine.some(({ step }) => step === progress.finished)) return refuse("already_sent");
  if (mine.some(pendingReport)) return refuse("awaiting_reply");
  if (group?.some((member) => !allowed.includes(member))) return refuse("step_member_unavailable");
  return { ...base, status: "accepted" };
}

/** What the lead's model is told. A client shows the reason, and never reads this text. */
export function dispatchRefusalText(reason: DispatchRefusal, step = 0): string {
  switch (reason) {
    case "team_unverified":
      return "This Host has no verifiable record of the team. Nothing was sent. Ask the user to start a new group chat.";
    case "outside_team":
      return "Session is outside the team.";
    case "not_allowed":
      return "target Session is not in the host-authorized project list";
    case "not_in_step":
    case "already_sent":
      return `Step ${step + 1}: send once to each assigned Session and wait for all replies.`;
    case "awaiting_reply":
      return "Wait for this member's reply before following up.";
    case "step_member_unavailable":
      return "A required workflow Session is unavailable. Do not substitute another Session.";
    case "round_blocked":
      return "Workflow blocked. Report the failed step to the user.";
    case "steps_finished":
      return "Workflow finished. Summarize the results without sending again.";
  }
}

export type WorkOrderChange =
  | { kind: "queued" }
  | { kind: "started"; targetRunId?: string }
  /** The member asked its lead and waits. At most one question is open per order. */
  | { kind: "asked" }
  /** That question is over: a reply, a timeout, or nobody is left to answer. */
  | { kind: "answered" }
  | { kind: "refused"; reason: (typeof undeliveredReasons)[number] }
  | ({ kind: "finished"; reported?: boolean } & WorkOrderOutcome);
export type WorkOrderOutcome =
  | { status: "completed" }
  | { status: "failed"; reason: (typeof failureReasons)[number] }
  | { status: "cancelled"; reason: (typeof cancelReasons)[number] };

export type WorkOrderStep = {
  status: WorkOrderStatus;
  reason?: WorkOrderReason;
  /** Which missing times this change may fill in. Stored times never move. */
  times: readonly ("queuedAt" | "startedAt" | "finishedAt" | "reportedAt")[];
  /** Whether the member waits for its lead from here on. Absent: as before. */
  asking?: boolean;
};

/**
 * Forward only. A late earlier event keeps the status and only fills in its
 * own time. A final status stays, except that a worker's loss is a guess which
 * the real result of the same order corrects.
 */
export function advanceWorkOrder(
  current: { status: WorkOrderStatus; reason?: WorkOrderReason },
  change: WorkOrderChange,
): WorkOrderStep | undefined {
  const { status, reason } = current;
  const keep = { status, ...(reason && { reason }) };
  if (status === "refused") return;
  switch (change.kind) {
    case "queued":
      return status === "accepted"
        ? { status: "queued", times: ["queuedAt"] }
        : { ...keep, times: ["queuedAt"] };
    case "started":
      return status === "accepted" || status === "queued"
        ? { status: "started", times: ["startedAt"] }
        : { ...keep, times: ["startedAt"] };
    case "asked":
    case "answered":
      return status === "started"
        ? { ...keep, times: [], asking: change.kind === "asked" }
        : undefined;
    case "refused":
      return status === "accepted"
        ? { status: "refused", reason: change.reason, times: ["finishedAt"] }
        : undefined;
    case "finished": {
      const times = change.reported
        ? (["finishedAt", "reportedAt"] as const)
        : (["finishedAt"] as const);
      if (change.status === "cancelled" && change.reason === "withdrawn" && status !== "queued")
        return;
      const lost = change.status === "failed" && change.reason === "worker_lost";
      if (isOpenWorkOrder(status) || (reason === "worker_lost" && !lost))
        return {
          status: change.status,
          ...(change.status !== "completed" && { reason: change.reason }),
          times,
          asking: false,
        };
      return change.reported ? { ...keep, times: ["reportedAt"] } : undefined;
    }
  }
}

/** The lead gave its answer: nothing is out, and no later step is waiting. */
export function roundIsSettled(team: TeamRound): boolean {
  const { blocked, finished, total, pending } = roundProgress(team);
  return (
    !pending.length &&
    team.orders.some((order) => !neverReleased(order)) &&
    !team.orders.some(({ reason, reported }) => reason === "worker_lost" && !reported) &&
    (blocked || finished === total)
  );
}

export const teamPhases = ["idle", "working", "reports_complete", "replied", "blocked"] as const;
export type TeamPhase = (typeof teamPhases)[number];

/** Where the round stands, for people to see. `replied`: the lead answered after its reports. */
export function roundPhase(team: TeamRound, replied: boolean): TeamPhase {
  if (roundProgress(team).blocked) return "blocked";
  if (team.orders.every(neverReleased)) return "idle";
  if (replied) return "replied";
  return roundIsSettled(team) ? "reports_complete" : "working";
}

export const teamMemberStates = [
  "idle",
  "queued",
  "running",
  "waiting",
  "finished",
  "reported",
  "failed",
  "cancelled",
] as const;
export type TeamMemberState = (typeof teamMemberStates)[number];

/** A member's latest order in the round. `waiting`: for the lead's answer.
 * `finished`: done, but the lead does not have it yet. */
export function roundMemberState(team: TeamRound, member: string): TeamMemberState {
  const order = team.orders
    .filter((one) => one.targetSessionId === member && !neverReleased(one))
    .at(-1);
  if (!order) return "idle";
  switch (order.status) {
    case "accepted":
    case "queued":
      return "queued";
    case "started":
      return order.asking ? "waiting" : "running";
    case "completed":
      return order.reported ? "reported" : "finished";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "refused":
      return "failed";
  }
}

// ─── What a worker and its Host say to each other ────────────────────────────

/** Names this worker process to its Host, which refuses an older one. */
export const WORKER_EPOCH_ENV = "CODE_SHELL_WORKER_EPOCH";
export const WORK_ORDER_ACTION = "session.workOrder";
/** Private stdio notification. The Host consumes it; no client ever sees it. */
export const WORK_ORDER_NOTIFICATION = "host/workOrder";

const id = z.string().min(1).max(256);
const sessionId = sessionIdSchema();
const outcome = [
  z.strictObject({ status: z.literal("completed") }),
  z.strictObject({ status: z.literal("failed"), reason: z.enum(failureReasons) }),
  z.strictObject({ status: z.literal("cancelled"), reason: z.enum(cancelReasons) }),
] as const;
const report = { messageId: id, targetSessionId: sessionId };

/** A result the lead has received, by the identity of its own envelope. */
export const workOrderReport = z.discriminatedUnion("status", [
  outcome[0].extend(report),
  outcome[1].extend(report),
  outcome[2].extend(report),
]);
export type WorkOrderReport = z.infer<typeof workOrderReport>;
export const workOrderReports = z.array(workOrderReport).max(512);

const recipients = z.array(sessionId).max(100);

/** `session.workOrder`: the source Session is the one that asks. */
export const workOrderRequest = z.strictObject({
  epoch: z.string().min(1).max(1024),
  messageId: id,
  toolCallId: id.optional(),
  sourceRunId: id,
  targetSessionId: sessionId,
  trigger: z.enum(["user", "wake"]),
  allowed: recipients,
  /** The profile the lead's plan seats at the target, for a member the Host may not have yet. */
  invitedProfile: z.string().min(1).max(128).optional(),
  received: workOrderReports,
});
export type WorkOrderRequest = z.infer<typeof workOrderRequest>;

const progress = z.strictObject({
  blocked: z.boolean(),
  finished: z.number().int().min(0),
  total: z.number().int().min(0),
  unassigned: z.number().int().min(0),
  pending: z.array(id),
});
const ruled = {
  /** Orders the answers of parallel calls. */
  version: z.number().int().min(0),
  step: z.number().int().min(0).optional(),
  progress: progress.optional(),
};
export const workOrderDecision = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("accepted"), ...ruled }),
  z.strictObject({ status: z.literal("refused"), reason: z.enum(dispatchRefusals), ...ruled }),
]);
export type WorkOrderDecision = z.infer<typeof workOrderDecision>;

const order = {
  messageId: id,
  sourceSessionId: sessionId,
  targetSessionId: sessionId,
  sourceRunId: id,
  toolCallId: id.optional(),
};
/** `host/workOrder`: private to the Host, like the proof of a new member. */
export const workOrderEvent = z.union([
  z.strictObject({ kind: z.literal("queued"), ...order }),
  z.strictObject({ kind: z.literal("started"), targetRunId: id.optional(), ...order }),
  // Never what was asked or answered: that stays between the two Sessions.
  z.strictObject({ kind: z.literal("asked"), ...order }),
  z.strictObject({ kind: z.literal("answered"), ...order }),
  z.strictObject({ kind: z.literal("refused"), reason: z.enum(undeliveredReasons), ...order }),
  z.discriminatedUnion("status", [
    outcome[0].extend({ kind: z.literal("finished"), reported: z.boolean().optional(), ...order }),
    outcome[1].extend({ kind: z.literal("finished"), reported: z.boolean().optional(), ...order }),
    outcome[2].extend({ kind: z.literal("finished"), reported: z.boolean().optional(), ...order }),
  ]),
  z.strictObject({
    kind: z.literal("reported"),
    sourceSessionId: sessionId,
    reports: workOrderReports,
  }),
  z.strictObject({ kind: z.literal("replied"), sourceSessionId: sessionId }),
  // A later input of a person can narrow whom an automatic turn may address.
  z.strictObject({ kind: z.literal("scope"), sourceSessionId: sessionId, allowed: recipients }),
]);
export type WorkOrderEvent = z.infer<typeof workOrderEvent>;

/** What `session.backgroundRun` adds for a lead whose current round got a result. */
export const teamWake = z.strictObject({
  progress,
  /** More replies of this step are still out. Keep these for the next one. */
  wait: z.literal(true).optional(),
  targets: z
    .array(
      z.strictObject({
        sessionId,
        title: z.string().min(1).max(512),
        workspaceRoot: z.string().min(1),
        workspaceProfile: z.string().min(1).max(256),
      }),
    )
    .max(7),
});
export type TeamWake = z.infer<typeof teamWake>;

/** How a worker reaches the record. Without it a team cannot dispatch. */
export interface WorkOrderPort {
  /** Rejects when the Host gave no usable answer. Nothing may be sent then. */
  decide(
    sourceSessionId: string,
    request: Omit<WorkOrderRequest, "epoch">,
  ): Promise<WorkOrderDecision>;
  notify(event: WorkOrderEvent): void;
}
