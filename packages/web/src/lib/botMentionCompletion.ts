import {
  teamMentionToken,
  type profileMentionRoster,
  type teamMentions,
} from "@cjhyy/code-shell-core/session-v2";

type Roster = ReturnType<typeof profileMentionRoster>;
type Member = Roster["roster"][number];

/** UTF-16 indices are shared by textarea and native TextInput. Only return
 * a replacement for the fragment at this caret. Never consume the suffix. */
export function botMentionCompletion(
  team: Roster,
  visible: readonly Member[],
  parsed: ReturnType<typeof teamMentions>,
  text: string,
  at: number,
) {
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
  if (parsed?.mentions.some((m) => m.start === start && at <= m.end)) return;
  const query = token[1]!.toLowerCase();
  const matches = visible.flatMap((member) => {
    const name = teamMentionToken(team, member);
    if (!name.toLowerCase().includes(query) && !member.profileName.toLowerCase().includes(query))
      return [];
    return [{ name: member.label, profile: member.profileName, token: name }];
  });
  if (!matches.length) return;

  return {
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

export type BotCompletion = ReturnType<typeof botMentionCompletion>;
