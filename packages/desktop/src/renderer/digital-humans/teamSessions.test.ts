import { expect, test } from "bun:test";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { directoryRow } from "../test-utils/directory.fixture";
import { WorkbenchDirectory } from "../workbenchDirectory";
import { teamPresentation } from "./teamPresentation";
import { teamMentions } from "./teamMentions";
import {
  newTeamLaunchId,
  resolveTeamView,
  teamSidebarLabels,
  withGroupRoster,
} from "./teamSessions";

const launchId = newTeamLaunchId();
const confirmed = (id: string, role: "lead" | "member", group = launchId) => ({
  ...directoryRow(id),
  team: { id: group, role },
  title: role === "lead" ? "上线评估 · 主编" : "检查结果",
  profileChoice: { kind: "profile" as const, name: role === "lead" ? "editor" : "writer" },
});
const profiles = [
  { name: "editor", label: "主编" },
  { name: "writer", label: "作者" },
];

test("同一个模板连续启动，两组同名角色在新窗口不会串组，也不推断原工作流", () => {
  const second = newTeamLaunchId();
  const view = new WorkbenchDirectory();
  view.publish([
    confirmed("l1", "lead"),
    confirmed("l2", "lead", second),
    confirmed("w1", "member"),
    confirmed("w2", "member", second),
    { ...confirmed("archived", "member"), archivedAt: 3 },
  ]);
  const sessions = view.project("p").sessions;
  const first = resolveTeamView(sessions[2], sessions, profiles);
  const other = resolveTeamView(sessions[1], sessions, profiles);
  expect(first).toMatchObject({ name: "上线评估", restored: true, leadSessionId: "l1" });
  expect(first?.steps).toBeUndefined();
  expect(first?.usingProfileIds).toBeUndefined();
  const spectator = resolveTeamView(sessions[2], sessions, []);
  expect(spectator?.usingProfileIds).toBe(true);
  expect(spectator?.roster.map((m) => [m.sessionId, m.label])).toEqual([
    ["l1", "editor"],
    ["w1", "writer"],
  ]);
  expect(first?.roster.map((m) => [m.sessionId, m.label])).toEqual([
    ["l1", "主编"],
    ["w1", "作者"],
  ]);
  expect(other?.roster.map((m) => m.sessionId)).toEqual(["l2", "w2"]);
  expect(resolveTeamView(sessions[4], sessions, profiles)).toBeUndefined();
  const labels = teamSidebarLabels(sessions);
  expect(labels.get("l1")).toMatchObject({ ordinal: 1, lead: true });
  expect(labels.get("w1")).toMatchObject({ ordinal: 1, lead: false, role: "writer" });
  expect(labels.get("w2")).toMatchObject({ ordinal: 2, lead: false });
  expect(labels.has("archived")).toBe(false);
  expect(teamSidebarLabels([...sessions].reverse())).toEqual(labels);
});

test("同名成员的群聊、侧栏和点名一致，移除其中一人也不改变称呼", () => {
  const original = {
    launchId,
    name: "评审",
    leadSessionId: "pm",
    roster: ["pm", "test", "ops"].map((id) => ({
      sessionId: id,
      profileName: id,
      label: id === "pm" ? "团长" : "审核员",
    })),
  };
  const rows: SessionSummary[] = original.roster.map((slot) => ({
    id: slot.sessionId,
    title: `评审 · ${slot.label}`,
    titleManual: true,
    createdAt: 1,
    updatedAt: 1,
    teamView: original,
    pendingFirstRun: true,
  }));
  const view = resolveTeamView(rows[0], rows, [])!;
  expect(view.roster.map((m) => m.label)).toEqual(["团长", "审核员·test", "审核员·ops"]);
  const visible = rows.filter((row) => row.id !== "test");
  expect(resolveTeamView(visible[1], visible, [])?.roster[1]?.label).toBe("审核员·ops");
  expect(teamSidebarLabels(visible).get("ops")?.role).toBe("审核员·ops");
  expect(original.roster[2]!.label).toBe("审核员");
});

test("原始模板、多个团长、跨项目、跨主机或仅剩成员时都不能恢复群聊", () => {
  const view = new WorkbenchDirectory();
  const lead = confirmed("one", "lead");
  const peer = confirmed("two", "member");
  for (const rows of [
    [confirmed("two", "member", "old-team"), confirmed("one", "lead", "old-team")],
    [peer, lead, confirmed("three", "lead")],
    [peer, { ...lead, projectId: "foreign" }],
    [peer, { ...lead, hostId: "host2" }],
    [peer],
  ]) {
    view.publish(rows);
    const all = Object.values(view.snapshot()).flatMap((entry) => entry.sessions);
    expect(resolveTeamView(all[0], all, profiles)).toBeUndefined();
    expect(teamSidebarLabels(all).get("two")).toBeUndefined();
  }
});

test("草稿、注册和元数据确认之间保留阵容。撤销归属后只显示仍可见的会话", () => {
  const view = new WorkbenchDirectory();
  const teamView: TeamView = {
    launchId,
    leadSessionId: "one",
    name: "共创",
    roster: [
      { sessionId: "one", label: "主编", profileName: "editor" },
      { sessionId: "two", label: "作者", profileName: "writer" },
    ],
    steps: [{ members: ["writer"], task: "写第一稿" }],
  };
  const get = (id: string) => {
    const sessions = view.project("p").sessions;
    return resolveTeamView(
      sessions.find((s) => s.id === id),
      sessions,
      profiles,
    );
  };
  for (const actor of teamView.roster) {
    const row: SessionSummary = {
      id: actor.sessionId,
      title: actor.label,
      teamId: launchId,
      teamRole: actor.sessionId === "one" ? "lead" : "member",
      createdAt: 1,
      updatedAt: 1,
      teamView,
      pendingFirstRun: true,
    };
    view.addDraft("p", row, false);
  }
  expect(get("one")).toBe(teamView);
  const labels = teamSidebarLabels(view.project("p").sessions);
  expect(labels.get("one")).toEqual({ lead: true, name: "共创", role: "主编" });
  expect(labels.get("two")).toEqual({ lead: false, name: "共创", role: "作者" });
  view.edit("p", "two", (r) => ({ ...r, title: "校对", titleManual: true }));
  expect(teamSidebarLabels(view.project("p").sessions).get("two")?.role).toBe("校对");
  view.publish([directoryRow("one")]);
  expect(get("one")).toBe(teamView);
  const lead = confirmed("one", "lead");
  const peer = confirmed("two", "member");
  view.publish([lead, peer]);
  expect(get("two")).toBe(teamView);
  view.publish([lead, directoryRow("two")]);
  expect(get("two")).toBeUndefined();
  expect(get("one")?.unavailable).toBe(1);
  expect(get("one")?.roster.map((m) => m.sessionId)).toEqual(["one"]);
  view.publish([peer]);
  expect(get("two")).toBeUndefined();
});

test("另一端的未启动成员可以点名，不捏造会话地址，不把不可用的重名成员替换成可用的人", () => {
  const view = new WorkbenchDirectory();
  view.publish([confirmed("published", "lead"), confirmed("known", "member")]);
  const rows = view.project("p").sessions;
  const team = resolveTeamView(rows[0], rows, profiles)!;
  const group = {
    name: "上线评估",
    roster: [
      { profileName: "editor", label: "主编" },
      { profileName: "writer", label: "撰稿" },
      { profileName: "qa", label: "审核" },
      { profileName: "review", label: "审核" },
    ],
  };
  const cold = resolveTeamView(rows[0], rows, [])!;
  expect(cold.name).toBe("上线评估 · 主编");
  expect(withGroupRoster(cold, { group, unavailable: [] }).name).toBe("上线评估");
  const renamed = { ...cold, name: "我的评审 · 主编" };
  expect(withGroupRoster(renamed, { group, unavailable: [] }).name).toBe(renamed.name);
  const seen = withGroupRoster(team, { group, unavailable: ["review"] });
  expect(seen.roster.map((m) => m.sessionId)).toEqual(["published", "known"]);
  const chat = teamPresentation(seen, "published", rows, () => undefined)!;
  expect(chat.canMention).toBe(true);
  expect(chat.members.map((m) => m.label)).toEqual(["撰稿"]);
  expect(chat.dormant.map((m) => m.label)).toEqual(["审核·qa"]);
  expect(chat.recipients.map((m) => m.profileName)).toEqual(["writer", "qa"]);
  expect(teamMentions(chat.mentionTeam, "@审核")?.ambiguous).toBe(true);
  expect(teamMentions(chat.mentionTeam, "@审核·qa")?.members[0]?.profileName).toBe("qa");
  expect(
    withGroupRoster(team, { group: { ...group, roster: group.roster.slice(1) }, unavailable: [] }),
  ).toBe(team);
  const fixed = withGroupRoster(team, { group: { ...group, steps: [["qa"]] }, unavailable: [] });
  expect(teamPresentation(fixed, "published", rows, () => undefined)?.canMention).toBe(false);
});
