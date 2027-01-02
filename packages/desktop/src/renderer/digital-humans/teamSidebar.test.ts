import { expect, test } from "bun:test";
import type { SessionSummary } from "../../shared/workbench-session";
import { directoryRow } from "../test-utils/directory.fixture";
import { sortSidebarSessions } from "../sidebarSessionVisibility";
import { newTeamLaunchId, teamSidebarLabels } from "./teamSessions";
import { teamSidebarRows, teamSidebarSignal } from "./teamSidebar";

const person = (id: string, updatedAt: number): SessionSummary => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt,
});
function launch(prefix: string, latest: number) {
  const ids = Array.from({ length: 8 }, (_, i) => prefix + i);
  const teamView = {
    launchId: newTeamLaunchId(),
    name: "评审",
    leadSessionId: ids[0]!,
    roster: ids.map((id) => ({ sessionId: id, label: "审核员", profileName: id })),
  };
  return ids.map((id, i) => ({ ...person(id, i === 6 ? latest : i + 1), teamView }));
}

function project(
  sessions: SessionSummary[],
  opts: Partial<Parameters<typeof teamSidebarRows>[0]> = {},
) {
  const list = sortSidebarSessions(sessions.filter((s) => !s.archived));
  return teamSidebarRows({
    sessions: list,
    labels: teamSidebarLabels(list),
    active: null,
    open: new Set(),
    more: false,
    limit: 5,
    expandedLimit: 12,
    ...opts,
  });
}
const ids = ({ rows }: ReturnType<typeof project>) => rows.map((r) => r.id);

test("eight role Sessions use one slot by recent activity and keep pins and other chats available", () => {
  const team = launch("a", 32);
  const others = [person("older", 15), person("newer", 35), person("old", 9)];
  const all = [...team, ...others];
  expect(ids(project(all))).toEqual(["newer", "a0", "older", "old"]);
  const opened = project(all, { open: new Set(["a0"]) });
  expect(ids(opened)).toEqual(["newer", ...team.map((r) => r.id), "older", "old"]);
  expect(opened.hidden).toBe(0);
  expect(ids(project(all.map((s) => (s.id === "a5" ? { ...s, pinned: true } : s))))).toEqual([
    "a5",
    "newer",
    "a0",
    "older",
    "old",
  ]);
});
test("collapse keeps the selected and newly revealed members reachable across the page boundary", () => {
  const others = Array.from({ length: 8 }, (_, i) => person("other" + i, 100 + i));
  const all = [...others, ...launch("a", 32), ...launch("b", 12)];
  const result = project(all, { active: "b5", revealed: "a4" });
  expect(ids(result)).toEqual(["other7", "other6", "other5", "a0", "a4", "b0", "b5"]);
  expect(result.hidden).toBe(5);
  const expanded = project(all, { open: new Set(["b0"]), more: true });
  expect(expanded.groups.get("a0")).toHaveLength(7);
  expect(ids(expanded)).not.toContain("a4");
  expect(ids(expanded)).toContain("b5");
  expect(expanded.hidden).toBe(0);
});
test("orphaned or unverified sessions keep their individual entries", () => {
  const [, ...peers] = launch("a", 32);
  expect(project(peers, { more: true }).rows).toHaveLength(7);
  expect(project(launch("a", 32), { labels: new Map(), more: true }).rows).toHaveLength(8);
});
test("a folded roster counts people awaiting input before failures, unread replies and other activity", () => {
  const waiting = { ...person("q", 2), directory: { ...directoryRow("q"), pendingApprovals: 3 } };
  const failed = { ...person("e", 2), runStatus: "failed" as const };
  const busy = person("w", 3);
  expect(teamSidebarSignal([waiting, failed, busy], () => "running")).toEqual({
    kind: "waiting",
    count: 1,
  });
  expect(teamSidebarSignal([failed, busy], () => "unread")).toEqual({ kind: "failed", count: 1 });
  expect(teamSidebarSignal([busy], () => "unread")).toEqual({ kind: "unread", count: 1 });
});
