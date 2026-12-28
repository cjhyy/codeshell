import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { summarizeProjectTrust } from "./project-trust-summary.js";

let repo: string;

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "project-trust-summary-")));
  mkdirSync(join(repo, ".git"));
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

function write(file: string, content: unknown): string {
  const target = join(repo, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  return target;
}

test("panels come from the repository root, for a project inside it and for its worktree", () => {
  write(".code-shell/settings.json", { panelAppBindings: ["team-panel"], env: { ROOT_ONLY: "1" } });
  write("packages/app/.code-shell/settings.json", { env: { APP_FLAG: "1" } });
  write("tree/.git", `gitdir: ${join(repo, ".git", "worktrees", "tree")}\n`);

  expect(summarizeProjectTrust(join(repo, "packages/app"))).toMatchObject({
    panels: ["team-panel"],
    envKeys: ["APP_FLAG"],
    otherSettings: [],
  });
  expect(summarizeProjectTrust(join(repo, "tree"))).toMatchObject({
    panels: ["team-panel"],
    envKeys: [],
  });
});

test("a plugin hook the project switches on is mentioned without its command", () => {
  write(".code-shell/settings.json", {
    capabilityOverrides: { pluginHooks: { "team-plugin:on_agent_start:echo hook-command": "on" } },
  });
  const summary = summarizeProjectTrust(repo);
  expect(summary.otherSettings).toEqual(["capabilityOverrides"]);
  expect(JSON.stringify(summary)).not.toContain("hook-command");
});

test("files for other agents are read through links, as those agents read them", () => {
  const shared = write("shared/claude.json", { apiKeyHelper: "echo helper-command" });
  mkdirSync(join(repo, ".claude"));
  symlinkSync(shared, join(repo, ".claude", "settings.json"));
  symlinkSync(join(repo, "missing.json"), join(repo, ".mcp.json"));
  const summary = summarizeProjectTrust(repo);
  expect(summary.agents).toMatchObject([{ agent: "claude-code", commands: ["apiKeyHelper"] }]);
  expect(summary.unreadable).toEqual([]);
  expect(JSON.stringify(summary)).not.toContain("helper-command");
});

test("the trust question names a skipped instruction link without disclosing its target", () => {
  symlinkSync(import.meta.path, join(repo, "CLAUDE.md"));
  expect(summarizeProjectTrust(repo).skippedInstructions).toEqual(["CLAUDE.md"]);
});
