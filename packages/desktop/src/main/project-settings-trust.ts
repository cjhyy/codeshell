import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { resolvePanelAppBindingProjectPath } from "@cjhyy/code-shell-core";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { linkedWorktree } from "./linked-worktree.js";
import { readTrustDecisions } from "./trust-store.js";

/**
 * Apply the user's trust decisions to every project settings read in this
 * process. Each process and worker thread of the application calls this before
 * it reads any settings.
 */
export function registerProjectSettingsTrust(): void {
  setProjectTrustResolver(projectSettingsTrusted);
}

function projectSettingsTrusted(cwd: string): boolean {
  const decisions = readTrustDecisions();
  const directory = realpathSync(cwd);
  const own = decisions[directory];
  if (own) return own === "trusted";
  // Sessions of a project also run in its worktrees, which nobody is asked about.
  const worktree = linkedWorktree(directory);
  const project = worktree
    ? join(worktree.repository, relative(worktree.root, directory))
    : directory;
  const decided = decisions[project];
  if (decided) return decided === "trusted";
  // A project inside a repository keeps its Panel App choices at the repository root.
  return Object.entries(decisions).some(
    ([path, level]) => level === "trusted" && resolvePanelAppBindingProjectPath(path) === project,
  );
}
