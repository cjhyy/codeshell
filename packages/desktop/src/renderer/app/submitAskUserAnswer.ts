import { decisionError } from "../approvals/decisionHandled";

/** A transport acknowledgement is not acceptance when Core returns an RPC error. */
export async function submitAskUserAnswer(
  sessionId: string | undefined,
  requestId: string,
  answer: string,
  isCurrent: () => boolean,
  skip?: boolean,
): Promise<boolean> {
  // Skip declines without an answer; Core tells the model the user skipped it.
  // Either way it is the person's own decision, marked so the approval log keeps it.
  const response = await window.codeshell.approve({
    ...(sessionId ? { sessionId } : {}),
    requestId,
    ...(skip ? { decision: "deny" as const } : { decision: "approve" as const, answer }),
    manual: true,
  });
  // Recovery or another device can retire this UI while the submission awaits.
  if (!isCurrent()) return false;
  if (response?.error) throw decisionError(response.error);
  return true;
}
