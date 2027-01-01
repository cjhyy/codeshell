import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWorkspaceProfile, validSessionMessagePlan } from "@cjhyy/code-shell-core/internal";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { saveDigitalHumanTeam } from "./digital-human-team-service.js";
import { botCatalogPage, prepareBotTurn, prepareWorkbenchGroup } from "./session-bots.js";

let previous: string | undefined;
let home: string;
const draft = { projectId: "project", sessionId: "lead", workspaceRoot: "/root", creating: true };
const group = { kind: "group", name: "产品小组", members: ["web", "owner", "qa"], lead: "owner" };
const catalog = { kind: "catalog" as const, hostId: "host", projectId: "project" };
beforeEach(() => {
  previous = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home = mkdtempSync(join(tmpdir(), "session-bots-"));
  for (const [name, label] of [
    ["owner", "负责人"],
    ["web", "工程师"],
    ["qa", "工程师"],
  ])
    saveWorkspaceProfile({
      name: name!,
      label: label!,
      basePreset: "general",
      mainInstruction: "private",
      description: "公开介绍",
      portableMemory: true,
      plugins: ["private"],
      skills: ["private"],
    });
});
afterEach(() => {
  if (previous === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previous;
  rmSync(home, { recursive: true, force: true });
});

test("the library is a projection and a stale template revision never launches", () => {
  const definition = {
    ...group,
    id: "release",
    mode: "auto" as const,
    playbook: "private",
    workflow: [{ task: "private", members: ["web", "qa"] }],
  };
  saveDigitalHumanTeam(definition);
  const page = botCatalogPage(catalog)!;
  expect(sessionV3["session-v2/sessions/bots"].result.parse(page)).toEqual(page);
  expect(page.contacts).toHaveLength(3);
  expect(page.teams[0]?.stepCount).toBe(1);
  expect(JSON.stringify(page)).not.toMatch(/private|portableMemory|playbook|plugins|skills/);
  const choice = { kind: "team", id: "release", revision: page.teams[0]!.revision };
  const fields = prepareBotTurn({ ...draft, choice, text: "@工程师·web" });
  expect(fields.sessionBrief).toContain("private");
  expect(fields.sessionMessageTargets?.length).toBe(2);
  expect(validSessionMessagePlan(fields.sessionMessagePlan, "lead")).toBe(true);
  saveDigitalHumanTeam({ ...definition, playbook: "changed" });
  expect(() => prepareBotTurn({ ...draft, choice, text: "go" })).toThrow("重新选择");
  expect(botCatalogPage({ ...catalog, revision: page.revision, offset: 32 })).toBeUndefined();
});

test("a launch seals a lead-first, disambiguated roster, and only a named peer receives a target", () => {
  const text = "请 @工程师·web，检查这个版本";
  const fields = prepareBotTurn({ ...draft, choice: group, text });
  const plan = fields.sessionMessagePlan!;
  expect(fields.profileChoice).toEqual({ kind: "profile", name: group.lead });
  expect(plan.group?.roster.map((p) => p.profileName)).toEqual(["owner", "web", "qa"]);
  expect(validSessionMessagePlan(plan, "lead")).toBe(true);
  expect(validSessionMessagePlan({ ...plan, group: { ...plan.group, roster: [] } }, "lead")).toBe(
    false,
  );
  expect(fields.sessionMessageTargets?.map((t) => t.sessionId)).toEqual([plan.members[0]!]);
  const again = prepareBotTurn({ ...draft, choice: group, text });
  expect(again.sessionMessagePlan?.teamId).not.toBe(plan.teamId);
  expect(again.sessionMessagePlan?.members[0]).not.toBe(plan.members[0]);
  const choice = { kind: "reply", teamId: plan.teamId! };
  const next = { ...draft, text, creating: false, choice };
  const conversation = {
    sessionId: draft.sessionId,
    teamId: plan.teamId!,
    group: plan.group!,
    peers: plan.members.map((id, i) => ({ id, available: i === 0 })),
  };
  expect(prepareBotTurn(next, conversation).sessionMessageTargets).toEqual(
    fields.sessionMessageTargets,
  );
  for (const text of ["@工程师", "@工程师·qa", "全部", "@工程师·web @工程师·qa"])
    expect(() => prepareBotTurn({ ...next, text }, conversation)).toThrow();
  expect(() => prepareBotTurn({ ...next, sessionId: "another" }, conversation)).toThrow();
  expect(() =>
    prepareBotTurn({ ...next, choice: { ...choice, teamId: "team.other" } }, conversation),
  ).toThrow();
});

test("a direct chat binds only a new authorized profile and refuses injection and invalid rosters", () => {
  const choice = { kind: "direct", profile: "web" };
  const request = { ...draft, choice, text: "hi" };
  expect(prepareBotTurn(request)).toEqual({
    profileChoice: { kind: "profile", name: "web" },
    workspaceProfile: "web",
  });
  expect(() => prepareBotTurn({ ...request, creating: false })).toThrow();
  for (const bad of [
    { ...choice, sessionId: "other" },
    { ...choice, playbook: "injected" },
    { ...choice, profile: "missing" },
    { ...group, members: ["qa", "qa"] },
    { ...group, lead: "missing" },
    { ...group, members: ["owner", "unknown"] },
    { ...group, members: ["owner"] },
    { ...group, members: ["owner", "web"], sessionMessageTargets: [] },
  ])
    expect(() => prepareBotTurn({ ...request, choice: bad })).toThrow();
});

test("a local group must prove even the peers excluded by the first mention", () => {
  const ids = group.members.map(() => "s-local-" + crypto.randomUUID());
  const team = { ...group, mode: "auto", id: "design" };
  const turn = {
    ...draft,
    sessionId: ids[1]!,
    text: "@工程师·web",
    choice: { team, teamId: "team." + crypto.randomUUID(), ids },
  };
  const candidates = ids.map((sessionId, i) => ({ sessionId, workspaceProfile: group.members[i] }));
  expect(
    prepareWorkbenchGroup(turn, candidates).sessionMessageTargets?.map((t) => t.sessionId),
  ).toEqual([ids[0]!]);
  expect(() => prepareWorkbenchGroup(turn, candidates.slice(0, 2))).toThrow();
  candidates[2]!.workspaceProfile = "owner";
  expect(() => prepareWorkbenchGroup(turn, candidates)).toThrow();
});
