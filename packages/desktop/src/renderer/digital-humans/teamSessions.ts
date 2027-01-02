import { DIGITAL_HUMAN_TEAM_MEMBER_MAX } from "../../shared/digital-human-team";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { teamMentionToken } from "./teamMentions";

// Template ids never contain a dot. Two launches of one template must remain
// distinct even when the titles, roles, project and participant names match.
export function newTeamLaunchId() {
  return `team.${crypto.randomUUID()}`;
}

const launchPattern = /^team\.[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

/** Label the view once for the sidebar, transcript, mentions and member
 * list. Leave the launch roster used to interpret raw @names untouched. */
export function teamDisplayNames(team: TeamView): TeamView {
  const roster = team.roster.map((actor) => {
    const label = teamMentionToken(team, actor);
    return label === actor.label ? actor : { ...actor, label };
  });
  return roster.some((m, i) => m !== team.roster[i]) ? { ...team, roster } : team;
}

/**
 * Project a launch from this project's authorized, non-archived Sessions.
 * A local snapshot covers drafts and the gap between registration and the
 * first metadata write. It never supplies a missing Session or a permission.
 */
export function resolveTeamView(
  active: SessionSummary | null | undefined,
  sessions: readonly SessionSummary[],
  profiles: readonly { name: string; label?: string }[],
): TeamView | undefined {
  if (!active || active.archived) return;
  const snapshot = active.teamView;
  const launchId = active.teamId ?? snapshot?.launchId;
  if (!launchId || !launchPattern.test(launchId)) return;
  const rows = sessions.filter((row) => {
    if (row.archived || (row.teamId ?? row.teamView?.launchId) !== launchId) return false;
    if (
      active.directory &&
      row.directory &&
      (active.directory.hostId !== row.directory.hostId ||
        active.directory.projectId !== row.directory.projectId)
    )
      return false;
    return row.directory?.team || row.teamView?.launchId === launchId;
  });
  if (!rows.some((row) => row.id === active.id) || rows.length > DIGITAL_HUMAN_TEAM_MEMBER_MAX)
    return;
  const leads = rows.filter(
    (row) => row.teamRole === "lead" || (!row.teamRole && row.teamView?.leadSessionId === row.id),
  );
  if (leads.length !== 1) return;
  const lead = leads[0]!;
  if (snapshot?.launchId === launchId) {
    if (snapshot.leadSessionId !== lead.id) return;
    const roster = [...snapshot.roster];
    // The launch snapshot predates invitations. Only append registered
    // peers from the current authorized directory, never a tool argument.
    if (snapshot.leadOnly && !snapshot.steps && lead.directory) {
      for (const row of rows) {
        const name = row.workspaceProfile;
        if (!name || row.directory?.team?.role !== "member" || row.directory.team.id !== launchId ||
            row.directory.hostId !== lead.directory.hostId || row.directory.projectId !== lead.directory.projectId ||
            roster.some(m => m.sessionId === row.id || m.profileName === name)) continue;
        const label = profiles.find(p => p.name === name)?.label ?? name;
        roster.push({ profileName: name, label, sessionId: row.id });
      }
    }
    const display = teamDisplayNames(roster.length === snapshot.roster.length ? snapshot : { ...snapshot, roster });
    const visible = display.roster.filter((actor) => rows.some((s) => s.id === actor.sessionId));
    if (!visible.some((actor) => actor.sessionId === active.id)) return;
    return visible.length === roster.length
      ? display
      : { ...display, roster: visible, unavailable: roster.length - visible.length };
  }

  // On another window there is no trustworthy copy of the original instructions.
  // Titles are purely for display. They are never parsed to determine membership.
  const members = rows
    .filter((s) => s !== lead)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  let usingProfileIds = false;
  const roster: TeamView["roster"] = [];
  for (const row of [lead, ...members]) {
    const profile = row.workspaceProfile;
    const label = profile && profiles.find((p) => p.name === profile)?.label;
    if (profile && !label) usingProfileIds = true;
    roster.push({
      sessionId: row.id,
      profileName: profile ?? row.id,
      label: label || profile || row.title,
    });
  }
  const suffix = ` · ${roster[0]!.label}`;
  const name = lead.title.endsWith(suffix) ? lead.title.slice(0, -suffix.length) : lead.title;
  return teamDisplayNames({
    launchId,
    name: name || lead.title,
    leadSessionId: lead.id,
    roster,
    restored: true,
    ...(usingProfileIds && { usingProfileIds: true }),
  });
}

export type TeamSidebarLabel = {
  name: string;
  role: string;
  lead: boolean;
  /** Number within the visible same-name groups, never a routing key. */
  ordinal?: number;
};

/** Keep the existing pin/activity and shortcut order. Describe a group and
 * a direct conversation differently, rather than truncating identical titles. */
export function teamSidebarLabels(
  sessions: readonly SessionSummary[],
  profiles: readonly { name: string; label?: string }[] = [],
) {
  const labels = new Map<string, TeamSidebarLabel>();
  const launches = new Map<string, SessionSummary[]>();
  for (const row of sessions) {
    const id = row.teamId ?? row.teamView?.launchId;
    if (!id || row.archived || !launchPattern.test(id)) continue;
    const group = launches.get(id) ?? [];
    group.push(row);
    launches.set(id, group);
  }
  const groups: { lead: SessionSummary; team: TeamView; rows: SessionSummary[] }[] = [];
  const totals = new Map<string, number>();
  for (const rows of launches.values()) {
    const lead = rows.find((r) => r.teamRole === "lead" || r.teamView?.leadSessionId === r.id);
    const team = resolveTeamView(lead, rows, profiles);
    if (!lead || !team) continue;
    totals.set(team.name, (totals.get(team.name) ?? 0) + 1);
    groups.push({ lead, team, rows });
  }
  const numbers = new Map<string, number>();
  groups.sort((a, b) => a.lead.createdAt - b.lead.createdAt || a.lead.id.localeCompare(b.lead.id));
  for (const { lead, team, rows } of groups) {
    const ordinal = (numbers.get(team.name) ?? 0) + 1;
    numbers.set(team.name, ordinal);
    for (const slot of team.roster) {
      const row = rows.find((s) => s.id === slot.sessionId)!;
      const original = lead.teamView?.roster.find((actor) => actor.sessionId === slot.sessionId);
      const custom =
        row.titleManual && row.title !== `${team.name} · ${original?.label ?? slot.label}`;
      labels.set(slot.sessionId, {
        name: row === lead && custom ? row.title : team.name,
        role: row !== lead && custom ? row.title : slot.label,
        lead: row === lead,
        ...((totals.get(team.name) ?? 0) > 1 && { ordinal }),
      });
    }
  }
  return labels;
}

/** Preserve the authorized Session roster for activity, history and links.
 * The separate public membership can additionally name a dormant peer.
 * A partial or conflicting response must never make it addressable. */
export function withGroupRoster(
  team: TeamView,
  detail: NonNullable<TeamView["directoryGroup"]>,
): TeamView {
  const { group, unavailable, unrelayable } = detail;
  if (!team.restored) return unrelayable ? { ...team, unrelayable } : team;
  const names = new Set(group.roster.map((m) => m.profileName));
  const rows = new Map(team.roster.map((m) => [m.profileName, m]));
  if (
    names.size !== group.roster.length ||
    rows.size !== team.roster.length ||
    group.roster.length < 2 ||
    rows.get(group.roster[0]!.profileName)?.sessionId !== team.leadSessionId ||
    team.roster.some((m) => !names.has(m.profileName)) ||
    unavailable.some((name) => !names.has(name) || name === group.roster[0]?.profileName)
  )
    return team;
  const roster = group.roster.flatMap(({ profileName, label }) => {
    const row = rows.get(profileName);
    if (!row) return [];
    const duplicate = group.roster.some(
      (actor) => actor.profileName !== profileName && actor.label === label,
    );
    return [{ ...row, label: duplicate ? label + "·" + profileName : label }];
  });
  // A restored row may have been read before the profile labels loaded.
  // Only collapse the exact generated title, never a custom rename.
  const generatedTitle = group.name + " · " + group.roster[0]!.label;
  return {
    ...team,
    name: team.name === generatedTitle ? group.name : team.name,
    restored: false,
    directoryGroup: detail,
    ...(unrelayable && { unrelayable }),
    leadOnly: group.leadOnly,
    usingProfileIds: false,
    unavailable: unavailable.length || undefined,
    roster,
    steps: group.steps?.map((members) => ({ members, task: "" })),
  };
}
