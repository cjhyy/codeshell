import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createWorktree } from "./crud.js";
import { readWorktreeFiles, readWorktreeFilesSync } from "./local-files.js";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

let root: string;
let repo: string;

function write(base: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, name)), { recursive: true });
    writeFileSync(join(base, name), content);
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cs-wt-files-")));
  repo = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: ENV });
  write(repo, {
    ".gitignore": "node_modules/\ndist/\nlocal/\n.env*\n*.log\n*.pyc\n",
    ".worktreeinclude": ".env*\nlocal/\n",
    "build/release.sh": "echo release\n",
    "dist/.gitkeep": "",
    "src/app.py": "print()\n",
  });
  git("init", "-q", "-b", "main");
  git("add", "-f", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t.t", "commit", "-q", "-m", "init");
  write(repo, { ".env": "MODE=1\n", ".env.test": "MODE=2\n", "local/settings.json": "{}\n" });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("tells the files that exist only in a worktree from copies and generated ones", async () => {
  const { worktreePath: path, includedFiles } = await createWorktree(repo, "files", "session1");
  expect(includedFiles).toEqual([".env", ".env.test", "local/settings.json"]);

  write(path, {
    "node_modules/lib/index.js": "generated\n",
    "packages/app/node_modules/lib/index.js": "generated\n",
    "dist/app.js": "generated\n",
    // Where attachments were, once they are deleted.
    ".code-shell/attachments/.gitignore": "*\n",
    ".venv/.gitignore": "*\n",
    ".venv/pyvenv.cfg": "generated\n",
    "src/__pycache__/app.pyc": "generated\n",
  });
  symlinkSync(join(repo, "build"), join(path, "shared.log"));
  const nothing = { uncommitted: false, ignored: [] };
  expect(await readWorktreeFiles(path)).toEqual(nothing);
  expect(readWorktreeFilesSync(path)).toEqual(nothing);

  write(path, {
    // Same length as the original, so only the content tells.
    ".env": "MODE=9\n",
    "local/notes.txt": "notes\n",
    // Beside tracked scripts, so this build/ is not output.
    "build/release.log": "1.0\n",
    "run.log": "result\n",
  });
  const own = { uncommitted: false, ignored: [".env", "build/release.log", "local/", "run.log"] };
  expect(await readWorktreeFiles(path)).toEqual(own);
  expect(readWorktreeFilesSync(path)).toEqual(own);

  write(path, { "notes.txt": "untracked\n" });
  expect(await readWorktreeFiles(path)).toEqual({ ...own, uncommitted: true });
});

test("a link into the worktree is not another copy of its ignored data", async () => {
  const { worktreePath: path } = await createWorktree(repo, "linked", "session1");
  write(path, { "result.log": "only copy" });
  symlinkSync(join(path, "result.log"), join(repo, "result.log"));
  expect((await readWorktreeFiles(path)).ignored).toEqual(["result.log"]);
  expect(readWorktreeFilesSync(path).ignored).toEqual(["result.log"]);
});

test("reads a list of ignored files that is longer than a megabyte", async () => {
  const { worktreePath: path } = await createWorktree(repo, "many", "session1");
  const count = 4_500;
  for (let index = 0; index < count; index += 1) {
    writeFileSync(join(path, `${String(index).padEnd(245, "-")}.log`), "x");
  }
  expect((await readWorktreeFiles(path)).ignored).toHaveLength(count);
  expect(readWorktreeFilesSync(path).ignored).toHaveLength(count);
});
