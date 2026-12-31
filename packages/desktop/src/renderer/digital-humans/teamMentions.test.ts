import { expect, test } from "bun:test";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { directoryRow } from "../test-utils/directory.fixture";
import {
  editTeamMentions,
  removeTeamMention,
  selectedTeamRecipients,
  teamMentions,
  teamMentionToken,
} from "./teamMentions";

const person = (id: string, label: string) => ({ sessionId: id, profileName: id, label });
const team: TeamView = {
  name: "Release",
  leadSessionId: "lead",
  launchId: "team.example",
  roster: [
    person("lead", "Owner"),
    person("web", "前端"),
    person("qa", "Quality"),
    person("manager", "Quality Manager"),
  ],
};
const row = (id: string): SessionSummary => ({
  id,
  createdAt: 1,
  updatedAt: 1,
  title: id,
  teamView: team,
  teamId: team.launchId,
});
const lead = row("lead");
const rows = team.roster.map((m) => row(m.sessionId));

test("mentions match complete labels, including punctuation boundaries, whitespace and longer names", () => {
  const text = "请 @Quality Manager @前端，确认这条。\n@前端 重点看重试。";
  const value = teamMentions(team, text)!;
  expect(value.members.map((m) => m.sessionId)).toEqual(["manager", "web"]);
  expect(value.mentions.map((m) => text.slice(m.start, m.end))).toEqual([
    "@Quality Manager",
    "@前端",
    "@前端",
  ]);
  expect(removeTeamMention(text, value.mentions, "manager")).toBe(
    "请 @前端，确认这条。\n@前端 重点看重试。",
  );
  expect(removeTeamMention(text, value.mentions, "web")).toBe(
    "请 @Quality Manager ，确认这条。\n重点看重试。",
  );
  expect(selectedTeamRecipients(lead, rows, text)).toEqual(new Set(["manager", "web"]));
  expect(
    teamMentions(
      team,
      "联系 me@Quality.com @Quality.js @Quality/test @QualityBar @前端工程师 @Owner",
    ),
  ).toBeUndefined();
  expect(selectedTeamRecipients(lead, rows, "自由讨论")).toBeUndefined();
});

test("batch picks preserve the existing message, exact names and unavailable recipients", () => {
  const members = team.roster.slice(1);
  const source = "Review: @Quality Manager @前端 看表单，@前端 查重试。";
  expect(editTeamMentions(team, source, members, new Set(["web", "manager"]))).toBe(source);
  const edited = editTeamMentions(team, source, members, new Set(["manager", "qa"]));
  expect(edited).toBe("Review: @Quality Manager 看表单，查重试。 @Quality ");
  expect(selectedTeamRecipients(lead, rows, edited)).toEqual(new Set(["qa", "manager"]));
  expect(editTeamMentions(team, source, members.slice(1), new Set())).toContain("@前端");
  expect(editTeamMentions(team, "", members, new Set(["web", "qa", "lead", "other"]))).toBe(
    "@前端 @Quality ",
  );
  expect(selectedTeamRecipients(lead, rows, "请查：@前端,@Quality: UI")).toEqual(
    new Set(["web", "qa"]),
  );
});

test("ambiguous display names do not authorize either person and list choices identify exactly one", () => {
  const other = person("designer", "前端");
  const twins = { ...team, roster: [...team.roster, other] };
  const point = (text: string) =>
    selectedTeamRecipients({ ...lead, teamView: twins }, [...rows, row("designer")], text);
  expect(teamMentionToken(twins, other)).toBe("前端·designer");
  expect(point("@前端 @Quality")).toEqual(new Set());
  expect(point("@前端·designer @Quality")).toEqual(new Set(["designer", "qa"]));
  expect(point("@前端·web")).toEqual(new Set(["web"]));
  expect(editTeamMentions(twins, "", twins.roster, new Set(["designer"]))).toBe("@前端·designer ");
});

test("a lost or rebound recipient does not silently broaden or partially fulfill a group request", () => {
  const sender = { ...lead, directory: directoryRow("lead") };
  for (const change of [
    { archived: true },
    { teamId: "different" },
    { engineSessionId: "another" },
    { directory: { ...directoryRow("web"), hostId: "elsewhere" } },
    { directory: { ...directoryRow("web"), projectId: "elsewhere" } },
  ]) {
    const set = selectedTeamRecipients(
      sender,
      [{ ...row("web"), ...change }, row("qa")],
      "@前端 @Quality",
    );
    expect(set).toEqual(new Set());
  }
  expect(selectedTeamRecipients(sender, [], "@前端")).toEqual(new Set());
});

test("ordinary chats, members, restored rosters and preassigned workflows retain their own routing", () => {
  const text = "@前端 ";
  expect(selectedTeamRecipients(undefined, rows, text)).toBeUndefined();
  expect(selectedTeamRecipients(row("qa"), rows, text)).toBeUndefined();
  for (const patch of [{ restored: true }, { steps: [{ members: ["qa"], task: "test" }] }]) {
    expect(
      selectedTeamRecipients({ ...lead, teamView: { ...team, ...patch } }, rows, text),
    ).toBeUndefined();
  }
});
