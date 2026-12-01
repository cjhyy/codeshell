/**
 * Durable automatic compaction for sub-agents.
 *
 * Summary, snip, window and emergency compaction rewrite the live history but
 * record nothing: the result lives only in the Engine's in-memory cache. A
 * finished sub-agent is continued by a NEW Engine (AgentSendInput), which
 * would otherwise replay the raw transcript and compact it all over again.
 *
 * This records the compacted conversation with the note + checkpoint pair a
 * notes rollover writes, so a replay starts from it. As there, engine context
 * stays out of the checkpoint: the ledger resends its own snapshot and the
 * reminders in effect are re-attached in front (rollover-context.ts).
 */
import { downgradeImagePayloadsInHistory, estimateTokens } from "../context/compaction.js";
import { withoutContextMessages } from "../session/context-messages.js";
import {
  hasCompleteContextToolPairs,
  validCheckpointContent,
  type Transcript,
} from "../session/transcript.js";
import type { Message } from "../types.js";
import { persistRemindersBeforeCheckpoint } from "./rollover-context.js";

const COMPACTION_NOTE =
  "Automatic context compaction. Replay continues from the compacted conversation in the " +
  "checkpoint that follows; the full history remains in this transcript.";
const CHECKPOINT_ROLES = new Set<string>(["user", "assistant", "system", "tool"]);
const UNPERSISTED_STRATEGIES = new Set(["summary", "snip", "window", "emergency"]);

/** Compaction that replaced history without leaving a replay boundary of its own. */
export function isUnpersistedHistoryCompaction(info: {
  strategy: string;
  before: number;
  after: number;
  historyChanged?: boolean;
}): boolean {
  // Notes rollovers and range archives already persist their boundary; micro keeps history.
  return (
    (info.historyChanged ?? info.after < info.before) && UNPERSISTED_STRATEGIES.has(info.strategy)
  );
}

/**
 * Record `messages` (a run's final, compacted history without the injected
 * user/runtime context) as the transcript's replay start, noting which
 * `strategy` produced it. Returns whether a checkpoint was written; any
 * refusal leaves the replay exactly as it was.
 */
export function persistCompactionCheckpoint(
  transcript: Transcript,
  messages: readonly Message[],
  strategy: string,
): boolean {
  if (!transcript.isPersistent() || transcript.flushFailed()) return false;
  const snapshot = downgradeImagePayloadsInHistory(withoutContextMessages(messages)).messages;
  // Validate before the note: a note without its checkpoint must never be written.
  if (
    snapshot.length === 0 ||
    !hasCompleteContextToolPairs(snapshot) ||
    !snapshot.every(
      (message) => CHECKPOINT_ROLES.has(message.role) && validCheckpointContent(message.content),
    )
  ) {
    return false;
  }
  // A record is only worth writing when replay would otherwise send more.
  if (estimateTokens(snapshot) >= estimateTokens(transcript.toConversationMessages())) {
    return false;
  }
  const cursor = transcript.getEvents().at(-1)?.id;
  if (!cursor) return false;
  const note = transcript.appendContextNote(COMPACTION_NOTE, cursor, strategy);
  if (!note) return false;
  const checkpoint = transcript.appendContextCheckpoint({
    version: 1,
    noteId: note.id,
    coveredThroughEventId: cursor,
    messages: snapshot,
    // Later runs anchor to their own new messages, never to ones inside this snapshot.
    clientMessageIds: [],
  });
  if (!checkpoint) return false;
  persistRemindersBeforeCheckpoint(transcript, messages);
  return true;
}
