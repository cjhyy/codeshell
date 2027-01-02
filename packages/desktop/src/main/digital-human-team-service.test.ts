import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWorkspaceProfile } from "@cjhyy/code-shell-core/internal";
import {
  deleteDigitalHumanTeam,
  listDigitalHumanTeams,
  readDigitalHumanTeam,
  saveDigitalHumanTeam,
} from "./digital-human-team-service.js";

let home: string;
let previousHome: string | undefined;

function seedRepoTeamCatalog(): void {
  const repoDir = join(home, "human-repos", "owner-repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(
    join(home, "human-repos.json"),
    JSON.stringify({ repos: [{ repo: "owner/repo", addedAt: 1 }] }),
  );
  writeFileSync(
    join(repoDir, "humans.json"),
    JSON.stringify({
      name: "repo",
      humans: [{ name: "researcher" }, { name: "developer" }],
      teams: [
        {
          id: "repo-pair",
          name: "Repo Pair",
          members: ["researcher", "developer"],
          lead: "researcher",
        },
      ],
    }),
  );
  for (const name of ["researcher", "developer"]) {
    const profileDir = join(repoDir, "humans", name);
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(profileDir, "profile.json"),
      JSON.stringify({
        name,
        label: name,
        basePreset: "general",
        plugins: [],
        skills: [],
        mcp: [],
        agents: [],
        portableMemory: false,
      }),
    );
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cs-digital-human-teams-"));
  previousHome = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home;
  for (const name of ["researcher", "developer"]) {
    saveWorkspaceProfile({
      name,
      label: name,
      basePreset: "general",
      plugins: [],
      skills: [],
      mcp: [],
      agents: [],
      portableMemory: false,
    });
  }
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe("digital-human team service", () => {
  test("persists workflow steps and rejects invalid edits without overwriting the team", () => {
    const team = saveDigitalHumanTeam({
      id: "workflow", name: "Workflow", mode: "auto",
      members: ["researcher", "developer"], lead: "researcher",
      workflow: [{ members: ["developer"], task: "  Deliver  " }],
    });
    expect(readDigitalHumanTeam(team.id)?.workflow).toEqual([{ members: ["developer"], task: "Deliver" }]);
    for (const members of [[], ["researcher"], ["unknown"], ["developer", "developer"]]) {
      expect(() => saveDigitalHumanTeam({ ...team, workflow: [{ members, task: "Check" }] })).toThrow();
    }
    for (const task of [" ", "x".repeat(481)]) {
      expect(() => saveDigitalHumanTeam({ ...team, workflow: [{ members: ["developer"], task }] })).toThrow();
    }
    expect(() => saveDigitalHumanTeam({ ...team, lead: undefined })).toThrow();
    expect(() => saveDigitalHumanTeam({ ...team, workflow: Array(13).fill(team.workflow![0]) })).toThrow();
    expect(readDigitalHumanTeam(team.id)).toEqual(team);
    saveDigitalHumanTeam({ ...team, workflow: undefined }, undefined, team);
    expect(() => saveDigitalHumanTeam(team, undefined, team)).toThrow(/changed/);
  });

  test("revoked edits and deletes preserve the last published team", () => {
    const team = saveDigitalHumanTeam({
      id: "pair",
      name: "Pair",
      mode: "auto",
      members: ["researcher", "developer"],
    });
    const revoked = () => {
      throw Error("revoked");
    };
    expect(() => saveDigitalHumanTeam({ ...team, name: "changed" }, revoked)).toThrow(/revoked/);
    expect(() => deleteDigitalHumanTeam(team.id, revoked)).toThrow(/revoked/);
    expect(readDigitalHumanTeam(team.id)).toEqual(team);
  });
  test("persists, lists and deletes a team", () => {
    saveDigitalHumanTeam({
      id: "build-team",
      name: "构建小队",
      description: "Pet 自动分工",
      members: ["researcher", "developer"],
      mode: "auto",
    });
    expect(listDigitalHumanTeams()).toEqual([
      {
        id: "build-team",
        name: "构建小队",
        description: "Pet 自动分工",
        members: ["researcher", "developer"],
        mode: "auto",
      },
    ]);
    deleteDigitalHumanTeam("build-team");
    expect(listDigitalHumanTeams()).toEqual([]);
  });

  test("keeps repo provenance on a local override and restores the source on delete", () => {
    seedRepoTeamCatalog();
    expect(listDigitalHumanTeams()).toEqual([
      expect.objectContaining({
        id: "repo-pair",
        name: "Repo Pair",
        sourceRepo: "owner/repo",
      }),
    ]);

    saveDigitalHumanTeam({
      id: "repo-pair",
      name: "My Repo Pair",
      members: ["researcher", "developer"],
      mode: "auto",
      playbook: "Use my local workflow.",
    });
    expect(listDigitalHumanTeams()).toEqual([
      expect.objectContaining({
        id: "repo-pair",
        name: "My Repo Pair",
        sourceRepo: "owner/repo",
        localOverride: true,
      }),
    ]);

    deleteDigitalHumanTeam("repo-pair");
    expect(listDigitalHumanTeams()).toEqual([
      expect.objectContaining({
        id: "repo-pair",
        name: "Repo Pair",
        sourceRepo: "owner/repo",
      }),
    ]);
    expect(listDigitalHumanTeams()[0]?.localOverride).toBeUndefined();
  });

  test("rejects a team that references a missing digital human", () => {
    expect(() =>
      saveDigitalHumanTeam({
        id: "missing-member",
        name: "Missing",
        members: ["researcher", "unknown"],
        mode: "divide",
      }),
    ).toThrow(/unknown/);
  });

  test("isolates a corrupt team file and reports it without hiding valid teams", () => {
    saveDigitalHumanTeam({
      id: "valid-team",
      name: "Valid",
      members: ["researcher", "developer"],
      mode: "auto",
    });
    const brokenDir = join(home, "digital-human-teams", "broken-team");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, "team.json"), "{not-json", "utf-8");
    const issues: Array<{ id: string; path: string; error: string }> = [];

    expect(listDigitalHumanTeams({ onInvalidTeam: (issue) => issues.push(issue) })).toEqual([
      {
        id: "valid-team",
        name: "Valid",
        members: ["researcher", "developer"],
        mode: "auto",
      },
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ id: "broken-team" });
    expect(issues[0]?.path).toEndWith(join("broken-team", "team.json"));
    expect(issues[0]?.error).toContain("Invalid digital-human team");
  });

  test("atomically overwrites a team without leaving temporary files", () => {
    saveDigitalHumanTeam({
      id: "build-team",
      name: "Before",
      members: ["researcher", "developer"],
      mode: "auto",
    });
    saveDigitalHumanTeam({
      id: "build-team",
      name: "After",
      description: "Updated",
      members: ["developer", "researcher"],
      mode: "compare",
    });

    expect(listDigitalHumanTeams()[0]).toMatchObject({
      id: "build-team",
      name: "After",
      description: "Updated",
      mode: "compare",
    });
    expect(readdirSync(join(home, "digital-human-teams", "build-team"))).toEqual(["team.json"]);
  });

  test("refuses team directory and file symlinks that escape the data root", () => {
    if (process.platform === "win32") return;
    const outside = mkdtempSync(join(tmpdir(), "digital-human-team-outside-"));
    try {
      const root = join(home, "digital-human-teams");
      mkdirSync(root, { recursive: true });
      symlinkSync(outside, join(root, "linked-team"));
      expect(() =>
        saveDigitalHumanTeam({
          id: "linked-team",
          name: "Linked",
          members: ["researcher", "developer"],
          mode: "auto",
        }),
      ).toThrow(/team directory/);

      const fileTeamDir = join(root, "linked-file");
      mkdirSync(fileTeamDir, { recursive: true });
      const outsideFile = join(outside, "team.json");
      writeFileSync(
        outsideFile,
        JSON.stringify({
          id: "linked-file",
          name: "Outside",
          members: ["researcher", "developer"],
          mode: "auto",
        }),
      );
      symlinkSync(outsideFile, join(fileTeamDir, "team.json"));
      expect(() => readDigitalHumanTeam("linked-file")).toThrow(/team file/);
      expect(() =>
        saveDigitalHumanTeam({
          id: "linked-file",
          name: "Linked file",
          members: ["researcher", "developer"],
          mode: "auto",
        }),
      ).toThrow(/team file/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("rejects a symlinked teams root before listing its target", () => {
    if (process.platform === "win32") return;
    const outside = mkdtempSync(join(tmpdir(), "digital-human-teams-root-outside-"));
    const root = join(home, "digital-human-teams");
    try {
      mkdirSync(outside, { recursive: true });
      mkdirSync(join(outside, "outside-team"), { recursive: true });
      symlinkSync(outside, root);
      expect(() => listDigitalHumanTeams()).toThrow(/teams root/);
    } finally {
      rmSync(root, { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("rejects oversized team files before parsing them", () => {
    const dir = join(home, "digital-human-teams", "oversized-team");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "team.json"), "x".repeat(64 * 1024 + 1));
    expect(() => readDigitalHumanTeam("oversized-team")).toThrow(/team file/);
  });
});

test.each(["edit", "delete", "override"])(
  "a stale team %s cannot discard a new local playbook",
  async (action) => {
    const { changeProfileLibrary } = await import("./hosted-profile-library.js");
    seedRepoTeamCatalog();
    const permit = new Int32Array(new SharedArrayBuffer(4));
    const original = listDigitalHumanTeams()[0]!;
    if (action !== "override") saveDigitalHumanTeam({ ...original, name: "my team" });
    const opened = listDigitalHumanTeams()[0]!;
    saveDigitalHumanTeam({ ...opened, playbook: "newer instructions" });
    const attempt = () =>
      action === "delete"
        ? changeProfileLibrary("profiles/deleteTeam", {
            input: { id: opened.id, expected: opened },
            permit,
          })
        : changeProfileLibrary("profiles/saveTeam", {
            input: { team: { ...opened, name: "old draft" }, expected: opened },
            permit,
          });
    await expect(Promise.resolve().then(attempt)).rejects.toThrow(/changed/);
    expect(readDigitalHumanTeam(opened.id)?.playbook).toBe("newer instructions");
    expect(Atomics.load(permit, 0)).toBe(0);
  },
);

test("a current team can be customized, edited and restored to the repository", async () => {
  const { changeProfileLibrary } = await import("./hosted-profile-library.js");
  seedRepoTeamCatalog();
  const permit = () => new Int32Array(new SharedArrayBuffer(4));
  for (const name of ["custom", "revised"]) {
    const expected = listDigitalHumanTeams()[0]!;
    await changeProfileLibrary("profiles/saveTeam", {
      input: { team: { ...expected, name }, expected },
      permit: permit(),
    });
    expect(readDigitalHumanTeam(expected.id)?.name).toBe(name);
  }
  const expected = listDigitalHumanTeams()[0]!;
  await changeProfileLibrary("profiles/deleteTeam", {
    input: { id: expected.id, expected },
    permit: permit(),
  });
  expect(listDigitalHumanTeams()[0]?.name).toBe("Repo Pair");
});
