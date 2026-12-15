import { useEffect, useState } from "react";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import { nextWaitingDeadline } from "./approvalRecords";

/**
 * The current time, moved forward when the next of these requests reaches its
 * deadline, so whatever counts or shows them updates without another event.
 */
export function useNowAtDeadlines(
  queue: readonly ApprovalRequestEnvelope[],
  questions: readonly { expiresAt?: number }[],
): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const next = nextWaitingDeadline(queue, questions, now);
    if (next === undefined) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(2_147_483_647, Math.max(0, next - Date.now()) + 1),
    );
    return () => clearTimeout(timer);
  }, [queue, questions, now]);
  return now;
}
