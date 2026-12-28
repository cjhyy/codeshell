import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  CapabilityArtifactDetector,
  CapabilityDynamicContextProvider,
  CapabilityToolServiceHost,
  SessionManager,
  ToolContext,
} from "@cjhyy/code-shell-core/extension";
import { readGitContextAsync } from "./git/utils.js";
import { GIT_SNAPSHOT_COMMIT_LIMIT, renderGitContextSnapshot } from "./git/context-snapshot.js";

export const CODING_CAPABILITY_ID = "coding";

type SetupScripts = {
  default?: string;
  macos?: string;
  linux?: string;
  windows?: string;
};

export interface CodingToolService {
  getSessionManager(): SessionManager;
  readWorktreeSetupScripts(cwd?: string): SetupScripts | undefined;
  readWorktreeBranchPrefix(cwd?: string): string | undefined;
  resolveWorktreeSetupSandbox: CapabilityToolServiceHost["resolveSandbox"];
  readWorktreeSetupShellEnv: CapabilityToolServiceHost["readShellEnv"];
}

export function createCodingToolService(host: CapabilityToolServiceHost): CodingToolService {
  return {
    getSessionManager: host.getSessionManager,
    readWorktreeSetupScripts(cwd) {
      if (host.isSubAgent || !cwd) return undefined;
      try {
        const scoped = host.settings.getForScope("project", cwd) as {
          localEnvironment?: { setupScripts?: SetupScripts };
        };
        return scoped.localEnvironment?.setupScripts;
      } catch {
        return undefined;
      }
    },
    readWorktreeBranchPrefix(cwd) {
      if (host.isSubAgent || !cwd) return undefined;
      try {
        return (host.settings.get() as { worktree?: { branchPrefix?: string } }).worktree
          ?.branchPrefix;
      } catch {
        return undefined;
      }
    },
    resolveWorktreeSetupSandbox: host.resolveSandbox,
    readWorktreeSetupShellEnv: host.readShellEnv,
  };
}

export function codingToolService(ctx?: ToolContext): CodingToolService | undefined {
  return ctx?.capabilityServices?.[CODING_CAPABILITY_ID] as CodingToolService | undefined;
}

/** Pure-filesystem repository boundary: supports both .git directories and worktree files. */
export function findCodingInstructionBoundary(cwd: string): string | null {
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export const gitDynamicContextProvider: CapabilityDynamicContextProvider = async ({
  cwd,
  preset,
  projectTrusted,
}) => {
  if (preset.name !== "terminal-coding") return undefined;
  // Runs on every run in the shared worker; synchronous git would block every
  // other Session it hosts for as long as `git status` takes.
  const context = await readGitContextAsync(cwd, GIT_SNAPSHOT_COMMIT_LIMIT, projectTrusted);
  if (!context) return undefined;
  return {
    key: "git-status",
    text: renderGitContextSnapshot(context),
    // Changes on almost every run: shown once per context snapshot, never resent.
    compare: "snapshot-only",
  };
};

export const codingArtifactDetector: CapabilityArtifactDetector = ({ toolName, args }) => {
  if (toolName === "NotebookEdit" && typeof args.file_path === "string") {
    return {
      kind: "document",
      role: "output",
      title: args.file_path.split(/[\\/]/).pop() || args.file_path,
      locator: args.file_path,
    };
  }
  if (toolName === "Bash" && typeof args.command === "string") {
    const command = args.command.trim();
    if (/^git\s+commit\b/.test(command)) {
      return {
        kind: "resource",
        role: "output",
        title: "git commit",
        locator: "git:HEAD",
        metadata: { command: command.slice(0, 200) },
      };
    }
  }
  return undefined;
};
