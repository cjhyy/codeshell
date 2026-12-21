import type { StreamEvent, ToolContext } from "@cjhyy/code-shell-core/extension";

type Completed = Extract<StreamEvent, { type: "background_agent_completed" }>;
export type DriveWorktree = NonNullable<Completed["worktree"]>;

/** What the session journal needs to tie a DriveAgent run to the call that launched it. */
export interface DriveWorkIdentity {
  workId: string;
  description: string;
  cli: "claude" | "codex";
  cwd: string;
  isolation: "current" | "worktree" | "none";
  worktree?: { path: string; branch: string };
}

/** The isolated checkout a run used and, once settled, whether it was kept. */
export function driveWorktree(
  checkout: { worktreePath?: string; worktreeBranch?: string } | undefined,
  disposition?: string,
): DriveWorktree | undefined {
  if (!checkout?.worktreePath && !checkout?.worktreeBranch) return undefined;
  return {
    ...(checkout.worktreePath ? { path: checkout.worktreePath } : {}),
    ...(checkout.worktreeBranch ? { branch: checkout.worktreeBranch } : {}),
    ...(disposition === "kept" || disposition === "detached" || disposition === "discarded"
      ? { disposition }
      : {}),
  };
}

function emit(ctx: ToolContext | undefined, event: StreamEvent): void {
  try {
    ctx?.streamCallback?.(event);
  } catch {
    /* Journaling must never fail the run. */
  }
}

/**
 * Bind the run to its launching tool call. A foreground run that is handed off
 * reports again with `background: true` under the same id.
 */
export function emitDriveWorkStarted(
  ctx: ToolContext | undefined,
  work: DriveWorkIdentity,
  background: boolean,
): void {
  if (!ctx?.toolCallId) return;
  const worktree = work.worktree
    ? driveWorktree({ worktreePath: work.worktree.path, worktreeBranch: work.worktree.branch })
    : undefined;
  emit(ctx, {
    type: "background_work_started",
    workId: work.workId,
    toolCallId: ctx.toolCallId,
    workKind: "cc",
    description: work.description,
    background,
    cli: work.cli,
    isolation: work.isolation === "worktree" ? "worktree" : "none",
    ...(worktree ? { worktree } : {}),
    cwd: work.cwd,
    ...(ctx.originClientMessageId ? { originClientMessageId: ctx.originClientMessageId } : {}),
  });
}

export function emitDriveExternalSession(
  ctx: ToolContext | undefined,
  workId: string,
  externalSessionId: string,
): void {
  if (!ctx?.toolCallId) return;
  emit(ctx, { type: "background_work_updated", workId, externalSessionId });
}

/**
 * The completion half of a foreground run's pair. It never enters the
 * notification queue: the caller already has the answer as the tool result.
 */
export function emitForegroundDriveCompleted(
  ctx: ToolContext | undefined,
  work: DriveWorkIdentity,
  outcome: {
    status: Completed["status"];
    text: string;
    externalSessionId?: string;
    changedFiles?: string[];
    disposition?: string;
    permissionDenials?: number;
    sandboxBlocked?: number;
  },
): void {
  if (!ctx?.toolCallId) return;
  const worktree = work.worktree
    ? driveWorktree(
        { worktreePath: work.worktree.path, worktreeBranch: work.worktree.branch },
        outcome.disposition,
      )
    : undefined;
  emit(ctx, {
    type: "background_agent_completed",
    agentId: work.workId,
    description: work.description,
    status: outcome.status,
    workKind: "cc",
    foreground: true,
    ...(outcome.status === "completed"
      ? { finalText: outcome.text }
      : { error: outcome.text || "(no output)" }),
    ...(outcome.externalSessionId ? { ccSessionId: outcome.externalSessionId } : {}),
    ...(outcome.changedFiles?.length ? { changedFiles: outcome.changedFiles, cwd: work.cwd } : {}),
    ...(ctx.originClientMessageId ? { originClientMessageId: ctx.originClientMessageId } : {}),
    ...(outcome.permissionDenials ? { permissionDenials: outcome.permissionDenials } : {}),
    ...(outcome.sandboxBlocked ? { sandboxBlocked: outcome.sandboxBlocked } : {}),
    ...(worktree ? { worktree } : {}),
    enqueuedAt: Date.now(),
  });
}
