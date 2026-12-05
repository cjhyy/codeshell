import { UsageLedger, type UsageReceipt } from "@cjhyy/code-shell-core";
import { reconcileUsageIndex } from "@cjhyy/code-shell-core/internal";
import type { StorageWorkerContext } from "@cjhyy/code-shell-core/internal/storage";
import type { FocusUsageQuery, FocusUsage } from "../../shared/focus-items.js";

function totals() {
  return {
    providerRequests: 0,
    externalRounds: 0,
    totalTokens: 0,
    estimatedUsd: 0,
    unknownUsage: 0,
    unknownCost: 0,
  };
}

export function focusUsage(
  ctx: Pick<StorageWorkerContext, "db" | "sessionsRoot">,
  query: FocusUsageQuery,
): FocusUsage {
  const owners = new Map<string, Map<string | undefined, Set<string>>>();
  for (const { itemId, sessionId, runId } of query.associations) {
    let runs = owners.get(sessionId);
    if (!runs) owners.set(sessionId, (runs = new Map()));
    let groups = runs.get(runId);
    if (!groups) runs.set(runId, (groups = new Set()));
    groups.add(itemId);
  }
  const allowed = new Set(query.allowedSessionIds);
  const byItem: FocusUsage["byItem"] = {};
  const shared = totals(),
    total = totals(),
    summary = totals();
  const count = (row: ReturnType<typeof totals>, receipt: Readonly<UsageReceipt>) => {
    if (receipt.transmission === "not-sent") return;
    if (receipt.purpose === "external" || receipt.source.startsWith("external-cli"))
      row.externalRounds++;
    else row.providerRequests++;
    if (receipt.usage) row.totalTokens += receipt.usage.totalTokens;
    else row.unknownUsage++;
    if (receipt.estimatedCostUsd === null) row.unknownCost++;
    else row.estimatedUsd += receipt.estimatedCostUsd;
  };
  const progress = ctx.db ? reconcileUsageIndex(ctx.db, ctx.sessionsRoot) : undefined;
  const ledger = new UsageLedger({
    sessionsRoot: ctx.sessionsRoot,
    index: ctx.db && progress ? { db: ctx.db, complete: progress.complete } : undefined,
  });
  let cursor: string | undefined;
  let incomplete = query.incomplete;
  for (let page = 0; page < 8; page++) {
    const result = ledger.summary(
      { scope: "store", since: query.since, until: query.until, limit: 1024, cursor },
      ctx.sessionsRoot,
      undefined,
      (receipt) => {
        const isSummary = receipt.sessionId === "focus-analysis" && receipt.purpose === "focus_summary";
        if (!allowed.has(receipt.sessionId) && !isSummary) return;
        count(total, receipt);
        if (receipt.purpose === "focus_summary") {
          count(summary, receipt);
          return;
        }
        const matched = new Set<string>();
        const associated = owners.get(receipt.sessionId);
        for (const id of associated?.get(undefined) ?? []) matched.add(id);
        if (receipt.runId) {
          for (const id of associated?.get(receipt.runId) ?? []) matched.add(id);
        } else {
          const sessionItems = new Set(
            [...(associated?.values() ?? [])].flatMap((value) => [...value]),
          );
          if (sessionItems.size > 1) for (const id of sessionItems) matched.add(id);
        }
        // Parent associations use the receipt's persisted ancestry, never a
        // project name or a title. An exact child and its parent count once.
        for (const parent of receipt.ancestors) {
          if (!allowed.has(parent)) continue;
          for (const id of owners.get(parent)?.get(undefined) ?? []) matched.add(id);
        }
        if (matched.size === 1) {
          const id = matched.values().next().value!;
          count((byItem[id] ??= totals()), receipt);
        } else count(shared, receipt);
      },
    );
    incomplete ||=
      result.invalidReceipts > 0 ||
      result.persistenceErrors > 0 ||
      (result.partial && !result.nextCursor);
    const next = result.nextCursor;
    if (!next || next === cursor || result.scannedReceipts < 1024) {
      incomplete ||= result.partial;
      break;
    }
    if (page === 7) incomplete = true;
    cursor = next;
  }
  return { byItem, shared, summary, total, incomplete };
}
