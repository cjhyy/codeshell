import type { SessionSummary } from "../../shared/workbench-session";
import { compactSidebarSessions } from "../sidebarSessionVisibility";
import type { SessionStatus } from "../sessionStatus";
import { memberActivity } from "./teamPresentation";
import type { TeamSidebarLabel } from "./teamSessions";

type Options = {
  /** Already filtered and sorted in the project's normal pin/activity order. */
  sessions: SessionSummary[];
  labels: ReadonlyMap<string, TeamSidebarLabel>;
  open: ReadonlySet<string>;
  active: string | null;
  revealed?: string;
  more: boolean;
  limit: number;
  expandedLimit: number;
};

/** Page groups as single entries. Never hide a pin, the current chat or a
 * freshly announced Session. No projection changes the underlying index. */
export function teamSidebarRows(options: Options) {
  const { sessions, labels, open, active, revealed, more, limit, expandedLimit } = options;
  const parents = new Map<string, SessionSummary>();
  const groups = new Map<string, SessionSummary[]>();
  if (!labels.size) {
    const rows = compactSidebarSessions(sessions, active, more, limit, expandedLimit, revealed);
    return { rows, groups, parents, hidden: sessions.length - rows.length };
  }
  const leads = new Map<string, SessionSummary>();
  const launch = (s: SessionSummary) => s.teamId ?? s.teamView?.launchId;
  for (const row of sessions) {
    const id = launch(row);
    if (id && labels.get(row.id)?.lead) leads.set(id, row);
  }
  for (const row of sessions) {
    const id = launch(row);
    const lead = id && leads.get(id);
    if (!lead || !labels.has(row.id) || lead.id === row.id || row.pinned) continue;
    parents.set(row.id, lead);
    const peers = groups.get(lead.id) ?? [];
    peers.push(row);
    groups.set(lead.id, peers);
  }
  const roots: SessionSummary[] = [];
  const added = new Set<string>();
  for (const row of sessions) {
    // The most recent member lifts the group, without changing pin order.
    const root = parents.get(row.id) ?? row;
    if (!added.has(root.id)) {
      roots.push(root);
      added.add(root.id);
    }
  }
  const visible = compactSidebarSessions(
    roots,
    active && (parents.get(active)?.id ?? active),
    more,
    limit,
    expandedLimit,
    revealed && (parents.get(revealed)?.id ?? revealed),
  );
  const rows = visible.flatMap((row) => {
    const peers = groups.get(row.id);
    if (!peers) return [row];
    // Do not shuffle open siblings as they report in a different order.
    const order = row.teamView?.roster.map((slot) => slot.sessionId);
    peers.sort((a, b) =>
      order
        ? order.indexOf(a.id) - order.indexOf(b.id)
        : a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
    return [row, ...peers.filter((p) => open.has(row.id) || p.id === active || p.id === revealed)];
  });
  return { rows, groups, parents, hidden: roots.length - visible.length };
}

/** A folded group must still surface requests for the user. */
export function teamSidebarSignal(
  peers: readonly SessionSummary[],
  statusFor: (id: string) => SessionStatus | undefined,
) {
  const count = { waiting: 0, failed: 0, unread: 0, running: 0 };
  for (const peer of peers) {
    const state = memberActivity(peer, statusFor(peer.id));
    if (state === "approval" || state === "question" || state === "waiting") count.waiting++;
    else if (state === "failed" || state === "unread" || state === "running") count[state]++;
  }
  for (const kind of ["waiting", "failed", "unread", "running"] as const) {
    if (count[kind]) return { kind, count: count[kind] };
  }
}
