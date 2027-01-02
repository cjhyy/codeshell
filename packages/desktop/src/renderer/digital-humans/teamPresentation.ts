import { profileMentionRoster, teamMentionToken } from "@cjhyy/code-shell-core/browser/session";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import type { TeamMemberSlot } from "../../shared/digital-human-team-briefing";
import type { SessionStatus } from "../sessionStatus";

export type TeamActivity =
  | "draft"
  | "running"
  | "approval"
  | "question"
  | "waiting"
  | "unread"
  | "idle"
  | "failed"
  | "unknown";

export interface TeamParticipant extends TeamMemberSlot {
  row: SessionSummary;
  activity: TeamActivity;
  lead: boolean;
}

export function memberActivity(row: SessionSummary, status?: SessionStatus): TeamActivity {
  if (row.directory?.pendingApprovals) return "approval";
  if (row.directory?.pendingQuestions) return "question";
  if (status === "asking" || row.runStatus === "waiting") return "waiting";
  if (status === "running" || row.runStatus === "running") return "running";
  if (row.runStatus === "failed") return "failed";
  if (status === "unread") return "unread";
  if (row.pendingFirstRun) return "draft";
  return row.runStatus === "idle" ? "idle" : "unknown";
}

export function waitingForUser(member: TeamParticipant) {
  return ["waiting", "question", "approval"].includes(member.activity);
}

/** The lead's chat shows this member's approvals and questions. */
export function relayedByLead(team: TeamView, member: TeamMemberSlot) {
  return !!team.leadOnly && !team.unrelayable?.includes(member.profileName);
}

export function teamPresentation(
  team: TeamView,
  activeId: string,
  sessions: readonly SessionSummary[],
  statusFor: (id: string) => SessionStatus | undefined,
  sessionMessages?: boolean,
) {
  const participants: TeamParticipant[] = [];
  for (const actor of team.roster) {
    const row = sessions.find((s) => s.id === actor.sessionId && !s.archived);
    if (!row) continue;
    const lead = row.id === team.leadSessionId;
    participants.push({ ...actor, row, lead, activity: memberActivity(row, statusFor(row.id)) });
  }
  const lead = participants.find((m) => m.lead);
  const active = participants.find((m) => m.sessionId === activeId);
  if (!lead || !active) return;
  const members = participants.filter((m) => !m.lead);
  const running = members.filter((m) => m.activity === "running");
  const waiting = members.filter(waitingForUser);
  const failed = members.filter((m) => m.activity === "failed");
  const unread = members.filter((m) => m.activity === "unread");
  const directory = team.directoryGroup;
  // Only the mention picker uses profile keys for restored groups. The
  // activity panel, navigation and receipts require actual Session ids.
  const mentionTeam = directory
    ? profileMentionRoster(directory.group.roster)
    : (lead.row.teamView ?? team);
  const recipients = directory
    ? mentionTeam.roster
        .slice(1)
        .filter((actor) => !directory.unavailable.includes(actor.profileName))
        .map((actor) => ({ ...actor, label: teamMentionToken(mentionTeam, actor) }))
    : members;
  const dormant = recipients.filter(
    (actor) => !members.some((m) => m.profileName === actor.profileName),
  );
  const leadChat = active.lead && !team.restored;
  const dispatchUnavailable = leadChat && sessionMessages === false;
  return {
    team,
    active,
    lead,
    members,
    running,
    waiting,
    failed,
    unread,
    mentionTeam,
    recipients,
    dormant,
    dispatchUnavailable,
    canMention: leadChat && !team.leadOnly && !team.steps && !dispatchUnavailable,
  };
}

export type TeamPresentation = NonNullable<ReturnType<typeof teamPresentation>>;

/** Insert into the existing draft, preserving surrounding text, attachments
 * and the cursor. This is a request to the coordinator, never a dispatch. */
export function insertTeamText(
  draft: string,
  start: number,
  end: number,
  insert: { mention: string } | { prompt: string },
) {
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const value =
    "mention" in insert
      ? (before && !/\s$/.test(before) ? " " : "") + "@" + insert.mention + " "
      : (before.trim() ? "\n\n" : "") + insert.prompt + (after.trim() ? "\n\n" : "");
  return { text: before + value + after, caret: before.length + value.length };
}
