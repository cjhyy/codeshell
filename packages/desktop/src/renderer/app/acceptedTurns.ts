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
 * A replaced connection may have lost the turn's last event. Ask the Host's
 * directory once per new connection; it says whether the Session still runs.
 */
function checkTurnAfterReconnect(
  { client }: WorkbenchPort,
  projectId: string | null,
  sessionId: string,
  ended: () => void,
): () => void {
  let hello = client.hello;
  let active = true;
  const stop = client.observe(() => {
    if (!client.hello || client.hello === hello) return;
    const current = (hello = client.hello);
    void workbenchDirectory
      .refresh()
      .then((read) => {
        if (!read || !active || client.hello !== current) return;
        const row = workbenchDirectory
          .project(projectId)
          .sessions.find((entry) => (entry.engineSessionId ?? entry.id) === sessionId);
        if (row && row.runStatus !== "running" && row.runStatus !== "waiting") ended();
      })
      .catch(() => {});
  });
  return () => {
    active = false;
    stop();
  };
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
