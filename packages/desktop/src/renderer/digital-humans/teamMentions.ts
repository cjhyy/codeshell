import type { TeamMemberSlot } from "../../shared/digital-human-team-briefing";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";

/** Preserve readable names, adding the profile id only when necessary.
 * The original launch roster also protects against a missing namesake. */
export function teamMentionToken(team: TeamView, member: TeamMemberSlot) {
  const duplicate = team.roster.some(
    (m) => m.sessionId !== member.sessionId && m.label === member.label,
  );
  return duplicate ? member.label + "·" + member.profileName : member.label;
}

type Match = { member: TeamMemberSlot; start: number; end: number };

/** One grammar for the composer preview and the submitted user-facing text.
 * Match literal, whitespace-delimited labels including internal spaces. An
 * email address, a file path or a prefix of a member name is not a mention. */
export function teamMentions(team: TeamView, text: string) {
  if (team.steps || team.restored || !text.includes("@")) return;
  const tokens = team.roster
    .filter((m) => m.sessionId !== team.leadSessionId)
    .flatMap((member) => {
      const token = teamMentionToken(team, member);
      return token === member.label
        ? [{ token, member, ambiguous: false }]
        : [
            { token, member, ambiguous: false },
            { token: member.label, member, ambiguous: true },
          ];
    })
    .sort((a, b) => b.token.length - a.token.length);
  const mentions: Match[] = [];
  let ambiguous = false;
  for (let start = text.indexOf("@"); start >= 0; start = text.indexOf("@", start + 1)) {
    if (start > 0 && !/[\s，、；]/u.test(text[start - 1]!)) continue;
    const match = tokens.find(({ token }) => {
      if (!token || !text.startsWith(token, start + 1)) return false;
      const end = start + token.length + 1;
      return (
        end === text.length ||
        /[\s，。、！？；：,;!?]/u.test(text[end]!) ||
        (text[end] === "." && (end + 1 === text.length || /\s/u.test(text[end + 1]!)))
      );
    });
    if (!match) continue;
    const end = start + match.token.length + 1;
    if (match.ambiguous || tokens.some((x) => x !== match && x.token === match.token))
      ambiguous = true;
    else mentions.push({ member: match.member, start, end });
    start = end - 1;
  }
  if (!mentions.length && !ambiguous) return;
  const members = Array.from(new Map(mentions.map((m) => [m.member.sessionId, m.member])).values());
  return { mentions, members, ambiguous };
}

export function removeTeamMention(text: string, mentions: readonly Match[], sessionId: string) {
  // Remove only the selected tokens and at most one trailing separator.
  for (const mention of [...mentions].reverse()) {
    if (mention.member.sessionId !== sessionId) continue;
    const { start, end } = mention;
    text = text.slice(0, start) + text.slice(end + (text[end] === " " ? 1 : 0));
  }
  return text;
}

/**
 * A user-selected subset of the existing project catalog. No new targets or
 * sends. A lost, rebound or ambiguous recipient must not widen a selection.
 */
export function selectedTeamRecipients(
  lead: SessionSummary | undefined,
  rows: readonly SessionSummary[],
  displayText: string,
) {
  const team = lead?.teamView;
  if (!team || team.leadSessionId !== lead.id || !team.launchId) return;
  const requested = teamMentions(team, displayText);
  if (!requested) return;
  const ids = new Set<string>();
  if (requested.ambiguous) return ids;
  for (const member of requested.members) {
    const row = rows.find((r) => r.id === member.sessionId && !r.archived);
    if (
      !row ||
      (row.engineSessionId && row.engineSessionId !== row.id) ||
      (row.teamId ?? row.teamView?.launchId) !== team.launchId ||
      (lead.directory &&
        row.directory &&
        (lead.directory.hostId !== row.directory.hostId ||
          lead.directory.projectId !== row.directory.projectId))
    )
      return new Set<string>();
    ids.add(row.id);
  }
  return ids;
}
