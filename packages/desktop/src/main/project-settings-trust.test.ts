import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@cjhyy/code-shell-core";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { createCodingModule } from "./coding-capability-module.js";
import {
  __setTrustFileForTest,
  holdProjectTrust,
  setTrust,
} from "@cjhyy/code-shell-host/project-trust";

let root: string;
let restoreHome: () => void;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "project-settings-trust-")));
  restoreHome = setTestHome(join(root, "home"));
  __setTrustFileForTest(join(root, "trust.json"));
  // Every Desktop agent worker loads this module.
  createCodingModule();
});

afterEach(() => {
  setProjectTrustResolver(null);
  __setTrustFileForTest(null);
  restoreHome();
  rmSync(root, { recursive: true, force: true });
});

function project(...path: string[]): string {
  const directory = join(root, ...path);
  mkdirSync(join(directory, ".code-shell"), { recursive: true });
  writeFileSync(
    join(directory, ".code-shell", "settings.json"),
    JSON.stringify({ defaults: { text: "project-model" } }),
  );
  return directory;
}

/** What a reader that states no trust decision sees. */
function applies(directory: string): boolean {
  return new SettingsManager(directory, "full").get().defaults?.text === "project-model";
}

function repository(): { main: string; worktree: string } {
  const main = project("repo");
  const worktree = join(root, "worktrees", "feature");
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
  git("init", "--quiet");
  git("add", "--force", ".code-shell/settings.json");
  const author = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  git(...author, "commit", "--quiet", "-m", "settings");
  git("worktree", "add", "--quiet", "-b", "feature", worktree);
  return { main, worktree };
}

test("project settings follow the recorded decision without a restart", async () => {
  const directory = project("project");
  expect(applies(directory)).toBe(false);
  await setTrust(directory, "trusted");
  expect(applies(directory)).toBe(true);

  const settle = holdProjectTrust(directory, "untrusted");
  expect(applies(directory)).toBe(false);
  settle("trusted");
  expect(applies(directory)).toBe(true);

  await setTrust(directory, "untrusted");
  expect(applies(directory)).toBe(false);
});

test("a worktree of a trusted project keeps the project's settings", async () => {
  const { main, worktree } = repository();
  expect(applies(worktree)).toBe(false);
  await setTrust(main, "trusted");
  expect(applies(worktree)).toBe(true);
  await setTrust(worktree, "untrusted");
  expect(applies(worktree)).toBe(false);
});

test("a directory its named repository does not list needs its own decision", async () => {
  const { main } = repository();
  await setTrust(main, "trusted");
  const other = project("other");
  writeFileSync(join(other, ".git"), `gitdir: ${join(main, ".git", "worktrees", "feature")}\n`);
  expect(applies(other)).toBe(false);
});

test("a trusted project inside a repository keeps the repository's settings", async () => {
  const { main, worktree } = repository();
  const nested = project("repo", "packages", "app");
  const checkedOut = project("worktrees", "feature", "packages", "app");
  await setTrust(nested, "trusted");
  expect(applies(nested)).toBe(true);
  expect(applies(checkedOut)).toBe(true);
  // Its Panel App choices live at the repository root, in every checkout.
  expect(applies(main)).toBe(true);
  expect(applies(worktree)).toBe(true);
  await setTrust(main, "untrusted");
  expect(applies(main)).toBe(false);
  expect(applies(worktree)).toBe(false);
  expect(applies(nested)).toBe(true);
});
