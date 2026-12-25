/** The Host no longer waits for this decision: it was answered elsewhere or ended. */
export class DecisionHandledError extends Error {}

/** Turns an RPC error envelope into the error a decision card shows. */
export function decisionError(
  error: { message?: string; data?: unknown },
  handledMessage?: string,
): Error {
  const failure = (error.data as { failure?: unknown } | null | undefined)?.failure;
  return failure === "not_pending"
    ? new DecisionHandledError(handledMessage ?? error.message)
    : new Error(error.message);
}
