/** Read-only local Host view over durable request receipts. */
import {
  UsageLedger,
  SessionManager,
  sessionsRoot,
  type UsageQuery,
  type UsageSummary,
} from "@cjhyy/code-shell-core";
import { descendantSessionIds, reconcileUsageIndex } from "@cjhyy/code-shell-core/internal";
import type { StorageWorkerContext } from "@cjhyy/code-shell-core/internal/storage";

type UsageIndex = NonNullable<ConstructorParameters<typeof UsageLedger>[0]>["index"];
import { assertDesktopSessionId } from "./session-validation.js";

/**
 * With `index`, receipts come from the Host's state database and child rollups
 * use its ancestor table; without it, from the receipt files.
 */
export function readUsageHistory(
  query: UsageQuery = {},
  sessionsDir = sessionsRoot(),
  index?: UsageIndex,
): UsageSummary {
  if (!query || typeof query !== "object" || Array.isArray(query))
    throw new Error("Invalid usage query");
  const scope = query.scope ?? (query.sessionId ? "session" : "store");
  if (scope !== "session" && scope !== "store") throw new Error("Invalid history scope");
  const ledger = new UsageLedger({ sessionsRoot: sessionsDir, index });
  if (scope === "session") {
    assertDesktopSessionId(query.sessionId!);
    const state = new SessionManager(sessionsDir).readSessionState(query.sessionId!);
    if (!state) throw new Error("Session not found");
    if (
      !ledger.adoptSession(query.sessionId!, state.costState, sessionsDir) &&
      (state.costState != null || (state.tokenUsage?.totalTokens ?? 0) > 0)
    )
      ledger.noteHistoricalGap(query.sessionId!, sessionsDir);
  }
  const sessionIds =
    scope === "session" && !index
      ? [
          query.sessionId!,
          ...(query.includeChildren ? descendantSessionIds(sessionsDir, query.sessionId!) : []),
        ]
      : undefined;
  return ledger.summary({ ...query, scope }, sessionsDir, sessionIds);
}

/**
 * Storage-thread commands over the usage index. Each call first indexes up to
 * one batch of changed receipt files; null means the database is unavailable.
 */
export function usageIndexCommand(
  ctx: Pick<StorageWorkerContext, "db" | "sessionsRoot">,
  command: "usage/reconcile" | "usage/summary",
  payload?: unknown,
): { complete: boolean; reads: number } | UsageSummary | null {
  if (!ctx.db) return null;
  const progress = reconcileUsageIndex(ctx.db, ctx.sessionsRoot);
  if (command === "usage/reconcile") return progress;
  const query = (payload as { query?: UsageQuery } | undefined)?.query ?? {};
  return readUsageHistory(query, ctx.sessionsRoot, { db: ctx.db, complete: progress.complete });
}
