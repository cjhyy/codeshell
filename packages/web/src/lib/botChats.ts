import {
  DIGITAL_HUMAN_TEAM_MEMBER_MAX,
  DIGITAL_HUMAN_TEAM_NAME_LIMIT,
  editTeamMentions,
  teamMentions,
  type BotCatalog,
  type BotContact,
  type BotGroup,
  type BotStart,
  type BotTemplate,
  type SessionDirectoryEntry,
} from "@cjhyy/code-shell-core/session-v2";

export type BotPerson = { name: string; label: string };
export type BotChat = {
  key: string;
  kind: "direct" | "group";
  title: string;
  people: BotPerson[];
  receipts?: {
    leadSessionId: string;
    roster: { sessionId: string; profileName: string; label: string }[];
  };
  description?: string;
  row?: SessionDirectoryEntry;
  history: SessionDirectoryEntry[];
  enabled: boolean;
  active: boolean;
  stepCount?: number;
  preview?: string;
  draft?: BotStart;
};

export type BotFilter = "all" | "direct" | "group";
export type BotDraft = { sessionId: string; projectId: string; start: BotStart };
export const botNameLimit = DIGITAL_HUMAN_TEAM_NAME_LIMIT;
export const botSize = DIGITAL_HUMAN_TEAM_MEMBER_MAX;
export const templateChoice = ({ id, revision }: BotTemplate): BotStart => ({
  kind: "team",
  id,
  revision,
});

export function groupChoice(
  title: string,
  picks: string[],
  lead: string,
  contacts: BotContact[],
): BotStart | undefined {
  const members = Array.from(new Set(picks));
  if (members.length < 2 || members.length > botSize || !members.includes(lead)) return;
  const labels = new Map(contacts.map((c) => [c.name, c.label]));
  if (members.some((name) => !labels.has(name))) return;
  const name =
    title.trim() ||
    members
      .map((name) => labels.get(name))
      .join("、")
      .slice(0, botNameLimit);
  if (name && name.length <= botNameLimit) return { kind: "group", members, lead, name };
}

export function contactLabels(contacts: BotContact[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { label } of contacts) {
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  return new Map(
    contacts.map(({ name, label }) => [name, duplicates.has(label) ? label + " · " + name : label]),
  );
}

function profile(row: SessionDirectoryEntry) {
  return row.profileChoice?.kind === "profile" ? row.profileChoice.name : undefined;
}

export function projectChats({
  catalog,
  rows,
  projectId,
  activeId,
  hostId,
  draft,
  group,
  excerpt,
}: {
  catalog: BotCatalog;
  rows: readonly SessionDirectoryEntry[];
  hostId: string;
  projectId: string;
  activeId?: string;
  draft?: BotDraft;
  group?: BotGroup;
  excerpt?: (row: SessionDirectoryEntry) => string | undefined;
}): BotChat[] {
  const visible = rows.filter(
    (row) =>
      row.hostId === hostId &&
      row.projectId === projectId &&
      row.archivedAt === undefined &&
      !row.parentSessionId,
  );
  const chats: BotChat[] = [];
  const contacts = new Map(catalog.contacts.map((c) => [c.name, c]));
  const titles = contactLabels(catalog.contacts);
  const person = (name: string): BotPerson => ({ name, label: contacts.get(name)?.label ?? name });
  const direct = new Map<string, SessionDirectoryEntry[]>();
  const participants = new Map<string, (BotPerson & { sessionId: string })[]>();
  for (const name of contacts.keys()) direct.set(name, []);
  for (const row of visible) {
    const name = profile(row);
    if (!name) continue;
    if (row.team) {
      if (row.team.role === "member") {
        const list = participants.get(row.team.id) ?? [];
        list.push({ ...person(name), sessionId: row.sessionId });
        participants.set(row.team.id, list);
      }
      continue;
    }
    const list = direct.get(name) ?? [];
    list.push(row);
    direct.set(name, list);
  }
  const start =
    draft &&
    draft.sessionId === activeId &&
    draft.projectId === projectId &&
    !visible.some((r) => r.sessionId === draft.sessionId)
      ? draft.start
      : undefined;
  for (const [name, history] of direct) {
    history.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const current = history.find((row) => row.sessionId === activeId);
    const pending = start?.kind === "direct" && start.profile === name;
    const row = pending
      ? undefined
      : (current ??
        history.find((r) => r.source.origin !== "automation" && r.source.runtime === "native"));
    chats.push({
      key: "direct:" + name,
      kind: "direct",
      title: titles.get(name) ?? name,
      people: [person(name)],
      description: contacts.get(name)?.description,
      history,
      row,
      enabled: contacts.has(name),
      active: !!current || pending,
      preview: row && (excerpt?.(row) || (row.titleSource !== "sessionId" ? row.title : undefined)),
      draft: pending ? start : undefined,
    });
  }
  for (const row of visible) {
    if (row.team?.role !== "lead") continue;
    const lead = profile(row);
    const active = row.sessionId === activeId;
    const roster =
      active && group
        ? group.roster.map(({ profileName, label }) => ({ name: profileName, label }))
        : [
            ...(lead ? [person(lead)] : []),
            ...(participants.get(row.team.id) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
          ];
    chats.push({
      key: "group:" + row.sessionId,
      kind: "group",
      row,
      title: row.titleSource !== "custom" && active && group ? group.name : row.title,
      people: roster,
      history: [row],
      enabled: true,
      active,
      receipts:
        lead && active && group && group.roster[0]?.profileName === lead
          ? {
              leadSessionId: row.sessionId,
              roster: group.roster.flatMap((actor, index) => {
                if (!index) return [{ ...actor, sessionId: row.sessionId }];
                const matches = participants
                  .get(row.team!.id)
                  ?.filter((p) => p.name === actor.profileName);
                return matches?.length === 1
                  ? [{ ...actor, sessionId: matches[0]!.sessionId }]
                  : [];
              }),
            }
          : undefined,
      stepCount: active ? group?.steps?.length : undefined,
      preview: excerpt?.(row),
    });
  }
  if (start && start.kind !== "direct") {
    const team =
      start.kind === "group"
        ? start
        : catalog.teams.find((t) => t.id === start.id && t.revision === start.revision);
    if (team)
      chats.push({
        key: "group:" + activeId,
        kind: "group",
        title: team.name,
        people: [team.lead, ...team.members.filter((p) => p !== team.lead)].map(person),
        stepCount: "stepCount" in team ? team.stepCount : undefined,
        history: [],
        enabled: true,
        active: true,
        draft: start,
      });
  }
  return chats.sort(
    (a, b) =>
      Number(!!b.draft) - Number(!!a.draft) ||
      Number(!!b.row?.pinnedAt) - Number(!!a.row?.pinnedAt) ||
      (b.row?.lastActivityAt ?? 0) - (a.row?.lastActivityAt ?? 0),
  );
}

export function matchingChats(chats: BotChat[], filter: BotFilter, query: string) {
  const q = query.trim().replace(/^@/, "").toLocaleLowerCase();
  const has = (s?: string) => s?.toLocaleLowerCase().includes(q);
  return chats.filter(
    (chat) =>
      (filter === "all" || chat.kind === filter) &&
      (!q ||
        has(chat.title) ||
        has(chat.description) ||
        has(chat.preview) ||
        chat.people.some((p) => has(p.label) || has(p.name)) ||
        chat.history.some((row) => has(row.title))),
  );
}

/** Use profile names only as local selection keys. The Host alone knows
 * dormant addresses and resolves the submitted text against its sealed plan. */
export function chatMentions(chat: BotChat, text: string, unavailable: string[]) {
  if (chat.kind !== "group" || chat.stepCount || chat.people.length < 2) return;
  const roster = chat.people.map(({ name, label }) => ({
    profileName: name,
    sessionId: name,
    label,
  }));
  const team = { roster, leadSessionId: roster[0]!.sessionId };
  const selection = teamMentions(team, text);
  const visible = roster.slice(1).filter((p) => !unavailable.includes(p.profileName));
  const peers = chat.people.slice(1);
  return {
    peers,
    selected: selection?.members.map((m) => m.profileName) ?? [],
    ambiguous: !!selection?.ambiguous,
    commit(picked: string[]) {
      const base = picked.length ? text.replace(/(^|\s)@$/u, "$1") : text;
      return editTeamMentions(team, base, visible, new Set(picked));
    },
  };
}

export const avatarPalette = [
  ["#d5e9e6", "#17695d"],
  ["#e8e1f8", "#694299"],
  ["#fae3d0", "#924e22"],
  ["#dce9fb", "#2d5e9b"],
  ["#f6dee7", "#994763"],
  ["#e3ebcd", "#586b26"],
] as const;
export function botTone(name: string) {
  let index = 0;
  for (const c of name) index = (index * 31 + c.charCodeAt(0)) >>> 0;
  return avatarPalette[index % avatarPalette.length]!;
}
export function botStamp(at: number, locale = "zh-CN") {
  const stamp = new Date(at);
  return stamp.toDateString() === new Date().toDateString()
    ? stamp.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false })
    : stamp.toLocaleDateString(locale, { month: "numeric", day: "numeric" });
}
