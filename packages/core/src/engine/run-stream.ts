/** Run-local task tracking and durable Goal progress projection. */
import type { SessionBundle, SessionManager } from "../session/session-manager.js";
import { randomUUID } from "node:crypto";
import type { StreamCallback, StreamEvent, TaskInfo, TranscriptEvent } from "../types.js";
import { outputJournalCutover, SessionOutputJournal } from "../session/output-journal.js";
import {
  isDiskFullError,
  isRetriableOutputFailure,
  outputFailureMessage,
} from "../session/output-journal-records.js";
import { outputCoverageIncarnation } from "../session/output-coverage-state.js";
import { outputUserMessage } from "./run-output-user-message.js";
import { stampStreamEvent } from "../session/stream-timing.js";
import { isStreamDelta, OutputDeltaJournal } from "../session/output-delta-journal.js";
import { isPendingRunInput } from "../session/run-input-admission.js";

export function createRunOutputJournalPolicy(
  manager: SessionManager,
  getSession: () => SessionBundle,
  getRunId: () => string,
) {
  return {
    root: manager.getStorageDir(),
    getRunId,
    onFailure: (incarnation: string) => {
      const { state } = getSession();
      const { sessionId, startedAt } = state;
      const runId = getRunId();
      // A reused bundle may already represent the next run. A copied Session
      // may even retain the original run id. Neither owns this failed write.
      if (state.runId !== runId) return;
      const assertOwner = () => {
        if (
          outputCoverageIncarnation(manager.getStorageDir(), sessionId, startedAt) !== incarnation
        )
          throw new Error("Output Session was replaced");
      };
      assertOwner();
      manager.updateSessionRunState(
        sessionId,
        runId,
        () => ({ outputRecoveryIncomplete: true }),
        assertOwner,
      );
      state.outputRecoveryIncomplete = true;
    },
    onIndependentFailure: (incarnation: string) => {
      const session = getSession();
      const { sessionId, startedAt } = session.state;
      // A child can outlive its spawning run. Fence the same Session's current
      // run, but never a replacement directory or a copied/restored Session.
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = manager.readSessionState(sessionId);
        if (
          !current?.runId ||
          current.startedAt !== startedAt ||
          outputCoverageIncarnation(manager.getStorageDir(), sessionId, startedAt) !== incarnation
        )
          return;
        try {
          manager.updateSessionRunState(sessionId, current.runId, (latest) => {
            if (
              latest.startedAt !== startedAt ||
              outputCoverageIncarnation(manager.getStorageDir(), sessionId, startedAt) !==
                incarnation
            )
              throw new Error("Output Session was replaced");
            return { outputRecoveryIncomplete: true };
          });
          session.state.outputRecoveryIncomplete = true;
          return;
        } catch (error) {
          if (attempt === 2) throw error;
        }
      }
    },
    // Another run claimed this Session (state CAS moved `runId`). The newer
    // owner's journal now carries the visible conversation; this run's
    // terminal has no durable place and must not become live output.
    ownerSuperseded: () => {
      const { sessionId, startedAt } = getSession().state;
      const current = manager.readSessionState(sessionId);
      return !!current?.runId && current.startedAt === startedAt && current.runId !== getRunId();
    },
    // Title generation can settle after a later run. Its persisted, exact
    // Session metadata remains authoritative; it cannot append turn output
    // under a superseded owner or claim a cursor in that newer run.
    allowLateMetadata: (event: StreamEvent) => {
      if (event.type !== "session_title") return false;
      const current = manager.readSessionState(getSession().state.sessionId);
      return current?.runId !== getRunId() && current?.title === event.title;
    },
  };
}

export function buildWrappedOnStream(args: {
  userOnStream: StreamCallback | undefined;
  getSession: () => SessionBundle;
  setLatestTodos: (todos: TaskInfo[]) => void;
  prepareEvent?: (event: StreamEvent) => StreamEvent;
  outputJournal?: {
    root: string;
    getRunId: () => string;
    onFailure: (incarnation: string) => void;
    onIndependentFailure?: (incarnation: string) => void;
    allowLateMetadata?: (event: StreamEvent) => boolean;
    /** A newer run claimed the Session; this run's failure output has no owner. */
    ownerSuperseded?: () => boolean;
    /** Upper bound before streamed deltas are journaled without a durable event. */
    deltaFlushMs?: number;
  };
}): StreamCallback & {
  admitRunInput(runId: string, commit: () => void, echo?: boolean): void;
  finish(): void;
} {
  const { userOnStream, getSession, setLatestTodos } = args;
  let journal: SessionOutputJournal | undefined;
  let parentIncarnation: string | undefined;
  let childJournal: SessionOutputJournal | undefined;
  let childIncarnation: string | undefined;
  let failed = false;
  let diskFull: unknown;
  let streamingClosed = false;
  const appendInput = (input: TranscriptEvent, runId: string) => {
    const { sessionId, cwd } = getSession().state;
    journal?.append({
      ...outputUserMessage(input.data, sessionId, cwd),
      runId,
      timestamp: input.timestamp,
    });
  };
  const ownerSuperseded = () => {
    try {
      return args.outputJournal?.ownerSuperseded?.() === true;
    } catch {
      // Unreadable state is a storage failure, which stays visible.
      return false;
    }
  };
  const failure = (cause: unknown, independent = false) => {
    failed = true;
    if (isDiskFullError(cause)) diskFull ??= cause;
    try {
      if (independent && args.outputJournal?.onIndependentFailure) {
        if (childIncarnation) args.outputJournal.onIndependentFailure(childIncarnation);
      } else if (parentIncarnation) args.outputJournal?.onFailure(parentIncarnation);
    } catch {
      /* Retain the live barrier when its durable marker also fails. */
    }
  };
  // Streamed deltas reach subscribers at once without a cursor; the journal
  // keeps one merged record per run, committed with the next durable event
  // or on a bounded timer (then a live output_checkpoint carries the cursor).
  // One journal append per delta held the worker's event loop for minutes.
  const parentOutput = new OutputDeltaJournal({
    commit: (events, retried) => {
      try {
        return journal!.appendBatch(events);
      } catch (cause) {
        if (!(retried && isRetriableOutputFailure(cause))) failure(cause);
        throw cause;
      }
    },
    publish: (event) => userOnStream?.(event),
    flushMs: args.outputJournal?.deltaFlushMs,
  });
  const childOutput = new OutputDeltaJournal({
    commit: (events, retried) => {
      try {
        return childJournal!.appendBatch(events);
      } catch (cause) {
        if (!(retried && isRetriableOutputFailure(cause))) failure(cause, true);
        throw cause;
      }
    },
    publish: (event) => userOnStream?.(event),
    flushMs: args.outputJournal?.deltaFlushMs,
  });
  // The two queues are never both non-empty: each flushes the other first, so
  // parent and child output keep their arrival order.
  const flush = () => {
    childOutput.flush();
    parentOutput.flush();
  };
  const onStream: StreamCallback = (event) => {
    event = stampStreamEvent(args.prepareEvent?.(event) ?? event);
    // Live only. The conversation records the message once some run reads it.
    if (event.type === "steer_undelivered") return userOnStream?.(event);
    if (
      args.outputJournal &&
      (event.type === "tool_use_start" ||
        event.type === "tool_use_args_delta" ||
        event.type === "tool_execution_settled" ||
        event.type === "tool_result") &&
      !event.agentId
    ) {
      event = { ...event, runId: args.outputJournal.getRunId() };
    }
    if (!("agentId" in event && event.agentId) && args.outputJournal?.allowLateMetadata?.(event))
      return userOnStream?.({ ...event, outputCursor: undefined });
    if (event.outputCursor)
      event = { ...event, outputOriginCursor: event.outputCursor, outputCursor: undefined };
    if ("agentId" in event && event.agentId) {
      if (args.outputJournal && getSession().transcript.isPersistent()) {
        if (failed) throw new Error("Session output recovery is incomplete");
        // Child details and lifecycle belong to the Session, not to the run
        // that spawned them. They also must not update the parent's Todos or
        // Goal transcript. Flush earlier parent text before independent output.
        parentOutput.flush();
        try {
          if (!childJournal) {
            const { sessionId, startedAt } = getSession().state;
            childIncarnation = outputCoverageIncarnation(
              args.outputJournal.root,
              sessionId,
              startedAt,
            );
            const at = outputJournalCutover(args.outputJournal.root, sessionId);
            childJournal = new SessionOutputJournal(
              args.outputJournal.root,
              sessionId,
              { kind: "host", id: randomUUID() },
              at.legacy,
              childIncarnation,
            );
          }
        } catch (error) {
          if (
            !childJournal &&
            event.type === "agent_start" &&
            (error as NodeJS.ErrnoException).code ===
              "CODESHELL_OUTPUT_IDENTITY_REVALIDATION_REQUIRED"
          ) {
            failed = true;
            throw error;
          }
          failure(error, true);
          throw error;
        }
        if (isStreamDelta(event)) return childOutput.push(event);
        event = { ...event, outputCursor: childOutput.commitWith(event) };
      }
      userOnStream?.(event);
      return;
    }
    if (args.outputJournal && getSession().transcript.isPersistent()) {
      // Earlier child output lands before anything this run commits, including
      // the user anchor its first event writes. A storage failure is fenced
      // below, where terminal events still reach the user.
      try {
        childOutput.flush();
      } catch {
        // failure(true) has latched `failed`.
      }
      if (failed) {
        // The failure result must remain visible even if storage itself cannot
        // record it. Never publish an ordinary/completed event after this fence.
        if (
          event.type === "error" ||
          (event.type === "turn_complete" && event.reason !== "completed")
        ) {
          // A superseded run lost the Session to a newer owner. Its uncursored
          // terminal would permanently break display coverage for that owner.
          if (ownerSuperseded()) return;
          return userOnStream?.({
            ...event,
            // The user can act on a full disk, not on "recovery is incomplete".
            ...(diskFull && event.type === "error"
              ? { error: outputFailureMessage(diskFull) }
              : {}),
            outputRecovery: "incomplete",
            outputCursor: undefined,
          });
        }
        throw new Error("Session output recovery is incomplete");
      }
      // A late caller is a lifecycle error, not evidence of damaged storage.
      if (streamingClosed && (event.type === "text_delta" || event.type === "thinking_delta"))
        throw new Error("Run output stream is closed");
      try {
        if (!journal) {
          const session = getSession();
          const runId = args.outputJournal.getRunId();
          // Bind the failure marker to this directory before opening the
          // journal. First admission preserves the pre-admission identity.
          const { sessionId, startedAt, outputJournalBinding } = session.state;
          parentIncarnation =
            outputJournalBinding?.coverageIdentity ??
            outputCoverageIncarnation(args.outputJournal.root, sessionId, startedAt, null);
          const events = session.transcript.getEvents();
          const index = events.findIndex((item) => item.id === runId);
          if (index < 0) throw new Error("Run output has no durable user-message anchor");
          journal = new SessionOutputJournal(
            args.outputJournal.root,
            session.state.sessionId,
            runId,
            index > 0 ? events[index - 1].id : undefined,
          );
          session.state.outputJournalIdentity = journal.identityPin;
          // Hosts already publish the submitted bubble. The journal owns one
          // synthetic copy for replay after the frozen legacy transcript base.
          if (!isPendingRunInput(events[index])) appendInput(events[index], runId);
        }
      } catch (error) {
        if (
          !journal &&
          event.type === "session_started" &&
          (error as NodeJS.ErrnoException).code ===
            "CODESHELL_OUTPUT_IDENTITY_REVALIDATION_REQUIRED"
        ) {
          // No output has been admitted for this run. A legacy physical
          // binding needs migration; this is not proof of a failed write.
          failed = true;
          throw error;
        }
        failure(error);
        throw error;
      }
      if (isStreamDelta(event)) return parentOutput.push(event);
      event = { ...event, outputCursor: parentOutput.commitWith(event) };
    }
    if (event.type === "task_update") {
      setLatestTodos(event.tasks);
    }
    // Persist goal progress so replay/history shows how many rounds the
    // goal ran. Display-only — toMessages() ignores this type, so it never
    // re-enters the LLM context.
    if (event.type === "goal_progress") {
      getSession().transcript.append("goal_progress", {
        ...(event.goalId ? { goalId: event.goalId } : {}),
        status: event.status,
        round: event.round,
        ...(event.gaps ? { gaps: event.gaps } : {}),
        ...(event.waitingForUser ? { waitingForUser: event.waitingForUser } : {}),
        ...(event.waitingForUserDetail ? { waitingForUserDetail: event.waitingForUserDetail } : {}),
        ...(event.pauseReason ? { pauseReason: event.pauseReason } : {}),
        ...(event.waiting ? { waiting: event.waiting } : {}),
        ...(event.progress ? { progress: event.progress } : {}),
      });
    }
    userOnStream?.(event);
  };
  return Object.assign(onStream, {
    admitRunInput(runId: string, commit: () => void, echo?: boolean) {
      const { transcript } = getSession();
      const input = transcript.getEvents().find((event) => event.id === runId);
      if (!input || !isPendingRunInput(input)) throw new Error("Missing pending synthetic input");
      try {
        commit();
        appendInput(input, runId);
      } catch (error) {
        // A hold has no admitted input to recover. A sync or publication
        // failure after the marker must leave the journal behind a barrier.
        if (
          transcript.findLastEvent(
            (e) => e.type === "run_input_admitted" && e.data.inputEventId === runId,
          )
        )
          failure(error);
        throw error;
      }
      if (echo && typeof input.data.displayText === "string") {
        userOnStream?.({
          type: "session_user_message",
          runId,
          text: input.data.displayText,
          ...(typeof input.data.clientMessageId === "string" && {
            clientMessageId: input.data.clientMessageId,
          }),
        });
      }
    },
    finish() {
      streamingClosed = true;
      try {
        flush();
      } catch {
        // Storage failures are already fenced by flush; UI failures do not
        // invalidate the committed journal.
      }
    },
  });
}
