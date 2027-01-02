/**
 * Run context as append-only history.
 *
 * Providers cache request prefixes, so context that was once sent must stay
 * where it is, byte for byte, while the cache is warm. A run appends what
 * the model has not been told yet (a full
 * snapshot the first time, item-level updates afterwards, nothing when
 * nothing changed) and persists that message to the transcript, so a session
 * resumed in another process sends the same prefix. A cold ledger with enough
 * accumulated updates can replace its old prefix with a fresh snapshot.
 *
 * What the model "has been told" is the state stored on the latest ledger
 * event — trusted only while the messages it was built from are still in the
 * history about to be sent. Compaction, a notes rollover, an archive or a
 * cleared context can drop them; the next sync then starts a new snapshot.
 */
import { createHash } from "node:crypto";

import {
  parseLedgerState,
  planLedgerEmission,
  planLedgerRepack,
  serializeLedgerState,
  type ContextSection,
  type LedgerState,
} from "../context/context-ledger.js";
import { withoutExpiredLookups } from "../context/lookup-history.js";
import { estimateStringTokens } from "../context/token-counter.js";
import { wrapHookMessages } from "../hooks/inject.js";
import {
  contextMessageMark,
  markContextMessage,
  readContextLedgerData,
  type HookReminderEventData,
} from "../session/context-messages.js";
import { readSessionProfileChoice } from "../session/profile-choice.js";
import type { Transcript } from "../session/transcript.js";
import type { Message, SessionState } from "../types.js";
import { replayEventIdOf } from "./rollover-context.js";
import { notePromptPrefixRewrite } from "../utils/prompt-prefix-events.js";
import { persistContextReminder } from "./context-reminders.js";
import type { RunContextReminder } from "./run-types.js";

/** Tool schemas loaded after the frozen head (run-tooling.ts). */
export interface PreloadedToolTexts {
  /** Routed tools, loaded on a Session's first run. */
  routedTools?: string;
  /** Tools of this turn's team role, whichever turn of the Session it is. */
  teamTools?: string;
  /** Whom a lead can message this turn. Changes far more often than the tools. */
  teamTargets?: string;
}

/**
 * Whole-text sections the engine adds to the composer's own. `dateChange` is
 * PromptComposer.buildDateChangeNotice(): set only while today's date differs
 * from the one frozen in the head message, so a new date is told once and
 * stays told until the next date supersedes it.
 */
export function engineContextSections(
  args: { mcpFailureSummary: string; dateChange?: string } & PreloadedToolTexts,
): ContextSection[] {
  const sections: ContextSection[] = [
    { key: "mcp-failures", text: args.mcpFailureSummary },
    // Shown once: later runs neither resend nor retract it; the tools stay
    // callable as discoveries and join the head at the next cold boundary.
    { key: "task-tools", text: args.routedTools ?? "", compare: "snapshot-only" },
    { key: "team-tools", text: args.teamTools ?? "" },
    { key: "team-targets", text: args.teamTargets ?? "" },
    { key: "date", text: args.dateChange ?? "" },
  ];
  return sections.filter((section) => Boolean(section.text));
}

interface LedgerChain {
  state: LedgerState;
  snapshotText: string | undefined;
  updateTokens: number;
  /** The latest snapshot event and every update after it. */
  eventIds: string[];
}

/** The state the transcript says the model was told, with the events it rests on. */
function readLedgerChain(transcript: Transcript): LedgerChain | undefined {
  const events = transcript.getEvents("message");
  let state: LedgerState | undefined;
  let updateTokens = 0;
  const eventIds: string[] = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    const data = readContextLedgerData(event);
    if (!data) continue;
    if (state === undefined) {
      state = parseLedgerState(data.state);
      // An unreadable latest state is no state: start over with a snapshot.
      if (state === undefined) return undefined;
    }
    eventIds.push(event.id);
    const text = typeof event.data.content === "string" ? event.data.content : undefined;
    if (data.kind === "snapshot") return { state, eventIds, snapshotText: text, updateTokens };
    if (text !== undefined) updateTokens += estimateStringTokens(text);
  }
  return undefined;
}

function removeLedgerMessages(messages: Message[]): void {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (contextMessageMark(messages[index]!)?.kind === "ledger") messages.splice(index, 1);
  }
}

export interface RunContextLedger {
  /**
   * Append (and persist) whatever context `messages` does not yet carry.
   * Called at run start and again before each model request, because context
   * management may have dropped the earlier messages in between.
   */
  sync(messages: Message[]): Message | undefined;
}

/** Profile-bound skills and portable memory must leave model history on a switch. */
export function runContextScope(scope: string, state: SessionState, profileName?: string) {
  return profileName || readSessionProfileChoice(state)
    ? { scope: JSON.stringify([scope, profileName ?? null]), revokeUnscoped: true }
    : { scope };
}

export function createRunContextLedger(args: {
  transcript: Transcript;
  /** This run's context; fixed for the run, like the message it replaces. */
  sections: readonly ContextSection[];
  /**
   * The workspace and profile this context belongs to. On a scope change,
   * discard the prior ledger from model history and replay, then tell the
   * current context afresh. Older chains can predate scope metadata.
   */
  scope?: string;
  revokeUnscoped?: boolean;
  sessionId?: string;
  /** An already-cold cache can absorb a rewrite without losing a warm prefix. */
  canRepack?: () => boolean;
  coldUpdateTokens?: number;
}): RunContextLedger {
  const { transcript, sections, scope } = args;
  // Only this run appends ledger events while it is active.
  let chain: LedgerChain | undefined;
  let loaded = false;
  return {
    sync(messages) {
      if (!loaded) {
        chain = readLedgerChain(transcript);
        loaded = true;
      }
      const scopeChanged =
        chain &&
        scope !== undefined &&
        (chain.state.scope === undefined
          ? args.revokeUnscoped === true
          : chain.state.scope !== scope);
      const present = new Set<string>();
      for (const message of messages) {
        const mark = contextMessageMark(message);
        if (mark?.kind === "ledger") present.add(mark.eventId);
      }
      const told =
        !scopeChanged &&
        chain?.eventIds.length === present.size &&
        chain.eventIds.every((id) => present.has(id))
          ? chain
          : undefined;
      const revoke = scopeChanged || (!told && present.size > 0);
      if (revoke) {
        removeLedgerMessages(messages);
        notePromptPrefixRewrite(
          args.sessionId,
          scopeChanged ? "workspace_root_changed" : "context_ledger_repacked",
        );
        chain = undefined;
      }
      if (told?.snapshotText && args.canRepack?.()) {
        const limit = args.coldUpdateTokens ?? Infinity;
        const snapshotTokens = estimateStringTokens(told.snapshotText);
        const longChain = told.updateTokens > limit || told.updateTokens > 2 * snapshotTokens;
        // Old sessions may still have a full directory in their initial snapshot.
        // Repack on a cold resume if the new projection alone saves the budget,
        // even before an update chain has accumulated.
        const replacement =
          longChain || snapshotTokens > limit
            ? planLedgerRepack(sections, told.state, told.snapshotText)
            : undefined;
        if (
          replacement &&
          (longChain ||
            replacement.kind === "none" ||
            snapshotTokens - estimateStringTokens(replacement.text) > limit)
        ) {
          const snapshotScope = scope ?? told.state.scope;
          const state =
            snapshotScope === undefined
              ? replacement.state
              : { ...replacement.state, scope: snapshotScope };
          const text = replacement.kind === "none" ? "" : replacement.text;
          const event = transcript.appendReplacingContextLedgerSnapshot(
            text,
            serializeLedgerState(state),
          );
          if (event) {
            removeLedgerMessages(messages);
            notePromptPrefixRewrite(args.sessionId, "context_ledger_repacked");
            chain = { state, eventIds: [event.id], snapshotText: text, updateTokens: 0 };
            if (!text) return undefined;
            const message: Message = { role: "user", content: text };
            markContextMessage(message, {
              kind: "ledger",
              eventId: event.id,
              emission: "snapshot",
            });
            messages.push(message);
            return message;
          }
        }
      }
      const emission = planLedgerEmission(sections, told?.state);
      const state = scope === undefined ? emission.state : { ...emission.state, scope };
      const revocation = revoke ? { revokesEarlier: true as const } : {};
      if (emission.kind === "none") {
        // Nothing to tell, but the revocation must still reach replay.
        if (revoke) {
          transcript.appendMessage("user", "", {
            contextLedger: { kind: "snapshot", state: serializeLedgerState(state), ...revocation },
          });
        }
        return undefined;
      }

      const message: Message = { role: "user", content: emission.text };
      const event = transcript.appendMessage("user", emission.text, {
        contextLedger: { kind: emission.kind, state: serializeLedgerState(state), ...revocation },
      });
      markContextMessage(message, { kind: "ledger", eventId: event.id, emission: emission.kind });
      messages.push(message);
      chain = {
        state,
        eventIds: emission.kind === "update" && told ? [...told.eventIds, event.id] : [event.id],
        snapshotText: emission.kind === "update" ? told?.snapshotText : emission.text,
        updateTokens:
          emission.kind === "update"
            ? (told?.updateTokens ?? 0) + estimateStringTokens(emission.text)
            : 0,
      };
      return message;
    },
  };
}

/** What the lifecycle hooks returned for this run, by the hook that said it. */
export interface RunHookMessages {
  /** `on_session_start` — fires on every run. */
  sessionStart: string[];
  /** `user_prompt_submit` / `agent_direction_submit`. */
  promptSubmit: string[];
}

export const NO_HOOK_MESSAGES: RunHookMessages = { sessionStart: [], promptSubmit: [] };

type HookSource = "sessionStart" | "promptSubmit";

/** Hook output as it is compared and stored: trimmed, empty messages dropped. */
export function cleanedHookMessages(parts: readonly string[]): string[] {
  return cleaned(parts);
}

function cleaned(parts: readonly string[]): string[] {
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

function sameParts(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((part, index) => part === b[index]);
}

/**
 * Put this run's hook reminder just before its user task (the last message),
 * leaving out what history already says. A changed output is appended as a
 * new reminder; the old one stays where it is.
 *
 *   - `on_session_start` speaks about the session: output equal to its most
 *     recent reminder still in `messages` is not repeated.
 *   - `user_prompt_submit` speaks about one prompt: it is left out only when
 *     the hook said the same for the prompt just before (and that reminder is
 *     still in `messages`). After a prompt for which it was silent or said
 *     something else, the same text is about a new prompt and is sent again.
 *
 * Returns the reminders in effect for this run — the new one and the earlier
 * ones it deferred to — which a notes rollover must carry over.
 */
export function injectHookReminder(args: {
  messages: Message[];
  transcript: Transcript;
  hooks: RunHookMessages;
  /** Transcript id of the run's user message; replay puts the reminder before it. */
  userMessageEventId: string;
  /**
   * What the prompt-submit hook said for the previous prompt. Undefined when
   * that was never recorded (a session from before it was): the hook is then
   * compared with its latest reminder in history, like `on_session_start`.
   */
  previousPromptSubmit?: readonly string[];
}): Message[] {
  const { messages } = args;
  const inEffect: Message[] = [];
  const fresh: HookReminderEventData = {};
  for (const source of ["sessionStart", "promptSubmit"] as const satisfies HookSource[]) {
    const parts = cleaned(args.hooks[source]);
    if (parts.length === 0) continue;
    let latest: Message | undefined;
    for (let index = messages.length - 1; index >= 0 && !latest; index -= 1) {
      const mark = contextMessageMark(messages[index]!);
      if (mark?.kind === "hook-reminder" && mark.reminder[source]) latest = messages[index];
    }
    const mark = latest && contextMessageMark(latest);
    const saidForPreviousPrompt =
      source !== "promptSubmit" ||
      args.previousPromptSubmit === undefined ||
      sameParts(args.previousPromptSubmit, parts);
    if (
      saidForPreviousPrompt &&
      latest &&
      mark?.kind === "hook-reminder" &&
      sameParts(mark.reminder[source]!, parts)
    ) {
      if (!inEffect.includes(latest)) inEffect.push(latest);
    } else {
      fresh[source] = parts;
    }
  }
  const reminder = wrapHookMessages([...(fresh.sessionStart ?? []), ...(fresh.promptSubmit ?? [])]);
  if (!reminder) return inEffect;

  const data: HookReminderEventData = {
    // Where replay will find the user task (a checkpoint may have absorbed it).
    beforeEventId: replayEventIdOf(args.transcript, args.userMessageEventId),
    ...fresh,
  };
  const event = args.transcript.appendMessage("user", reminder.content, { hookReminder: data });
  markContextMessage(reminder, { kind: "hook-reminder", eventId: event.id, reminder: data });
  // messages[length - 1] is the user task: CLAUDE.md → reminder → user request.
  messages.splice(messages.length - 1, 0, reminder);
  return [...inEffect, reminder];
}

/**
 * Lay out a run's message list around the history it resumed: the user
 * context at the head, the hook reminder before the user task, the context
 * ledger's snapshot or update after it, and the profile's run context last
 * (when it changed since the one in history).
 * Mutates `messages`.
 *
 * Returns `retained`, the messages a notes rollover must re-attach
 * (instructions and the hook reminders in effect; ledger messages are not
 * among them: after any rewrite that drops them, the next
 * {@link RunContextLedger.sync} resends), and `runStartMessage`, the first
 * message this run added to the resumed history — the hook reminder it put
 * before the user task, else the user task. Everything before it is settled
 * history (engine/stable-prefix.ts).
 */
export function assembleRunMessages(args: {
  messages: Message[];
  transcript: Transcript;
  userMessageEventId: string;
  userContextMsg: Message | null;
  hooks: RunHookMessages;
  /** See {@link injectHookReminder}. */
  previousPromptSubmit?: readonly string[];
  ledger: RunContextLedger;
  runContextReminder?: RunContextReminder;
}): { retained: Message[]; runStartMessage: Message | undefined } {
  // The user task is the last message; everything before it is resumed history.
  const historyCount = args.messages.length - 1;
  const reminders = injectHookReminder(args);
  const runStartMessage = args.messages[historyCount];
  // Prepend userContext (CLAUDE.md) as first message (sync, fast)
  if (args.userContextMsg) args.messages.unshift(args.userContextMsg);
  args.ledger.sync(args.messages);
  const runContext = appendRunContextReminder(
    args.messages,
    args.transcript,
    args.runContextReminder,
  );
  if (runContext) reminders.push(runContext);
  return {
    retained: [...(args.userContextMsg ? [args.userContextMsg] : []), ...reminders],
    runStartMessage,
  };
}

function statusDigest(status: string): string {
  return createHash("sha256").update(status).digest("hex");
}

/**
 * Project prior runs once after any archive reload, before seeding limits.
 * Later steps of this run must keep their live lookup results.
 */
export function projectResumedContext(
  messages: Message[],
  state: Pick<SessionState, "sessionId" | "contextUsageAnchor">,
  lookupTools: ReadonlySet<string> | undefined,
  reminder: RunContextReminder | undefined,
): Message[] {
  const visible = withoutExpiredLookups(messages, lookupTools);
  const projected = projectSupersededReminders(visible, reminder);
  if (visible !== messages) notePromptPrefixRewrite(state.sessionId, "run_lookup_expired");
  if (projected !== visible) notePromptPrefixRewrite(state.sessionId, "run_reminder_expired");
  if (projected !== messages) state.contextUsageAnchor = undefined;
  return projected;
}

/** Reuse the latest identical reminder in place. Never parse matching user text. */
function projectSupersededReminders(
  messages: Message[],
  reminder: RunContextReminder | undefined,
): Message[] {
  if (!reminder || typeof reminder === "string" || !reminder.projectSuperseded) return messages;
  const digest = statusDigest(reminder.status);
  let latest = true;
  let next = messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const mark = contextMessageMark(message);
    if (mark?.kind !== "hook-reminder" || !mark.reminder.runContext) continue;
    const current = latest && mark.reminder.runContextStatus === digest;
    latest = false;
    if (current || typeof message.content !== "string") continue;
    const content = reminder.projectSuperseded(message.content);
    if (content === message.content) continue;
    if (next === messages) next = messages.slice();
    if (content === undefined) {
      next.splice(i, 1);
    } else {
      const reduced = { ...message, content };
      markContextMessage(reduced, {
        ...mark,
        reminder: { ...mark.reminder, runContextStatus: undefined },
      });
      next[i] = reduced;
    }
  }
  return next;
}

/**
 * Append the profile's run status unless the latest one still in history
 * carries the same status. By default earlier reminders stay where they are
 * to preserve the request prefix. Returns the reminder in effect, new or not.
 */
function appendRunContextReminder(
  messages: Message[],
  transcript: Transcript,
  reminder: RunContextReminder | undefined,
): Message | undefined {
  const { text, status } =
    typeof reminder === "string" ? { text: reminder, status: reminder } : (reminder ?? {});
  if (!text || status === undefined) return undefined;
  const digest = statusDigest(status);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const mark = contextMessageMark(messages[index]!);
    if (mark?.kind !== "hook-reminder" || !mark.reminder.runContext) continue;
    if (mark.reminder.runContextStatus === digest) return messages[index];
    break;
  }
  const message: Message = { role: "user", content: text };
  persistContextReminder(transcript, message, { runContext: true, runContextStatus: digest });
  messages.push(message);
  return message;
}
