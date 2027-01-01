import { describe, expect, test } from "bun:test";
import { buildTeamBriefings } from "./digital-human-team-briefing.js";
import type { DigitalHumanTeam } from "./digital-human-team.js";

const team: DigitalHumanTeam = {
  id: "video-squad",
  name: "视频小队",
  members: ["video-director", "video-engineer", "video-doctor"],
  mode: "divide",
  lead: "video-director",
  playbook: "导演先出分镜，发给工程师渲染；出片后交医生验收。",
};

const roster = [
  { profileName: "video-director", sessionId: "s-dir", label: "短片导演" },
  { profileName: "video-engineer", sessionId: "s-eng", label: "视频工程师" },
  { profileName: "video-doctor", sessionId: "s-doc", label: "成片医生" },
];

describe("buildTeamBriefings", () => {
  test("keeps a lead-only launch goal out of member drafts and explains the relay", () => {
    const [lead, ...members] = buildTeamBriefings(team, roster, "仅供团长参考", true);
    expect(lead!.text).toContain("仅供团长参考");
    expect(lead!.text).toContain("直接送达成员");
    expect(lead!.text).toContain("每次授权只适用于原请求");
    expect(lead!.text).toContain("不展示内部编号");
    for (const member of members) expect(member.text).not.toContain("仅供团长参考");
  });

  test("binds ordered parallel steps to this launch, keeping the goal and shared rules", () => {
    const definition = {
      ...team,
      workflow: [
        { members: ["video-engineer", "video-doctor"], task: "各自检查素材" },
        { members: ["video-engineer"], task: "整理检查结果" },
      ],
    };
    const [lead, member] = buildTeamBriefings(definition, roster, "准备交付");
    expect(lead.sessionMessagePlan?.steps).toEqual([["s-eng", "s-doc"], ["s-eng"]]);
    expect(lead.text).toContain("准备交付");
    expect(lead.text).toContain(team.playbook!);
    expect(lead.text).toContain("第 1 步 · 视频工程师 (`s-eng`)、成片医生 (`s-doc`)");
    expect(lead.text.indexOf("各自检查素材")).toBeLessThan(lead.text.indexOf("整理检查结果"));
    expect(member.sessionMessagePlan).toBeUndefined();
    expect(member.text).toContain("自动回传");
    expect(() => buildTeamBriefings(definition, roster.slice(0, 2), undefined)).toThrow();
    const other = roster.map((slot) => ({ ...slot, sessionId: slot.sessionId + "-new" }));
    expect(buildTeamBriefings(definition, other, undefined)[0]?.sessionMessagePlan?.steps).toEqual([
      ["s-eng-new", "s-doc-new"],
      ["s-eng-new"],
    ]);
  });

  test("gives the lead the exact same disambiguated tokens as the @ picker", () => {
    const people = roster.map((m, i) => (i ? { ...m, label: "审核" } : m));
    const [lead, member] = buildTeamBriefings(team, people, undefined);
    expect(lead!.text).toContain(`审核·${people[1]!.profileName} — Session id \`s-eng\``);
    expect(lead!.text).toContain(`审核·${people[2]!.profileName} — Session id \`s-doc\``);
    expect(member!.text).toContain(`审核·${people[1]!.profileName}`);
    expect(people[1]!.label).toBe("审核");
  });

  test("gives the lead every teammate's Session id plus the playbook", () => {
    const briefings = buildTeamBriefings(team, roster, "做一条介绍视频");
    const lead = briefings.find((b) => b.sessionId === "s-dir");
    expect(lead).toBeDefined();
    expect(lead?.sessionMessagePlan).toEqual({ members: ["s-eng", "s-doc"] });
    expect(lead?.text).toContain("追问");
    // Without the ids the lead cannot use SendMessageToSession at all — that is
    // the whole reason teams did nothing before.
    expect(lead!.text).toContain("s-eng");
    expect(lead!.text).toContain("s-doc");
    expect(lead!.text).toContain("视频工程师");
    expect(lead!.text).toContain("导演先出分镜");
    expect(lead!.text).toContain("做一条介绍视频");
    // The lead must not be told to report to itself.
    expect(lead!.text).not.toContain("s-dir");
  });

  test("tells each member who the lead is and how to report back", () => {
    const briefings = buildTeamBriefings(team, roster, "做一条介绍视频");
    const member = briefings.find((b) => b.sessionId === "s-eng");
    expect(member!.text).toContain("短片导演");
    expect(member!.text).toContain("s-dir");
    expect(member!.text).toContain("SendMessageToSession");
    // Members get the goal, but not the playbook — coordination is the lead's job.
    expect(member!.text).toContain("做一条介绍视频");
    expect(member!.text).not.toContain("导演先出分镜");
  });

  test("a leaderless team gives everyone the goal and the full roster", () => {
    const briefings = buildTeamBriefings(
      { ...team, lead: undefined, playbook: undefined },
      roster,
      "各自调研",
    );
    expect(briefings).toHaveLength(3);
    for (const briefing of briefings) {
      expect(briefing.text).toContain("各自调研");
      expect(briefing.text).toContain("视频小队");
    }
  });

  test("a leaderless team gives every member the shared collaboration rules", () => {
    const briefings = buildTeamBriefings(
      { ...team, lead: undefined, playbook: "每人给出证据、风险和建议。" },
      roster,
      "各自调研",
    );
    expect(briefings).toHaveLength(3);
    for (const briefing of briefings) {
      expect(briefing.text).toContain("共同工作规则");
      expect(briefing.text).toContain("每人给出证据、风险和建议");
    }
  });

  test("no goal still produces a usable briefing", () => {
    const briefings = buildTeamBriefings(team, roster, undefined);
    expect(briefings.length).toBeGreaterThan(0);
    // Placeholder text would be worse than simply omitting the goal line.
    expect(briefings[0].text).not.toContain("undefined");
  });

  test("a member with no Session id is skipped rather than briefed blindly", () => {
    const partial = [
      { profileName: "video-director", sessionId: "s-dir", label: "短片导演" },
      { profileName: "video-engineer", sessionId: "", label: "视频工程师" },
    ];
    const briefings = buildTeamBriefings(team, partial, "目标");
    expect(briefings.map((b) => b.sessionId)).toEqual(["s-dir"]);
    // The lead's roster must not advertise a teammate it cannot actually reach.
    expect(briefings[0].text).not.toContain("视频工程师");
  });

  test("returns nothing when the roster is empty", () => {
    expect(buildTeamBriefings(team, [], "目标")).toEqual([]);
  });
});
