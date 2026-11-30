import type { UsageQuery, UsageSummary } from "@cjhyy/code-shell-core";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";

type UsageParams = { query?: UsageQuery };

/** Usage history from the state database, or from the receipt files when it is unavailable. */
export function indexedUsageReads(
  storage: Promise<StateStorage>,
  fromFiles: (params: UsageParams) => Promise<UsageSummary>,
): (params: UsageParams) => Promise<UsageSummary> {
  return async (params) => {
    try {
      const indexed = await (await storage).request<UsageSummary>("usage/summary", params);
      if (indexed) return indexed;
    } catch {
      /* The storage worker is gone: the files still answer. */
    }
    return fromFiles(params);
  };
}

/**
 * Indexes receipt files in the background, one bounded batch per storage
 * request, so other storage work interleaves. Starts after app startup.
 */
export async function backfillUsageIndex(
  storage: Promise<StateStorage>,
  timing: { startAfterMs: number; pauseMs: number } = { startAfterMs: 15_000, pauseMs: 20 },
): Promise<void> {
  const pause = (ms: number) =>
    new Promise<void>((resume) => {
      setTimeout(resume, ms).unref?.();
    });
  await pause(timing.startAfterMs);
  const db = await storage;
  for (;;) {
    const progress = await db.request<{ complete: boolean }>("usage/reconcile");
    if (!progress || progress.complete) return;
    await pause(timing.pauseMs);
  }
}
