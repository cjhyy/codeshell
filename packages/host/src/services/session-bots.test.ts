import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validSessionMessagePlan } from "@cjhyy/code-shell-core/session-v2";
import { saveWorkspaceProfile } from "@cjhyy/code-shell-core/internal";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { saveDigitalHumanTeam } from "./digital-human-team-service.js";
import {
  botCatalogPage,
  prepareBotTurn,
  prepareWorkbenchGroup,
  teamCreationModel,
} from "./session-bots.js";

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

test("a pasted mention limits delivery even without a space or with a full-width marker", () => {
  for (const text of ["请@web，复核", "请＠工程师·web，复核", "请复核。@web 再检查", "＠web！"]) {
    const result = prepareBotTurn({ ...draft, choice: group, text });
    expect(result.sessionMessageTargets?.map((t) => t.workspaceProfile)).toEqual(["web"]);
  }
  expect(() => prepareBotTurn({ ...draft, choice: group, text: "请＠工程师，复核" })).toThrow(
    "重名",
  );
  for (const text of ["请联系 a@web.cn", "用 @web/sdk", "请@web工程师", "me＠web", "src/@web"]) {
    expect(prepareBotTurn({ ...draft, choice: group, text }).sessionMessageTargets).toHaveLength(2);
  }
});

test("the lead handles a team's conversation, including apparent mentions", () => {
  const fields = prepareBotTurn({
    ...draft,
    choice: { ...group, leadOnly: true },
    text: "请 @web 核对",
  });
  const plan = fields.sessionMessagePlan!;
  expect(plan.group?.leadOnly).toBe(true);
  expect(plan.inviteSlots).toHaveLength(5);
  for (const slot of plan.inviteSlots!) {
    expect(fields.sessionMessageTargets?.some(peer => peer.sessionId === slot)).toBe(false);
    expect(fields.sessionBrief).not.toContain(slot);
  }
  expect(validSessionMessagePlan({ ...plan, inviteSlots: [plan.members[0]] }, "lead")).toBe(false);
  expect(validSessionMessagePlan({ ...plan, inviteSlots: [...plan.inviteSlots!, plan.inviteSlots![0]] }, "lead")).toBe(false);
  expect(validSessionMessagePlan({ ...plan, group: { ...plan.group, leadOnly: undefined } }, "lead")).toBe(false);
  expect(fields.sessionBrief).toContain("不得代替用户授权");
  expect(fields.sessionBrief).toContain("handoff");
  expect(fields.sessionMessageTargets).toHaveLength(2);
  expect(validSessionMessagePlan(plan, "lead")).toBe(true);
  for (const leadOnly of [1, "true", false])
    expect(() =>
      prepareBotTurn({ ...draft, text: "任务", choice: { ...group, leadOnly } }),
    ).toThrow();
});

test("a launch seals a lead-first, disambiguated roster, and only a named peer receives a target", () => {
  const text = "请 @工程师·web，检查这个版本";
  const fields = prepareBotTurn({ ...draft, choice: group, text });
  const plan = fields.sessionMessagePlan!;
  expect(fields.profileChoice).toEqual({ kind: "profile", name: group.lead });
  expect(plan.inviteSlots).toBeUndefined();
  expect(plan.group?.roster.map((p) => p.profileName)).toEqual(["owner", "web", "qa"]);
  expect(validSessionMessagePlan(plan, "lead")).toBe(true);
  expect(validSessionMessagePlan({ ...plan, group: { ...plan.group, roster: [] } }, "lead")).toBe(
    false,
  );
  expect(fields.sessionMessageTargets?.map((t) => t.sessionId)).toEqual([plan.members[0]!]);
  const byHandle = prepareBotTurn({ ...draft, choice: group, text: "请 @web 独立复核" });
  expect(byHandle.sessionMessageTargets?.map((t) => t.workspaceProfile)).toEqual(["web"]);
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

test("a stale name never turns the first explicit mention into an unrestricted launch", () => {
  const team = { ...group, id: "review", mode: "auto" as const };
  saveDigitalHumanTeam(team);
  const revision = botCatalogPage(catalog)!.teams[0]!.revision;
  const expectedLabels = ["工程师", "负责人", "工程师"];
  const request = { ...draft, text: "请 @工程师·web 核对" };
  const choices = [
    { ...group, expectedLabels },
    { kind: "team", id: "review", revision, expectedLabels },
  ];
  for (const choice of choices)
    expect(prepareBotTurn({ ...request, choice }).sessionMessageTargets).toHaveLength(1);
  saveWorkspaceProfile({ name: "web", label: "前端", basePreset: "general" });
  for (const choice of choices)
    expect(() => prepareBotTurn({ ...request, choice })).toThrow("重新选择");
  expect(() =>
    prepareBotTurn({
      ...request,
      choice: { ...group, expectedLabels: expectedLabels.slice(1) },
    }),
  ).toThrow();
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
  expect(() =>
    prepareWorkbenchGroup(
      {
        ...turn,
        choice: { ...turn.choice, expectedLabels: ["前端", "负责人", "工程师"] },
      },
      candidates,
    ),
  ).toThrow("重新选择");
  expect(() => prepareWorkbenchGroup(turn, candidates.slice(0, 2))).toThrow();
  candidates[2]!.workspaceProfile = "owner";
  expect(() => prepareWorkbenchGroup(turn, candidates)).toThrow();
});

test("external profiles are desktop-only before launch, even if a different member is mentioned", () => {
  const role = { name: "qa", label: "测试", basePreset: "general" };
  const preference = { id: "codex", model: "private" };
  saveWorkspaceProfile({ ...role, runtimeHint: preference });
  saveDigitalHumanTeam({ ...group, id: "release", mode: "auto" });
  const original = botCatalogPage(catalog)!;
  expect(original.teams).toHaveLength(1);
  expect(original.contacts.find((c) => c.name === role.name)?.startOnDesktop).toBeUndefined();
  saveWorkspaceProfile({ ...role, runtime: preference });
  const page = botCatalogPage(catalog)!;
  expect(sessionV3["session-v2/sessions/bots"].result.parse(page)).toEqual(page);
  expect(page.contacts.find((c) => c.name === role.name)).toEqual({
    name: role.name,
    label: role.label,
    startOnDesktop: true,
  });
  expect(page.teams).toHaveLength(0);
  expect(page.revision).not.toBe(original.revision);
  expect(JSON.stringify(page)).not.toMatch(/private|codex|runtime/);
  for (const choice of [
    group,
    { kind: "team", id: "release", revision: original.teams[0]!.revision },
  ])
    expect(() => prepareBotTurn({ ...draft, choice, text: "@工程师" })).toThrow("外部运行时");
});

test("native digital human models are local, usable and bound on first send", () => {
  const item = { tag: "text", catalogId: "openai", credentialId: "key", model: "gpt-4o" };
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      credentials: [
        { id: "key", catalogId: "openai", apiKey: "fixture", baseUrl: "http://127.0.0.1:1/v1" },
      ],
      modelConnections: [
        { ...item, id: "other" },
        { ...item, id: "role-model", model: "gpt-5" },
      ],
      defaults: { text: "other" },
    }),
  );
  const role = { name: "owner", label: "负责人", basePreset: "general" };
  const bind = (runtime: Parameters<typeof saveWorkspaceProfile>[0]["runtime"]) =>
    saveWorkspaceProfile({ ...role, runtime });
  const start = (choice: unknown) =>
    prepareBotTurn({ ...draft, workspaceRoot: home, text: "hi", choice });
  const direct = { kind: "direct", profile: "owner" };
  for (const runtime of [{ id: "codex" }, { id: "native" }, { id: "native", model: "missing" }]) {
    bind(runtime);
    expect(() => start(direct)).toThrow("数字人");
    expect(() => start(group)).toThrow("数字人");
  }
  bind({ id: "native", model: "role-model", effort: "high" });
  for (const input of [direct, group])
    expect(start(input)).toMatchObject({ model: "role-model", effort: "high" });
  expect(JSON.stringify(botCatalogPage(catalog))).not.toMatch(/role-model|other|credential|high/);
  expect(
    teamCreationModel({ model: "role-model", effort: "high", permission: "bypassPermissions" }),
  ).toEqual({
    settings: { model: "role-model", effort: "high" },
  });
  expect(teamCreationModel({ effort: "high" })).toBeUndefined();
  expect(teamCreationModel({ model: "other", effort: 42 })).toBeUndefined();
});
