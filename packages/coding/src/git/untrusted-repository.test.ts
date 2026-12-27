import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import {
  fixtureGit,
  fixtureRepository,
  markingProgram,
  repositoryNamingProgram,
} from "../../../../tests/helpers/repository-programs.js";
import { snapshotDriveGitState } from "../tools/drive-agent-git-changes.js";
import { subAgentWorktree } from "./worktree/subagent.js";

/** The Git a worker runs around an isolated agent, in a host that keeps trust decisions. */
describe.skipIf(process.platform === "win32")("isolated work in a project nobody trusted", () => {
  let root: string;
  let trusted: boolean;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "untrusted-worktree-")));
    trusted = false;
    setProjectTrustResolver(() => trusted);
  });

  afterEach(() => {
    setProjectTrustResolver(null);
    rmSync(root, { recursive: true, force: true });
  });

  test("waits for trust where the repository names a program", async () => {
    const { directory, program, ran } = repositoryNamingProgram(
      join(root, "project"),
      "a content filter",
    );
    fixtureGit(directory, "config", "filter.mark.smudge", program);
    expect(snapshotDriveGitState(directory)).toBeUndefined();
    await expect(subAgentWorktree.create(directory, "agent-01")).rejects.toThrow("Trust");
    expect(ran()).toBe(false);

    trusted = true;
    expect(snapshotDriveGitState(directory)?.dirty.size).toBe(2);
    expect(ran()).toBe(true);
    await subAgentWorktree.create(directory, "agent-02");
    expect(ran()).toBe(true);
  });

  test("starts no hook of the repository", async () => {
    const directory = fixtureRepository(join(root, "project"));
    const { program, ran } = markingProgram(join(root, "program"));
    const hooks = join(directory, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    const hook = `#!/bin/sh\n'${program}' < /dev/null\n`;
    writeFileSync(join(hooks, "post-checkout"), hook, { mode: 0o755 });

    const worktree = await subAgentWorktree.create(directory, "agent-01");
    expect(existsSync(join(worktree.root, "notes.txt"))).toBe(true);
    expect(snapshotDriveGitState(worktree.root)?.dirty.size).toBe(0);
    expect(ran()).toBe(false);

    trusted = true;
    await subAgentWorktree.create(directory, "agent-02");
    expect(ran()).toBe(true);
  });
});
