import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fixtureGit,
  fixtureRepository,
  markingProgram,
  PROGRAM_SETTINGS,
  repositoryNamingProgram,
} from "../../../../tests/helpers/repository-programs.js";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { HookRegistry } from "../hooks/registry.js";
import type { ApprovalRequest, PermissionMode, PermissionRule } from "../types.js";
import { ToolExecutor } from "./executor.js";
import { AutoApprovalBackend, PermissionClassifier } from "./permission.js";
import { ToolRegistry } from "./registry.js";

/** The real executor and Bash tool, with commands that count as reading. */
describe.skipIf(process.platform === "win32")(
  "Git a model types where a repository names a program",
  () => {
    let root: string;
    let restoreHome: () => void;

    beforeEach(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), "typed-git-")));
      restoreHome = setTestHome(join(root, "home"));
    });

    afterEach(() => {
      restoreHome();
      rmSync(root, { recursive: true, force: true });
    });

    /** Runs `command` for a user who gives `approved` to every question. */
    async function run(
      cwd: string,
      command: string,
      mode: PermissionMode,
      { trusted = false, approved = false, rules = [] as PermissionRule[] } = {},
    ) {
      const asked: ApprovalRequest[] = [];
      const user = {
        requestApproval: async (request: ApprovalRequest) => {
          asked.push(request);
          return { approved };
        },
      };
      const executor = new ToolExecutor(
        new ToolRegistry({ builtinTools: ["Bash"] }),
        new PermissionClassifier(
          rules,
          mode,
          mode === "auto" ? new AutoApprovalBackend(user) : user,
        ),
        new HookRegistry(),
      );
      executor.setContext({ cwd, projectTrusted: trusted, planMode: mode === "plan" } as never);
      const result = await executor.executeSingle({
        id: "call",
        toolName: "Bash",
        args: { command },
      });
      return { asked, result };
    }

    /** The command starts the program in a trusted project, and asks first in any other. */
    async function asksFirst(directory: string, command: string, ran: () => boolean) {
      expect((await run(directory, command, "default")).asked).toHaveLength(1);
      expect(ran()).toBe(false);
      expect((await run(directory, command, "default", { trusted: true })).asked).toEqual([]);
      expect(ran()).toBe(true);
    }

    for (const setting of PROGRAM_SETTINGS)
      test(`${setting}: status waits for an answer until the project is trusted`, async () => {
        const { directory, ran } = repositoryNamingProgram(join(root, "project"), setting);
        for (const mode of ["default", "auto"] as const) {
          const { asked, result } = await run(directory, "git status", mode);
          expect(ran()).toBe(false);
          expect(asked).toMatchObject([{ toolName: "Bash", riskLevel: "high" }]);
          expect(result.isError).toBe(true);
        }
        const planned = await run(directory, "git status", "plan");
        expect(ran()).toBe(false);
        expect(planned.asked).toEqual([]);
        expect(planned.result.error).toContain("Plan mode");

        expect(
          (await run(directory, "git status", "default", { approved: true })).result.result,
        ).toContain("new.md");
        expect(ran()).toBe(true);
        const trusted = await run(directory, "git status", "plan", { trusted: true });
        expect(trusted.asked).toEqual([]);
        expect(trusted.result.result).toContain("new.md");
        expect(ran()).toBe(true);
      });

    test("a text converter or a manual viewer: what starts it waits for an answer", async () => {
      const directory = fixtureRepository(join(root, "project"));
      const { program, ran } = markingProgram(join(root, "program"));
      appendFileSync(join(directory, "notes.txt"), "second\n");
      fixtureGit(directory, "config", "diff.mark.textconv", program);
      for (const command of ["git diff", "git log -p", "git show", "git log -p | head -5"])
        await asksFirst(directory, command, ran);
      fixtureGit(directory, "config", "--unset", "diff.mark.textconv");
      fixtureGit(directory, "config", "man.viewer", "mark");
      fixtureGit(directory, "config", "man.mark.cmd", program);
      await asksFirst(directory, "git status --help", ran);
    });

    test("a submodule whose files are gone: what still reads it waits for an answer", async () => {
      const { directory, program, ran } = repositoryNamingProgram(
        join(root, "project"),
        "a submodule",
      );
      const module = join(directory, "module");
      fixtureGit(module, "commit", "--quiet", "--all", "-m", "second");
      fixtureGit(module, "config", "diff.external", program);
      fixtureGit(directory, "add", "module");
      fixtureGit(directory, "commit", "--quiet", "-m", "newer module");
      rmSync(module, { recursive: true });
      ran();
      expect((await run(directory, "git show", "default")).asked).toEqual([]);
      expect(ran()).toBe(false);
      await asksFirst(directory, "git show --submodule=diff", ran);
      fixtureGit(directory, "config", "diff.submodule", "diff");
      await asksFirst(directory, "git show", ran);
    });

    test("a hook of the repository: status waits for an answer", async () => {
      const directory = fixtureRepository(join(root, "project"));
      const { program, ran } = markingProgram(join(root, "program"));
      for (const hooks of [join(directory, ".git", "hooks"), join(directory, "hooks")]) {
        mkdirSync(hooks, { recursive: true });
        await copyFile(program, join(hooks, "post-index-change"));
        chmodSync(join(hooks, "post-index-change"), 0o755);
        if (hooks.endsWith("project/hooks"))
          fixtureGit(directory, "config", "core.hooksPath", hooks);
        fixtureGit(directory, "-c", "core.hooksPath=/dev/null", "update-index", "--really-refresh");
        // Each hook location needs a real index refresh, even when both
        // iterations run in the same second and Git ignores subsecond times.
        const notes = join(directory, "notes.txt");
        const earlier = new Date(statSync(notes).mtimeMs - 60_000);
        utimesSync(notes, earlier, earlier);
        expect((await run(directory, "git status", "default")).asked).toHaveLength(1);
        expect(ran()).toBe(false);
        await run(directory, "git status", "default", { trusted: true });
        expect(ran()).toBe(true);
        rmSync(join(directory, ".git", "hooks"), { recursive: true, force: true });
      }
    });

    test("other repositories, folders and commands are read without a question", async () => {
      const origin = fixtureRepository(join(root, "origin"));
      const clone = join(root, "clone");
      fixtureGit(root, "clone", "--quiet", origin, clone);
      fixtureGit(clone, "config", "user.name", "Test");
      fixtureGit(clone, "config", "core.hooksPath", ".husky/_");
      fixtureGit(clone, "config", "pull.rebase", "true");
      fixtureGit(clone, "config", "alias.st", "status --short");
      mkdirSync(join(clone, "docs"));
      const folder = join(root, "folder");
      mkdirSync(folder);
      for (const [cwd, command] of [
        [clone, "git status"],
        [clone, "git log --oneline | head -3"],
        [join(clone, "docs"), "git diff"],
        [folder, "git status"],
      ] as const)
        for (const mode of ["default", "plan"] as const) {
          const { asked, result } = await run(cwd, command, mode);
          expect(asked).toEqual([]);
          if (cwd !== folder) expect(result.isError).toBeFalsy();
        }
      const { directory } = repositoryNamingProgram(join(root, "project"), "a content filter");
      expect((await run(directory, "ls", "plan")).asked).toEqual([]);
      expect((await run(directory, "ls", "plan")).result.result).toContain("notes.txt");
    });

    test("what the user already allowed still runs", async () => {
      const { directory, ran } = repositoryNamingProgram(join(root, "project"), "a content filter");
      const rule: PermissionRule = {
        tool: "Bash",
        argsPattern: { command: "^git status$" },
        decision: "allow",
      };
      expect((await run(directory, "git status", "default", { rules: [rule] })).asked).toEqual([]);
      expect(ran()).toBe(true);
      expect((await run(directory, "git status", "bypassPermissions")).asked).toEqual([]);
      expect(ran()).toBe(true);
    });
  },
);
