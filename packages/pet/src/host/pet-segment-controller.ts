import type { ArchiveAnchors, ArchiveRangeResult } from "@cjhyy/code-shell-core/extension/host";
import { randomUUID } from "node:crypto";
import {
  buildCarryoverBrief,
  buildWorkMemoryEntry,
  shouldCloseForNewDay,
  shouldStartNewSegment,
  type PetTopicSegment,
  type PetWorkMemoryEntry,
} from "../index.js";

/** The slice of PetWorkMemoryStore the controller depends on (eases faking). */
export interface PetWorkMemoryStoreLike {
  entries(): PetWorkMemoryEntry[];
  activeSegment(): PetTopicSegment | undefined;
  segmentBoundaries(): { boundaryBeforeMessageId: string; brief?: string }[];
  lastInteractionAt(): number;
  append(entry: PetWorkMemoryEntry): Promise<void>;
  openSegment(segment: PetTopicSegment): Promise<void>;
  manualClearPending?(): boolean;
  setLastInteractionAt(at: number, manualClear?: boolean): Promise<void>;
}

export interface PetSegmentControllerOptions {
  store: PetWorkMemoryStoreLike;
  /** The Mimi main-conversation engine session id (target of range archival). */
  petSessionId: string;
  /**
   * Range-archival seam onto the generic core primitive (engine.archiveTurnRange
   * via the archive_range worker query). Only invoked when a caller supplies a
   * concrete turn range — see onDelegationClosed.
   */
  archiveRange: (
    sessionId: string,
    range: { start: number; end: number },
    anchors?: ArchiveAnchors,
  ) => Promise<ArchiveRangeResult>;
  /**
   * Optional journal/memory sink for a settled segment. The dispatcher invokes
   * it after the boundary turn finishes, when both transcript anchors exist.
   * Context archival itself runs at the engine's pre-model safe point.
   */
  onSegmentClosed?: (closed: PetSegmentClosed) => void | Promise<void>;
  now: () => number;
  idleMs: number;
}

export interface PetSegmentClosed {
  manualClear?: true;
  segmentId: string;
  closingBoundaryMessageId?: string;
  nextBoundaryMessageId?: string;
  startedAt: number;
  endedAt: number;
}

/** Boundary work returned to the dispatcher for one newly-opened segment. */
export interface PetSegmentTurnStart {
  carryoverBrief?: string;
  closedSegment?: PetSegmentClosed;
  /** Fixed host summary used for a manual context reset instead of an LLM summary. */
  archiveSummary?: string;
}

/** A segment younger than this is not closed just because the date changed. */
export const PET_SEGMENT_DAILY_MIN_MS = 6 * 60 * 60 * 1000;

/** A live conversation that merely crosses midnight is not split: require this much idle time. */
export const PET_SEGMENT_DAILY_MIN_IDLE_MS = 30 * 60 * 1000;

export const PET_MANUAL_CLEAR_ARCHIVE_SUMMARY =
  "The user explicitly cleared the previous Mimi conversation. Treat the next message as a fresh topic. Do not infer or continue details from the cleared conversation.";

/**
 * Derive the anchors forwarded with the archive_range worker query so the
 * boundary persists as a range_archive event, from a just-closed segment.
 * Anchors are only meaningful when the newly-opened segment captured a
 * first-turn client message id (`nextBoundaryMessageId`) — that id is the
 * marker's "to" cursor. Without it there is nothing locatable to anchor and
 * the caller must degrade to an in-memory-only archive (undefined anchors,
 * same as pre-anchors behavior).
 */
export function buildArchiveAnchors(closed: PetSegmentClosed): ArchiveAnchors | undefined {
  if (!closed.nextBoundaryMessageId) return undefined;
  return {
    toClientMessageId: closed.nextBoundaryMessageId,
    ...(closed.closingBoundaryMessageId
      ? { fromClientMessageId: closed.closingBoundaryMessageId }
      : {}),
    segmentId: closed.segmentId,
  };
}

export interface PetDelegationClosure {
  /** Stable across crash replay; the work-memory store suppresses duplicates. */
  dedupeKey?: string;
  objective: string;
  outcome: PetWorkMemoryEntry["outcome"];
  workspace?: string;
  sessionRef?: string;
  /**
   * Optional contiguous transcript index window of the Mimi main conversation
   * to collapse into a summary. Deliberately left unset by the current dispatch
   * wiring: the chat return carries no reliable turn cursor, and guessing a
   * window would mis-trim live context. When absent, the closure only records
   * work memory — the archival capability stays available but dormant.
   */
  turnRange?: { start: number; end: number };
}

/**
 * Connects the pure topic-segment primitives (packages/pet) to the real main
 * process effects: persistent work memory + the generic range-archival seam.
 *
 * - onDelegationClosed: a delegated Work Session finished → distill one
 *   work-memory entry; if (and only if) a concrete turnRange was supplied,
 *   collapse those turns of the Mimi conversation via archiveRange.
 * - beginTurn: called before each Mimi chat turn. If the idle gap since the
 *   last interaction crosses idleMs, open a fresh segment and return the closed
 *   boundary plus a carryover brief; otherwise return undefined. Either way the
 *   interaction clock advances.
 */
export class PetSegmentController {
  /**
   * Serializes beginTurn so its read-decide-write of lastInteractionAt is
   * atomic. Two chat entry points (desktop IPC + IM gateway) hit the same pet
   * session; without this, concurrent turns both read the old lastInteractionAt,
   * both decide to open a new segment, and both return the same closed boundary
   * for archival/distillation.
   */
  private beginTurnQueue: Promise<unknown> = Promise.resolve();
  private manualClearPending = false;
  private rolloverBoundaryPending = false;

  /** The model refreshed its own context (NewContext); close the segment on the next turn. */
  requestRolloverBoundary(): void {
    this.rolloverBoundaryPending = true;
  }

  constructor(private readonly options: PetSegmentControllerOptions) {}

  async onDelegationClosed(closure: PetDelegationClosure): Promise<void> {
    const segmentId = this.options.store.activeSegment()?.id ?? "unsegmented";
    await this.options.store.append(
      buildWorkMemoryEntry({
        segmentId,
        ...(closure.dedupeKey ? { dedupeKey: closure.dedupeKey } : {}),
        objective: closure.objective,
        outcome: closure.outcome,
        ...(closure.workspace ? { workspace: closure.workspace } : {}),
        ...(closure.sessionRef ? { sessionRef: closure.sessionRef } : {}),
        at: this.options.now(),
      }),
    );
    if (closure.turnRange) {
      await this.options.archiveRange(this.options.petSessionId, closure.turnRange);
    }
  }

  /**
   * Called before each Mimi chat turn. `clientMessageId` is the cross-process
   * id of the turn being sent — the only turn identity main can observe (the
   * renderer-local Message.id is invisible here). When a long-idle boundary is
   * crossed we open a fresh segment keyed to that id so the chat UI can render a
   * divider (+ optional brief card) immediately before the turn.
   */
  async beginTurn(clientMessageId?: string): Promise<PetSegmentTurnStart | undefined> {
    // Chain on the queue so overlapping turns run one-at-a-time. A failure in
    // one turn must not poison the chain, so swallow the tail's rejection.
    const run = this.beginTurnQueue
      .catch(() => undefined)
      .then(() => this.runBeginTurn(clientMessageId));
    this.beginTurnQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * Mark the next real chat turn as a manual topic reset. The actual archive
   * must wait for that turn's clientMessageId, which is the durable exclusive
   * end anchor used by Core before the model sees any history.
   */
  async requestContextClear(): Promise<void> {
    const run = this.beginTurnQueue
      .catch(() => undefined)
      .then(async () => {
        const now = Math.max(this.options.now(), this.options.store.lastInteractionAt() + 1);
        if (!this.options.store.activeSegment()) {
          await this.options.store.openSegment({
            id: `seg-${randomUUID()}`,
            startedAt: now,
          });
        }
        await this.options.store.setLastInteractionAt(now, true);
        this.manualClearPending = true;
      });
    this.beginTurnQueue = run.catch(() => undefined);
    await run;
  }

  private async runBeginTurn(clientMessageId?: string): Promise<PetSegmentTurnStart | undefined> {
    const now = this.options.now();
    const lastInteractionAt = this.options.store.lastInteractionAt();
    const manualClear = this.options.store.manualClearPending?.() ?? this.manualClearPending;
    // The very first interaction has no preceding segment to close, so it only
    // establishes the interaction baseline — never a visible boundary. Without
    // this guard `shouldStartNewSegment(0, now, idleMs)` is always true and the
    // user's first message would render a bare "new topic" divider (with no
    // brief, since work memory is still empty). Only a *later* turn that crosses
    // the idle gap opens a visible new segment.
    const isFirstInteraction = lastInteractionAt === 0;
    // First interaction never opens a visible boundary; keep the flag pending then.
    const rollover = this.rolloverBoundaryPending && !isFirstInteraction;
    const dayCheckSegment = this.options.store.activeSegment();
    const newDay =
      !isFirstInteraction &&
      dayCheckSegment !== undefined &&
      shouldCloseForNewDay({
        lastInteractionAt,
        segmentStartedAt: dayCheckSegment.startedAt,
        now,
        minSegmentMs: PET_SEGMENT_DAILY_MIN_MS,
        minIdleMs: PET_SEGMENT_DAILY_MIN_IDLE_MS,
      });
    const openNew =
      manualClear ||
      rollover ||
      newDay ||
      (!isFirstInteraction &&
        shouldStartNewSegment({ lastInteractionAt, now, idleMs: this.options.idleMs }));
    if (!openNew) {
      // Establish an invisible base segment on the first observed turn. It has
      // no UI boundary, but gives the next long-idle crossing a real segment
      // to close and archive from the beginning of the conversation.
      if (!this.options.store.activeSegment()) {
        await this.options.store.openSegment({
          id: `seg-${randomUUID()}`,
          startedAt: now,
        });
      }
      await this.options.store.setLastInteractionAt(now);
      return undefined;
    }
    // Capture the segment that is about to close before we append the new one.
    const closing = this.options.store.activeSegment();
    const closedSegment = closing
      ? {
          segmentId: closing.id,
          ...(manualClear && { manualClear: true as const }),
          ...(closing.boundaryBeforeMessageId
            ? { closingBoundaryMessageId: closing.boundaryBeforeMessageId }
            : {}),
          ...(clientMessageId ? { nextBoundaryMessageId: clientMessageId } : {}),
          startedAt: closing.startedAt,
          endedAt: now,
        }
      : undefined;
    const brief = manualClear ? "" : this.buildBrief();
    const briefText = brief.length > 0 ? brief : undefined;
    await this.options.store.openSegment({
      id: `seg-${randomUUID()}`,
      startedAt: now,
      ...(clientMessageId ? { boundaryBeforeMessageId: clientMessageId } : {}),
      ...(briefText ? { brief: briefText } : {}),
    });
    await this.options.store.setLastInteractionAt(now);
    if (rollover) this.rolloverBoundaryPending = false;
    return {
      ...(briefText ? { carryoverBrief: briefText } : {}),
      ...(closedSegment ? { closedSegment } : {}),
      ...(manualClear ? { archiveSummary: PET_MANUAL_CLEAR_ARCHIVE_SUMMARY } : {}),
    };
  }

  /** Distill a segment only after its exclusive end anchor has been persisted. */
  async completeSegmentClosure(closed: PetSegmentClosed): Promise<void> {
    if (closed.manualClear && closed.nextBoundaryMessageId) {
      const acknowledge = this.beginTurnQueue
        .catch(() => undefined)
        .then(async () => {
          const { store } = this.options;
          if (
            store.activeSegment()?.boundaryBeforeMessageId !== closed.nextBoundaryMessageId ||
            store.lastInteractionAt() !== closed.endedAt
          )
            return;
          await store.setLastInteractionAt(closed.endedAt, false);
          this.manualClearPending = false;
        });
      this.beginTurnQueue = acknowledge.catch(() => undefined);
      await acknowledge;
    }
    await this.options.onSegmentClosed?.(closed);
  }

  /** Message-keyed topic-segment boundaries for the Mimi chat UI (oldest → newest). */
  segmentBoundaries(): { boundaryBeforeMessageId: string; brief?: string }[] {
    return this.options.store.segmentBoundaries();
  }

  /** Distill open tasks + recent conclusions from stored work memory. */
  private buildBrief(): string {
    const entries = this.options.store.entries();
    const unfinished = entries
      .filter((entry) => entry.outcome === "failed" || entry.outcome === "pending-decided")
      .slice(-8)
      .map((entry) => ({
        objective: entry.objective,
        ...(entry.workspace ? { workspace: entry.workspace } : {}),
      }));
    const conclusions = entries
      .filter((entry) => entry.outcome === "completed")
      .slice(-8)
      .map((entry) => entry.objective);
    return buildCarryoverBrief({ unfinished, conclusions });
  }
}
