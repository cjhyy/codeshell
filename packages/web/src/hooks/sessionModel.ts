import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";

type Read = {
  sessions: readonly SessionDirectoryEntry[];
  selection?: { sessionId: string; session?: { session?: SessionDirectoryEntry } };
};
type Settings = Pick<SessionDirectoryEntry, "settings" | "effective">;

/** The model the next turn runs with: the Session's setting, else the value in effect. */
export const sessionRowModel = (row: Settings): string | null =>
  row.settings.model ?? row.effective.model ?? null;

/**
 * The row that tells a Session's model. An opened Session can be missing from
 * the pages of the directory read so far, or listed before its model was
 * known; its own copy answers then. A row is used whole, never mixed.
 */
export function sessionModelRow(
  read: Read | undefined,
  sessionId: string | undefined,
): SessionDirectoryEntry | undefined {
  if (!read || !sessionId) return;
  const listed = read.sessions.find((row) => row.sessionId === sessionId);
  const opened =
    read.selection?.sessionId === sessionId ? read.selection.session?.session : undefined;
  return listed && (sessionRowModel(listed) !== null || !opened) ? listed : opened;
}
