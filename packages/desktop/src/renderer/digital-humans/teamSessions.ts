import { DIGITAL_HUMAN_TEAM_MEMBER_MAX } from "../../shared/digital-human-team";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";

// Template ids never contain a dot. Two launches of one template must remain
// distinct even when the titles, roles, project and participant names match.
export function newTeamLaunchId() {
  return `team.${crypto.randomUUID()}`;
}

const launchPattern = /^team\.[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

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
    const roster = snapshot.roster.filter((actor) => rows.some((s) => s.id === actor.sessionId));
    if (!roster.some((actor) => actor.sessionId === active.id)) return;
    return roster.length === snapshot.roster.length
      ? snapshot
      : { ...snapshot, roster, unavailable: snapshot.roster.length - roster.length };
  }

  // On another window there is no trustworthy copy of the original instructions.
  // Titles are purely for display. They are never parsed to determine membership.
  const members = rows
    .filter((s) => s !== lead)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const roster = [lead, ...members].map((row) => {
    const profile = row.workspaceProfile;
    const label = profile && profiles.find((p) => p.name === profile)?.label;
    return {
      sessionId: row.id,
      profileName: profile ?? row.id,
      label: label || profile || row.title,
    };
  });
  const suffix = ` · ${roster[0]!.label}`;
  const name = lead.title.endsWith(suffix) ? lead.title.slice(0, -suffix.length) : lead.title;
  return { launchId, name: name || lead.title, leadSessionId: lead.id, roster, restored: true };
}
