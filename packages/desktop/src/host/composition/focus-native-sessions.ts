import type { ListSessions } from "../../shared/disk-session-query.js";
import type { ActivityHistoryWorker } from "../../main/activity-history-worker-client.js";
import type { BusinessMethods } from "./business-calls.js";
import { focusDigestRequest, type FocusDigestRequest } from "@cjhyy/code-shell-pet/browser";

/** A CodeShell session the Host's index already decided is the owner's own work. */
export interface FocusNativeSession {
  id: string;
  title: string;
  cwd: string;
  status?: string;
  /** Set on the last row when the listing stopped at its page bound before `since`. */
  truncated?: true;
}

const PAGE = 200;
/** Automation runs share the index with the owner's sessions and can fill many pages. */
const MAX_PAGES = 100;
/** A turn still running keeps writing after its Session directory last changed. */
const ACTIVE_MARGIN_MS = 24 * 60 * 60_000;

/**
 * Root sessions the owner started in the desktop app, and the ones the owner
 * pinned to a Focus whatever started them (an automation run), newest first,
 * back to `since`, archived ones included. The index never lists Mimi's own or
 * hidden question sessions (kind pet), quick chats or terminal sessions; other
 * automation runs, and every sub-agent, are dropped here.
 */
export async function listFocusNativeSessions(
  list: ListSessions,
  { since, pinned = [] }: Pick<FocusDigestRequest, "since" | "pinned">,
  signal?: AbortSignal,
): Promise<FocusNativeSession[]> {
  const kept = new Set(pinned);
  const sessions: FocusNativeSession[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    signal?.throwIfAborted();
    const result = await list({
      limit: PAGE,
      includeArchived: true,
      ...(cursor ? { cursor } : {}),
    });
    signal?.throwIfAborted();
    for (const row of result.sessions) {
      if (row.updatedAt < since - ACTIVE_MARGIN_MS) return sessions;
      // A sub-agent's work belongs to its parent's record.
      if (row.parentSessionId || row.origin === "subagent") continue;
      if (row.origin !== "desktop" && !kept.has(`codeshell:${row.engineSessionId}`)) continue;
      sessions.push({
        id: row.engineSessionId,
        title: row.title,
        cwd: row.cwd,
        ...(row.status ? { status: row.status } : {}),
      });
    }
    if (!result.nextCursor) return sessions;
    cursor = result.nextCursor;
  }
  // Rows older than these were in the window but not listed.
  const last = sessions.at(-1);
  if (last) last.truncated = true;
  return sessions;
}

/** Withdrawal aborts pagination and revokes the same shared permit in the reader thread. */
export function focusDigestOperation(
  list: ListSessions,
  reader: Pick<ActivityHistoryWorker, "focusDigests">,
): BusinessMethods["focus/digests"] {
  return async (input, grant) => {
    const request = focusDigestRequest(input);
    const native = await listFocusNativeSessions(list, request, grant.signal);
    grant.assertCurrent();
    return reader.focusDigests({ request, native }, grant.permit);
  };
}
