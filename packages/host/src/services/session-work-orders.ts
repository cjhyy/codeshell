import { randomUUID } from "node:crypto";
import {
  currentProcessMark,
  parseProcessMark,
  processMarkStatus,
} from "@cjhyy/code-shell-core/internal";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  advanceWorkOrder,
  arbitrateDispatch,
  awaitsMoreReports,
  dispatchRefusals,
  roundIsSettled,
  roundProgress,
  validSessionMessagePlan,
  workOrderEvent,
  workOrderRequest,
  workOrderReports,
  type DispatchRuling,
  type TeamWake,
  type WorkOrderChange,
  type WorkOrderDecision,
  type WorkOrderEvent,
  type WorkOrderIssuer,
  type WorkOrderReport,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionState } from "@cjhyy/code-shell-core";
import { botProfileExists } from "./session-bots.js";
import type { DirectoryChanged, SessionDirectoryQuery } from "./session-directory-query.js";
import {
  current,
  readTeam,
  roundOrder,
  SELECT_ORDERS,
  step,
  type OrderRow,
  type Team,
  type TeamRow,
} from "./team-run-read.js";

const ISSUER: WorkOrderIssuer = "team_lead";
const OPEN = "status IN ('accepted','queued','started')";

/** Names one worker of this Host process, so that a later Host can tell it is gone. */
export function newWorkerEpoch(generation: number | string): string {
  return JSON.stringify({ ...currentProcessMark(), id: randomUUID(), generation });
}

/** Only a Host that is provably gone. One that may still run keeps its orders. */
function hostIsGone(epoch: string | null): boolean {
  try {
    const mark = parseProcessMark(JSON.parse(epoch ?? ""));
    return !!mark && processMarkStatus(mark) === "dead";
  } catch {
    return false;
  }
}

/**
 * Beside `registerBotPeers`, in the transaction of the lead's first
 * registration. Never rebuilt from its files later: they cannot prove what the
 * team already did. A copy of a lead keeps the original's team id and gets none.
 */
export function registerTeamRun(
  db: StorageDatabase,
  lead: { sessionId: string; incarnation: string; projectId: string },
  state: SessionState,
  now: number,
) {
  const plan = state.sessionMessagePlan;
  if (
    state.ephemeral ||
    !plan?.group ||
    !plan.teamId ||
    !validSessionMessagePlan(plan, lead.sessionId) ||
    db.get("SELECT 1 FROM team_runs WHERE teamId=?", [plan.teamId])
  )
    return;
  db.run("INSERT INTO team_runs VALUES (?,?,?,?,?,1,NULL,NULL,1,?)", [
    plan.teamId,
    lead.sessionId,
    lead.incarnation,
    lead.projectId,
    JSON.stringify(plan.group),
    now,
  ]);
  for (const [position, { profileName }] of plan.group.roster.entries())
    db.run("INSERT INTO team_run_members VALUES (?,?,?,?)", [
      plan.teamId,
      position,
      position ? plan.members[position - 1]! : lead.sessionId,
      profileName,
    ]);
}

/** Inside the caller's purge. A deleted member leaves the team's own record alone. */
export function purgeWorkOrders(db: StorageDatabase, sessionId: string) {
  const teams = "(SELECT teamId FROM team_runs WHERE sessionId=?)";
  db.run(`DELETE FROM work_orders WHERE teamId IN ${teams}`, [sessionId]);
  db.run(`DELETE FROM team_run_members WHERE teamId IN ${teams}`, [sessionId]);
  db.run("DELETE FROM team_runs WHERE sessionId=?", [sessionId]);
  db.run(
    "DELETE FROM work_orders WHERE teamId IS NULL AND (sourceSessionId=? OR targetSessionId=?)",
    [sessionId, sessionId],
  );
  db.run(
    "DELETE FROM work_order_questions WHERE messageId NOT IN (SELECT messageId FROM work_orders)",
  );
}

/** One storage transaction each. `unregistered` is worth a short wait: the
 * lead's own registration may still be on its way from the same worker. */
export type WorkOrderCommand =
  | { kind: "decide"; sourceSessionId: string; request: unknown }
  | { kind: "observe"; epoch: string; event: unknown }
  | { kind: "wake"; sessionId: string; received: unknown }
  | { kind: "workerExited"; epoch: string };
export type WorkOrderAnswer = WorkOrderDecision | TeamWake | "unregistered" | undefined;

export type WorkOrderApplied = { answer: WorkOrderAnswer; changed: DirectoryChanged[] };

type Direct = { issuer: Exclude<WorkOrderIssuer, "team_lead">; messageId: string };
/** Orders outside any team: recorded and reserved, never arbitrated. */
export type DirectOrderCommand =
  /** Before the delivery. Empty answer: the id belongs to another dispatch, so send nothing. */
  | ({ kind: "open"; sourceSessionId: string; targetSessionId: string } & Direct)
  | ({ kind: "advance"; targetSessionId: string; change: WorkOrderChange } & Direct)
  | ({ kind: "read" } & Direct)
  | { kind: "target"; issuer: Direct["issuer"]; targetSessionId: string }
  /** What has no final status yet. */
  | { kind: "unfinished"; issuer: Direct["issuer"] };
export type DirectOrder = Pick<
  OrderRow,
  | ("messageId" | "sourceSessionId" | "targetSessionId" | "targetRunId" | "status" | "reason")
  | ("createdAt" | "queuedAt" | "startedAt" | "finishedAt")
>;

/** The Host's record of every dispatch. The only writer of its four tables. */
export class SessionWorkOrders {
  constructor(
    private readonly db: StorageDatabase,
    private readonly now: () => number,
    private readonly deleting: (sessionId: string) => boolean,
    /** The directory is initialized after recovery. Only live orders need peer checks. */
    private readonly directory: () => Pick<SessionDirectoryQuery, "run" | "botGroupInTransaction">,
  ) {}

  /** Leads whose record moved while `apply` ran. */
  private readonly moved = new Map<string, DirectoryChanged>();

  /** `run`, and whose directory rows its subscribers must get again. */
  apply(command: WorkOrderCommand): WorkOrderApplied {
    this.moved.clear();
    const answer = this.run(command);
    return { answer, changed: [...this.moved.values()] };
  }

  run(command: WorkOrderCommand): WorkOrderAnswer {
    switch (command.kind) {
      case "decide":
        return this.decide(command.sourceSessionId, command.request);
      case "observe":
        return this.observe(command.epoch, command.event);
      case "wake":
        return this.wake(command.sessionId, command.received);
      case "workerExited":
        return this.lose((epoch) => epoch === command.epoch);
    }
  }

  /** The orders a command names, as they stand after it. */
  direct(command: DirectOrderCommand): DirectOrder[] {
    return this.db.transaction(() => this.directRows(command).map(directOrder));
  }

  private directRows(command: DirectOrderCommand): OrderRow[] {
    const { issuer } = command;
    const own = (messageId: string) => {
      const row = this.order(messageId);
      return row?.issuer === issuer ? [row] : [];
    };
    switch (command.kind) {
      case "open": {
        const { messageId, sourceSessionId, targetSessionId } = command;
        if (!this.order(messageId))
          this.db.run(
            `INSERT INTO work_orders
             (messageId, issuer, sourceSessionId, targetSessionId, status, createdAt)
             VALUES (?,?,?,?,'accepted',?)`,
            [messageId, issuer, sourceSessionId, targetSessionId, this.now()],
          );
        return own(messageId).filter(
          (row) =>
            row.sourceSessionId === sourceSessionId && row.targetSessionId === targetSessionId,
        );
      }
      case "advance": {
        const { messageId, targetSessionId, change } = command;
        const [row] = own(messageId);
        if (row?.targetSessionId !== targetSessionId) return [];
        this.change(row, change, change.kind === "started" ? change.targetRunId : undefined);
        return own(messageId);
      }
      case "read":
        return own(command.messageId);
      case "target":
        return this.db.all<OrderRow>(
          `${SELECT_ORDERS} WHERE targetSessionId=? AND issuer=? ORDER BY createdAt, rowid`,
          [command.targetSessionId, issuer],
        );
      case "unfinished":
        return this.db.all<OrderRow>(
          `${SELECT_ORDERS} WHERE issuer=? AND ${OPEN} ORDER BY createdAt, rowid`,
          [issuer],
        );
    }
  }

  /** At open, before any worker starts: what an earlier Host left unfinished. */
  recover() {
    this.lose(hostIsGone);
  }

  private lose(gone: (epoch: string | null) => boolean): undefined {
    this.db.transaction(() => {
      const open = this.db.all<OrderRow>(`${SELECT_ORDERS} WHERE issuer='${ISSUER}' AND ${OPEN}`);
      for (const row of open)
        if (gone(row.workerEpoch))
          this.change(row, { kind: "finished", status: "failed", reason: "worker_lost" });
    });
  }

  private decide(
    sourceSessionId: string,
    raw: unknown,
  ): WorkOrderDecision | "unregistered" | undefined {
    const parsed = workOrderRequest.safeParse(raw);
    if (!parsed.success) return;
    const request = parsed.data;
    const { messageId, targetSessionId } = request;
    return this.db.transaction(() => {
      if (this.deleting(sourceSessionId))
        return { status: "refused", reason: "team_unverified", version: 0 };
      const lead = this.db.get<{ incarnation: string }>(
        "SELECT incarnation FROM registered_sessions WHERE sessionId=?",
        [sourceSessionId],
      );
      if (!lead) return "unregistered";
      const row = this.db.get<TeamRow>(
        "SELECT * FROM team_runs WHERE sessionId=? AND incarnation=?",
        [sourceSessionId, lead.incarnation],
      );
      // A team from before this record, or a restored lead. Nothing to attach it to.
      if (!row) return { status: "refused", reason: "team_unverified", version: 0 };

      const known = this.order(messageId);
      if (known) {
        const same =
          known.issuer === ISSUER &&
          known.sourceSessionId === sourceSessionId &&
          known.targetSessionId === targetSessionId &&
          known.sourceRunId === request.sourceRunId &&
          known.toolCallId === (request.toolCallId ?? null);
        if (!same) return;
        // The same question gets the same answer. One that was called off
        // before this Host answered must not be released by a late answer.
        const ruling = originalRuling(known);
        return ruling && this.answer(this.team(row), ruling);
      }

      this.receive(sourceSessionId, request.received);
      let current = this.team(row);
      if (
        request.invitedProfile &&
        request.allowed.includes(targetSessionId) &&
        this.admitInvitation(current, targetSessionId, request.invitedProfile, request.allowed)
      ) {
        const updated = this.teamRow(row.teamId)!;
        current = this.team(updated);
      }
      const prior = allowedMembers(current);
      const allowed =
        request.trigger === "wake" && prior
          ? request.allowed.filter((id) => prior.includes(id))
          : request.allowed;
      const ruling = arbitrateDispatch(
        { ...current, orders: current.orders.map(roundOrder) },
        { ...request, allowed },
      );
      const round = ruling.opensRound ? row.round + 1 : row.round;
      const positions = [...allowed].flatMap((id) => {
        const index = current.members.indexOf(id);
        return index < 0 ? [] : [index + 1];
      });
      const now = this.now();
      this.db.run(
        "INSERT INTO work_orders VALUES (?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,NULL,NULL,?,NULL)",
        [
          messageId,
          ISSUER,
          sourceSessionId,
          request.sourceRunId,
          request.toolCallId ?? null,
          targetSessionId,
          row.teamId,
          round,
          ruling.step ?? null,
          ruling.status,
          ruling.status === "refused" ? ruling.reason : null,
          request.epoch,
          now,
          ruling.status === "refused" ? now : null,
        ],
      );
      this.touch(
        row.teamId,
        "round=?, allowedJson=?, repliedAt=CASE WHEN ? THEN NULL ELSE repliedAt END,",
        [
          round,
          JSON.stringify(positions.sort((a, b) => a - b)),
          ruling.status === "accepted" || ruling.opensRound ? 1 : 0,
        ],
      );
      const { opensRound: _, ...decision } = ruling;
      return this.answer(this.team(this.teamRow(row.teamId)!), decision);
    });
  }

  /** Re-read the registered lead after its explicit invitation decision.
   * An existing, narrowed roster cannot grow by passing an arbitrary id or
   * restoring a transcript. The directory must prove the reserved slot.
   * An earlier invitation whose first order never arrived joins before it, so
   * that positions match the lead's plan. Only `addressed` ones may get orders. */
  private admitInvitation(team: Team, id: string, name: string, addressed: readonly string[]) {
    const { row, roster, members } = team;
    if (
      !team.leadOnly ||
      team.steps ||
      members.length >= 7 ||
      members.includes(id) ||
      !botProfileExists(name)
    )
      return false;
    const result = this.directory().botGroupInTransaction({
      kind: "botGroup",
      projectId: row.projectId,
      sessionId: row.sessionId,
    });
    if (result.kind !== "botGroup" || !result.conversation || result.teamId !== row.teamId)
      return false;
    const { group, peers } = result.conversation;
    const position = peers.findIndex((peer) => peer.id === id) + 1;
    const joining = peers.slice(members.length, position);
    const previous = JSON.parse(row.groupJson);
    if (
      !group.leadOnly ||
      group.steps ||
      !joining.length ||
      joining.some((peer) => !peer.available) ||
      group.roster[position]?.profileName !== name ||
      group.roster[0]?.profileName !== previous.roster[0]?.profileName ||
      roster.some(
        ({ profileName, memberId }, i) =>
          peers[i]?.id !== memberId || group.roster[i + 1]?.profileName !== profileName,
      )
    )
      return false;
    const prior = allowedMembers(team) ?? members;
    const allowed = members.flatMap((member, i) => (prior.includes(member) ? [i + 1] : []));
    for (const [index, peer] of joining.entries()) {
      const at = members.length + index + 1;
      this.db.run("INSERT INTO team_run_members VALUES (?,?,?,?)", [
        ...[row.teamId, at, peer.id],
        group.roster[at]!.profileName,
      ]);
      if (addressed.includes(peer.id)) allowed.push(at);
    }
    this.touch(row.teamId, "groupJson=?, allowedJson=?,", [
      JSON.stringify({ ...group, roster: group.roster.slice(0, position + 1) }),
      JSON.stringify(allowed),
    ]);
    return true;
  }

  private answer(team: Team, ruling: Omit<DispatchRuling, "opensRound">): WorkOrderDecision {
    return {
      ...ruling,
      version: team.row.version,
      progress: progress(team),
    } as WorkOrderDecision;
  }

  private observe(epoch: string, raw: unknown): undefined {
    const parsed = workOrderEvent.safeParse(raw);
    if (!parsed.success) return;
    const event = parsed.data;
    this.db.transaction(() => {
      switch (event.kind) {
        case "reported":
          return this.receive(event.sourceSessionId, event.reports);
        case "replied":
          return this.replied(event.sourceSessionId);
        case "scope":
          return this.narrow(event.sourceSessionId, event.allowed);
        default:
          return this.observeOrder(epoch, event);
      }
    });
  }

  private observeOrder(
    epoch: string,
    event: Exclude<WorkOrderEvent, { kind: "reported" | "replied" | "scope" }>,
  ) {
    const row = this.order(event.messageId);
    if (!row) {
      // The lead gave up before this Host answered it. Keep the order closed.
      if (event.kind === "finished" && event.status === "cancelled") this.bury(epoch, event);
      return;
    }
    if (
      row.issuer !== ISSUER ||
      row.workerEpoch !== epoch ||
      row.sourceSessionId !== event.sourceSessionId ||
      row.targetSessionId !== event.targetSessionId ||
      row.sourceRunId !== event.sourceRunId
    )
      return;
    this.change(row, event, event.kind === "started" ? event.targetRunId : undefined);
  }

  /** A cancelled dispatch whose question is still waiting, perhaps for the lead's registration. */
  private bury(epoch: string, event: Extract<WorkOrderEvent, { messageId: string }>) {
    const team = this.leadRow(event.sourceSessionId);
    if (!team) return;
    const now = this.now();
    this.db.run(
      "INSERT INTO work_orders VALUES (?,?,?,?,?,?,NULL,?,?,NULL,'cancelled','source_cancelled',?,?,NULL,NULL,?,NULL)",
      [
        event.messageId,
        ISSUER,
        event.sourceSessionId,
        event.sourceRunId,
        event.toolCallId ?? null,
        event.targetSessionId,
        team.teamId,
        team.round,
        epoch,
        now,
        now,
      ],
    );
    this.touch(team.teamId);
  }

  /** The reply's own envelope proves its end, whichever worker delivers it. */
  private receive(sourceSessionId: string, reports: readonly WorkOrderReport[]) {
    for (const { messageId, targetSessionId, ...outcome } of reports) {
      const row = this.order(messageId);
      if (
        !row ||
        row.issuer !== ISSUER ||
        row.sourceSessionId !== sourceSessionId ||
        row.targetSessionId !== targetSessionId
      )
        continue;
      this.change(row, { kind: "finished", reported: true, ...outcome });
    }
  }

  private replied(sourceSessionId: string) {
    const row = this.leadRow(sourceSessionId);
    if (!row || row.repliedAt !== null) return;
    const team = this.team(row);
    if (!roundIsSettled({ ...team, orders: team.orders.map(roundOrder) })) return;
    this.touch(row.teamId, "repliedAt=?,", [this.now()]);
  }

  private narrow(sourceSessionId: string, allowed: readonly string[]) {
    const row = this.leadRow(sourceSessionId);
    if (!row) return;
    const team = this.team(row);
    const prior = allowedMembers(team) ?? team.members;
    const kept = team.members.flatMap((id, index) =>
      prior.includes(id) && allowed.includes(id) ? [index + 1] : [],
    );
    const next = JSON.stringify(kept);
    if (next === row.allowedJson || (!row.allowedJson && kept.length === team.members.length))
      return;
    this.touch(row.teamId, "allowedJson=?,", [next]);
  }

  /**
   * What a lead may do with the results it is about to read. Nothing is
   * written: the results count as received only once its model has them.
   */
  private wake(sessionId: string, raw: unknown): TeamWake | undefined {
    const parsed = workOrderReports.safeParse(raw);
    if (!parsed.success || !parsed.data.length || this.deleting(sessionId)) return;
    const row = this.leadRow(sessionId);
    if (!row) return;
    const team = this.team(row);
    const wait = awaitsMoreReports({ ...team, orders: team.orders.map(roundOrder) }, parsed.data);
    let matched = false;
    team.orders = team.orders.map((order) => {
      const report = parsed.data.find(
        ({ messageId, targetSessionId }) =>
          messageId === order.messageId && targetSessionId === order.targetSessionId,
      );
      if (!report) return order;
      const { messageId: _, targetSessionId: __, ...outcome } = report;
      const next = advanceWorkOrder(current(order), {
        kind: "finished",
        reported: true,
        ...outcome,
      });
      if (!next) return order;
      matched = true;
      return { ...order, status: next.status, reason: next.reason ?? null, reportedAt: 0 };
    });
    const now = progress(team);
    if (!matched || now.blocked) return;
    const group = this.directory().run({ kind: "botGroup", projectId: row.projectId, sessionId });
    if (group.kind !== "botGroup") return;
    const { conversation, lead } = group;
    const allowed = allowedMembers(team) ?? team.members;
    const needed = team.steps?.flat() ?? team.members;
    return {
      progress: now,
      ...(wait && { wait }),
      targets: (conversation?.peers ?? []).flatMap(({ id, available }, index) => {
        const actor = conversation!.group.roster[index + 1];
        return available &&
          actor &&
          allowed.includes(id) &&
          needed.includes(id) &&
          botProfileExists(actor.profileName)
          ? [
              {
                sessionId: id,
                title: actor.label,
                workspaceRoot: lead!.mainRoot,
                workspaceProfile: actor.profileName,
              },
            ]
          : [];
      }),
    };
  }

  private change(row: OrderRow, change: WorkOrderChange, targetRunId?: string) {
    const next = advanceWorkOrder(current(row), change);
    if (!next) return;
    const now = this.now();
    const stamped = { ...row, status: next.status, reason: next.reason ?? null };
    for (const time of next.times) stamped[time] ??= now;
    stamped.targetRunId ??= targetRunId ?? null;
    if (next.asking !== undefined) stamped.askedAt = next.asking ? (row.askedAt ?? now) : null;
    if (JSON.stringify(stamped) === JSON.stringify(row)) return;
    this.db.run(
      `UPDATE work_orders SET status=?, reason=?, targetRunId=?,
       queuedAt=?, startedAt=?, finishedAt=?, reportedAt=? WHERE messageId=?`,
      [
        stamped.status,
        stamped.reason,
        stamped.targetRunId,
        stamped.queuedAt,
        stamped.startedAt,
        stamped.finishedAt,
        stamped.reportedAt,
        row.messageId,
      ],
    );
    if (stamped.askedAt === null)
      this.db.run("DELETE FROM work_order_questions WHERE messageId=?", [row.messageId]);
    else
      this.db.run("INSERT OR REPLACE INTO work_order_questions VALUES (?,?)", [
        row.messageId,
        stamped.askedAt,
      ]);
    if (row.teamId) this.touch(row.teamId);
  }

  /** Every change of a team goes through here, so each one moves its version. */
  private touch(teamId: string, set = "", values: (string | number)[] = []) {
    this.db.run(`UPDATE team_runs SET ${set} version=version+1 WHERE teamId=?`, [
      ...values,
      teamId,
    ]);
    const row = this.teamRow(teamId);
    if (row) this.moved.set(teamId, { projectId: row.projectId, sessionId: row.sessionId });
  }

  private order(messageId: string) {
    return this.db.get<OrderRow>(`${SELECT_ORDERS} WHERE messageId=?`, [messageId]);
  }

  private teamRow(teamId: string) {
    return this.db.get<TeamRow>("SELECT * FROM team_runs WHERE teamId=?", [teamId]);
  }

  private leadRow(sessionId: string) {
    return this.db.get<TeamRow>(
      `SELECT t.* FROM team_runs t JOIN registered_sessions r
       ON r.sessionId=t.sessionId AND r.incarnation=t.incarnation WHERE t.sessionId=?`,
      [sessionId],
    );
  }

  private team(row: TeamRow): Team {
    return readTeam(this.db, row);
  }
}

const directOrder = (row: OrderRow): DirectOrder => ({
  messageId: row.messageId,
  sourceSessionId: row.sourceSessionId,
  targetSessionId: row.targetSessionId,
  targetRunId: row.targetRunId,
  status: row.status,
  reason: row.reason,
  createdAt: row.createdAt,
  queuedAt: row.queuedAt,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
});

const progress = (team: Team) => roundProgress({ ...team, orders: team.orders.map(roundOrder) });
function originalRuling({ status, reason, step: at }: OrderRow) {
  const refusal = dispatchRefusals.find((value) => value === reason);
  if (status === "refused" && refusal) return { status, reason: refusal, ...step(at) } as const;
  if (
    status === "accepted" ||
    status === "queued" ||
    status === "started" ||
    status === "completed"
  )
    return { status: "accepted", ...step(at) } as const;
}

/** Undefined while every member may be addressed. */
function allowedMembers({ row, members }: Team): string[] | undefined {
  if (row.allowedJson === null) return;
  return (JSON.parse(row.allowedJson) as number[]).flatMap((at) => members[at - 1] ?? []);
}
