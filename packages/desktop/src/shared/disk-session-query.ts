import type { listDiskSessions } from "@cjhyy/code-shell-server/storage";

export type ListSessionOptions = Parameters<typeof listDiskSessions>[0];
export type ListSessions = (options: ListSessionOptions) => ReturnType<typeof listDiskSessions>;

export function isDesktopSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value !== "." &&
    !value.includes("..") &&
    /^[A-Za-z0-9_.-]+$/.test(value)
  );
}

export function assertDesktopSessionId(value: unknown): asserts value is string {
  if (!isDesktopSessionId(value)) throw new Error("invalid desktop sessionId");
}

/** Host-side existence check behind reads of an unowned session. The sidebar
 * hides archived rows, but the archive view still opens them, so archival must
 * not make a stored session unreadable. Sessions being deleted stay hidden. */
export async function hostSessionVisible(list: ListSessions, sessionId: string): Promise<boolean> {
  const page = await list({ sessionId, limit: 1, includeArchived: true });
  return page.sessions.some((row) => row.id === sessionId);
}
