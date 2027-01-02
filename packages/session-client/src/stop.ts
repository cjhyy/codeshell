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
