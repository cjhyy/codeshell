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
  dispatchRefusals,
  roundIsSettled,
  roundProgress,
  validSessionMessagePlan,
  workOrderEvent,
  workOrderRequest,
  workOrderReports,
  type BotGroup,
  type DispatchRuling,
  type RoundOrder,
  type TeamWake,
  type WorkOrderChange,
  type WorkOrderDecision,
  type WorkOrderEvent,
  type WorkOrderReason,
  type WorkOrderReport,
  type WorkOrderStatus,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionState } from "@cjhyy/code-shell-core";
import { botProfileExists } from "./session-bots.js";
import type { SessionDirectoryQuery } from "./session-directory-query.js";

type TeamRow = {
  teamId: string;
  sessionId: string;
  incarnation: string;
  projectId: string;
  groupJson: string;
  round: number;
  allowedJson: string | null;
  repliedAt: number | null;
  version: number;
  createdAt: number;
};
type OrderRow = {
  messageId: string;
  issuer: string;
  sourceSessionId: string;
  sourceRunId: string | null;
  toolCallId: string | null;
  targetSessionId: string;
  targetRunId: string | null;
  teamId: string | null;
  round: number | null;
  step: number | null;
  status: WorkOrderStatus;
  reason: WorkOrderReason | null;
  workerEpoch: string | null;
  createdAt: number;
  queuedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  reportedAt: number | null;
};
type Team = { row: TeamRow; members: string[]; steps?: string[][]; orders: OrderRow[] };

const ISSUER = "team_lead";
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
}

/** One storage transaction each. `unregistered` is worth a short wait: the
 * lead's own registration may still be on its way from the same worker. */
export type WorkOrderCommand =
  | { kind: "decide"; sourceSessionId: string; request: unknown }
  | { kind: "observe"; epoch: string; event: unknown }
  | { kind: "wake"; sessionId: string; received: unknown }
  | { kind: "workerExited"; epoch: string };
export type WorkOrderAnswer = WorkOrderDecision | TeamWake | "unregistered" | undefined;

/** The Host's record of every team dispatch. The only writer of its three tables. */
export class SessionWorkOrders {
  constructor(
    private readonly db: StorageDatabase,
    private readonly now: () => number,
    private readonly deleting: (sessionId: string) => boolean,
    /** Proves each current peer of a lead again, against its own registration. */
    private readonly directory: Pick<SessionDirectoryQuery, "run">,
  ) {}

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

  /** At open, before any worker starts: what an earlier Host left unfinished. */
  recover() {
    this.lose(hostIsGone);
  }

  private lose(gone: (epoch: string | null) => boolean): undefined {
    this.db.transaction(() => {
      const open = this.db.all<OrderRow>(
        `SELECT * FROM work_orders WHERE issuer='${ISSUER}' AND ${OPEN}`,
      );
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
      const current = this.team(row);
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
      this.db.run(
        `UPDATE team_runs SET round=?, allowedJson=?, version=version+1,
         repliedAt=CASE WHEN ? THEN NULL ELSE repliedAt END WHERE teamId=?`,
        [
          round,
          JSON.stringify(positions.sort((a, b) => a - b)),
          ruling.status === "accepted" || ruling.opensRound ? 1 : 0,
          row.teamId,
        ],
      );
      const { opensRound: _, ...decision } = ruling;
      return this.answer(this.team(this.teamRow(row.teamId)!), decision);
    });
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
    this.db.run("UPDATE team_runs SET repliedAt=?, version=version+1 WHERE teamId=?", [
      this.now(),
      row.teamId,
    ]);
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
    this.db.run("UPDATE team_runs SET allowedJson=?, version=version+1 WHERE teamId=?", [
      next,
      row.teamId,
    ]);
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
    const group = this.directory.run({ kind: "botGroup", projectId: row.projectId, sessionId });
    if (group.kind !== "botGroup") return;
    const { conversation, lead } = group;
    const allowed = allowedMembers(team) ?? team.members;
    const needed = team.steps?.flat() ?? team.members;
    return {
      progress: now,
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
    if (row.teamId) this.touch(row.teamId);
  }

  private touch(teamId: string) {
    this.db.run("UPDATE team_runs SET version=version+1 WHERE teamId=?", [teamId]);
  }

  private order(messageId: string) {
    return this.db.get<OrderRow>("SELECT * FROM work_orders WHERE messageId=?", [messageId]);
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
    const roster = this.db.all<{ memberId: string; profileName: string }>(
      "SELECT memberId, profileName FROM team_run_members WHERE teamId=? AND position>0 ORDER BY position",
      [row.teamId],
    );
    const group = JSON.parse(row.groupJson) as BotGroup;
    return {
      row,
      members: roster.map(({ memberId }) => memberId),
      // A profile names exactly one member of a valid plan.
      steps: group.steps?.map((profiles) =>
        profiles.map((name) => roster.find(({ profileName }) => profileName === name)!.memberId),
      ),
      orders: this.db.all<OrderRow>(
        "SELECT * FROM work_orders WHERE teamId=? AND round=? ORDER BY createdAt, rowid",
        [row.teamId, row.round],
      ),
    };
  }
}

const step = (value: number | null) => (value === null ? {} : { step: value });
const current = ({ status, reason }: OrderRow) => ({ status, ...(reason && { reason }) });
const roundOrder = (row: OrderRow): RoundOrder => ({
  messageId: row.messageId,
  targetSessionId: row.targetSessionId,
  ...step(row.step),
  ...(row.sourceRunId && { sourceRunId: row.sourceRunId }),
  ...current(row),
  reported: row.reportedAt !== null,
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
