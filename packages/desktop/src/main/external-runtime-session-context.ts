import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalKey } from "@cjhyy/code-shell-core/internal";
import { externalRuntimeSessionInstructions } from "../shared/external-runtime-session-instructions.js";
import { NO_REPO_KEY, type SessionCatalogSnapshot } from "../shared/session-catalog.js";
import type { ProjectStore } from "./project-store.js";
import { assertWorkspaceProfileName } from "./external-runtime-profile.js";
import { MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS } from "./external-runtime-renderer-commands.js";

export function createExternalRuntimeSessionContext(
  projects: Pick<ProjectStore, "resolveExactRootSync">,
  load: () => Promise<SessionCatalogSnapshot>,
  noRepoPath = join(homedir(), ".code-shell", "no-repo"),
) {
  return async (sessionId: string, mainRoot: string) => {
    // The caller has already authorized the Session's main root. Never search
    // another project's directory, even when it contains the same Session id.
    const project = projects.resolveExactRootSync(mainRoot)?.project;
    if (!project && canonicalKey(mainRoot) !== canonicalKey(await realpath(noRepoPath)))
      throw new Error("external runtime Session project is unavailable");
    const catalog = await load();
    if (project && projects.resolveExactRootSync(mainRoot)?.project.id !== project.id)
      throw new Error("external runtime Session project changed");
    const projectRoot = project?.roots.find((root) => root.id === project.primaryRootId)?.path;
    const rows = catalog.indices[project?.id ?? NO_REPO_KEY]?.sessions ?? [];
    const source = rows.find((row) => (row.engineSessionId ?? row.id) === sessionId);
    const targets = projectRoot
      ? rows
          .filter((row) => !row.archived)
          .map((row) => ({
            sessionId: row.engineSessionId ?? row.id,
            title: row.title,
            workspaceRoot: projectRoot,
          }))
      : [];
    const developerInstructions = externalRuntimeSessionInstructions(
      sessionId,
      source?.sessionBrief,
      targets,
    );
    if ((developerInstructions?.length ?? 0) > MAX_EXTERNAL_RUNTIME_CONTEXT_CHARS)
      throw new Error("external runtime context is too large");
    return {
      developerInstructions,
      workspaceProfile: assertWorkspaceProfileName(source?.workspaceProfile),
    };
  };
}
export type ReadExternalRuntimeSessionContext = ReturnType<
  typeof createExternalRuntimeSessionContext
>;
