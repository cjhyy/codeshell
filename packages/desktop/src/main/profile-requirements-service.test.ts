import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import {
  formatRequirementPlan,
  installSkillRequirement,
  type SkillInstallRunner,
} from "./profile-requirements-service.js";
import type { SkillRequirement } from "@cjhyy/code-shell-core";
import { SKILLS_CLI } from "@cjhyy/code-shell-core/internal/skills";

const req = (patch: Partial<SkillRequirement> = {}): SkillRequirement => ({
  source: "github",
  repo: "heygen-com/hyperframes",
  scope: "project",
  fullDepth: false,
  ...patch,
});

describe("installSkillRequirement", () => {
  test("a revoked reviewed batch never starts its dependency installer", async () => {
    let started = false;
    await expect(
      installSkillRequirement(
        req({ skills: ["media-use"] }),
        "/repo",
        async () => {
          started = true;
          return { ok: true, stdout: "" };
        },
        () => {
          throw Error("revoked");
        },
      ),
    ).rejects.toThrow(/revoked/);
    expect(started).toBe(false);
  });
  test("runs the CLI with the exact argv the planner produced", async () => {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const runner: SkillInstallRunner = async (args, cwd) => {
      calls.push({ args, cwd });
      return { ok: true, stdout: "installed" };
    };

    const result = await installSkillRequirement(req({ skills: ["media-use"] }), "/repo", runner);

    expect(result.ok).toBe(true);
    // Project scope: the CLI must work on the workspace so files land in
    // <cwd>/.agents/skills, which the scanner reads.
    expect(calls).toEqual([
      {
        args: ["add", "heygen-com/hyperframes", "--skill", "media-use", "--agent", "*", "--yes"],
        cwd: "/repo",
      },
    ]);
  });

  test.skipIf(process.platform === "win32")(
    "the installer starts outside the project, in the command tools' environment",
    async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "skill-installer-")));
      const restoreHome = setTestHome(join(root, "home"));
      const { PATH } = process.env;
      try {
        const project = join(root, "project");
        for (const directory of [project, join(root, "bin"), join(root, "home/.code-shell")]) {
          mkdirSync(directory, { recursive: true });
        }
        writeFileSync(join(root, "bin/npx"), "#!/bin/sh\npwd\nenv\n", { mode: 0o755 });
        writeFileSync(
          join(root, "home/.code-shell/settings.json"),
          JSON.stringify({ localEnvironment: { env: { FIXTURE_PROXY: "configured" } } }),
        );
        process.env.PATH = `${join(root, "bin")}${delimiter}${PATH}`;
        process.env.FIXTURE_API_KEY = "fixture-application-key";

        const result = await installSkillRequirement(req(), project);

        if (!result.ok) throw new Error(result.error);
        const [directory, ...variables] = result.stdout.split("\n");
        expect(directory).not.toBe(project);
        expect(variables).toContain("FIXTURE_PROXY=configured");
        expect(result.stdout).not.toContain("fixture-application-key");
      } finally {
        process.env.PATH = PATH;
        delete process.env.FIXTURE_API_KEY;
        restoreHome();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("never passes a global flag", async () => {
    let seen: string[] = [];
    await installSkillRequirement(req(), "/repo", async (args) => {
      seen = args;
      return { ok: true, stdout: "" };
    });
    expect(seen).not.toContain("-g");
    expect(seen).not.toContain("--global");
  });

  test("surfaces a failing install instead of reporting success", async () => {
    const result = await installSkillRequirement(req(), "/repo", async () => ({
      ok: false,
      error: "network unreachable",
    }));
    expect(result).toEqual({ ok: false, error: "network unreachable" });
  });

  test("keeps install failures readable when a CLI returns ANSI or huge logs", async () => {
    const result = await installSkillRequirement(req(), "/repo", async () => ({
      ok: false,
      error: `\u001B[31mstart failure\u001B[0m\n${"noise".repeat(1_000)}\nfinal cause`,
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("start failure");
    expect(result.error).toContain("final cause");
    expect(result.error).toContain("已省略中间内容");
    expect(result.error).not.toContain("\u001B");
    expect(result.error.length).toBeLessThan(2_500);
  });

  test("rejects a repo that fails the schema guard before spawning anything", async () => {
    let spawned = false;
    const result = await installSkillRequirement(
      { ...req(), repo: "--version" },
      "/repo",
      async () => {
        spawned = true;
        return { ok: true, stdout: "" };
      },
    );
    expect(result.ok).toBe(false);
    // Defense in depth: the schema already guards this, but the executor must
    // re-check because it is the last gate before a child process.
    expect(spawned).toBe(false);
  });

  test("rejects a non-absolute workspace path", async () => {
    let spawned = false;
    const result = await installSkillRequirement(req(), "relative/path", async () => {
      spawned = true;
      return { ok: true, stdout: "" };
    });
    expect(result.ok).toBe(false);
    expect(spawned).toBe(false);
  });

  test("rejects unvalidated flag or wildcard selectors before reaching the runner", async () => {
    let calls = 0;
    const runner: SkillInstallRunner = async () => {
      calls++;
      return { ok: true, stdout: "" };
    };
    for (const skills of [["--global"], ["media-use", "*"], ["-g"], ["bad\0name"]]) {
      expect((await installSkillRequirement(req({ skills }), "/repo", runner)).ok).toBe(false);
    }
    expect(calls).toBe(0);
  });

  test("reviewed multi-Skill names exactly match separately executed argv", async () => {
    const names = ["media-use", "hyperframes-core", "constructor", "toString", "__proto__"];
    const requirement = req({ skills: names });
    const summary = formatRequirementPlan({
      skillInstalls: [{ requirement, missing: names }],
      missingTools: [],
      conflicts: [],
      needsInstall: true,
    });
    let argv: string[] = [];
    await installSkillRequirement(requirement, "/repo", async (args) => {
      argv = args;
      return { ok: true, stdout: "" };
    });
    expect(argv.slice(argv.indexOf("--skill") + 1, argv.indexOf("--agent"))).toEqual(names);
    expect(summary.willRun[0]).toContain(`--skill ${names.join(" ")} --agent '*' --yes`);
  });
});

describe("formatRequirementPlan", () => {
  test("distinguishes an unconfirmed minimum and a failed probe from an old version", () => {
    const summary = formatRequirementPlan({
      skillInstalls: [],
      conflicts: [],
      missingTools: [
        { bin: "custom-tool", reason: "version-unknown", required: "22", hint: "Check the CLI" },
        { bin: "broken-tool", reason: "probe-failed", required: "7" },
      ],
      needsInstall: false,
    });
    expect(summary.blockers).toHaveLength(2);
    expect(summary.blockers[0]).toContain("custom-tool");
    expect(summary.blockers[0]).toContain("无法确认");
    expect(summary.blockers[0]).toContain("≥22");
    expect(summary.blockers[0]).toContain("Check the CLI");
    expect(summary.blockers[1]).toContain("broken-tool");
    expect(summary.blockers[1]).toContain("探测失败");
    expect(summary.blockers[1]).toContain("≥7");
    expect(summary.blockers.join(" ")).not.toContain("版本过低");
    expect(summary.blockers.join(" ")).not.toContain("undefined");
    expect(summary.willRun).toEqual([]);
  });

  test("describes installs, conflicts and missing tools for the confirm dialog", () => {
    const summary = formatRequirementPlan({
      skillInstalls: [{ requirement: req({ skills: ["media-use"] }), missing: ["media-use"] }],
      conflicts: [{ name: "media-use", existingSource: "user" }],
      missingTools: [
        { bin: "ffmpeg", reason: "not-found", hint: "brew install ffmpeg" },
        { bin: "node", reason: "too-old", found: "20.1.0", required: "22" },
      ],
      needsInstall: true,
    });

    expect(summary.willRun[0]).toContain("heygen-com/hyperframes");
    expect(summary.willRun[0]).toContain("media-use");
    expect(summary.willRun[0]).toContain(
      `npx --yes ${SKILLS_CLI} add heygen-com/hyperframes --skill media-use --agent '*' --yes`,
    );
    expect(summary.warnings.join(" ")).toContain("media-use");
    expect(summary.blockers.join(" ")).toContain("ffmpeg");
    expect(summary.blockers.join(" ")).toContain("20.1.0");
    expect(summary.blockers.join(" ")).toContain("brew install ffmpeg");
  });

  test("an empty plan produces nothing to confirm", () => {
    const summary = formatRequirementPlan({
      skillInstalls: [],
      conflicts: [],
      missingTools: [],
      needsInstall: false,
    });
    expect(summary.willRun).toEqual([]);
    expect(summary.warnings).toEqual([]);
    expect(summary.blockers).toEqual([]);
  });

  test("names extension-provided Skill conflicts accurately", () => {
    const summary = formatRequirementPlan({
      skillInstalls: [{ requirement: req({ skills: ["media-use"] }), missing: ["media-use"] }],
      conflicts: [{ name: "media-use", existingSource: "panel-app" }],
      missingTools: [],
      needsInstall: true,
    });

    expect(summary.warnings).toEqual([
      '"media-use" 已存在于已安装的扩展，安装后将被本次的项目级版本遮蔽',
    ]);
  });
});
