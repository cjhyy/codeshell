import {
  DIGITAL_HUMAN_TEAM_MEMBER_MAX,
  DIGITAL_HUMAN_TEAM_NAME_LIMIT,
  editTeamMentions,
  profileMentionRoster,
  teamMentions,
  teamMentionCompletion,
  type BotCatalog,
  type BotContact,
  type BotGroup,
  type BotStart,
  type BotTemplate,
  type SessionDirectoryEntry,
} from "@cjhyy/code-shell-core/session-v2";
import type { KnownTeamRun, TeamScope } from "../session/client.js";
import { teamRunLine } from "./teamWords.js";

export type BotPerson = { name: string; label: string; tone?: number };
export type BotTask = BotPerson & {
  row: SessionDirectoryEntry;
};
export type PendingBotChat = { start: BotStart; key: string; at: number; preview: string };
export type BotChat = {
  /** Group work gets an explicit link back to its lead. It never enters
   * the same person's private chat history. */
  parentGroup?: { sessionId: string; title: string };
  tasks?: BotTask[];
  leadOnly?: true;
  activityHidden?: boolean;
  toggleActivity?(): void;
  key: string;
  kind: "direct" | "group";
  title: string;
  people: BotPerson[];
  receipts?: {
    leadSessionId: string;
    roster: { sessionId: string; profileName: string; label: string }[];
  };
  /** The Host's record of the open group. Null: none that can be verified. */
  run?: KnownTeamRun;
  description?: string;
  row?: SessionDirectoryEntry;
  history: SessionDirectoryEntry[];
  enabled: boolean;
  startOnDesktop?: boolean;
  active: boolean;
  stepCount?: number;
  steps?: string[][];
  preview?: string;
  draft?: BotStart;
  /** Local display only. Empty for attachment-only drafts. */
  draftPreview?: string;
  /** Local draft bucket, never sent as a Session identifier. */
  resumeKey?: string;
  /** Other unsubmitted private chats on this device. */
  localDrafts?: PendingBotChat[];
};

/** Only presentation data for already held messages. No directory rows,
 * drafts, member controls or implicit permission to open a conversation. */
export type BotTranscript = Pick<BotChat, "people" | "receipts" | "run" | "activityHidden">;

/** What places the team's cards in this transcript. A member that has no
 * Session here yet is only named by the public roster. */
export function botTeam(
  chat?: Pick<BotTranscript, "people" | "receipts" | "run">,
): TeamScope | undefined {
  if (!chat?.receipts) return;
  const { leadSessionId, roster } = chat.receipts;
  const people = chat.people.map(({ name, label }) => ({ profileName: name, label }));
  return { leadSessionId, roster: [...roster, ...people], run: chat.run };
}
export type BotFilter = "all" | "direct" | "group";
export type BotDraft = {
  sessionId: string;
  projectId: string;
  start: BotStart;
  /** The local display name survives a catalog refresh. Never part of bot input. */
  title?: string;
};
export const botNameLimit = DIGITAL_HUMAN_TEAM_NAME_LIMIT;
export const botSize = DIGITAL_HUMAN_TEAM_MEMBER_MAX;
export const templateChoice = (
  { id, revision, members }: BotTemplate,
  contacts: readonly BotContact[],
  leadOnly = false,
): BotStart => ({
  ...(leadOnly && { leadOnly: true as const }),
  kind: "team",
  id,
  revision,
  expectedLabels: members.map((id) => contacts.find((p) => p.name === id)?.label ?? id),
});

/** Only navigate to already listed Session rows. A request belongs to
 * the member's own Session, so never render decision controls on a preview. */
export function botPending(row?: SessionDirectoryEntry) {
  return (row?.pendingApprovals ?? 0) + (row?.pendingQuestions ?? 0);
}

export function botWaiting(chat: BotChat) {
  return chat.tasks?.filter((task) => botPending(task.row) > 0) ?? [];
}

/** Waiting members with a request that this chat does not show, so it has to
 * lead to their own chats. `held`: the requests this page has, shown or not. */
export function botOwnRequests(chat: BotChat, held: readonly MemberRequest[]) {
  return botWaiting(chat).filter(
    ({ row }) =>
      botPending(row) >
      held.filter((a) => a.sessionId === row.sessionId && relayRequest(chat, a)).length,
  );
}

/** A waiting request as its producer announced it. */
export type MemberRequest = { sessionId?: string; assignment?: { teamId: string } };

/** The member whose request the lead's chat shows: one of a run that carries
 * out this lead's assignment. The member's own turns stay in its own chat. An
 * older Host never says so, and then every request stays there. This only
 * places a card. The Host proves the run before it takes an answer. */
export function relayRequest(chat: BotChat | undefined, request: MemberRequest) {
  return request.assignment?.teamId === chat?.row?.team?.id
    ? relayMember(chat, request.sessionId)
    : undefined;
}

/** A team name or profile match cannot route a prompt. Use only the
 * validated open group and its registered, authorized member Sessions. */
export function relayMember(chat: BotChat | undefined, sessionId?: string) {
  const lead = chat?.row;
  if (
    !sessionId ||
    !chat?.active ||
    !chat.leadOnly ||
    !lead ||
    lead.team?.role !== "lead" ||
    chat.receipts?.leadSessionId !== lead.sessionId
  )
    return;
  return chat.tasks?.find(
    ({ row }) =>
      row.sessionId === sessionId &&
      row.team?.role === "member" &&
      row.team.id === lead.team?.id &&
      row.hostId === lead.hostId &&
      row.projectId === lead.projectId &&
      row.archivedAt === undefined &&
      chat.receipts?.roster.some((actor) => actor.sessionId === sessionId),
  );
}

/** Keep only one short line for the list, never filenames or attachment data. */
export function botDraftPreview(text: string) {
  const line = text.trim().replace(/\s+/gu, " ");
  const first = /^.{0,48}/u.exec(line)![0];
  return first.length === line.length ? first : first + "…";
}

/** The same list caption and pending count in the browser and on a phone.
 * A lead can be idle while a member is still replying. */
export function botListInfo(chat: BotChat, t: (zh: string, en: string) => string) {
  const pending =
    botPending(chat.row) + (chat.tasks?.reduce((sum, task) => sum + botPending(task.row), 0) ?? 0);
  const running =
    !pending &&
    (chat.row?.runState === "running" ||
      !!chat.tasks?.some((task) => task.row.runState === "running"));
  const hasDraft =
    chat.draftPreview !== undefined || !!(chat.resumeKey || chat.localDrafts?.length);
  const caption = (preview: string) => ({ pending, running, hasDraft, preview });
  if (chat.draft && !chat.enabled) {
    if (chat.resumeKey) {
      const hint = t("暂不可发送", "Sending unavailable");
      return caption(chat.draftPreview ? hint + " · " + chat.draftPreview : hint);
    }
    return caption(t("等待确认收件人", "Checking recipients"));
  }
  if (chat.startOnDesktop && !chat.row)
    return caption(t("请在桌面端发起单聊", "Start a direct chat on desktop"));
  if (pending) return caption(t("等待你处理", "Needs your attention"));
  if (running) return caption(t("正在回复…", "Replying…"));
  if (chat.draftPreview !== undefined) return caption(chat.draftPreview || t("附件", "Attachment"));
  if (chat.draft) return caption(t("新对话", "New chat"));
  return caption(
    chat.preview ||
      chat.description ||
      (chat.kind === "group"
        ? chat.people.map((p) => p.label).join(" · ")
        : "@" + chat.people[0]?.name),
  );
}

/** The lead's own turn can already be parked. Count requests, not people. */
export function botTeamStatus(chat: BotChat, t: (zh: string, en: string) => string) {
  if (!chat.leadOnly) return;
  const { pending, running } = botListInfo(chat, t);
  if (pending) return { pending, text: pending + t(" 项待处理", " pending") };
  if (running) return { pending, text: t("协作中", "Working") };
}

export function botMemberChat(chats: readonly BotChat[], activeId?: string): BotChat | undefined {
  if (!activeId) return;
  for (const group of chats) {
    const peer = group.tasks?.find((task) => task.row.sessionId === activeId);
    if (!peer || !group.row) continue;
    const { name, label, row } = peer;
    return {
      key: "task:" + activeId,
      kind: "direct",
      parentGroup: { sessionId: group.row.sessionId, title: group.title },
      title: chats.find((c) => c.kind === "direct" && c.people[0]?.name === name)?.title ?? label,
      people: [group.people.find((p) => p.name === name) ?? { name, label }],
      row,
      history: [],
      enabled: true,
      active: true,
    };
  }
}

/** Keep two destinations per member distinct. A contact always opens
 * privately. A task opens only its listed address within the active group.
 * The workflow is the announced sequence, not an inferred progress bar. */
export function groupInfo(
  chat: BotChat,
  chats: readonly BotChat[],
  unavailable: readonly string[],
  t: (zh: string, en: string) => string,
) {
  const names = contactLabels(chat.people);
  const members = chat.people.map((person, index) => {
    const direct = chats.find(
      (c) => c.kind === "direct" && c.people[0]?.name === person.name && (c.enabled || c.row),
    );
    const label = names.get(person.name) ?? person.label;
    const role = !index
      ? t("团长", "Lead")
      : unavailable.includes(person.name)
        ? t("不可用", "Unavailable")
        : "";
    return { person, direct, label, role };
  });
  const steps = chat.steps?.map((step) =>
    step.map((id) => names.get(id) ?? id).join(t("、", ", ")),
  );
  const tasks = members.flatMap(({ person, label }) => {
    const row = chat.tasks?.find((task) => task.name === person.name)?.row;
    if (!row || unavailable.includes(person.name)) return [];
    const status = row.pendingApprovals
      ? t("等待审批", "Needs approval")
      : row.pendingQuestions
        ? t("等待回答", "Needs an answer")
        : row.runState === "running"
          ? t("正在回复…", "Replying…")
          : row.runState === "waiting"
            ? t("等待中", "Waiting")
            : row.runState === "failed"
              ? t("任务失败", "Failed")
              : t("查看记录", "View history");
    return [{ person, label, row, status, waiting: !!botPending(row) }];
  });
  const finished = (chat.run && chat.run.steps?.finished) || 0;
  return { members, steps, tasks, finished, progress: teamRunLine(chat.run, chat.steps, t) };
}

/** A template is usable only while the exact reviewed version exists. */
export function canStartBot(start: BotStart, catalog: BotCatalog) {
  const available = (name: string) =>
    catalog.contacts.find((c) => c.name === name && !c.startOnDesktop);
  if (start.kind === "direct") return !!available(start.profile);
  const members =
    start.kind === "group"
      ? start.members
      : catalog.teams.find((t) => t.id === start.id && t.revision === start.revision)?.members;
  const labels = start.expectedLabels;
  return (
    !!members &&
    (!labels || labels.length === members.length) &&
    members.every((name, i) => {
      const person = available(name);
      return !!person && (!labels || person.label === labels[i]);
    })
  );
}

export function groupChoice(
  title: string,
  picks: string[],
  lead: string,
  contacts: BotContact[],
  leadOnly = false,
): BotStart | undefined {
  const members = Array.from(new Set(picks));
  if (members.length < 2 || members.length > botSize || !members.includes(lead)) return;
  const labels = new Map(contacts.filter((c) => !c.startOnDesktop).map((c) => [c.name, c.label]));
  if (members.some((name) => !labels.has(name))) return;
  const name =
    title.trim() ||
    members
      .map((name) => labels.get(name))
      .join("、")
      .slice(0, botNameLimit);
  if (name && name.length <= botNameLimit)
    return {
      kind: "group",
      ...(leadOnly && { leadOnly: true as const }),
      members,
      lead,
      name,
      expectedLabels: members.map((id) => labels.get(id)!),
    };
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
  unavailable,
  excerpt,
}: {
  catalog: BotCatalog;
  rows: readonly SessionDirectoryEntry[];
  hostId: string;
  projectId: string;
  activeId?: string;
  draft?: BotDraft;
  group?: BotGroup;
  unavailable?: readonly string[];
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
  const contacts = new Map(withBotTones(catalog.contacts).map((c) => [c.name, c]));
  const titles = contactLabels(catalog.contacts);
  const person = (name: string): BotPerson => {
    const contact = contacts.get(name);
    return { name, label: contact?.label ?? name, tone: contact?.tone };
  };
  const direct = new Map<string, SessionDirectoryEntry[]>();
  const participants = new Map<string, BotTask[]>();
  const leads = new Map<string, number>();
  for (const row of visible)
    if (row.team?.role === "lead") leads.set(row.team.id, (leads.get(row.team.id) ?? 0) + 1);
  for (const name of contacts.keys()) direct.set(name, []);
  for (const row of visible) {
    const name = profile(row);
    if (!name) continue;
    if (row.team) {
      if (
        row.team.role === "member" &&
        row.source.runtime === "native" &&
        row.source.origin !== "automation" &&
        leads.get(row.team.id) === 1
      ) {
        const list = participants.get(row.team.id) ?? [];
        list.push({ ...person(name), row });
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
  // Keep the draft editable if a new catalog is loading or a contact
  // disappeared. The old selection must never become a plain Session send.
  if (start?.kind === "direct" && !direct.has(start.profile)) direct.set(start.profile, []);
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
      title: titles.get(name) ?? (pending ? draft?.title : undefined) ?? name,
      people: [person(name)],
      description: contacts.get(name)?.description,
      history,
      row,
      enabled: contacts.has(name) && !contacts.get(name)?.startOnDesktop,
      startOnDesktop: contacts.get(name)?.startOnDesktop,
      active: !!current || pending,
      preview: row && (excerpt?.(row) || (row.titleSource !== "sessionId" ? row.title : undefined)),
      draft: pending ? start : undefined,
    });
  }
  for (const row of visible) {
    if (row.team?.role !== "lead") continue;
    const lead = profile(row);
    const active = row.sessionId === activeId;
    const peers = participants.get(row.team.id) ?? [];
    const tasks = peers.filter(
      (peer) =>
        peer.name !== lead &&
        peers.filter((p) => p.name === peer.name).length === 1 &&
        (!active ||
          !group ||
          (!unavailable?.includes(peer.name) &&
            group.roster.slice(1).some((p) => p.profileName === peer.name))),
    );
    const roster =
      active && group
        ? group.roster.map(({ profileName, label }) => ({ ...person(profileName), label }))
        : [
            ...(lead ? [person(lead)] : []),
            ...tasks
              .map(({ name, label, tone }) => ({ name, label, tone }))
              .sort((a, b) => a.name.localeCompare(b.name)),
          ];
    chats.push({
      key: "group:" + row.sessionId,
      tasks,
      ...(active && group?.leadOnly && { leadOnly: group.leadOnly }),
      kind: "group",
      row,
      title: row.titleSource !== "custom" && active && group ? group.name : row.title,
      people: withBotTones(roster),
      history: [row],
      enabled: true,
      active,
      receipts:
        lead && active && group && group.roster[0]?.profileName === lead
          ? {
              leadSessionId: row.sessionId,
              roster: group.roster.flatMap((actor, index) => {
                if (!index) return [{ ...actor, sessionId: row.sessionId }];
                const task = tasks.find((p) => p.name === actor.profileName);
                return task ? [{ ...actor, sessionId: task.row.sessionId }] : [];
              }),
            }
          : undefined,
      stepCount: active ? group?.steps?.length : undefined,
      steps: active ? group?.steps : undefined,
      preview: excerpt?.(row),
    });
  }
  if (start && start.kind !== "direct") {
    const team =
      start.kind === "group"
        ? start
        : catalog.teams.find((t) => t.id === start.id && t.revision === start.revision);
    chats.push({
      key: "group:" + activeId,
      ...(start.leadOnly && { leadOnly: start.leadOnly }),
      kind: "group",
      title: team?.name ?? draft?.title ?? "Bot",
      people: team
        ? withBotTones([team.lead, ...team.members.filter((p) => p !== team.lead)].map(person))
        : [],
      stepCount: team && "stepCount" in team ? team.stepCount : undefined,
      history: [],
      enabled: canStartBot(start, catalog),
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
  if (chat.kind !== "group" || chat.leadOnly || chat.stepCount || chat.people.length < 2) return;
  const team = profileMentionRoster(
    chat.people.map(({ name, label }) => ({ profileName: name, label })),
  );
  const { roster } = team;
  const selection = teamMentions(team, text);
  const visible = roster.slice(1).filter((p) => !unavailable.includes(p.profileName));
  const peers = chat.people.slice(1);
  const selected = selection?.members.map((m) => m.profileName) ?? [];
  return {
    peers,
    selected,
    missing: selected.some((id) => unavailable.includes(id)),
    ambiguous: !!selection?.ambiguous,
    suggest(at: number) {
      return teamMentionCompletion(team, visible, text, at, selection);
    },
    commit(picked: string[]) {
      return editTeamMentions(team, text, visible, new Set(picked));
    },
  };
}

export type BotMentionChoice = NonNullable<ReturnType<typeof chatMentions>>;

export const avatarPalette = [
  ["#d5e9e6", "#17695d"],
  ["#e8e1f8", "#694299"],
  ["#fae3d0", "#924e22"],
  ["#d5eef4", "#145770"],
  ["#f6dee7", "#994763"],
  ["#dceafe", "#285399"],
  ["#faeaca", "#805510"],
  ["#e3ebcd", "#4a621f"],
] as const;
function toneIndex(name: string) {
  let index = 0;
  for (const c of name) index = (index * 31 + c.charCodeAt(0)) >>> 0;
  return index % avatarPalette.length;
}
export function botTone(name: string, tone?: number) {
  return avatarPalette[tone ?? toneIndex(name)]!;
}

/** Reserve a distinct shade per seat, independent of arrival or selection
 * order. Prefer the contact’s colour if it still fits this group. */
export function withBotTones<T extends BotPerson>(people: readonly T[]) {
  const byId = new Map(people.map((p) => [p.name, p.tone ?? toneIndex(p.name)]));
  const used = new Set<number>();
  for (const id of [...byId.keys()].sort()) {
    if (used.size === avatarPalette.length) used.clear();
    let tone = byId.get(id)!;
    while (used.has(tone)) tone = (tone + 1) % avatarPalette.length;
    used.add(tone);
    byId.set(id, tone);
  }
  return people.map((p) => ({ ...p, tone: byId.get(p.name)! }));
}

/** Resolve a receipt only against its own chat. A repeated display name
 * needs an explicit handle both in the bubble and on the routing line. */
export function botSpeaker(
  chat: BotTranscript,
  actor?: { profileName: string; label: string },
): BotPerson | undefined {
  const person = actor ? chat.people.find((p) => p.name === actor.profileName) : chat.people[0];
  if (!person) return;
  const duplicate = chat.people.some((p) => p.name !== person.name && p.label === person.label);
  return duplicate ? { ...person, label: person.label + " · " + person.name } : person;
}
export function botStamp(at: number, locale = "zh-CN") {
  const stamp = new Date(at);
  return stamp.toDateString() === new Date().toDateString()
    ? stamp.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false })
    : stamp.toLocaleDateString(locale, { month: "numeric", day: "numeric" });
}
