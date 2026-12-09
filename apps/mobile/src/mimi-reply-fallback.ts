import type { MimiPendingInput } from "./mimi-activity";

/** GET /api/v1/mobile-workbench/mimi/reply on desktops that keep recent final texts. */
export const MIMI_REPLY_PATH = "/api/v1/mobile-workbench/mimi/reply";

/**
 * The final text of a delivered message, or null once there is nothing to
 * show (queued into a running turn, failed, or no longer known to the desktop).
 * Undefined means the turn is still running: ask again later.
 */
export function readMimiReply(value: unknown): string | null | undefined {
  const reply = value as { status?: unknown; text?: unknown } | null;
  if (reply?.status === "pending") return undefined;
  if (reply?.status === "done" && typeof reply.text === "string" && reply.text.trim())
    return reply.text;
  return null;
}

/** Delivered messages that the Session does not show yet and that have no fallback answer. */
export function mimiReplyTargets(
  unsettled: readonly MimiPendingInput[],
  known: Readonly<Record<string, string | null>>,
): string[] {
  return unsettled
    .filter((input) => input.state === "delivered" && !(input.clientMessageId in known))
    .map((input) => input.clientMessageId);
}

/**
 * One polling round for the phone whose view of Mimi's Session failed. Each
 * id is read once; a lookup error ends the round and is rethrown, so every
 * unsettled id is asked again next round (or the caller stops on an older
 * desktop that lacks the lookup).
 */
export async function pollMimiReplies(
  ids: readonly string[],
  read: (path: string) => Promise<unknown>,
): Promise<Record<string, string | null>> {
  const settled: Record<string, string | null> = {};
  for (const id of ids) {
    const reply = readMimiReply(
      await read(MIMI_REPLY_PATH + "?clientMessageId=" + encodeURIComponent(id)),
    );
    if (reply !== undefined) settled[id] = reply;
  }
  return settled;
}
