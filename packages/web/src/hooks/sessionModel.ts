import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";

type Read = {
  sessions: readonly SessionDirectoryEntry[];
  selection?: { sessionId: string; session?: { session?: SessionDirectoryEntry } };
};
type Settings = Pick<SessionDirectoryEntry, "settings" | "effective">;

/** Use the same Host row as run admission. A legacy window echo carries
 * no revision and must not supersede a registered Session's setting. */
export function sessionPermission(read: Read, sessionId?: string) {
  if (!sessionId) return;
  const row = read.sessions.find((entry) => entry.sessionId === sessionId) ??
    (read.selection?.sessionId === sessionId ? read.selection.session?.session : undefined);
  const mode = row?.effective.permission ?? row?.settings.permission;
  if (mode === "default" || mode === "acceptEdits" || mode === "bypassPermissions") return mode;
}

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
