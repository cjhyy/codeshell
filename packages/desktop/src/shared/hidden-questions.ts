import { FOCUS_QUESTION_PREFIX } from "@cjhyy/code-shell-pet/browser";

/**
 * Mimi asks an external runtime a hidden, tool-free question in a Session of
 * its own, named by a prefix and a random UUID. A Focus organize question uses
 * `FOCUS_QUESTION_PREFIX` (focus-log.ts); every other kind uses this one.
 */

/** Notice replies, a notice's importance, and Mimi's proactive briefs and heartbeats. */
export const NOTICE_REPLY_QUESTION_PREFIX = "pet-reply-";

/**
 * Every kind of hidden question Session. A kind of question can only name one of
 * these, so whatever its questions leave behind is swept at the next start.
 */
export const HIDDEN_QUESTION_PREFIXES = [
  FOCUS_QUESTION_PREFIX,
  NOTICE_REPLY_QUESTION_PREFIX,
] as const;

export type HiddenQuestionPrefix = (typeof HIDDEN_QUESTION_PREFIXES)[number];
