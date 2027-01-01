import type { SessionSummary } from "../../shared/workbench-session";
import type { DigitalHumanProfileEntry } from "./types";
import { teamSidebarLabels } from "./teamSessions";

export type BotThread = {
  row: SessionSummary;
  /** Only a verified participant Session gets the group source label. */
  group?: string;
};

export type Contact = {
  id: string;
  label: string;
  profile?: DigitalHumanProfileEntry;
  threads: BotThread[];
  tone?: number;
  portrait?: { roster: string[]; lead: string };
  current?: BotThread;
};

export type BotGroup = {
  row: SessionSummary;
  label: string;
  people: { id: string; label: string; row: SessionSummary }[];
};

function identity(row: SessionSummary) {
  return row.profileChoice
    ? row.profileChoice.kind === "profile"
      ? row.profileChoice.name
      : undefined
    : row.workspaceProfile;
}

/** One project's authorized directory only. Looking up a contact never opens
 * a worker's group context in place of a personal conversation. */
export function botDirectory(
  sessions: readonly SessionSummary[],
  profiles: readonly DigitalHumanProfileEntry[],
  activeId: string | null,
  recentDirect?: ReadonlyMap<string, string>,
) {
  const visible = sessions.filter((row) => !row.archived && !row.directory?.parentSessionId);
  const labels = teamSidebarLabels(visible, profiles);
  const groups: BotGroup[] = [];
  const contacts = new Map<string, Contact>();
  const names = new Map<string, number>();
  for (const p of profiles) names.set(p.label, (names.get(p.label) ?? 0) + 1);
  for (const profile of profiles) {
    contacts.set(profile.name, {
      id: profile.name,
      label: names.get(profile.label)! > 1 ? profile.label + " · " + profile.name : profile.label,
      profile,
      threads: [],
    });
  }
  const byLaunch = new Map<string, BotGroup>();
  for (const row of visible) {
    const label = labels.get(row.id);
    if (!label?.lead) continue;
    const group: BotGroup = {
      row,
      label: label.name + (label.ordinal ? " #" + label.ordinal : ""),
      people: [{ id: identity(row) ?? row.id, label: label.role, row }],
    };
    byLaunch.set((row.teamId ?? row.teamView?.launchId)!, group);
    groups.push(group);
  }
  let active: Contact | undefined;
  const personal: SessionSummary[] = [];
  for (const row of visible) {
    const member = labels.get(row.id);
    if (member?.lead) continue;
    const id = identity(row);
    const group = member && byLaunch.get((row.teamId ?? row.teamView?.launchId)!);
    if (group && member) group.people.push({ id: id ?? row.id, label: member.role, row });
    if (!id) {
      if (!group && !row.teamId && !row.teamView) personal.push(row);
      continue;
    }
    // An unverified, partial group never becomes the default private chat.
    if (!group && (row.teamId || row.teamView)) continue;
    const contact: Contact = contacts.get(id) ?? { id, label: member?.role ?? id, threads: [] };
    contacts.set(id, contact);
    if (row.id === activeId) active = contact;
    contact.threads.push({ row, group: group?.label });
  }
  // A directory sorts by activity. Keep composite avatars still as people reply.
  groups.sort((a, b) => a.row.createdAt - b.row.createdAt || a.row.id.localeCompare(b.row.id));
  for (const group of groups) {
    const [lead, ...members] = group.people;
    const order = group.row.teamView?.roster.map((p) => p.sessionId);
    members.sort((a, b) =>
      order
        ? order.indexOf(a.row.id) - order.indexOf(b.row.id)
        : a.row.createdAt - b.row.createdAt || a.row.id.localeCompare(b.row.id),
    );
    group.people = [lead!, ...members];
    const portrait = { roster: group.people.map((m) => m.id), lead: lead!.id };
    for (const person of group.people) {
      const contact = contacts.get(person.id);
      if (contact && !contact.portrait) contact.portrait = portrait;
    }
  }
  const people = [...contacts.values()];
  for (const [index, contact] of people.entries()) {
    // Use a short, stable seat list for people without a group portrait.
    if (!contact.portrait) contact.tone = index;
    contact.threads.sort((a, b) => b.row.updatedAt - a.row.updatedAt);
    contact.current =
      contact.threads.find((thread) => thread.row.id === activeId) ??
      contact.threads.find(
        (thread) => !thread.group && thread.row.id === recentDirect?.get(contact.id),
      ) ??
      contact.threads.find((thread) => !thread.group && thread.row.source !== "automation");
  }
  const recent = (a?: SessionSummary, b?: SessionSummary) =>
    Number(!!b?.pinned) - Number(!!a?.pinned) || (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0);
  groups.sort((a, b) => recent(a.row, b.row));
  people.sort((a, b) => recent(a.current?.row, b.current?.row));
  return { groups, people, active, personal };
}

export type BotDirectory = ReturnType<typeof botDirectory>;

export function filterBots(
  directory: BotDirectory,
  filter: "all" | "groups" | "people",
  query: string,
) {
  const search = query.trim().replace(/^@/, "").toLocaleLowerCase();
  const match = (value?: string) => value?.toLocaleLowerCase().includes(search);
  return {
    groups:
      filter === "people"
        ? []
        : directory.groups.filter(
            (group) =>
              !search ||
              match(group.label) ||
              group.people.some((actor) => match(actor.label) || match(actor.id)),
          ),
    people:
      filter === "groups"
        ? []
        : directory.people.flatMap((contact) => {
            if (
              !search ||
              match(contact.label) ||
              match(contact.id) ||
              match(contact.profile?.description)
            )
              return [contact];
            const thread = contact.threads.find((item) => match(item.row.title));
            return thread ? [{ ...contact, current: thread }] : [];
          }),
  };
}

/** A selected chat stays accessible even if it is older than the first page. */
export function botPage<T>(matches: T[], limit: number, active: (item: T) => boolean) {
  const shown = matches.slice(0, limit);
  const current = matches.find(active);
  if (current && !shown.includes(current)) shown.push(current);
  return shown;
}

export function chatTime(at: number, lang: string, full = false) {
  const stamp = new Date(at);
  const today = new Date();
  const date = full || stamp.toDateString() !== today.toDateString();
  const time = full || !date;
  return stamp.toLocaleString(lang === "zh" ? "zh-CN" : "en-GB", {
    ...(date && {
      year: stamp.getFullYear() !== today.getFullYear() ? "numeric" : undefined,
      month: "numeric",
      day: "numeric",
    }),
    ...(time && { hour: "2-digit", minute: "2-digit", hour12: false }),
  });
}
