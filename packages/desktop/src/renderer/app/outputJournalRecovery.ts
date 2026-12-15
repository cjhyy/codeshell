import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { SessionSnapshot, FoldItem } from "../../preload/types";
import type { OutputJournalOptions, OutputJournalPage } from "@cjhyy/code-shell-core/internal";
import {
  applyOutputJournalPage,
  assertOutputCoverage,
  OutputCoverage,
  compareOutputCursors,
  type OutputJournalRecovery,
} from "@cjhyy/code-shell-web";
import { foldTranscript } from "../automation/foldTranscript";
import { applyTranscriptStreamEvent } from "../transcripts";
import type { MessagesReducerState } from "../types";

type DesktopPage = OutputJournalPage & {
  legacyBaseComplete?: boolean;
  legacyBaseItems?: FoldItem[];
};

const RECOVERY_PAGE_FRAMES = 2048;
const LIVE_TAIL_RETRY_MS = 25;

/**
 * The Session's journal is known to exist but could not be read back. A new
 * Session can be in this state briefly while it starts; anything else that
 * stops recovery is a coverage or integrity failure and is reported at once.
 */
export class OutputJournalUnavailableError extends Error {
  constructor() {
    super("Output recovery journal is unavailable");
    this.name = "OutputJournalUnavailableError";
  }
}
type JournalDelta = Extract<StreamEvent, { type: "text_delta" | "thinking_delta" }>;

/** Rebuild a complete output prefix, then join it to actual Main snapshots. */
export async function recoverDesktopOutputJournal(args: {
  read: (options: OutputJournalOptions) => Promise<DesktopPage>;
  snapshot: () => Promise<SessionSnapshot>;
  canContinue: () => boolean;
  latestObservedCursor: () => string | undefined;
}): Promise<{
  state: MessagesReducerState;
  outputCursor: string;
  snapshot: SessionSnapshot;
} | null> {
  // Core still applies the byte bound. Dense pages save IPC round trips when
  // the journal mostly contains small token deltas.
  const read = (options: OutputJournalOptions = {}) =>
    args.read({ ...options, maxFrames: RECOVERY_PAGE_FRAMES });
  let page = await read();
  if (page.status === "unavailable") {
    const snapshot = await args.snapshot();
    if (!args.canContinue()) throw new Error("Output recovery stopped");
    assertOutputCoverage(
      { unpaired: snapshot.outputUnpaired, inputIds: snapshot.outputInputIds },
      {},
      () => false,
    );
    // A new Session can create and commit its journal after the first read;
    // an external runtime also buffers its first frames, so the snapshot may
    // carry the committed identity without any cursor yet. Either proof means
    // the journal exists now: read it again, and only a second miss is a loss.
    if (snapshot.outputCursor || args.latestObservedCursor() || snapshot.outputJournalIdentity) {
      page = await read();
      if (page.status === "unavailable") throw new OutputJournalUnavailableError();
    } else {
      return null;
    }
  }
  if (!page.legacyBaseComplete || !page.legacyBaseItems)
    throw new Error("Output recovery has no exact legacy base");
  let state = foldTranscript(page.legacyBaseItems);
  let recovery: OutputJournalRecovery = { incomplete: false };
  let pages = 0;
  const fold = async () => {
    while (true) {
      if (!args.canContinue() || ++pages > 2048)
        throw new Error("Output recovery stopped within its bound");
      // The IPC envelope carries the separately bounded legacy base. Validate
      // only the journal page against the shared 1 MiB transport-page limit.
      const {
        legacyBaseComplete: _baseComplete,
        legacyBaseItems: _baseItems,
        ...journalPage
      } = page;
      // Fold adjacent chunks once per slot after the shared verifier accepts
      // the page. Keep all boundaries (including empty deltas), the first
      // timestamp, and the last accepted cursor.
      let delta: JournalDelta | undefined;
      const flushDelta = () => {
        if (!delta) return;
        state = applyTranscriptStreamEvent(state, delta);
        delta = undefined;
      };
      const complete = applyOutputJournalPage(recovery, journalPage, (event, frame) => {
        // Older running Goal answers only carried the run on the journal frame.
        if (event.type === "session_user_message" && !event.runId && frame.runId)
          event = { ...event, runId: frame.runId };
        if (
          (event.type === "text_delta" || event.type === "thinking_delta") &&
          typeof event.text === "string" &&
          event.text.length > 0
        ) {
          if (
            delta?.type === event.type &&
            delta.runId === event.runId &&
            delta.clientMessageId === event.clientMessageId &&
            delta.agentId === event.agentId
          ) {
            delta.text += event.text;
            delta.outputCursor = event.outputCursor;
          } else {
            flushDelta();
            delta = { ...event };
          }
          return;
        }
        flushDelta();
        state = applyTranscriptStreamEvent(state, event);
      });
      if (recovery.incomplete) throw new Error("Output recovery is incomplete");
      flushDelta();
      if (complete) return;
      page = await read({ after: recovery.cursor, through: recovery.through });
    }
  };
  await fold();
  for (let round = 0; round < 8; round++) {
    const snapshot = await args.snapshot();
    const cursors = snapshot.events.flatMap(({ event }) =>
      event.outputCursor ? [event.outputCursor] : [],
    );
    const observed = args.latestObservedCursor();
    if (observed) cursors.push(observed);
    if (snapshot.outputCursor) cursors.push(snapshot.outputCursor);
    let target = recovery.cursor!;
    for (const value of cursors) {
      const order = compareOutputCursors(value, target);
      if (order === undefined) throw new Error("Output recovery journal changed");
      if (order > 0) target = value;
    }
    if (!args.canContinue()) throw new Error("Output recovery stopped");
    assertOutputCoverage(
      {
        unpaired: snapshot.outputUnpaired,
        inputIds: target === recovery.cursor ? snapshot.outputInputIds : undefined,
        incarnation: snapshot.outputCoverageIdentity,
        journalIdentity: snapshot.outputJournalIdentity,
      },
      page,
      (id) =>
        state.messages.some((message) => message.kind === "user" && message.clientMessageId === id),
    );
    // Legacy Main peers have no durable coverage field: retain their suffix
    // barrier using the same display classifier, including background results.
    if (snapshot.outputCoverageIdentity === undefined) {
      const proof = new OutputCoverage();
      for (const { event } of snapshot.events) proof.observe(event);
      assertOutputCoverage(
        {
          unpaired: proof.incomplete,
          inputIds: target === recovery.cursor ? proof.inputIds : undefined,
        },
        page,
        (id) =>
          state.messages.some(
            (message) => message.kind === "user" && message.clientMessageId === id,
          ),
        { requireIdentity: false },
      );
    }
    if (target === recovery.cursor) {
      // Streamed deltas reach the journal only as merged runs, up to one flush
      // interval late. Append the snapshot's uncommitted tail once the snapshot
      // has observed the journal's end; earlier, the tail may still hold text
      // the fold already applied, so wait for the commit notice instead.
      const tail = snapshot.liveTailIncomplete ? [] : (snapshot.liveTail ?? []);
      if (tail.length && snapshot.outputCursor !== recovery.cursor) {
        if (round < 7) {
          await new Promise((resolve) => setTimeout(resolve, LIVE_TAIL_RETRY_MS));
          continue;
        }
      } else {
        for (const event of tail) state = applyTranscriptStreamEvent(state, event);
      }
      return {
        state: {
          ...state,
          outputCursor: recovery.cursor,
          snapshotEpoch: snapshot.epoch,
          snapshotSeq: snapshot.nextSeq - 1,
        },
        outputCursor: recovery.cursor!,
        snapshot,
      };
    }
    recovery = { incomplete: false, cursor: recovery.appliedCursor };
    page = await read({ after: recovery.cursor, through: target });
    await fold();
  }
  throw new Error("Output recovery could not catch up within its round budget");
}
