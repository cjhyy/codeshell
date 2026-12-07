import type { MobileSessionMeta } from "@cjhyy/code-shell-core";
import type { ListSessions } from "../../shared/disk-session-query.js";
import type {
  MimiRecentSessionsSnapshot,
  MobileRecentActivitySnapshot,
} from "../../shared/mimi-recent-sessions.js";

export async function readMobileRecentActivity(
  list: ListSessions,
  recentSessions: () => Promise<MimiRecentSessionsSnapshot>,
): Promise<MobileRecentActivitySnapshot> {
  // The disk catalog is already newest-first and excludes archived/child sessions.
  // Thirty candidates from each source are sufficient for the phone's combined top thirty.
  const [native, external] = await Promise.allSettled([list({ limit: 30 }), recentSessions()]);
  const nativeSessions: MobileSessionMeta[] =
    native.status === "fulfilled"
      ? native.value.sessions.flatMap((s) =>
          s.parentSessionId || s.origin === "subagent"
            ? []
            : [
                {
                  id: s.id,
                  title: s.title,
                  updatedAt: s.updatedAt,
                  cwd: s.cwd,
                  origin: s.origin,
                  provider: s.provider,
                  model: s.model,
                },
              ],
        )
      : [];
  return {
    nativeSessions,
    external: external.status === "fulfilled" ? external.value : null,
    refreshedAt: Date.now(),
    errors: [
      ...(native.status === "rejected" ? ["无法读取 CodeShell 会话。"] : []),
      ...(external.status === "rejected" ? ["无法读取外部会话。"] : []),
    ],
  };
}
