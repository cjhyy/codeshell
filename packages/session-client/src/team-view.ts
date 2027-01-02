import {
  dispatchRefusals,
  type SessionItem,
  type SessionItemOf,
  type TeamRunView,
  type WorkOrderReason,
  type WorkOrderStatus,
} from "@cjhyy/code-shell-core/session-v2";
import type { KnownTeamRun } from "./team-run.js";

/**
 * What every client shows about a team. The Host's record decides it. Items of
 * the transcript only say where a card stands and what the lead and its members
 * wrote, and no text of theirs is read for a state.
 */
export type TeamOrder = TeamRunView["orders"][number];
export type TeamActor = { profileName: string; label: string; sessionId?: string };
export type TeamScope = {
  leadSessionId: string;
  /** The first match names a member. One without an entry goes by its profile. */
  roster: readonly TeamActor[];
  run: KnownTeamRun;
};

/** `awaitingLead`: still working, and waits for the lead's answer to a question.
 * `finished`: the member is done and the lead does not have its report yet. */
export type DispatchStatus =
  | "sending"
  | "sent"
  | "queued"
  | "running"
  | "awaitingLead"
  | "finished"
  | "responded"
  | "failed"
  | "cancelled"
  | "denied";
export type ReportStatus = "reply" | "failed" | "cancelled";

const statuses: Record<WorkOrderStatus, DispatchStatus> = {
  accepted: "sent",
  queued: "queued",
  started: "running",
  completed: "finished",
  failed: "failed",
  cancelled: "cancelled",
  refused: "denied",
};
export const dispatchStatus = ({ status, askedAt, reportedAt }: TeamOrder): DispatchStatus => {
  if (status === "completed" && reportedAt !== undefined) return "responded";
  return status === "started" && askedAt !== undefined ? "awaitingLead" : statuses[status];
};

/** One sentence each. A client has the words. */
export type TeamDetail =
  | "recordDetail"
  | "deniedDetail"
  | "orderDetail"
  | "pendingDetail"
  | "memberDetail"
  | "closedDetail"
  | "unreachableDetail"
  | "startDetail"
  | "runDetail"
  | "noReplyDetail"
  | "lostDetail"
  | "stoppedDetail"
  | "withdrawnDetail"
  | "sourceDetail";
/** Complete by type: a new reason does not compile until it has a sentence. */
export const teamReasonDetail: Record<WorkOrderReason, TeamDetail> = {
  team_unverified: "recordDetail",
  outside_team: "deniedDetail",
  not_allowed: "deniedDetail",
  not_in_step: "orderDetail",
  already_sent: "orderDetail",
  awaiting_reply: "pendingDetail",
  step_member_unavailable: "memberDetail",
  round_blocked: "closedDetail",
  steps_finished: "closedDetail",
  member_unavailable: "unreachableDetail",
  admission_refused: "unreachableDetail",
  start_failed: "startDetail",
  run_failed: "runDetail",
  no_reply: "noReplyDetail",
  worker_lost: "lostDetail",
  stopped: "stoppedDetail",
  withdrawn: "withdrawnDetail",
  source_cancelled: "sourceDetail",
};

export type TeamDispatch = {
  kind: "dispatch";
  sender: TeamActor;
  /** Absent when the lead named a Session outside its team. */
  target?: TeamActor;
  /** Absent without an order: the card then only shows what was written. */
  status?: DispatchStatus | "leadAnswer" | "taskEdit" | "taskAppend";
  detail?: TeamDetail;
  messageId?: string;
  body: string;
  handoff?: string;
  item: SessionItemOf<"toolCall">;
  /** The tool result as it is, where no report of its own will say more. */
  outcome?: "result" | "error";
  /** Its report is on this page too. */
  paired?: true;
};
export type TeamReport = {
  kind: "report";
  sender: TeamActor;
  status: ReportStatus | "memberQuestion" | "progressNote";
  messageId: string;
  body: string;
  item: SessionItemOf<"subAgent">;
  /** Its dispatch is on this page too. */
  paired?: true;
};
export type TeamEntry = TeamDispatch | TeamReport;
export type TeamEntries = ReadonlyMap<SessionItem, TeamEntry>;

/** What the lead's model wrote into its dispatch, from the arguments of the call. */
function dispatchArguments(item: SessionItem) {
  if (item.type !== "toolCall" || item.parentItemId || item.source.channel !== "native") return;
  if (item.withheld || !item.args || !("value" in item.args)) return;
  const { value } = item.args;
  const name = item.toolName === "CallTool" ? value.name : item.toolName;
  if (name !== "SendMessageToSession" && name !== "TeamControl") return;
  const args = item.toolName === "CallTool" ? value.args : value;
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const {
    message,
    handoff,
    target_session_id: target,
    action,
    request_id,
    message_id,
  } = args as Record<string, unknown>;
  if (typeof message !== "string") return;
  if (name === "TeamControl" && action !== "invite") {
    if (item.isError || item.error || item.status !== "completed") return;
    const status =
      action === "reply"
        ? ("leadAnswer" as const)
        : action === "edit"
          ? ("taskEdit" as const)
          : action === "append"
            ? ("taskAppend" as const)
            : undefined;
    const id = action === "reply" ? noteOrder(request_id)?.[2] : message_id;
    if (status && typeof id === "string") return { message, status, id };
    return;
  }
  return { message, handoff, target };
}

// A note's worker-issued correlation id points at the original work order.
// Its text and the model's tool arguments cannot settle or create an order.
function noteOrder(id: unknown) {
  return typeof id === "string"
    ? /^team-(ask|report)-[a-f0-9-]{36}\.(session-message-[\w-]+)$/.exec(id)
    : undefined;
}

const place = (turnId?: string, itemId?: string) => JSON.stringify([turnId, itemId]);

/**
 * The cards among these items of the lead's Session. An order names its
 * dispatch by turn and tool call, and its report by the message. A team
 * without a verifiable record has no cards, so its items stay ordinary ones.
 */
export function teamEntries(
  items: readonly SessionItem[],
  { leadSessionId, roster, run }: TeamScope,
): TeamEntries {
  const entries = new Map<SessionItem, TeamEntry>();
  if (run === null) return entries;
  const calls = new Map<string, TeamOrder>();
  const messages = new Map<string, TeamOrder>();
  for (const order of run?.orders ?? []) {
    messages.set(order.messageId, order);
    if (order.turnId && order.toolCallId) calls.set(place(order.turnId, order.toolCallId), order);
  }
  const named = (profileName: string): TeamActor =>
    roster.find((actor) => actor.profileName === profileName) ?? {
      profileName,
      label: profileName,
    };
  const sender = roster.find((actor) => actor.sessionId === leadSessionId);
  const sent = new Map<string, TeamDispatch>();
  const reports = new Map<string, TeamReport[]>();
  for (const item of items) {
    if (item.type === "subAgent") {
      if (
        item.parentItemId ||
        !item.background ||
        item.source.channel !== "native" ||
        !item.agentId
      )
        continue;
      const note = noteOrder(item.agentId);
      const order = messages.get(note?.[2] ?? item.agentId);
      if (!order?.member || item.status === "inProgress") continue;
      const entry: TeamReport = {
        kind: "report",
        sender: named(order.member),
        status: note
          ? note[1] === "ask"
            ? "memberQuestion"
            : "progressNote"
          : reportStatus(order, item),
        messageId: item.agentId,
        body: (item.error ?? item.result)?.text ?? "",
        item,
      };
      entries.set(item, entry);
      if (!note) reports.set(order.messageId, [...(reports.get(order.messageId) ?? []), entry]);
      continue;
    }
    const args = sender && dispatchArguments(item);
    if (!args || item.type !== "toolCall") continue;
    if (args.status) {
      const member = messages.get(args.id)?.member;
      if (member)
        entries.set(item, {
          kind: "dispatch",
          sender,
          target: named(member),
          status: args.status,
          body: args.message,
          item,
        });
      continue;
    }
    const order = calls.get(place(item.turnId, item.itemId));
    const handoff = typeof args.handoff === "string" ? args.handoff.trim() : "";
    const target = order
      ? order.member && named(order.member)
      : roster.find((actor) => actor.sessionId === args.target && actor !== sender);
    const failed = item.status === "failed" || item.isError || !!item.error;
    const status = order
      ? dispatchStatus(order)
      : item.status === "inProgress"
        ? "sending"
        : undefined;
    const entry: TeamDispatch = {
      kind: "dispatch",
      sender,
      body: args.message,
      item,
      ...(target && { target }),
      ...(status && { status }),
      ...(handoff && { handoff }),
      ...(order && { messageId: order.messageId }),
      ...(order?.reason && { detail: teamReasonDetail[order.reason] }),
      // Settled inside the call, or refused before the Host had an order.
      ...((order ? order.reportedAt !== undefined : run && failed) && {
        outcome: item.error ? ("error" as const) : ("result" as const),
      }),
    };
    entries.set(item, entry);
    if (order) sent.set(order.messageId, entry);
  }
  for (const [messageId, rows] of reports) {
    const dispatch = sent.get(messageId);
    if (!dispatch) continue;
    // The report says it better.
    delete dispatch.outcome;
    delete dispatch.detail;
    // A jump needs exactly one destination.
    if (rows.length === 1) dispatch.paired = rows[0]!.paired = true;
  }
  return entries;
}

/** The order decides. Until the update that settles it arrives, the item's own state does. */
function reportStatus(order: TeamOrder, item: SessionItemOf<"subAgent">): ReportStatus {
  if (order.status === "completed") return "reply";
  if (order.status === "failed" || order.status === "cancelled") return order.status;
  if (item.cancelled) return "cancelled";
  return item.status === "completed" && !item.error ? "reply" : "failed";
}

export type TeamProgress = {
  phase: TeamRunView["phase"];
  /** Finished steps, as the Host counts them. */
  steps?: TeamRunView["steps"];
  /** `total` covers the whole plan, and not only what was sent so far. */
  planned: boolean;
  /** Sent in this round, newest first. Refused attempts are none of them. */
  orders: TeamOrder[];
  total: number;
  reports: number;
  queued: number;
  running: number;
  failed: number;
  cancelled: number;
};

const refusals: readonly string[] = dispatchRefusals;

/**
 * Where the current round stands. It comes from the record alone, so it does
 * not depend on how much history is loaded. Undefined before anything was sent.
 * `plan` is the members of each step.
 */
export function teamProgress(
  run: KnownTeamRun,
  plan?: readonly (readonly string[])[],
): TeamProgress | undefined {
  if (!run || run.phase === "idle") return;
  const { phase, steps, round } = run;
  const orders = run.orders.filter(
    (order) =>
      order.round === round &&
      order.reason !== "withdrawn" &&
      !(order.status === "refused" && order.reason && refusals.includes(order.reason)),
  );
  const count = (...states: DispatchStatus[]) =>
    orders.filter((order) => states.includes(dispatchStatus(order))).length;
  const planned = !!steps && plan?.length === steps.total;
  const size = (rows: readonly (readonly string[])[]) =>
    rows.reduce((sum, members) => sum + members.length, 0);
  // A finished step is complete even where this reader may not see a member of it.
  const reports = planned
    ? size(plan!.slice(0, steps!.finished)) +
      orders.filter(
        (order) => (order.step ?? 0) >= steps!.finished && dispatchStatus(order) === "responded",
      ).length
    : count("responded");
  return {
    phase,
    ...(steps && { steps }),
    planned,
    orders,
    total: planned ? size(plan!) : orders.length,
    reports,
    queued: count("sent", "queued"),
    running: count("running", "awaitingLead"),
    failed: count("failed", "denied"),
    cancelled: count("cancelled"),
  };
}

/** A member's part in the current round. With `step`, its part in that step of the plan. */
export function memberDelivery(
  { orders, steps, planned, phase }: TeamProgress,
  profileName: string,
  step?: number,
): DispatchStatus | "notSent" | "notStarted" | undefined {
  if (step !== undefined && !planned) return;
  const order = orders.find(
    (one) => one.member === profileName && (step === undefined || one.step === step),
  );
  if (order) return dispatchStatus(order);
  if (step === undefined) return;
  if (step < steps!.finished) return "responded";
  return phase === "blocked" ? "notStarted" : "notSent";
}
