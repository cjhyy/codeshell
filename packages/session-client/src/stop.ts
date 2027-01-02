/** A control must name the turn displayed at the time of the gesture.
 * An accepted input can precede its first stream event. Its receipt also
 * names the turn and is held by the submitting window until the turn ends. */
export function sessionStopTarget(
  sessionId: string | undefined,
  selectedId: string | undefined,
  latest: { status: string; turnId: string } | undefined,
  acceptedTurnId?: string,
) {
  if (!sessionId) return;
  const expectedRunId =
    selectedId === sessionId && latest?.status === "inProgress" ? latest.turnId : acceptedTurnId;
  if (expectedRunId) return { sessionId, expectedRunId };
}

/** What a targeted Stop came to. `stale`: no running turn is shown, nothing was sent. */
export type StopOutcome = "stopped" | "stale" | "unconfirmed";
/** Only the Host's own confirmation counts as stopped. */
export function stopOutcome(answer: { kind: string; value?: unknown }): StopOutcome {
  const result =
    answer.kind === "completed" && (answer.value as { ok?: unknown; stopped?: unknown } | null);
  return result && result.ok === true && result.stopped === true ? "stopped" : "unconfirmed";
}
