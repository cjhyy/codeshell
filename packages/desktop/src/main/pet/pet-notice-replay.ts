import type { PetNoticePowerEvents } from "./pet-notice-decision-hooks.js";
import type { PetNoticeRouter } from "./pet-notice-router.js";
import { errorText } from "./pet-notice-types.js";

/** The owner's IM message that starts a Mimi turn. */
export interface PetInboundOrigin {
  accountId?: string;
  threadId?: string;
  channel: string;
  target: string;
  senderId?: string;
  isDirectMessage?: boolean;
}

/** How long the answer to the owner's message waits for the resends ahead of it. */
export const RESEND_FIRST_WAIT_MS = 10_000;

/**
 * Waits for the resends a message set off, so they go out ahead of the answer
 * to it, but at most `waitMs`: a slow one goes on and never holds the answer
 * up longer than that. Never throws.
 */
export async function resendMissedFirst(
  resend: Promise<void> | undefined,
  waitMs = RESEND_FIRST_WAIT_MS,
): Promise<void> {
  if (!resend) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      resend.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface PetNoticeReplayDeps {
  router: Pick<PetNoticeRouter, "resendMissed" | "flushDigest">;
  /** Stores loaded (the wiring's `ready`). */
  ready: Promise<void>;
  /** Electron `powerMonitor`: a digest that slept through its moment goes out on wake / unlock. */
  powerEvents?: PetNoticePowerEvents;
  log: (event: string, data: Record<string, unknown>) => void;
}

export interface PetNoticeReplayHandle {
  /**
   * The owner wrote over IM: what that conversation missed is resent word for
   * word, before Mimi answers. Never throws.
   */
  resendMissed(origin: PetInboundOrigin | undefined): Promise<void>;
  dispose(): void;
}

/**
 * The owner coming back: their next IM message resends what was queued for
 * them, and waking, unlocking or writing sends a digest that came due.
 */
export function createNoticeReplay(deps: PetNoticeReplayDeps): PetNoticeReplayHandle {
  const { router, ready, log } = deps;
  let disposed = false;

  /** Send held notices that are due now (their timer may have slept through it). */
  const flushDueDigest = (): void => {
    if (disposed) return;
    void router
      .flushDigest()
      .catch((error) => log("pet.notice.digest_failed", { error: errorText(error) }));
  };
  deps.powerEvents?.on("resume", flushDueDigest);
  deps.powerEvents?.on("unlock-screen", flushDueDigest);

  async function resendMissed(origin: PetInboundOrigin | undefined): Promise<void> {
    if (!origin || disposed) return;
    // The owner is back: anything the digest was holding for this moment goes now.
    flushDueDigest();
    try {
      await ready;
      await router.resendMissed(origin.channel, {
        target: origin.target,
        ...(origin.accountId && { accountId: origin.accountId }),
        ...(origin.threadId && { threadId: origin.threadId }),
        ...(origin.senderId !== undefined ? { senderId: origin.senderId } : {}),
        ...(origin.isDirectMessage !== undefined
          ? { isDirectMessage: origin.isDirectMessage }
          : {}),
      });
    } catch (error) {
      log("pet.notice.resend_missed_failed", { channel: origin.channel, error: errorText(error) });
    }
  }

  return {
    resendMissed,
    dispose() {
      disposed = true;
      deps.powerEvents?.removeListener("resume", flushDueDigest);
      deps.powerEvents?.removeListener("unlock-screen", flushDueDigest);
    },
  };
}
