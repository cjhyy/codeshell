import { teamMentionToken, type TeamMemberSlot } from "./digital-human-team-briefing.js";
type TeamView = {
  leadSessionId: string;
  roster: readonly TeamMemberSlot[];
  steps?: readonly unknown[];
  restored?: boolean;
  leadOnly?: boolean;
};

type Match = { member: TeamMemberSlot; start: number; end: number };
type Unresolved = { candidates: TeamMemberSlot[]; start: number; end: number };

/** One grammar for the composer preview and the submitted user-facing text.
 * Match complete labels, including internal spaces. Chinese sentences may
 * put @ immediately after a Han character or use a full-width ＠. An
 * email address, a file path or a prefix of a member name is not a mention. */
export function teamMentions(team: TeamView, text: string) {
  if (team.leadOnly || team.steps || team.restored || !/[@＠]/u.test(text)) return;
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
  const markers = /[@＠]/gu;
  while (markers.exec(text)) {
    const start = markers.lastIndex - 1;
    if (start > 0 && !/[\s，、；：,;:\p{Script=Han}。！？]/u.test(text[start - 1]!)) continue;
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
    markers.lastIndex = end;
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
  if (picked.size) text = text.replace(/(^|[\s，、；：,;:\p{Script=Han}。！？])[@＠]$/u, "$1");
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

/** UTF-16 indices are shared by textarea and native TextInput. Only return
 * a replacement for the fragment at this caret. Never consume the suffix. */
export function teamMentionCompletion(
  team: TeamView,
  visible: readonly TeamMemberSlot[],
  text: string,
  at: number,
  parsed?: ReturnType<typeof teamMentions>,
) {
  if (team.leadOnly || team.steps || team.restored) return;
  if (at < 1 || at > text.length || !Number.isInteger(at)) return;
  const before = text.slice(Math.max(0, at - 129), at);
  const token = /[@＠]([^\s@＠，。、！？；：,;:!?]*)$/u.exec(before);
  if (!token) return;
  const start = at - token[0].length;
  const left = text[start - 1];
  const separator = !!left && !/[\s，、；：,;:]/u.test(left);
  // A Chinese sentence often has no spaces. Insert a boundary on choice,
  // but keep addresses, paths and package names out of the member picker.
  if (separator && !/[\p{Script=Han}。！？]/u.test(left)) return;
  if ((parsed ?? teamMentions(team, text))?.mentions.some((m) => m.start === start && at <= m.end))
    return;
  const query = token[1]!.toLowerCase();
  const matches = team.roster.flatMap((member) => {
    if (
      member.sessionId === team.leadSessionId ||
      !visible.some((row) => row.sessionId === member.sessionId)
    )
      return [];
    const token = teamMentionToken(team, member);
    const profile = member.profileName;
    return token.toLowerCase().includes(query) || profile.toLowerCase().includes(query)
      ? [{ name: member.label, profile, token }]
      : [];
  });
  if (!matches.length) return;

  return {
    start,
    query,
    matches,
    pick(profile: string) {
      const member = matches.find((item) => item.profile === profile);
      if (!member) return;
      const suffix = text.slice(at);
      const gap = /^[\s，。、！？；：,;:!?]/u.test(suffix) ? "" : " ";
      const prefix = text.slice(0, start) + (separator ? " @" : "@") + member.token + gap;
      return {
        text: prefix + suffix,
        at: prefix.length + (suffix.startsWith(" ") ? 1 : 0),
      };
    },
  };
}
