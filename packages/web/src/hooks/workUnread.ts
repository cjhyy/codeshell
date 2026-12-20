import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";

/** The newest activity time of each listed Session, for one Host and device. */
export type WorkActivity = { authority: string; seen: Map<string, number> };

/**
 * Sessions whose directory row reports newer activity than this phone saw
 * before. The first directory of an authority, and a row first listed later
 * (a later page), only set its baseline, so loading never marks anything.
 * The open Session never becomes unread.
 */
export function workActivityUnread(
  previous: WorkActivity | undefined,
  authority: string | undefined,
  rows: readonly Pick<SessionDirectoryEntry, "sessionId" | "lastActivityAt">[],
  openSessionId: string | undefined,
): { activity: WorkActivity | undefined; unread: string[] } {
  if (!authority) return { activity: undefined, unread: [] };
  const baseline = previous?.authority === authority ? previous.seen : undefined;
  const seen = new Map(baseline);
  const unread: string[] = [];
  for (const row of rows) {
    const before = baseline?.get(row.sessionId);
    if (before !== undefined && row.lastActivityAt > before && row.sessionId !== openSessionId)
      unread.push(row.sessionId);
    seen.set(row.sessionId, Math.max(before ?? 0, row.lastActivityAt));
  }
  return { activity: { authority, seen }, unread };
}
