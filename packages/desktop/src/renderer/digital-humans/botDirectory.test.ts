import { expect, test } from "bun:test";
import type { SessionSummary } from "../../shared/workbench-session";
import { directoryRow } from "../test-utils/directory.fixture";
import { WorkbenchDirectory } from "../workbenchDirectory";
import { botDirectory, botPage, filterBots } from "./botDirectory";
import { newTeamLaunchId } from "./teamSessions";
import type { DigitalHumanProfileEntry } from "./types";

const profiles: DigitalHumanProfileEntry[] = ["lead", "web", "qa"].map((name, index) => ({
  name,
  label: ["产品经理", "前端", "测试"][index]!,
  description: "检查" + name,
  basePreset: "general",
  skills: [],
  plugins: [],
  agents: [],
  mcp: [],
  active: false,
  portableMemory: false,
  exclusiveCapabilities: false,
}));

function personal(
  id: string,
  updatedAt: number,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return { id, title: id, workspaceProfile: "web", updatedAt, createdAt: updatedAt, ...extra };
}
function group(launch = newTeamLaunchId(), suffix = "") {
  const directory = new WorkbenchDirectory();
  directory.publish(
    profiles.map(({ name, label }, i) => ({
      ...directoryRow(name + suffix),
      team: { id: launch, role: i === 0 ? ("lead" as const) : ("member" as const) },
      title: "评审 · " + label,
      createdAt: i + 1,
      profileChoice: { kind: "profile" as const, name },
    })),
  );
  return directory.project("p").sessions;
}

test("Bot 单聊按配置合并，同名配置可区分，选中的旧会话不被新消息切走", () => {
  const people = profiles.map((p) => ({ ...p, label: "同名" }));
  const rows = [personal("two", 2), personal("one", 1), personal("gone", 3, { archived: true })];
  const dir = botDirectory(rows, people, "one");
  expect(dir.people).toHaveLength(3);
  expect(dir.active?.label).toBe("同名 · web");
  expect(dir.active?.current?.row.id).toBe("one");
  expect(dir.active?.threads.map((t) => t.row.id)).toEqual(["two", "one"]);
  expect(botDirectory(rows, people, null).people[0]?.current?.row.id).toBe("two");
});

test("打开联系人优先回到上次选中的个人对话，团队私聊只在明确打开时选中", () => {
  const members = group();
  const only = botDirectory(members, profiles, null);
  expect(only.groups[0]!.label).toBe("评审");
  expect(only.people.every((p) => !p.current)).toBe(true);
  const rows = [...members, personal("private", 1), personal("second", 4)];
  const chosen = new Map([["web", "private"]]);
  expect(botDirectory(rows, profiles, "lead", chosen).people[0]?.current?.row.id).toBe("private");
  expect(botDirectory(rows, profiles, "web", chosen).active?.current?.group).toBe("评审");
  expect(
    botDirectory(rows, profiles, "lead", new Map([["web", "web"]])).people[0]?.current?.row.id,
  ).toBe("second");
});

test("回报乱序不改变群头像。同一模板的两次启动仍是两个群", () => {
  const rows = [...group(), ...group(undefined, "2")];
  const forward = botDirectory(rows, profiles, "lead");
  const reverse = botDirectory([...rows].reverse(), profiles, "lead");
  expect(forward.groups).toHaveLength(2);
  expect(new Set(forward.groups.map((g) => g.label)).size).toBe(2);
  const lookup = (d: typeof forward) =>
    d.groups.find((g) => g.row.id === "lead")?.people.map((p) => p.row.id);
  expect(lookup(forward)).toEqual(lookup(reverse));
  expect(lookup(forward)).toEqual(["lead", "web", "qa"]);
  expect(forward.people.find((p) => p.id === "web")?.threads).toHaveLength(2);
});

test("搜索匹配群成员、角色和单独的历史标题，结果定位对应会话", () => {
  const dir = botDirectory(
    [...group(), personal("earlier", 1, { title: "注册错误" }), personal("newer", 3)],
    profiles,
    null,
  );
  expect(filterBots(dir, "groups", " WEB ").groups).toHaveLength(1);
  expect(filterBots(dir, "people", "WEB").groups).toEqual([]);
  expect(filterBots(dir, "people", "@前端").people.map((p) => p.id)).toEqual(["web"]);
  expect(filterBots(dir, "people", "注册").people[0]?.current?.row.id).toBe("earlier");
  expect(filterBots(dir, "all", "未找到")).toEqual({ people: [], groups: [] });
});

test("隐藏归档、子会话和丢失团长的成员，保留当前普通会话", () => {
  const rows = [
    ...group().filter((s) => s.id !== "lead"),
    personal("archived", 10, { archived: true }),
    personal("child", 5, { directory: { ...directoryRow("child"), parentSessionId: "p" } }),
    personal("general", 3, { workspaceProfile: undefined }),
  ];
  const dir = botDirectory(rows, [], null);
  expect(dir.groups).toEqual([]);
  expect(dir.people).toEqual([]);
  expect(dir.personal.map((s) => s.id)).toEqual(["general"]);
});

test("没有数字人目录时保留已授权的聊天，不从显示名猜身份", () => {
  const dir = botDirectory([...group(), personal("no-catalog", 4)], [], "no-catalog");
  expect(dir.active?.id).toBe("web");
  expect(dir.active?.profile).toBeUndefined();
  expect(dir.groups[0]?.people).toHaveLength(3);
});

test("分页时保留正在查看的联系人，不改变原列表或重复显示", () => {
  const rows = ["a", "b", "c", "d"];
  expect(botPage(rows, 2, (id) => id === "d")).toEqual(["a", "b", "d"]);
  expect(botPage(rows, 2, (id) => id === "b")).toEqual(["a", "b"]);
  expect(botPage(rows, 2, (id) => id === "missing")).toEqual(["a", "b"]);
  expect(rows).toEqual(["a", "b", "c", "d"]);
});
