import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  roundMemberState,
  roundPhase,
  roundProgress,
  teamRunPageSize,
  type BotGroup,
  type RoundOrder,
  type TeamRunView,
  type WorkOrderReason,
  type WorkOrderStatus,
} from "@cjhyy/code-shell-core/session-v2";

export type TeamRow = {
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
export type OrderRow = {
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
  askedAt: number | null;
};
/** Every `OrderRow` is read with this. A question counts only on a started order. */
export const SELECT_ORDERS = `SELECT *, (SELECT askedAt FROM work_order_questions
  WHERE messageId=work_orders.messageId AND work_orders.status='started') AS askedAt
  FROM work_orders`;
export type Team = {
  row: TeamRow;
  /** The members in roster order, without the lead. */
  roster: { memberId: string; profileName: string }[];
  members: string[];
  steps?: string[][];
  leadOnly: boolean;
  /** Of the current round. */
  orders: OrderRow[];
};

export const step = (value: number | null) => (value === null ? {} : { step: value });
export const current = ({ status, reason }: OrderRow) => ({ status, ...(reason && { reason }) });
export const roundOrder = (row: OrderRow): RoundOrder => ({
  messageId: row.messageId,
  targetSessionId: row.targetSessionId,
  ...step(row.step),
  ...(row.sourceRunId && { sourceRunId: row.sourceRunId }),
  ...current(row),
  reported: row.reportedAt !== null,
  ...(row.askedAt !== null && { asking: true }),
});

/**
 * Whether this run of a member carries out an assignment of this team's lead,
 * under the lead's present registration. The worker reports the run at its
 * start and the Host keeps it with the order. One without a run proves nothing.
 */
export function isAssignmentRun(
  db: StorageDatabase,
  lead: { teamId: string; sessionId: string; incarnation: string; projectId: string },
  { sessionId, runId }: { sessionId: string; runId: string },
): boolean {
  return !!db.get(
    `SELECT 1 FROM work_orders o JOIN team_runs t
     ON t.teamId=o.teamId AND t.sessionId=o.sourceSessionId
     WHERE o.issuer='team_lead' AND o.targetSessionId=? AND o.targetRunId=?
     AND t.teamId=? AND t.sessionId=? AND t.incarnation=? AND t.projectId=?`,
    [sessionId, runId, lead.teamId, lead.sessionId, lead.incarnation, lead.projectId],
  );
}

export function readTeam(db: StorageDatabase, row: TeamRow): Team {
  const roster = db.all<Team["roster"][number]>(
    "SELECT memberId, profileName FROM team_run_members WHERE teamId=? AND position>0 ORDER BY position",
    [row.teamId],
  );
  const group = JSON.parse(row.groupJson) as BotGroup;
  return {
    row,
    roster,
    members: roster.map(({ memberId }) => memberId),
    // A profile names exactly one member of a valid plan.
    steps: group.steps?.map((profiles) =>
      profiles.map((name) => roster.find(({ profileName }) => profileName === name)!.memberId),
    ),
    leadOnly: group.leadOnly === true,
    orders: db.all<OrderRow>(
      `${SELECT_ORDERS} WHERE teamId=? AND round=? ORDER BY createdAt, rowid`,
      [row.teamId, row.round],
    ),
  };
}

export type TeamRunQuery = {
  projectId: string;
  sessionId: string;
  incarnation: string;
  teamId: string;
  /** Members this reader may not see, by address. */
  hidden: string[];
  before?: string;
};

/**
 * The public record of a lead the caller has already authorized. It names
 * members by profile and never holds their addresses. Null: this registration
 * has no record. Undefined: `before` is not an order of this team.
 */
export function readTeamRun(
  db: StorageDatabase,
  { projectId, sessionId, incarnation, teamId, hidden, before }: TeamRunQuery,
): TeamRunView | null | undefined {
  const row = db.get<TeamRow>(
    "SELECT * FROM team_runs WHERE teamId=? AND sessionId=? AND incarnation=? AND projectId=?",
    [teamId, sessionId, incarnation, projectId],
  );
  if (!row) return null;
  const team = readTeam(db, row);
  const at =
    before === undefined
      ? undefined
      : db.get<{ round: number; createdAt: number; rowid: number }>(
          "SELECT round, createdAt, rowid AS rowid FROM work_orders WHERE teamId=? AND messageId=?",
          [teamId, before],
        );
  if (before !== undefined && !at) return;
  const page = db.all<OrderRow>(
    `${SELECT_ORDERS} WHERE teamId=?
     AND targetSessionId NOT IN (SELECT value FROM json_each(?))
     ${at ? "AND (round, createdAt, rowid) < (?, ?, ?)" : ""}
     ORDER BY round DESC, createdAt DESC, rowid DESC LIMIT ?`,
    [
      teamId,
      JSON.stringify(hidden),
      ...(at ? [at.round, at.createdAt, at.rowid] : []),
      teamRunPageSize + 1,
    ],
  );
  const more = page.length > teamRunPageSize;
  if (more) page.pop();
  const round = { ...team, orders: team.orders.map(roundOrder) };
  const { total, finished } = roundProgress(round);
  const names = new Map(team.roster.map(({ memberId, profileName }) => [memberId, profileName]));
  return {
    version: row.version,
    round: row.round,
    phase: roundPhase(round, row.repliedAt !== null),
    ...(total && { steps: { total, finished } }),
    members: team.roster.map(({ memberId, profileName }) => ({
      profileName,
      state: hidden.includes(memberId) ? "unavailable" : roundMemberState(round, memberId),
    })),
    orders: page.map((order) => {
      const member = names.get(order.targetSessionId);
      return {
        messageId: order.messageId,
        ...(order.sourceRunId && { turnId: order.sourceRunId }),
        ...(order.toolCallId && { toolCallId: order.toolCallId }),
        ...(member && { member }),
        round: order.round!,
        ...step(order.step),
        ...current(order),
        createdAt: order.createdAt,
        ...(order.startedAt !== null && { startedAt: order.startedAt }),
        ...(order.askedAt !== null && { askedAt: order.askedAt }),
        ...(order.finishedAt !== null && { finishedAt: order.finishedAt }),
        ...(order.reportedAt !== null && { reportedAt: order.reportedAt }),
      };
    }),
    ...(more && { before: page.at(-1)!.messageId }),
  };
}
