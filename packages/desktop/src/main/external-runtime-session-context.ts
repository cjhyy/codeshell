import { externalRuntimeSessionInstructions } from "../shared/external-runtime-session-instructions.js";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalKey } from "@cjhyy/code-shell-core/internal";
import { assertWorkspaceProfileName } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  unassignedSessionProject,
  type SessionDirectoryEntry,
} from "@cjhyy/code-shell-core/session-v2";
import type { ProjectStore } from "./project-store.js";
import { MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS } from "./external-runtime-renderer-commands.js";

export function createExternalRuntimeSessionContext(
  projects: Pick<ProjectStore, "resolveExactRootSync">,
  load: (
    projectId: string,
    sessionId: string,
  ) => Promise<{
    rows: Pick<
      SessionDirectoryEntry,
      "projectId" | "sessionId" | "title" | "archivedAt" | "profileChoice"
    >[];
    brief?: string;
  }>,
  noRepoPath = join(homedir(), ".code-shell", "no-repo"),
) {
  return async (sessionId: string, mainRoot: string) => {
    // The caller has already authorized the Session's main root. Never search
    // another project's directory, even when it contains the same Session id.
    const project = projects.resolveExactRootSync(mainRoot)?.project;
    if (!project && canonicalKey(mainRoot) !== canonicalKey(await realpath(noRepoPath)))
      throw new Error("external runtime Session project is unavailable");
    const key = project?.id ?? unassignedSessionProject;
    const catalog = await load(key, sessionId);
    if (project && projects.resolveExactRootSync(mainRoot)?.project.id !== project.id)
      throw new Error("external runtime Session project changed");
    const projectRoot = project?.roots.find((root) => root.id === project.primaryRootId)?.path;
    const rows = catalog.rows.filter(
      (row) => row.projectId === key && row.archivedAt === undefined,
    );
    const source = rows.find((row) => row.sessionId === sessionId);
    const targets = projectRoot
      ? rows.map((row) => ({
          sessionId: row.sessionId,
          title: row.title,
          workspaceRoot: projectRoot,
        }))
      : [];
    const developerInstructions = externalRuntimeSessionInstructions(
      sessionId,
      source ? catalog.brief : undefined,
      targets,
    );
    if ((developerInstructions?.length ?? 0) > MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS)
      throw new Error("external runtime context is too large");
    return {
      developerInstructions,
      workspaceProfile: assertWorkspaceProfileName(
        source?.profileChoice?.kind === "profile" ? source.profileChoice.name : undefined,
      ),
    };
  };
}
export type ReadExternalRuntimeSessionContext = ReturnType<
  typeof createExternalRuntimeSessionContext
>;
