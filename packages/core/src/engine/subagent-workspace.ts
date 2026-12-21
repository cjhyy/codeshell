/**
 * Workspace identity of a worktree sub-agent. The spawner records the real
 * parent workspace root a worktree was created from (and Git-verified
 * against); a resume must come from that same root. The child keeps the
 * parent's project and main root identity, but its only root is the verified
 * worktree: no other parent mount, never the repository or parent checkout.
 */
import { realpath } from "node:fs/promises";
import type { SubAgentContinuation, SubAgentWorktree } from "../types.js";
import { createWorkspaceContext, type WorkspaceContext } from "../workspace/workspace-context.js";

export type ChildWorktree = NonNullable<SubAgentContinuation["worktree"]>;

/** A freshly created worktree with the parent root it was created from. */
export async function admittedWorktree(
  worktree: SubAgentWorktree,
  parentRoot: string,
): Promise<ChildWorktree> {
  return {
    root: worktree.root,
    repositoryRoot: worktree.repositoryRoot,
    branch: worktree.branch,
    baseRef: worktree.baseRef,
    parentWorkspaceRoot: await realpath(parentRoot),
  };
}

/** Older records carry no origin and keep their previous resume behavior. */
export async function launchedFrom(worktree: ChildWorktree, parentRoot: string) {
  if (worktree.parentWorkspaceRoot === undefined) return true;
  try {
    return (await realpath(parentRoot)) === worktree.parentWorkspaceRoot;
  } catch {
    return false;
  }
}

/**
 * The child's WorkspaceContext. An ordinary child inherits the parent's as
 * before. A worktree child is bound only under an authoritative parent
 * context and a recorded origin; otherwise it stays unbound.
 */
export function childWorkspaceContext(input: {
  inherited?: WorkspaceContext;
  project?: WorkspaceContext;
  worktree?: ChildWorktree;
}): WorkspaceContext | undefined {
  const { worktree, project } = input;
  if (!worktree) return input.inherited;
  if (!project || worktree.parentWorkspaceRoot === undefined) return undefined;
  return createWorkspaceContext({
    projectId: project.projectId,
    projectRevision: project.projectRevision,
    sessionMainRootId: project.sessionMainRootId,
    roots: [{ id: project.sessionMainRootId, path: worktree.root, role: "primary" }],
  });
}
