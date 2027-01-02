import { expect, test } from "bun:test";
import type { BotCatalog, SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import {
  botListInfo,
  botTeamStatus,
  botDraftPreview,
  canStartBot,
  templateChoice,
  botSpeaker,
  botTone,
  withBotTones,
  botMemberChat,
  botWaiting,
  relayMember,
  relayRequest,
  botOwnRequests,
  chatMentions,
  groupChoice,
  groupInfo,
  matchingChats,
  projectChats,
} from "./botChats.js";

const catalog: BotCatalog = {
  contacts: [
    { name: "lead", label: "负责人" },
    { name: "qa", label: "工程师" },
    { name: "web", label: "工程师" },
  ],
  teams: [
    {
      id: "review",
      name: "上线检查",
      lead: "lead",
      members: ["web", "lead", "qa"],
      revision: "0".repeat(64),
      stepCount: 2,
    },
  ],
};
const source = { hostId: "host", projectId: "one", catalog };
function row(
  sessionId: string,
  name: string,
  lastActivityAt: number,
  extra?: Partial<SessionDirectoryEntry>,
): SessionDirectoryEntry {
  return {
    ...{ hostId: "host", projectId: "one" },
    sessionId,
    createdAt: 1,
    lastActivityAt,
    profileChoice: { kind: "profile", name },
    kind: "work",
    title: "Chat " + sessionId,
    titleSource: "firstMessage",
    settings: {},
    effective: {},
    runState: "idle",
    pendingApprovals: 0,
    pendingQuestions: 0,
    source: { runtime: "native", origin: "desktop" },
    ...extra,
  };
}
const lead = row("group", "lead", 4, { team: { id: "team.one", role: "lead" } });
const member = row("member", "web", 5, { team: { id: "team.one", role: "member" } });
const group = {
  name: "小组",
  roster: catalog.contacts.map((c) => ({ profileName: c.name, label: c.label })),
};

test("only an active lead can relay a confirmed member, and never shows a mention picker", () => {
  const chats = projectChats({
    ...source,
    rows: [lead, member],
    activeId: "group",
    group: { ...group, leadOnly: true },
  });
  const current = chats.find((chat) => chat.active)!;
  expect(current.leadOnly).toBe(true);
  expect(chatMentions(current, "@web ", [])).toBeUndefined();
  expect(relayMember(current, "member")?.name).toBe("web");
  expect(relayMember(current, "group")).toBeUndefined();
  for (const change of [{ active: false }, { leadOnly: undefined }, { receipts: undefined }])
    expect(relayMember({ ...current, ...change }, "member")).toBeUndefined();
  for (const change of [
    { projectId: "two" },
    { hostId: "other" },
    { archivedAt: 9 },
    { team: { id: "team.two", role: "member" as const } },
  ]) {
    const tasks = [{ ...current.tasks![0]!, row: { ...member, ...change } }];
    expect(relayMember({ ...current, tasks }, "member")).toBeUndefined();
  }
  expect(templateChoice(catalog.teams[0]!, catalog.contacts, true)).toMatchObject({
    leadOnly: true,
  });
  expect(groupChoice("小组", ["lead", "web"], "lead", catalog.contacts, true)).toMatchObject({
    leadOnly: true,
  });
});

test("the lead's chat shows a member's request only for this team's assignment", () => {
  const waiting = { ...member, pendingApprovals: 1, pendingQuestions: 1 };
  const chat = projectChats({
    ...source,
    rows: [lead, waiting],
    activeId: "group",
    group: { ...group, leadOnly: true },
  }).find((entry) => entry.active)!;
  const assigned = { sessionId: "member", assignment: { teamId: "team.one" } };
  expect(relayRequest(chat, assigned)?.name).toBe("web");
  // A turn of its own, as every request of an older Host, or another team's run.
  expect(relayRequest(chat, { sessionId: "member" })).toBeUndefined();
  for (const change of [{ sessionId: "other" }, { assignment: { teamId: "team.two" } }])
    expect(relayRequest(chat, { ...assigned, ...change })).toBeUndefined();
  for (const other of [undefined, { ...chat, leadOnly: undefined }, { ...chat, row: undefined }])
    for (const request of [assigned, { sessionId: "member" }])
      expect(relayRequest(other, request)).toBeUndefined();

  // The chat leads to the member while it has a request that is not shown here.
  const own = (...held: object[]) => botOwnRequests(chat, held).map((task) => task.row.sessionId);
  expect(own()).toEqual(["member"]);
  expect(own(assigned)).toEqual(["member"]);
  expect(own(assigned, assigned)).toEqual([]);
  // The Hub page also holds the one it does not show here.
  expect(own(assigned, { sessionId: "member" })).toEqual(["member"]);
  expect(own({ sessionId: "other" }, { sessionId: "other" })).toEqual(["member"]);
});

test("a private chat never opens a delegate, a child, a different host or another project", () => {
  const rows = [
    lead,
    member,
    row("old", "web", 1),
    row("current", "web", 2),
    row("child", "web", 3, { parentSessionId: "other" }),
    row("private", "web", 8, { projectId: "two" }),
    row("revoked", "qa", 9, { hostId: "host2" }),
    row("gone", "qa", 8, { archivedAt: 8 }),
  ];
  const seen: string[] = [];
  const chats = projectChats({
    ...source,
    rows,
    activeId: "group",
    group,
    excerpt: (r) => {
      seen.push(r.sessionId);
      return "Hello";
    },
  });
  expect(chats.map((c) => c.key)).toEqual([
    "group:group",
    "direct:web",
    "direct:lead",
    "direct:qa",
  ]);
  const web = chats[1]!;
  expect(web.history.map((r) => r.sessionId)).toEqual(["current", "old"]);
  expect(web.title).toBe("工程师 · web");
  expect(seen.sort()).toEqual(["current", "group"]);
  expect(chats[0]!.people.map((p) => p.name)).toEqual(["lead", "qa", "web"]);
  expect(chats[0]!.receipts?.roster.map((r) => r.sessionId)).toEqual(["group", "member"]);
  expect(matchingChats(chats, "direct", "@WEB").map((c) => c.key)).toEqual(["direct:web"]);
  expect(chats[0]!.title).toBe("小组");
  expect(
    projectChats({ ...source, rows, activeId: "old" }).find((c) => c.active)?.row?.sessionId,
  ).toBe("old");
});

test("a draft has no authority outside its own conversation and project", () => {
  const draft = {
    sessionId: "draft",
    projectId: "one",
    start: { kind: "direct" as const, profile: "web" },
  };
  const options = { ...source, rows: [member, row("saved", "web", 2)], draft };
  const active = projectChats({ ...options, activeId: "draft" }).find((c) => c.active);
  expect(active?.draft).toEqual(draft.start);
  expect(active?.row).toBeUndefined();
  expect(
    projectChats({ ...options, activeId: "saved" }).find((c) => c.active)?.draft,
  ).toBeUndefined();
  expect(
    projectChats({ ...options, projectId: "two", activeId: "draft" }).some((c) => c.active),
  ).toBe(false);
});

test("a draft retains the exact member labels used to compose its first message", () => {
  const manual = groupChoice("交叉测试", ["qa", "lead", "web"], "lead", catalog.contacts)!;
  const template = templateChoice(catalog.teams[0]!, catalog.contacts);
  const changed = {
    ...catalog,
    contacts: catalog.contacts.map((c) => (c.name === "web" ? { ...c, label: "前端" } : c)),
  };
  for (const start of [manual, template]) {
    expect(canStartBot(start, catalog)).toBe(true);
    expect(canStartBot(start, { ...catalog, contacts: [...catalog.contacts].reverse() })).toBe(
      true,
    );
    expect(canStartBot(start, changed)).toBe(false);
  }
});

test("the preview uses the Host mention grammar, supports multiple people and preserves unavailable mentions", () => {
  const start = groupChoice("", ["qa", "web", "lead"], "lead", catalog.contacts)!;
  const draft = { sessionId: "draft", projectId: "one", start };
  const chat = projectChats({ ...source, rows: [], activeId: "draft", draft })[0]!;
  expect(chat.people[0]?.name).toBe("lead");
  expect(chatMentions(chat, "@工程师 看一下", [])?.ambiguous).toBe(true);
  expect(chatMentions(chat, "请 @工程师 看一下", [])?.commit(["web"])).toBe(
    "请 @工程师·web 看一下",
  );
  expect(chatMentions(chat, "请 @web 检查", [])?.selected).toEqual(["web"]);
  expect(chatMentions(chat, "请@web，复核", [])?.selected).toEqual(["web"]);
  expect(chatMentions(chat, "请＠工程师，复核", [])?.commit(["web"])).toBe("请@工程师·web，复核");
  expect(chatMentions(chat, "请＠", [])?.commit(["web"])).toBe("请 @工程师·web ");
  const text = chatMentions(chat, "检查 @", [])!.commit(["qa", "web"]);
  expect(text).toBe("检查 @工程师·qa @工程师·web ");
  const selection = chatMentions(chat, text, ["web"])!;
  expect(selection.selected).toEqual(["qa", "web"]);
  expect(selection.missing).toBe(true);
  expect(chatMentions(chat, text, [])?.missing).toBe(false);
  expect(selection.commit([])).toBe("检查 @工程师·web ");
  expect(groupChoice("", ["web", "web"], "web", catalog.contacts)).toBeUndefined();
  expect(groupChoice("", ["web", "missing"], "web", catalog.contacts)).toBeUndefined();
  expect(groupChoice("", ["web", "qa"], "lead", catalog.contacts)).toBeUndefined();
  const workflow = projectChats({
    ...source,
    rows: [],
    activeId: "draft",
    draft: { ...draft, start: { kind: "team", id: "review", revision: "0".repeat(64) } },
  })[0]!;
  expect(chatMentions(workflow, "", [])).toBeUndefined();
});

test("a pending group request opens only its listed member, never a private chat or a duplicate", () => {
  const pending = { ...member, pendingQuestions: 1 };
  const privateRow = row("private", "web", 6);
  const extra = { ...pending, sessionId: "other", pendingApprovals: 1 };
  const listed = [lead, pending, privateRow];
  const chats = projectChats({ ...source, activeId: "group", group, rows: listed });
  const room = chats.find((c) => c.kind === "group")!;
  expect(botWaiting(room).map((task) => task.row.sessionId)).toEqual(["member"]);
  expect(botMemberChat(chats, "member")).toMatchObject({
    row: pending,
    history: [],
    parentGroup: { title: "小组", sessionId: "group" },
  });
  expect(botMemberChat(chats, "private")).toBeUndefined();
  expect(chats.find((c) => c.key === "direct:web")?.history).toEqual([privateRow]);
  for (const options of [
    { rows: [...listed, extra] },
    { rows: [lead, { ...pending, archivedAt: 10 }] },
    { rows: [lead, { ...pending, hostId: "other" }] },
    { rows: [...listed, { ...lead, sessionId: "other-lead" }] },
    { rows: listed, unavailable: ["web"] },
  ]) {
    const hidden = projectChats({ ...source, activeId: "group", group, ...options });
    expect(botMemberChat(hidden, "member")).toBeUndefined();
    expect(botWaiting(hidden.find((c) => c.kind === "group")!)).toHaveLength(0);
  }
});

test("a local draft has a bounded one-line caption without splitting a surrogate pair", () => {
  expect(botDraftPreview("  one\n   two\t   三 ")).toBe("one two 三");
  expect(botDraftPreview("中".repeat(47) + "📌四")).toBe("中".repeat(47) + "📌…");
  const [chat] = projectChats({ ...source, rows: [lead] });
  const t = (_zh: string, en: string) => en;
  expect(botListInfo({ ...chat!, draftPreview: "" }, t)).toMatchObject({
    hasDraft: true,
    preview: "Attachment",
  });
  expect(botListInfo({ ...chat!, draftPreview: "pending" }, t).preview).toBe("pending");
});

test("a group's caption includes its live member work without losing the draft marker", () => {
  const t = (_zh: string, en: string) => en;
  const [chat] = projectChats({ ...source, rows: [lead, { ...member, runState: "running" }] });
  expect(botListInfo({ ...chat!, draftPreview: "later" }, t)).toMatchObject({
    pending: 0,
    running: true,
    hasDraft: true,
    preview: "Replying…",
  });
  expect(botTeamStatus(chat!, t)).toBeUndefined();
  expect(botTeamStatus({ ...chat!, leadOnly: true }, t)).toEqual({
    pending: 0,
    text: "Working",
  });
  const [waiting] = projectChats({
    ...source,
    rows: [
      { ...lead, pendingApprovals: 1 },
      { ...member, pendingQuestions: 2, runState: "running" },
    ],
  });
  expect(botListInfo(waiting!, t)).toMatchObject({
    pending: 3,
    running: false,
    preview: "Needs your attention",
  });
  expect(botTeamStatus({ ...waiting!, leadOnly: true }, t)).toEqual({
    pending: 3,
    text: "3 pending",
  });
});

test("desktop-only contacts explain how to start while keeping existing private history", () => {
  const contacts = [
    ...catalog.contacts,
    { name: "other", label: "设计", startOnDesktop: true as const },
  ];
  const data = { ...source, catalog: { ...catalog, contacts } };
  const find = (rows: SessionDirectoryEntry[]) =>
    projectChats({ ...data, rows }).find((chat) => chat.key === "direct:other")!;
  expect(groupChoice("体验", ["lead", "other"], "lead", contacts)).toBeUndefined();
  expect(find([]).enabled).toBe(false);
  expect(botListInfo(find([]), (_zh, en) => en).preview).toMatch(/desktop/);
  const existing = find([row("existing", "other", 42)]);
  expect(existing.row?.sessionId).toBe("existing");
  expect(botListInfo(existing, (_zh, en) => en).preview).toBe("Chat existing");
});

test("the eight seats stay distinct and same-name receipts do not conflate two members", () => {
  const actors = ["qa", "web", "lead", "design", "ops", "docs", "review", "support"].map(
    (name) => ({
      name,
      label: name === "qa" || name === "web" ? "工程师" : name,
    }),
  );
  const people = withBotTones(actors);
  expect(withBotTones([...actors].reverse()).reverse()).toEqual(people);
  expect(new Set(people.map(({ name, tone }) => botTone(name, tone)[0])).size).toBe(8);
  expect(botSpeaker({ people }, { profileName: "qa", label: "工程师" })).toEqual({
    ...people[0],
    label: "工程师 · qa",
  });
  expect(botSpeaker({ people }, { profileName: "unknown", label: "工程师" })).toBeUndefined();
  expect(botSpeaker({ people }, { profileName: "web", label: "工程师" })?.label).toBe(
    "工程师 · web",
  );
  expect(botSpeaker({ people }, { profileName: "lead", label: "lead" })?.label).toBe("lead");
});

test("group details separate contact chats and their actual tasks, and show only the announced order", () => {
  const chats = projectChats({
    ...source,
    activeId: "group",
    rows: [lead, member, row("private", "web", 2)],
    group: { ...group, steps: [["qa", "web"], ["web"]] },
  });
  const active = chats.find((c) => c.active)!;
  const t = (_zh: string, en: string) => en;
  const info = groupInfo(active, chats, [], t);
  expect(info.members.map(({ label }) => label)).toEqual(["负责人", "工程师 · qa", "工程师 · web"]);
  expect(info.members.at(-1)?.direct?.row?.sessionId).toBe("private");
  expect(info.tasks.map(({ row }) => row.sessionId)).toEqual(["member"]);
  expect(info.steps).toEqual(["工程师 · qa, 工程师 · web", "工程师 · web"]);
  expect(groupInfo(active, chats, ["web"], t).tasks).toEqual([]);
});

test("inserting a member at the caret preserves Chinese text and scopes the Host mention", () => {
  const start = groupChoice("", ["qa", "web", "lead"], "lead", catalog.contacts)!;
  const draft = { sessionId: "draft", projectId: "one", start };
  const chat = projectChats({ ...source, rows: [], activeId: "draft", draft })[0]!;
  const suggest = (text: string, at = text.length) => chatMentions(chat, text, [])!.suggest(at);
  const mention = "@工程师·web";
  const result = suggest("请@we复核", "请@we".length)!.pick("web")!;
  expect(result.text).toBe("请 " + mention + " 复核");
  expect(result.text.slice(result.at)).toBe("复核");
  expect(chatMentions(chat, result.text, [])!.selected).toEqual(["web"]);
  expect(suggest("📍请 @ 工单", "📍请 @".length)!.pick("web")?.text).toBe(
    "📍请 " + mention + " 工单",
  );
  expect(suggest("＠前")).toBeUndefined();
  expect(suggest("＠WE")?.pick("web")?.text).toBe(mention + " ");
  expect(suggest("请 @工程师")!.matches).toHaveLength(2);
  expect(suggest("请 @工程师")!.pick("web")?.text).toBe("请 " + mention + " ");
  expect(suggest("请 @工程师")!.pick("lead")).toBeUndefined();
  expect(suggest("请 @，复核", 3)?.pick("web")?.text).toBe("请 " + mention + "，复核");
  expect(suggest("请 @w，请 @qa 复核", 4)?.pick("web")?.text).toBe(
    "请 " + mention + "，请 @qa 复核",
  );
  expect(
    chatMentions(chat, "@", ["web"])!
      .suggest(1)!
      .matches.map((m) => m.profile),
  ).toEqual(["qa"]);
  for (const value of ["@web", mention, "you@we", "lib/@we", "@we/", "他们 @不存在", "请 @ "])
    expect(suggest(value)).toBeUndefined();
  expect(suggest("@web", 2)).toBeUndefined();
});
