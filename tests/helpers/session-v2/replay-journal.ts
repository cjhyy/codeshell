/**
 * Path 4: the index rebuilt from files alone. Events go through the real
 * `SessionOutputJournal` and come back through `readOutputJournal` and
 * `outputHistoryEvents`. The archive of folded ops and its checkpoint are a
 * test stand-in for the plan's §4.2 `history-archive.jsonl`. The
 * exhaustive matrix tries every prefix. scenario-rotation.ts separately
 * retires a real segment and streams the surviving suffix.
 *
 *   writeJournal(root, sample);
 *   const journal = readJournal(root, sample.sessionId);
 *   writeArchive(archivePath, sample, journal, boundary);   // frames 1..boundary
 *   rebuildIndex(ReplayIndex.open(emptyPath), sample, root, archivePath);
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  createFoldState,
  foldEvent,
  redactEventForJournal,
  serializeFoldState,
  type FoldInput,
  type SessionItemEvent,
  type FoldOp,
} from "../../../packages/core/src/session/item-fold/index.js";
import { outputHistoryEvents } from "../../../packages/core/src/session/output-history-events.js";
import {
  readOutputJournal,
  SessionOutputJournal,
  type OutputJournalFrame,
} from "../../../packages/core/src/session/output-journal.js";
import { SessionManager } from "../../../packages/core/src/session/session-manager.js";
import type { StreamEvent } from "../../../packages/core/src/types.js";
import type { ReplayCase, ReplayFrame } from "./replay-cases.js";
import type { ReplayIndex } from "./replay-index.js";

export interface JournalFrame {
  event: StreamEvent;
  /** Journal sequence of the frame that completed the event. */
  sequence: number;
  cursor: string;
}
interface Checkpoint {
  through: number;
  /** Cursor of the last archived journal frame; the surviving suffix starts after it. */
  after?: string;
  foldState: string;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Only these five additions to FoldEvent are missing from StreamEvent. */
const external = new Set<string>([
  "approval_requested",
  "approval_resolved",
  "question_closed",
  "background_work_started",
  "background_work_updated",
] satisfies SessionItemEvent["type"][]);

export function journalCarries(frame: ReplayFrame): frame is ReplayFrame & { event: StreamEvent } {
  if (frame.origin === "supplement") check(frame.note?.trim(), "Unnamed supplement");
  if (!external.has(frame.event.type)) return true;
  check(frame.origin === "supplement", "A non-StreamEvent must be a marked supplement");
  return false;
}

/**
 * Publishes every frame the journal can carry. Each run writes as its own
 * owner and runless events as a Host producer, the way production admits them.
 * Only non-StreamEvents are restored by position on replay.
 */
export function writeJournal(
  root: string,
  sample: ReplayCase,
  beforeFilter: (event: StreamEvent) => StreamEvent = (event) => event,
  publishSupplements = false,
): void {
  for (const _cursor of publishBatches(root, sample, beforeFilter, publishSupplements)) {
    /* drain */
  }
}

/** Pause on actual publication boundaries to exercise a live handover. */
export function* publishBatches(
  root: string,
  sample: ReplayCase,
  beforeFilter: (event: StreamEvent) => StreamEvent = (event) => event,
  publishSupplements = true,
) {
  const manager = new SessionManager(root);
  const session = manager.create(root, "replay-model", "openai", sample.sessionId);
  let owner: string | undefined;
  let writer: SessionOutputJournal | undefined;
  let batch: StreamEvent[] = [];
  // Consecutive small events of one owner share a publication, as a live batch does.
  function* flush() {
    if (batch.length) yield writer!.appendBatch(batch).at(-1)!;
    batch = [];
  };
  for (const frame of sample.frames) {
    // The original reference matrix injects named supplements during replay.
    // For the production changes matrix, inject them at the writer instead,
    // including synthetic background events whose producers are still pending.
    if (!journalCarries(frame) && !publishSupplements) continue;
    const event = redactEventForJournal(beforeFilter(frame.event as StreamEvent));
    if (event.runId !== owner || !writer) {
      yield* flush();
      owner = event.runId;
      if (owner !== undefined) manager.startSessionRun(session.state, owner);
      writer = new SessionOutputJournal(
        root,
        sample.sessionId,
        owner ?? { kind: "host", id: "replay" },
      );
    }
    const small = JSON.stringify(event).length < 4096;
    if (!small || batch.length === 32) yield* flush();
    if (small) batch.push(event);
    else yield writer.append(event);
  }
  yield* flush();
}

/** The published journal after `after` (or from its start), one entry per whole event. */
export function readJournal(root: string, sessionId: string, after?: string): JournalFrame[] {
  return [...journalEvents(root, sessionId, after)];
}

/** Hold at most one fragmented event while reading large retained segments. */
export function* journalEvents(
  root: string,
  sessionId: string,
  after?: string,
  through?: string,
): Generator<JournalFrame> {
  const group: OutputJournalFrame[] = [];
  for (;;) {
    const page = readOutputJournal(root, sessionId, {
      ...(after === undefined ? { retainedStart: true } : { after }),
      through,
      maxFrames: 2048,
    });
    check(page.status === "ok" && !page.reason && !page.historicalGap, "Journal page not usable");
    check(page.through !== undefined && page.next !== undefined, "Journal page has no position");
    through ??= page.through;
    for (const frame of page.frames) {
      if (frame.event) {
        check(!group.length, "Event inside a fragment group");
        yield { event: frame.event, sequence: frame.sequence, cursor: frame.cursor };
        continue;
      }
      check(frame.fragment, "Frame without event or fragment");
      group.push(frame);
      if (group.length < frame.fragment.total) continue;
      const [event] = outputHistoryEvents(group.splice(0));
      check(event, "Fragments did not form an event");
      yield { event, sequence: frame.sequence, cursor: frame.cursor };
    }
    if (page.complete) {
      check(!group.length, "Journal ends inside an event");
      return;
    }
    after = page.next;
  }
}

/**
 * Fold inputs for case frames `from + 1` onwards: recorded frames must be the
 * journal's own events, byte for byte, including all extended StreamEvents.
 */
export function carried(sample: ReplayCase, journal: JournalFrame[], from = 0): FoldInput[] {
  let used = 0;
  const inputs = sample.frames.slice(from).map((frame) => {
    if (!journalCarries(frame)) {
      check(frame.note, "A supplement must say what it stands in for");
      return { event: frame.event, ordinal: frame.ordinal };
    }
    const read = journal[used++];
    check(read && isDeepStrictEqual(read.event, frame.event), "Journal differs from the case");
    check(used === 1 || read.sequence > journal[used - 2]!.sequence, "Journal out of order");
    return { event: read.event, ordinal: frame.ordinal };
  });
  check(used === journal.length, "Journal has events the case does not");
  return inputs;
}

/** Folds case frames 1..boundary from what the journal file holds and archives the ops. */
export function writeArchive(
  path: string,
  sample: ReplayCase,
  journal: JournalFrame[],
  boundary: number,
): void {
  const head = sample.frames.slice(0, boundary);
  const recorded = head.filter(journalCarries).length;
  const inputs = carried({ ...sample, frames: head }, journal.slice(0, recorded));
  const state = createFoldState(sample.sessionId);
  const lines = inputs.map((input) =>
    JSON.stringify({ v: 1, ordinal: input.ordinal, ops: foldEvent(state, input) }),
  );
  const checkpoint: Checkpoint = {
    through: boundary,
    ...(recorded ? { after: journal[recorded - 1]!.cursor } : {}),
    foldState: serializeFoldState(state),
  };
  lines.push(JSON.stringify({ v: 1, checkpoint }));
  writeFileSync(path, lines.join("\n") + "\n");
}

/** Fills an empty index from the archive file (if any) and the journal after it. */
export function rebuildIndex(
  index: ReplayIndex,
  sample: ReplayCase,
  root: string,
  archivePath?: string,
): { archived: number; journal: JournalFrame[] } {
  const checkpoint = restoreArchiveFile(index, sample.sessionId, archivePath);
  const journal = readJournal(root, sample.sessionId, checkpoint?.after);
  const inputs = carried(sample, journal, checkpoint?.through ?? 0);
  if (inputs.length) index.project(sample.sessionId, inputs);
  return { archived: checkpoint?.through ?? 0, journal };
}

export function restoreArchiveFile(
  index: ReplayIndex,
  sessionId: string,
  archivePath?: string,
): Checkpoint | undefined {
  let checkpoint: Checkpoint | undefined;
  if (archivePath !== undefined && existsSync(archivePath)) {
    const ops: FoldOp[] = [];
    for (const line of readFileSync(archivePath, "utf8").split("\n").filter(Boolean)) {
      const entry = JSON.parse(line) as { v: number; ops?: FoldOp[]; checkpoint?: Checkpoint };
      check(entry.v === 1 && !checkpoint, "Unreadable archive");
      if (entry.checkpoint) checkpoint = entry.checkpoint;
      else ops.push(...entry.ops!);
    }
    check(checkpoint, "Archive without a checkpoint");
    index.restoreArchive(sessionId, ops, checkpoint);
  }
  return checkpoint;
}
