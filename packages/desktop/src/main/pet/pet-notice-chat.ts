import type {
  MimiChatDelivery,
  MimiChatDeliveryReason,
  MimiChatDeliveryUpdate,
} from "../../shared/mimi-chat.js";
import type { NoticeOutboxOutcome, NoticeRefusalReason } from "./pet-notice-types.js";

/**
 * Mimi's chat log as the notice router writes it (design:
 * docs/todo/mimi-chat-log-20261211.md §7). Every notice the router sends over
 * IM is a row of her chat: a closure, report or brief its writer added before
 * submitting, or a `notice:<recordId>` row the router adds itself. The row
 * carries the send's delivery key, and every result is written back to it.
 */
export interface NoticeChatLog {
  /** The router's own row for a notice: added once; a later call only moves its delivery. */
  notice(rowId: string, text: string, delivery: MimiChatDelivery): Promise<unknown>;
  /** Points a row its writer added (a closure, report or brief) at its delivery. */
  setDelivery(rowId: string, delivery: MimiChatDelivery): Promise<unknown>;
  /** Writes a delivery result to the row that carries this key. */
  result(key: string, update: MimiChatDeliveryUpdate): Promise<unknown>;
}

const DETAIL_MAX = 300;

export function noticeChatRowId(recordId: string): string {
  return `notice:${recordId}`;
}

/** What a settled send that did not go out means for its row. */
export function chatDeliveryFailure(input: {
  outcome: NoticeOutboxOutcome;
  reason?: NoticeRefusalReason;
  /** The record waits for the owner's next message, which resends it word for word. */
  waiting: boolean;
  error?: string;
}): MimiChatDeliveryUpdate {
  const reason: MimiChatDeliveryReason =
    input.reason ??
    (input.outcome === "unauthorized" || input.outcome === "expired" || input.outcome === "revoked"
      ? input.outcome
      : // Possibly sent on a channel that cannot drop a duplicate: never resent.
        input.outcome === "unknown"
        ? "unconfirmed"
        : "unknown");
  const detail = input.error?.trim().slice(0, DETAIL_MAX);
  return {
    state: input.waiting ? "waiting" : "failed",
    reason,
    ...(detail ? { detail } : {}),
  };
}

/**
 * Whether a failed send waits for the owner's next message in that
 * conversation: an owner notice unless the channel refused it outright (a
 * resend would be refused the same way), a reply in an IM conversation only
 * when the conversation (or the bot's login) has to be refreshed first.
 */
export function waitsForOwnerAfter(
  owner: boolean,
  reason: NoticeRefusalReason | undefined,
): boolean {
  if (reason === "rejected") return false;
  return owner || reason === "stale_context" || reason === "auth_expired";
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * The line a resent message opens with: when it was first meant to go out,
 * in the owner's time (`offset` minutes east of UTC at an instant), with the
 * date when that was another day.
 */
export function resendLabel(
  createdAt: number,
  now: number,
  offset: (ms: number) => number,
): string {
  const then = new Date(createdAt + offset(createdAt) * 60_000);
  const today = new Date(now + offset(now) * 60_000);
  const time = `${pad(then.getUTCHours())}:${pad(then.getUTCMinutes())}`;
  const sameDay =
    then.getUTCFullYear() === today.getUTCFullYear() &&
    then.getUTCMonth() === today.getUTCMonth() &&
    then.getUTCDate() === today.getUTCDate();
  return sameDay
    ? `补发 · ${time}`
    : `补发 · ${then.getUTCMonth() + 1}月${then.getUTCDate()}日 ${time}`;
}
