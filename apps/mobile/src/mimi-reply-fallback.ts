import type { MimiPendingInput, MimiReplyOutcome } from "./mimi-conversation";

/** GET /api/v1/mobile-workbench/mimi/reply on desktops that keep recent final texts. */
export const MIMI_REPLY_PATH = "/api/v1/mobile-workbench/mimi/reply";

/** How long the phone keeps asking about one message before giving up. */
export const MIMI_REPLY_WAIT_MS = 15 * 60_000;

/** Bounded backoff between lookups: 1.5s, growing to at most 10s. */
export function mimiReplyPollDelay(attempt: number): number {
  return Math.min(10_000, Math.round(1500 * 1.5 ** Math.max(0, attempt)));
}

/**
 * What the desktop knows about a delivered message. Undefined means its turn
 * is still running: ask again later. A turn that kept no text of its own (or
 * that the desktop no longer remembers) settles with nothing to show.
 */
export function readMimiReply(value: unknown): MimiReplyOutcome | undefined {
  const reply = value as { status?: unknown; text?: unknown } | null;
  if (reply?.status === "pending") return undefined;
  if (reply?.status === "failed") return { kind: "failed" };
  if (reply?.status === "done" && typeof reply.text === "string" && reply.text.trim())
    return { kind: "reply", text: reply.text };
  return { kind: "none" };
}

/**
 * Delivered messages that still have no reply: neither in Mimi's Session
 * (`replied`) nor from an earlier lookup.
 */
export function mimiReplyTargets(
  pending: readonly MimiPendingInput[],
  known: Readonly<Record<string, MimiReplyOutcome>>,
  replied: ReadonlySet<string>,
): string[] {
  return pending
    .filter(
      (input) =>
        input.state === "delivered" &&
        !(input.clientMessageId in known) &&
        !replied.has(input.clientMessageId),
    )
    .map((input) => input.clientMessageId);
}

/**
 * One polling round. Each id is read once; a lookup error ends the round and
 * is rethrown, so every waiting id is asked again next round (or the caller
 * stops on an older desktop that lacks the lookup).
 */
export async function pollMimiReplies(
  ids: readonly string[],
  read: (path: string) => Promise<unknown>,
): Promise<Record<string, MimiReplyOutcome>> {
  const settled: Record<string, MimiReplyOutcome> = {};
  for (const id of ids) {
    const reply = readMimiReply(
      await read(MIMI_REPLY_PATH + "?clientMessageId=" + encodeURIComponent(id)),
    );
    if (reply !== undefined) settled[id] = reply;
  }
  return settled;
}
