import { expect, test } from "bun:test";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { directoryRow } from "../test-utils/directory.fixture";
import { insertTeamText, memberActivity, teamPresentation } from "./teamPresentation";

const team: TeamView = {
  name: "上线评审",
  leadSessionId: "pm",
  roster: ["pm", "design", "mobile", "test", "web", "ops", "ux", "research"].map((id) => ({
    label: id,
    sessionId: id,
    profileName: id,
  })),
};
const rows: SessionSummary[] = team.roster.map(({ sessionId: id }) => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: 2,
  runStatus: id === "web" || id === "pm" ? "running" : id === "mobile" ? "failed" : "idle",
  directory: {
    ...directoryRow(id),
    pendingApprovals: id === "ops" ? 2 : 0,
    pendingQuestions: id === "test" ? 1 : 0,
  },
  archived: id === "research",
}));

test("成员计数排除团长和归档，同一成员多个审批只算一人，待处理优先", () => {
  const state = teamPresentation(team, "pm", rows, (id) =>
    id === "ux" ? "unread" : id === "ops" || id === "design" ? "running" : undefined,
  )!;
  expect(state.members).toHaveLength(6);
  expect(state.running.map((m) => m.label)).toEqual(["design", "web"]);
  expect(state.waiting.map((m) => m.activity)).toEqual(["question", "approval"]);
  expect(state.failed.map((m) => m.label)).toEqual(["mobile"]);
  expect(state.unread.map((m) => m.label)).toEqual(["ux"]);
  expect(state.canMention).toBe(true);
  expect(memberActivity({ ...rows[0]!, pendingFirstRun: true, runStatus: undefined })).toBe(
    "draft",
  );
  expect(memberActivity({ ...rows[0]!, runStatus: undefined })).toBe("unknown");
});

test("仅自由协作当次群聊提供点名，不绕过固定步骤，也不给单聊和未核实的团队提供建议", () => {
  const state = (active: string, overrides: Partial<TeamView> = {}) =>
    teamPresentation({ ...team, ...overrides }, active, rows, () => undefined);
  expect(state("pm", { restored: true })?.canMention).toBe(false);
  expect(state("pm", { steps: [{ members: ["test"], task: "验收" }] })?.canMention).toBe(false);
  expect(state("mobile")?.canMention).toBe(false);
  expect(state("research")).toBeUndefined();
  expect(state("missing")).toBeUndefined();
});

test("Host 明确返回不支持时，群聊不提供点名，单聊和只读历史不显示派单提示", () => {
  const state = (active: string, overrides: Partial<TeamView> = {}, supported = false) =>
    teamPresentation({ ...team, ...overrides }, active, rows, () => undefined, supported);
  expect(state("pm")).toMatchObject({ canMention: false, dispatchUnavailable: true });
  expect(state("pm", { steps: [{ members: ["ux"], task: "交互评审" }] })?.dispatchUnavailable).toBe(true);
  expect(state("pm", { restored: true })?.dispatchUnavailable).toBe(false);
  expect(state("web")?.dispatchUnavailable).toBe(false);
  expect(state("pm", {}, true)).toMatchObject({ canMention: true, dispatchUnavailable: false });
});

test("点名和键盘补全在光标处插入，保留后半段和多词角色", () => {
  expect(insertTeamText("请复核", 1, 1, { mention: "测试" })).toEqual({
    text: "请 @测试 复核",
    caret: 6,
  });
  expect(insertTeamText("QA @Crnext", 3, 6, { mention: "Critical Reviewer" })).toEqual({
    text: "QA @Critical Reviewer next",
    caret: 22,
  });
  expect(insertTeamText("原目标", 3, 3, { prompt: "先分工" })).toEqual({
    text: "原目标\n\n先分工",
    caret: 8,
  });
});
