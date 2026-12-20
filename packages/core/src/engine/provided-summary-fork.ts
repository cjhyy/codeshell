import type { SessionManager, SummaryForkOptions } from "../session/session-manager.js";
import { estimateTokens } from "../context/compaction.js";
export type ProvidedSummary = Pick<
  SummaryForkOptions,
  "targetSessionId" | "summary" | "incarnation"
>;

export function providedSummaryFork(
  manager: SessionManager,
  sourceSessionId: string,
  options: ProvidedSummary,
) {
  const { sourceEventCount, ...sourceRange } = manager.wholeSourceRange(sourceSessionId);
  const estimatedTokens = estimateTokens([{ role: "user", content: options.summary }]);
  const result = manager.createSummaryFork(sourceSessionId, {
    ...options,
    ...sourceRange,
    sourceEventCount,
    estimatedTokens,
  });
  return { result, sourceRange, estimatedTokens };
}
