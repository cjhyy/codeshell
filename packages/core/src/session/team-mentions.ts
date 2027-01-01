import { teamMentionToken, type TeamMemberSlot } from "./digital-human-team-briefing.js";
type TeamView = {
  leadSessionId: string;
  roster: readonly TeamMemberSlot[];
  steps?: readonly unknown[];
  restored?: boolean;
};

type Match = { member: TeamMemberSlot; start: number; end: number };
type Unresolved = { candidates: TeamMemberSlot[]; start: number; end: number };

/** One grammar for the composer preview and the submitted user-facing text.
 * Match literal, whitespace-delimited labels including internal spaces. An
 * email address, a file path or a prefix of a member name is not a mention. */
export function teamMentions(team: TeamView, text: string) {
  if (team.steps || team.restored || !text.includes("@")) return;
  const tokens = team.roster
    .filter((m) => m.sessionId !== team.leadSessionId)
    .flatMap((member) => {
      // The profile handle appears beside the display name in both
      // mobile pickers. Either spelling must narrow the same Host plan.
      const canonical = teamMentionToken(team, member);
      return [...new Set([canonical, member.label, member.profileName])].map((token) => ({
        token,
        member,
        ambiguous:
          token !== canonical &&
          team.roster.some(
            (other) =>
              other.sessionId !== member.sessionId &&
              (other.label === token || other.profileName === token),
          ),
      }));
    })
    .sort((a, b) => b.token.length - a.token.length);
  const mentions: Match[] = [];
  const unresolved: Unresolved[] = [];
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
    const same = tokens.filter((x) => x.token === match.token);
    if (match.ambiguous || same.length > 1)
      unresolved.push({ candidates: same.map((x) => x.member), start, end });
    else mentions.push({ member: match.member, start, end });
    start = end - 1;
  }
  if (!mentions.length && !unresolved.length) return;
  const members = Array.from(new Map(mentions.map((m) => [m.member.sessionId, m.member])).values());
  return { mentions, members, unresolved, ambiguous: unresolved.length > 0 };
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
  let selection = teamMentions(team, text);
  const shown = new Set(visible.map((m) => m.sessionId));
  if (selection?.ambiguous) {
    // Only an explicit choice among this exact token's namesakes can
    // replace it. Keep unresolved spans intact so the Host still refuses
    // them. Reparse once since qualifying a name changes later offsets.
    let from = 0;
    let result = "";
    for (const { start, end, candidates } of selection.unresolved) {
      const chosen = candidates.filter((m) => shown.has(m.sessionId) && picked.has(m.sessionId));
      if (!chosen.length) continue;
      result +=
        text.slice(from, start) + chosen.map((m) => "@" + teamMentionToken(team, m)).join(" ");
      from = end;
    }
    text = result + text.slice(from);
    selection = teamMentions(team, text);
  }
  const old = new Set(selection?.members.map((m) => m.sessionId));
  text = filterMentions(text, selection?.mentions ?? [], (id) => shown.has(id) && !picked.has(id));
  for (const member of team.roster) {
    const id = member.sessionId;
    if (id === team.leadSessionId || !shown.has(id) || old.has(id) || !picked.has(id)) continue;
    if (text && !/\s$/u.test(text)) text += " ";
    text += "@" + teamMentionToken(team, member) + " ";
  }
  return text;
}

/** The editor only needs a stable selection key. When a Host has not
 * published Session addresses, keep the entire editor in profile space.
 * These slots never enter the Session directory, a link or a dispatch. */
export function profileMentionRoster(
  members: readonly Pick<TeamMemberSlot, "profileName" | "label">[],
) {
  const roster = members.map(({ profileName, label }) => ({
    profileName,
    label,
    sessionId: profileName,
  }));
  return { roster, leadSessionId: roster[0]?.profileName ?? "" };
}
