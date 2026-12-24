import { dlog } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

export type BackgroundWakeResult = "accepted" | "skipped" | "unaccepted";

interface BackgroundWake {
  hasPending(): boolean;
  canWake(): boolean;
  onSkip(): void;
  currentOwner(): object | undefined;
  wake(): Promise<BackgroundWakeResult>;
}

/**
 * Reserve the Session synchronously so the wake keeps its place ahead of later
 * input. The returned promise covers this attempt only, including slot release.
 */
export function scheduleBackgroundWake(
  sessionId: string,
  inFlight: Set<string>,
  work: BackgroundWake,
): Promise<void> | undefined {
  if (!work.hasPending() || inFlight.has(sessionId)) return;
  if (!work.canWake()) {
    work.onSkip();
    return;
  }
  inFlight.add(sessionId);
  const owner = work.currentOwner();
  let recheckPending = false;
  return work
    .wake()
    .then((result) => {
      recheckPending = result !== "unaccepted";
    })
    .catch((error) => {
      dlog("external-runtime", "background_wakeup.failed", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      inFlight.delete(sessionId);
      // A refusal or failure must not retry itself. A replacement may have
      // missed its own wake while the previous runtime still held the slot.
      if (
        (recheckPending || work.currentOwner() !== owner) &&
        work.canWake() &&
        work.hasPending()
      ) {
        void scheduleBackgroundWake(sessionId, inFlight, work);
      }
    });
}
