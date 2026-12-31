import { teamMentionToken, type TeamMemberSlot } from "../../shared/digital-human-team-briefing";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";

export { teamMentionToken };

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
    if (start > 0 && !/[\s，、；：,;:]/u.test(text[start - 1]!)) continue;
    const match = tokens.find(({ token }) => {
      if (!token || !text.startsWith(token, start + 1)) return false;
      const end = start + token.length + 1;
      return (
        end === text.length ||
        /[\s，。、！？；：,;:!?]/u.test(text[end]!) ||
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

function filterMentions(text: string, mentions: readonly Match[], remove: (id: string) => boolean) {
  // Remove only the selected tokens and at most one trailing separator.
  let result = "";
  let from = 0;
  for (const { member, start, end } of mentions) {
    if (!remove(member.sessionId)) continue;
    result += text.slice(from, start);
    from = end + (text[end] === " " ? 1 : 0);
  }
  return result + text.slice(from);
}

export function removeTeamMention(text: string, mentions: readonly Match[], sessionId: string) {
  return filterMentions(text, mentions, (id) => id === sessionId);
}

/** Commit a single edit. Keep the position of existing names, including
 * repeats, and only edit recipients shown in the picker. Never silently
 * delete an unavailable person's mention and thereby broaden the request. */
export function editTeamMentions(
  team: TeamView,
  text: string,
  visible: readonly TeamMemberSlot[],
  picked: ReadonlySet<string>,
) {
  const selection = teamMentions(team, text);
  const old = new Set(selection?.members.map((m) => m.sessionId));
  const shown = new Set(visible.map((m) => m.sessionId));
  text = filterMentions(text, selection?.mentions ?? [], (id) => shown.has(id) && !picked.has(id));
  for (const member of team.roster) {
    const id = member.sessionId;
    if (id === team.leadSessionId || !shown.has(id) || old.has(id) || !picked.has(id)) continue;
    if (text && !/\s$/u.test(text)) text += " ";
    text += "@" + teamMentionToken(team, member) + " ";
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
