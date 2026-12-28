import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { resolvePanelAppBindingProjectPath } from "@cjhyy/code-shell-core";
import { isProjectTrusted, setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { linkedWorktree } from "./linked-worktree.js";
import { readTrustDecisions, type TrustLevel } from "./trust-store.js";

export interface ProjectTrust {
  /** The directory whose decision counts, and for which a new one is recorded. */
  project: string;
  level: TrustLevel | "unknown";
}

/** Projects this process was told to trust, whatever is recorded about them. */
const vouched = new Set<string>();

/**
 * Apply the user's trust decisions to every project settings read in this
 * process. Each process and worker thread of the application calls this before
 * it reads any settings.
 */
export function registerProjectSettingsTrust(): void {
  setProjectTrustResolver((cwd) => {
    const { level } = readProjectTrust(cwd);
    return level === "unknown" ? undefined : level === "trusted";
  });
}

/** Trust the project of `cwd` until this process ends, without recording a decision. */
export function trustProjectForThisProcess(cwd: string): void {
  vouched.add(readProjectTrust(cwd).project);
}

/** What the user decided about the project `cwd` belongs to. */
export function readProjectTrust(cwd: string): ProjectTrust {
  let decisions = readTrustDecisions();
  if (vouched.size) {
    const overrides = { ...decisions };
    for (const project of vouched) overrides[project] = "trusted";
    decisions = overrides;
  }
  const directory = realpathSync(cwd);
  const own = decisions[directory];
  if (own) return { project: directory, level: own };
  // Sessions of a project also run in its worktrees, which nobody is asked about.
  const worktree = linkedWorktree(directory);
  const project = worktree
    ? join(worktree.repository, relative(worktree.root, directory))
    : directory;
  const decided = decisions[project];
  if (decided) return { project, level: decided };
  // A project inside a repository keeps its Panel App choices at the repository root.
  const trustedInside = Object.entries(decisions).some(
    ([path, level]) => level === "trusted" && resolvePanelAppBindingProjectPath(path) === project,
  );
  return { project, level: trustedInside ? "trusted" : "unknown" };
}

/** Another folder inherits the main folder's trust until it has its own decision. */
export function projectFolderTrusted(folder: string, mainFolder: string | undefined): boolean {
  if (isProjectTrusted(folder)) return true;
  if (!mainFolder || !isProjectTrusted(mainFolder)) return false;
  try {
    return readProjectTrust(folder).level === "unknown";
  } catch {
    return false;
  }
}
