export { reclaimSessionOutput } from "./output-journal-reclaim.js";
/** Trusted publisher seam for visible events outside the Engine run wrapper. */
import { randomUUID } from "node:crypto";
import type { StreamEvent } from "../types.js";
import { stampStreamEvent } from "./stream-timing.js";
import {
  SessionOutputJournal,
  outputJournalCutover,
  readOutputJournal,
  type OutputJournalProducer,
} from "./output-journal.js";
export {
  backupOutputJournal,
  restoreOutputJournalBackup,
  inspectOutputJournalRepair,
} from "./output-journal-manual-repair.js";
export { isRetriableOutputFailure, outputFailureMessage } from "./output-journal-records.js";
export { clearOutputRecoveryBarrier } from "./output-recovery-barrier.js";
export {
  readOutputJournal,
  discardUnpublishedOutputTail,
  verifyOutputJournalForRecovery,
  type OutputJournalRecoveryProof,
  readOutputJournalLegacyBase,
  SessionOutputJournal,
  // Host history index only: verified reads of the published journal and its archive.
  readPublishedOutputStream,
  restoreOutputHistoryArchive,
  applyHistoryArchiveOps,
  foldHistoryEvent,
  type OutputStreamEvent,
  type OutputStreamIdentity,
  type OutputStreamOptions,
  type OutputStreamPosition,
  type OutputStreamRead,
  type OutputHistoryArchiveRestore,
  type ArchivedFoldOp,
  type HistoryArchiveBatch,
  type HistoryAttachmentRef,
  type OutputJournalPage,
  type OutputJournalOptions,
  type OutputJournalFrame,
  type OutputJournalProducer,
} from "./output-journal.js";

export {
  OutputDeltaJournal,
  OUTPUT_DELTA_FLUSH_MS,
  isStreamDelta,
} from "./output-delta-journal.js";

// Streamed deltas are live-only: their producer journals them as merged runs
// (or not at all), so an uncursored delta never needs an independent append.
const visible = new Set([
  "session_started",
  "stream_request_start",
  "turn_model",
  "tool_use_start",
  "tool_result",
  "tool_summary",
  "turn_diff",
  "tombstone",
  "assistant_message",
  "turn_complete",
  "goal_set",
  "goal_updated",
  "goal_cleared",
  "goal_progress",
  "task_update",
  "agent_start",
  "agent_end",
  "background_agent_completed",
  "background_work_started",
  "background_work_updated",
  "context_compact",
  "error",
  "steer_injected",
  "session_title",
  // Raised by the protocol server outside the run wrapper, never with a cursor.
  "approval_requested",
  "approval_resolved",
  "question_closed",
]);
// One committed source notification can fan out through several AgentServers.
// Scope the memo to that actual source object's lifetime and Session identity;
// it is neither a transport sequence nor a durable source-id deduplication log.
/** A publisher bound to an older incarnation of this Session id. */
export const OUTPUT_SESSION_REPLACED = "CODESHELL_OUTPUT_SESSION_REPLACED";
function replaced(message: string): never {
  throw Object.assign(new Error(message), { code: OUTPUT_SESSION_REPLACED });
}
const publications = new WeakMap<
  object,
  Map<string, { incarnation: string; event: StreamEvent }>
>();
/** Preliminary user echoes remain pending until their canonical run anchor is committed. */
export function needsIndependentOutput(event: unknown): event is StreamEvent {
  const value = event as StreamEvent | null;
  return (
    !!value &&
    visible.has(value.type) &&
    !value.outputCursor &&
    value.outputRecovery !== "incomplete"
  );
}

/**
 * Only a trusted, already authorized producer calls this. It never creates a
 * Session, alters runId, or turns missing historical coverage into success.
 * Keep each instance attached to its producer lifetime, not a model Run.
 */
export class SessionOutputPublisher {
  private readonly producer: OutputJournalProducer;
  private readonly bindings = new Map<string, string>();
  private readonly writers = new Map<string, SessionOutputJournal>();
  private readonly domains = new Map<string, string>();
  constructor(
    private readonly root: (sessionId: string) => string,
    kind: OutputJournalProducer["kind"],
  ) {
    this.producer = { kind, id: randomUUID() };
  }

  /** Drop this producer's binding to a Session id, so a new incarnation may bind. */
  forget(sessionId: string): void {
    this.bindings.delete(sessionId);
    this.writers.delete(sessionId);
    this.domains.delete(sessionId);
  }

  /** Bind before an asynchronous operation can outlive or replace its Session. */
  capture(sessionId: string): void {
    const at = outputJournalCutover(this.root(sessionId), sessionId);
    const bound = this.bindings.get(sessionId);
    if (bound !== undefined && bound !== at.incarnation)
      replaced("Output publisher Session was replaced");
    if (!bound && this.bindings.size >= 8192) throw new Error("Output publisher binding capacity");
    this.bindings.set(sessionId, at.incarnation);
    if (!this.writers.has(sessionId)) {
      this.writers.set(
        sessionId,
        new SessionOutputJournal(
          this.root(sessionId),
          sessionId,
          this.producer,
          at.legacy,
          at.incarnation,
        ),
      );
      if (this.writers.size > 16) this.writers.delete(this.writers.keys().next().value!);
    }
  }

  project(sessionId: string, raw: unknown, source?: object): unknown {
    const existingCursor = (raw as StreamEvent | null)?.outputCursor;
    if (!needsIndependentOutput(raw) && typeof existingCursor !== "string") return raw;
    const root = this.root(sessionId);
    let at: ReturnType<typeof outputJournalCutover>;
    try {
      at = outputJournalCutover(root, sessionId);
    } catch (cause) {
      if (
        ["ENOENT", "CODESHELL_EPHEMERAL_OUTPUT"].includes(
          (cause as NodeJS.ErrnoException).code ?? "",
        ) &&
        !this.bindings.has(sessionId)
      )
        return raw;
      throw cause;
    }
    const incarnation = at.incarnation;
    const bound = this.bindings.get(sessionId);
    if (bound !== undefined && bound !== incarnation)
      replaced("Output publisher Session was replaced");
    // Refuse admission rather than dropping identity evidence at capacity.
    if (!bound && this.bindings.size >= 8192) throw new Error("Output publisher binding capacity");
    const sourceKey = `${at.root}:${sessionId}`;
    const published = source && publications.get(source)?.get(sourceKey);
    if (published) {
      if (published.incarnation !== incarnation)
        throw new Error("Output source notification Session was replaced");
      this.bindings.set(sessionId, incarnation);
      return published.event;
    }
    if (typeof existingCursor === "string") {
      const domain = JSON.parse(Buffer.from(existingCursor, "base64url").toString("utf8")).identity;
      if (
        (!this.domains.has(sessionId) || this.domains.get(sessionId) !== domain) &&
        readOutputJournal(root, sessionId, { after: existingCursor, through: existingCursor })
          .status !== "ok"
      )
        throw new Error("Output publisher cannot bind an unverified native cursor");
      this.bindings.set(sessionId, incarnation);
      this.domains.set(sessionId, domain);
      return raw;
    }
    this.bindings.set(sessionId, incarnation);
    let writer = this.writers.get(sessionId);
    if (!writer) {
      writer = new SessionOutputJournal(root, sessionId, this.producer, at.legacy, incarnation);
      this.writers.set(sessionId, writer);
      if (this.writers.size > 16) this.writers.delete(this.writers.keys().next().value!);
    }
    const stamped = stampStreamEvent(raw as StreamEvent);
    const event = { ...stamped, outputCursor: writer.append(stamped) };
    this.domains.set(
      sessionId,
      JSON.parse(Buffer.from(event.outputCursor, "base64url").toString("utf8")).identity,
    );
    if (source) {
      let results = publications.get(source);
      if (!results) publications.set(source, (results = new Map()));
      results.set(sourceKey, { incarnation, event });
    }
    return event;
  }
}
