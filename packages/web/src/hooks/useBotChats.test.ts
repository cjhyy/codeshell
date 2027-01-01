import { expect, test } from "bun:test";
import { act } from "react";
import type { SessionDirectoryEntry, TeamRunView } from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient } from "../session/client.js";
import { flushMicrotasks, renderHook } from "../test-utils/renderHook.js";
import { useBotDraftList } from "./useBotDraftList.js";
import { useBotChats } from "./useBotChats.js";

const hostId = "test-bot-disconnect";
const projectId = "demo";
const member = (name: string, role: "lead" | "member"): SessionDirectoryEntry => ({
  hostId,
  projectId,
  sessionId: name,
  createdAt: 1,
  lastActivityAt: 2,
  profileChoice: { kind: "profile", name },
  team: { id: "team.one", role },
  kind: "work",
  title: "评审",
  titleSource: "custom",
  settings: {},
  effective: {},
  runState: "idle",
  pendingApprovals: 0,
  pendingQuestions: 0,
  source: { origin: "desktop", runtime: "native" },
});
const rows = [member("owner", "lead"), member("web", "member")];

/** The part of a client that a TeamRunWatch uses. */
function teamRecord() {
  const open = new Set<string>();
  const observers = new Set<() => void>();
  let run: TeamRunView | null | undefined;
  let answer: () => Promise<TeamRunView | null> = async () => null;
  const port = {
    knownTeamRun: () => run,
    teamRun: async () => {
      run = await answer();
      for (const notify of observers) notify();
      return run;
    },
    observe(notify: () => void) {
      observers.add(notify);
      return () => void observers.delete(notify);
    },
    observeTeam({ sessionId }: SessionDirectoryEntry, notify: () => void) {
      open.add(sessionId);
      updates.add(notify);
      return () => {
        open.delete(sessionId);
        updates.delete(notify);
      };
    },
  };
  const updates = new Set<() => void>();
  return {
    port,
    open,
    observers,
    answers: (next: typeof answer) => (answer = next),
    updated: () =>
      act(async () => {
        for (const notify of updates) notify();
        await flushMicrotasks();
      }),
  };
}
const record = (version: number): TeamRunView => ({
  ...{ version, round: 1, phase: "working", orders: [] },
  members: [{ profileName: "web", state: "running" }],
});

test("the open group's record is followed, kept through failures, and released on leaving", async () => {
  const roster = [
    { profileName: "owner", label: "产品" },
    { profileName: "web", label: "前端" },
  ];
  const team = teamRecord();
  team.answers(async () => record(1));
  const hello = { hostId };
  let online = true;
  let activeId = "owner";
  const client = {
    authorityEpoch: Symbol(),
    get hello() {
      return online ? hello : undefined;
    },
    ...team.port,
    isRevoked: () => false,
    botCatalog: async () => ({ contacts: [], teams: [] }),
    botGroup: async () => ({ group: { name: "评审", roster } }),
    cachedReplyExcerpt: () => undefined,
  };
  const { result, rerender, unmount } = await renderHook(() => {
    const directory = useBotChats({
      client: client as unknown as SessionClient,
      activeId,
      online,
      projects: [{ projectId, name: "示例" }],
      rows,
    });
    // As in the apps, where an unsent draft also marks the open chat.
    return useBotDraftList(directory, activeId, () => ({ text: "draft" }));
  });
  await act(async () => {
    result.current.setEnabled(true);
    await flushMicrotasks();
  });
  expect(result.current.current?.run).toEqual(record(1));
  expect(result.current.transcript?.run).toEqual(record(1));
  team.answers(async () => {
    throw Error("offline");
  });
  await team.updated();
  expect(result.current.current?.run).toEqual(record(1));
  // Offline the held messages keep their cards, and nothing is followed.
  online = false;
  await rerender();
  expect(result.current.transcript?.run).toEqual(record(1));
  expect(team.open.size).toBe(0);
  online = true;
  await rerender();
  expect(result.current.current?.run).toEqual(record(1));
  expect([...team.open]).toEqual(["owner"]);
  // A group from before the record, or an older Host.
  team.answers(async () => null);
  await team.updated();
  expect(result.current.current?.run).toBeNull();
  expect(result.current.input).toEqual({ kind: "reply", teamId: "team.one" });
  activeId = "web";
  await rerender();
  expect(result.current.current?.parentGroup).toBeDefined();
  expect(team.open.size).toBe(0);
  activeId = "owner";
  await rerender();
  expect(team.open.size).toBe(1);
  await unmount();
  expect(team.open.size).toBe(0);
  expect(team.observers.size).toBe(0);
});

test("a dropped connection can still attribute held group messages but cannot authorize sending or reopening any member", async () => {
  const roster = [
    { profileName: "owner", label: "产品" },
    { profileName: "web", label: "前端" },
  ];
  const hello = { hostId };
  let online = true;
  let calls = 0;
  const client = {
    authorityEpoch: Symbol(),
    get hello() {
      return online ? hello : undefined;
    },
    ...teamRecord().port,
    isRevoked: () => false,
    botCatalog: async () => ({ contacts: [], teams: [] }),
    botGroup: async () => {
      calls++;
      return { group: { name: "评审", roster } };
    },
    cachedReplyExcerpt: () => undefined,
  };
  const { result, rerender, unmount } = await renderHook(() =>
    useBotChats({
      client: client as unknown as SessionClient,
      activeId: "owner",
      online,
      projects: [{ projectId, name: "示例" }],
      rows,
    }),
  );
  try {
    await act(async () => {
      result.current.setEnabled(true);
      await flushMicrotasks();
    });
    expect(result.current.input).toEqual({ kind: "reply", teamId: "team.one" });
    expect(result.current.current?.tasks).toHaveLength(1);
    const before = result.current.transcript;
    expect(before?.receipts?.roster[1]?.label).toBe("前端");
    online = false;
    await rerender();
    expect(result.current.awaiting).toBe(true);
    expect(result.current.current).toBeUndefined();
    expect(result.current.transcript).toEqual(before);
    expect(result.current.chats).toHaveLength(0);
    expect(result.current.input).toBeUndefined();
    expect(result.current.blocked).toBe(true);
    online = true;
    await rerender();
    expect(result.current.blocked).toBe(false);
    expect(calls).toBe(2);
    online = false;
    client.authorityEpoch = Symbol();
    await rerender();
    expect(result.current.transcript).toBeUndefined();
    expect(result.current.awaiting).toBe(false);
    expect(result.current.input).toBeUndefined();
  } finally {
    await unmount();
  }
});

test("an edited team never takes over an existing draft, even after a mode change or reconnect", async () => {
  const start = { kind: "team" as const, id: "review", revision: "a".repeat(64) };
  const draft = { sessionId: "local", title: "发布评审", projectId, start };
  const hello = { hostId };
  let revision = start.revision;
  let fail = false;
  let online = true;
  const client = {
    authorityEpoch: Symbol(),
    get hello() {
      return online ? hello : undefined;
    },
    isRevoked: () => false,
    botCatalog: async () => {
      if (fail) throw Error("fixture");
      return {
        contacts: ["lead", "qa"].map((name) => ({ name, label: name })),
        teams: [
          {
            id: "review",
            revision,
            name: draft.title,
            stepCount: 1,
            lead: "lead",
            members: ["lead", "qa"],
          },
        ],
      };
    },
  };
  const { result, rerender, unmount } = await renderHook(() =>
    useBotChats({
      client: client as unknown as SessionClient,
      projects: [{ projectId, name: "测试" }],
      activeId: draft.sessionId,
      rows: [],
      draft,
      online,
    }),
  );
  const refresh = () =>
    act(async () => {
      result.current.refresh();
      await flushMicrotasks();
    });
  try {
    await act(async () => result.current.setEnabled(true));
    expect(result.current.blocked).toBe(false);
    expect(result.current.current?.stepCount).toBe(1);
    fail = true;
    await refresh();
    expect(result.current.draftIssue).toBe("retry");
    expect(result.current.blocked).toBe(true);
    fail = false;
    revision = "b".repeat(64);
    await refresh();
    expect(result.current.current?.title).toBe(draft.title);
    expect(result.current.current?.people).toHaveLength(0);
    expect(result.current.draftIssue).toBe("changed");
    expect(result.current.input).toEqual(start);
    await act(async () => result.current.setEnabled(false));
    expect(result.current.blocked).toBe(true);
    online = false;
    await rerender();
    expect(result.current.blocked).toBe(true);
    online = true;
    await rerender();
    expect(result.current.draftIssue).toBe("changed");
    expect(result.current.blocked).toBe(true);
    revision = start.revision;
    await refresh();
    expect(result.current.blocked).toBe(false);
    expect(result.current.input).toEqual(start);
  } finally {
    await unmount();
  }
});

test("the newest private draft does not hide a live request or absorb a different chat", async () => {
  const hello = { hostId: "draft-device" };
  const existing = {
    ...member("registered", "member"),
    ...hello,
    team: undefined,
    profileChoice: { kind: "profile" as const, name: "web" },
  };
  const client = {
    authorityEpoch: Symbol(),
    hello,
    botCatalog: async () => ({
      contacts: [{ name: "web", label: "前端" }],
      teams: [],
    }),
    cachedReplyExcerpt: () => undefined,
  };
  let activeId = "one";
  let retired = false;
  let running = false;
  let pendingApprovals = 0;
  const movable = new Set(["one", "two"]);
  const { result, rerender, unmount } = await renderHook(() => {
    const directory = useBotChats({
      client: client as unknown as SessionClient,
      projects: [{ projectId, name: "测试" }],
      activeId,
      online: true,
      rows: [{ ...existing, pendingApprovals, runState: running ? "running" : "idle" }],
      draft:
        !retired && movable.has(activeId)
          ? {
              sessionId: activeId,
              projectId,
              start: { kind: "direct", profile: "web" },
            }
          : undefined,
    });
    return useBotDraftList(directory, activeId, (id) => movable.has(id) && { text: "draft " + id });
  });
  try {
    await act(async () => result.current.setEnabled(true));
    activeId = "two";
    await rerender();
    expect(result.current.current?.localDrafts?.map((d) => d.key)).toEqual(["one"]);
    // Phone Back retires the empty creation while keeping activeSessionId.
    retired = true;
    running = true;
    await rerender();
    expect(result.current.chats[0]?.resumeKey).toBe("two");
    pendingApprovals = 1;
    await rerender();
    expect(result.current.chats[0]?.row?.sessionId).toBe("registered");
    pendingApprovals = 0;
    activeId = "other";
    await rerender();
    expect(result.current.chats[0]?.row?.sessionId).toBe("registered");
    running = false;
    await rerender();
    const latest = result.current.chats[0]!;
    expect(latest.resumeKey).toBe("two");
    expect(latest.draftPreview).toBe("draft two");
    expect(latest.history[0]?.sessionId).toBe("registered");
    expect(latest.row).toBeUndefined();
    pendingApprovals = 1;
    await rerender();
    expect(result.current.chats[0]?.row?.sessionId).toBe("registered");
    expect(result.current.chats[0]?.localDrafts?.map((d) => d.key)).toEqual(["two", "one"]);
    pendingApprovals = 0;
    activeId = "registered";
    await rerender();
    expect(result.current.current?.localDrafts?.map((d) => d.preview)).toEqual([
      "draft two",
      "draft one",
    ]);
    expect(result.current.current?.draftPreview).toBeUndefined();
    movable.delete("two");
    activeId = "other";
    await rerender();
    expect(result.current.chats[0]?.resumeKey).toBe("one");
    client.authorityEpoch = Symbol();
    await rerender();
    expect(result.current.chats[0]?.resumeKey).toBeUndefined();
    expect(result.current.chats[0]?.localDrafts).toBeUndefined();
  } finally {
    await unmount();
  }
});

test("only the same authorized project can reopen drafts whose contact or team disappeared", async () => {
  const starts = {
    a: { kind: "direct", profile: "web" },
    b: { kind: "direct", profile: "web" },
    c: { kind: "team", id: "review", revision: "b".repeat(64) },
  } as const;
  let activeId: keyof typeof starts | "other" = "a";
  let fail = false;
  let projects = [
    { projectId, name: "demo" },
    { projectId: "elsewhere", name: "elsewhere" },
  ];
  const client = {
    authorityEpoch: Symbol(),
    hello: { hostId: "retired-contacts" },
    botCatalog: async () => {
      if (fail) throw Error("offline");
      return { contacts: [], teams: [] };
    },
    cachedReplyExcerpt: () => undefined,
  };
  const { result, rerender, unmount } = await renderHook(() => {
    const directory = useBotChats({
      client: client as unknown as SessionClient,
      projects,
      activeId,
      online: true,
      rows: [],
      draft:
        activeId === "other"
          ? undefined
          : {
              sessionId: activeId,
              projectId,
              start: starts[activeId],
              title: "留存的名字",
            },
    });
    return useBotDraftList(directory, activeId, (id) => ({ text: "note " + id }));
  });
  const keys = () => result.current.chats.map((item) => item.resumeKey).sort();
  try {
    await act(async () => result.current.setEnabled(true));
    for (const id of ["b", "c", "other"] as const) {
      activeId = id;
      await rerender();
    }
    expect(keys()).toEqual(["a", "b", "c"]);
    expect(new Set(result.current.chats.map((chat) => chat.key)).size).toBe(3);
    for (const chat of result.current.chats) {
      expect(chat.enabled).toBe(false);
      expect(chat.title).toBe("留存的名字");
      expect(chat.draft).toBe(starts[chat.resumeKey as keyof typeof starts]);
      expect(chat.draftPreview).toBe("note " + chat.resumeKey);
    }
    activeId = "a";
    await rerender();
    expect(result.current.blocked).toBe(true);
    expect(result.current.draftIssue).toBe("changed");
    expect(result.current.input).toBe(starts.a);
    activeId = "other";
    fail = true;
    await act(async () => result.current.refresh());
    expect(result.current.failed).toBe(true);
    expect(keys()).toEqual([]);
    fail = false;
    await act(async () => result.current.refresh());
    expect(keys()).toEqual(["a", "b", "c"]);
    await act(async () => result.current.selectProject("elsewhere"));
    expect(keys()).toEqual([]);
    const granted = projects;
    projects = projects.slice(1);
    await rerender();
    projects = granted;
    await act(async () => result.current.selectProject(projectId));
    expect(keys()).toEqual([]);
  } finally {
    await unmount();
  }
});
