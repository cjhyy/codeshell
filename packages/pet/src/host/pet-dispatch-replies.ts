/** Host-authored reply texts of a manager turn. */
import { mimiRunEnding } from "./mimi-chat-turn-rows.js";
import type { PetStartedDelegation } from "./pet-dispatch-contracts.js";

export function formatDelegationLaunchReply(
  delegations: readonly PetStartedDelegation[],
  requestedCount: number,
  replyAtOrigin: boolean,
): string | undefined {
  if (requestedCount === 0) return undefined;
  if (delegations.length === 0) return "任务未能启动，请稍后重试。";

  const allStarted = delegations.length === requestedCount;
  const allReused = delegations.every((delegation) => delegation.reusedSession);
  const launch =
    requestedCount === 1
      ? allReused
        ? "原任务已继续执行，正在处理。"
        : "任务已启动，正在处理。"
      : allStarted
        ? `${delegations.length} 个任务已启动，正在处理。`
        : `已启动 ${delegations.length} 个任务，另有 ${requestedCount - delegations.length} 个未能启动。`;
  return replyAtOrigin && allStarted ? `${launch}完成后我会在当前会话回复结果。` : launch;
}

/** What Mimi said in a run that got to its end; a run that broke off has half a sentence. */
export function finishedRunText(result: unknown): string | undefined {
  const { text, reason } = (result ?? {}) as { text?: unknown; reason?: unknown };
  return typeof text === "string" && !mimiRunEnding(reason) ? text.trim() || undefined : undefined;
}

export function replaceRunResultText(result: unknown, text: string): unknown {
  return result && typeof result === "object" && !Array.isArray(result)
    ? { ...(result as Record<string, unknown>), text }
    : { text };
}

/**
 * Max length of `archiveBeforeCurrentTurn.summary` / `fallbackSummary`.
 * Mirrors the agent/run validation in packages/core/src/protocol/dispatch.ts;
 * exceeding it rejects the whole run.
 */
export const ARCHIVE_SUMMARY_MAX_LENGTH = 4_000;

const ARCHIVE_FALLBACK_LEAD =
  "Earlier conversation from the previous topic segment was archived. Its journal entry and memories are produced in the background; use SearchHistory for specific details.";
const ARCHIVE_BRIEF_TRUNCATED_MARKER = "\n…(brief truncated; use SearchHistory)";

/** Fixed sentence plus as much of the carryover brief as fits the protocol limit. */
export function buildArchiveFallbackSummary(carryoverBrief: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  const brief = (carryoverBrief ?? "").replace(/\u0000/gu, "").trim();
  if (!brief) return ARCHIVE_FALLBACK_LEAD;
  const prefix = `${ARCHIVE_FALLBACK_LEAD}\n\n`;
  const room = ARCHIVE_SUMMARY_MAX_LENGTH - prefix.length;
  if (brief.length <= room) return prefix + brief;
  const keep = Math.max(0, room - ARCHIVE_BRIEF_TRUNCATED_MARKER.length);
  let cut = brief.slice(0, keep);
  // Do not split a surrogate pair at the cut.
  if (/[\uD800-\uDBFF]$/u.test(cut)) cut = cut.slice(0, -1);
  return prefix + cut + ARCHIVE_BRIEF_TRUNCATED_MARKER;
}
