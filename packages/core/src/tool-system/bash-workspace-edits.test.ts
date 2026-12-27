import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoApprovalBackend, PermissionClassifier } from "./permission.js";
import { answering, startToolRun } from "../../tests/tool-run.fixture.js";

let root: string;
let cwd: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-edit-")));
  cwd = join(root, "project");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "input"), "saved");
  symlinkSync(root, join(cwd, "linked"));
  symlinkSync(join(root, "missing"), join(cwd, "dangling"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("automatic mode does not approve programs or paths that exceed a workspace edit", async () => {
  const setting = { cwd, sandbox: { missing: false } };
  for (const command of [
    "touch ../other", "mkdir linked/outside", "touch dangling", "mkdir -p .git/hooks",
    "touch $TARGET", "touch ~/outside", "touch input", "cp input target", "mv input target",
    "npm test", "npm run build", "git commit -m work", "git stash push", "git add .",
    "make", "cargo test", "bun test", "npm list",
  ]) {
    const { asked, backend } = answering(false);
    const classifier = new PermissionClassifier([], "auto", new AutoApprovalBackend(backend));
    const args = { command };
    expect(classifier.classify("Bash", args, false, false, setting), command).toBe("ask");
    expect(await classifier.handleAsk("Bash", args), command).toBe(false);
    expect(asked.at(-1)?.args.command).toBe(command);
    asked.length = 0;
  }
  expect(new PermissionClassifier([], "auto").classify("Bash", { command: "touch out" })).toBe("ask");
});

test("the executor keeps local directory and file creation available", async () => {
  const { asked, backend } = answering(false);
  const run = await startToolRun({ cwd, permissionMode: "auto", approvalBackend: backend });
  for (const command of ["mkdir -p notes/today", "touch 'notes/today/day one'", "ls notes"]) {
    const result = await run.call("Bash", { command });
    expect(result.isError, result.error).toBeFalsy();
  }
  expect(asked).toHaveLength(0);
});
