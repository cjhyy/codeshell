import { workbenchDirectory } from "../workbenchDirectory";
import type { WorkbenchPort } from "./workbenchInput";

/**
 * Turns whose input the Host accepted and whose end this window has not seen.
 * A send is answered at acceptance, so the end comes from the Session itself:
 * whatever clears a conversation's busy state also ends its turn here.
 */
const running = new Map<string, { turnId: string; end(): void }>();

export function acceptedTurn(bucket: string): string | undefined {
  return running.get(bucket)?.turnId;
}

export function endAcceptedTurn(bucket: string): void {
  const turn = running.get(bucket);
  running.delete(bucket);
  turn?.end();
}

/** Resolves when the conversation stops being busy with this turn. */
export function untilTurnEnds(bucket: string, turnId: string): Promise<void> {
  endAcceptedTurn(bucket);
  return new Promise((end) => running.set(bucket, { turnId, end }));
}

/**
 * A replaced connection may have lost the turn's last event. Use the
 * listing the workbench publishes for that connection. A competing refresh
 * would be refused while the directory is still loading.
 */
function checkTurnAfterReconnect(
  { client }: WorkbenchPort,
  projectId: string | null,
  sessionId: string,
  ended: () => void,
): () => void {
  const authority = client.authorityEpoch;
  const original = client.hello;
  return workbenchDirectory.subscribe(() => {
    const current = workbenchDirectory.connection();
    if (
      !current ||
      current === original ||
      current !== client.hello ||
      client.authorityEpoch !== authority ||
      client.isRevoked(sessionId)
    )
      return;
    const row = workbenchDirectory
      .project(projectId)
      .sessions.find((entry) => entry.engineSessionId === sessionId);
    const state = row?.directory?.runState;
    if (state === "idle" || state === "failed") ended();
  });
}

/** Waits for the end of an accepted turn, even if its last event was lost. */
export async function followAcceptedTurn(
  turn: {
    port: WorkbenchPort | undefined;
    projectId: string | null;
    sessionId: string;
    bucket: string;
    turnId: string;
    ended: Promise<void>;
  },
  clearBusy: () => void,
): Promise<void> {
  const stopChecking =
    turn.port &&
    checkTurnAfterReconnect(turn.port, turn.projectId, turn.sessionId, () => {
      if (acceptedTurn(turn.bucket) === turn.turnId) clearBusy();
    });
  await turn.ended;
  stopChecking?.();
}
