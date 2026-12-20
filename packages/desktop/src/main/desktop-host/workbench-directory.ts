import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import { SessionManager } from "@cjhyy/code-shell-core";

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
