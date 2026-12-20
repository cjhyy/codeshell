import {
  sessionAccessRevoked,
  type SessionDirectoryEntry,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionManager } from "@cjhyy/code-shell-core";
import { DirectoryError } from "@cjhyy/code-shell-host/session-v2";

/** The first window can claim a session while Main is collecting its initial
 * snapshot. Discard that read and authorize a fresh snapshot once. Never
 * replay an operation on a particular project or session. */
export async function readWorkbenchSnapshot<T>(read: () => Promise<T>, visibility: () => number) {
  const revision = visibility();
  try {
    return await read();
  } catch (error) {
    if (
      !(error instanceof DirectoryError) ||
      error.code !== sessionAccessRevoked ||
      visibility() === revision
    )
      throw error;
    return read();
  }
}

/** Main's runtime context only. The public directory never contains instructions. */
export async function workbenchContext(
  rows: SessionDirectoryEntry[],
  { projectId, sessionId }: { projectId?: string; sessionId?: string },
  capture: (row: SessionDirectoryEntry, unarchived: boolean) => Promise<{ assertCurrent(): void }>,
  read: (id: string) => { startedAt: number; sessionBrief?: string } | null | undefined = (id) =>
    new SessionManager().readSessionState(id),
) {
  const row = rows.find(
    (r) => r.sessionId === sessionId && r.projectId === projectId && r.archivedAt === undefined,
  );
  if (!row) return { rows };
  const workspace = await capture(row, true);
  workspace.assertCurrent();
  const state = read(row.sessionId);
  workspace.assertCurrent();
  return { rows, brief: state?.startedAt === row.createdAt ? state.sessionBrief : undefined };
}
