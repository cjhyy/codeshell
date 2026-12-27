/**
 * Reminders the engine adds to history inside a run: lifecycle hook output
 * (`on_turn_start`, `post_compact`, a stop hook's block reason), turn-limit
 * and context-budget warnings, task and stale-todo nudges.
 *
 * Like every other message the model was sent, a reminder must be in the
 * transcript at the position it was sent from, or the first request after a
 * restart no longer extends the last request of the previous process and the
 * provider's cached prefix is lost. It is stored as an injected message event
 * flagged as a hook reminder with no target (see session/context-messages.ts),
 * so replay emits it where it was written and every consumer that skips
 * engine context — the UI, memory extraction, summaries, the goal judge —
 * skips it too. Budget and guard reminders additionally carry a run scope.
 * The next run removes them from its model view while preserving the event.
 */
import {
  contextMessageMark,
  markContextMessage,
  type HookReminderEventData,
} from "../session/context-messages.js";
import type { Transcript } from "../session/transcript.js";
import type { Message } from "../types.js";
import { notePromptPrefixRewrite } from "../utils/prompt-prefix-events.js";

export const RUN_LIMIT_REMINDERS = {
  twoTurns:
    "<system-reminder>Warning: you have only 2 turns remaining before the turn limit is reached. " +
    "Start wrapping up your work and prepare a summary of what you've accomplished and what remains to be done.</system-reminder>",
  oneTurn:
    "<system-reminder>Warning: you have only 1 turn remaining before the turn limit is reached. " +
    "Wrap up your work now — your next turn will be your last.</system-reminder>",
  last:
    "<system-reminder>This is your LAST turn. You MUST respond with a final text summary now. " +
    "Do NOT call any tools. Summarize what you have accomplished and list any remaining work.</system-reminder>",
  tokenBudget:
    "<system-reminder>You are approaching the token budget limit. Please start wrapping up your work and provide a summary.</system-reminder>",
  summary:
    "<system-reminder>Turn limit reached. Provide a final summary of what you accomplished and what remains to be done. Do NOT call any tools.</system-reminder>",
} as const;

const legacyRunLimitReminders = new Set<string>(Object.values(RUN_LIMIT_REMINDERS));

function isExpiredRunReminder(message: Message): boolean {
  const mark = contextMessageMark(message);
  if (mark?.kind !== "hook-reminder") return false;
  const { reminder } = mark;
  if (reminder.expiresWithRun) return true;
  // Upgrade only exact, previously shipped limit notices that were already
  // marked as engine reminders. Identical user text has no such mark.
  return (
    !reminder.sessionStart &&
    !reminder.promptSubmit &&
    !reminder.goalStopBlock &&
    typeof message.content === "string" &&
    legacyRunLimitReminders.has(message.content)
  );
}

/** Called once at a new Engine run, after loading live or persisted history. */
export function expireRunContextReminders(messages: Message[], sessionId: string): void {
  const first = messages.findIndex(isExpiredRunReminder);
  if (first < 0) return;
  let retained = first;
  for (let index = first + 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (!isExpiredRunReminder(message)) messages[retained++] = message;
  }
  messages.length = retained;
  notePromptPrefixRewrite(sessionId, "run_reminder_expired");
}

/** Store `message`, which was just appended to the live history, as engine context. */
export function persistContextReminder(
  transcript: Transcript,
  message: Message,
  data: HookReminderEventData = {},
  backgroundResultIds?: string[],
): void {
  // Reminders are plain text; anything else is not replayable as one.
  if (message.role !== "user" || typeof message.content !== "string") return;
  const event = transcript.appendMessage("user", message.content, {
    hookReminder: data,
    backgroundResultIds,
  });
  markContextMessage(message, { kind: "hook-reminder", eventId: event.id, reminder: data });
}
