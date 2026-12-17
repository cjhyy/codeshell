/**
 * Published Session output as whole events, for a reader that keeps its own
 * verified position (the Host history index).
 *
 * `readOutputJournal` re-proves the whole retained file whenever another
 * process appended. This reader instead continues from a boundary the caller
 * proved earlier: it re-checks the Session, journal and storage identities,
 * then reads only the records after that boundary and requires them to chain
 * from its hash to the frozen published head (or to an earlier `through`).
 * Nothing before the boundary is read again and nothing is ever written.
 *
 *   const read = readPublishedOutputStream(root, id, { after }, (event) => fold(event));
 *   // ok: `read.next` is the new boundary. restart: drop what `after` stood for.
 */
import { closeSync, constants, fstatSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { StreamEvent } from "../types.js";
import { outputCoverageIncarnation } from "./output-coverage-state.js";
import { outputHistoryEvents } from "./output-history-events.js";
import { OUTPUT_SEGMENTS } from "./output-journal-backup-format.js";
import { outputJournalHeadName, readPublishedOutputHead } from "./output-journal-head.js";
import { openRegular, readHeader, sessionLocation } from "./output-journal-location.js";
import {
  JournalError,
  digest,
  lines,
  parseRecord,
  type OutputJournalProducer,
  type Position,
  type RecordValue,
} from "./output-journal-records.js";
import {
  HISTORY_ARCHIVE_NAME,
  releaseOutputResources,
  sameOutputPosition as same,
  SegmentedOutputFile,
  validOutputPosition as valid,
} from "./output-journal-storage.js";

export type OutputStreamPosition = Position;

export interface OutputStreamEvent {
  /** The event exactly as it was journaled. */
  event: StreamEvent;
  /** Boundary before the event's first record. */
  from: Position;
  /** Boundary after its last record. `through.sequence` is the event's ordinal. */
  through: Position;
  /** The owner recorded with the event: a run, or a Host producer. */
  runId?: string;
  producer?: OutputJournalProducer;
}

export interface OutputStreamOptions {
  /**
   * A whole-event boundary read earlier under the same `incarnation`.
   * Omitted: start at the retention floor (the journal start if nothing retired).
   */
  after?: { incarnation: string; position: Position };
  /** End at this earlier boundary instead of the published head. */
  through?: Position;
  /** Stop after the event that reaches this many record bytes. */
  maxBytes?: number;
}

/** What the Session's files currently prove, before any record is read. */
export interface OutputStreamIdentity {
  /** Binds the registration identity and the journal identity below. */
  incarnation: string;
  /** Session registration identity, as the directory checks it. */
  coverageIdentity: string;
  /** Cursor domain of this journal file. Rotation keeps it. */
  journalIdentity: string;
  /** Oldest boundary whose records are still in the journal. */
  floor: Position;
  /** Archive bytes up to the checkpoint at `floor`; 0 when nothing was retired. */
  archivedThrough: number;
  /** The published head captured before any file was opened. */
  published: Position;
}

export type OutputStreamRead =
  | (OutputStreamIdentity & {
      status: "ok";
      from: Position;
      /** The boundary after the last delivered event. */
      next: Position;
      /** `next` reached the published head, or `through`. */
      complete: boolean;
      events: number;
      /** Record bytes read and verified: `next.offset - from.offset`. */
      bytesRead: number;
    })
  /**
   * The Session's own proofs hold, but `after` is not usable: it belongs to
   * another incarnation, or its records were retired. No event was delivered.
   */
  | (OutputStreamIdentity & { status: "restart"; reason: "identity" | "retention" })
  /**
   * A valid Session that never published output. `coverageIdentity` is what
   * the state read by this call proves, for the caller to compare; internal only.
   */
  | { status: "absent"; reason: string; coverageIdentity: string }
  | { status: "unavailable" | "damaged" | "changed"; reason: string };

const at = ({ sequence, offset, hash }: Position): Position => ({ sequence, offset, hash });
const broken = (message: string) => new JournalError("incomplete", message);

/**
 * `consume` receives every whole event after `after`, in order. An error it
 * throws is rethrown as it is. Unless the status is `ok`, the events of this
 * call prove nothing beyond their own chain: `damaged` must never be answered
 * with what an index already holds, and `changed` (a writer reshaped storage
 * during the read) is simply retried.
 */
export function readPublishedOutputStream(
  root: string,
  sessionId: string,
  options: OutputStreamOptions,
  consume: (event: OutputStreamEvent) => void,
): OutputStreamRead {
  // Decoder and metadata shape errors can also be TypeErrors. Only caller
  // validation belongs outside the source failure boundary.
  const { after, maxBytes } = options;
  if (
    (after && (typeof after.incarnation !== "string" || !valid(after.position))) ||
    (options.through && !valid(options.through)) ||
    (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1))
  )
    throw new TypeError("Invalid output stream options");
  let fd: number | undefined;
  let storage: SegmentedOutputFile | undefined;
  let consumer: { error: unknown } | undefined;
  let initial: ReturnType<typeof sessionLocation> | undefined;
  try {
    const location = (initial = sessionLocation(root, sessionId));
    const { state } = location;
    if (state.outputRecoveryIncomplete)
      throw broken("This Session recorded an output persistence failure");
    if (!state.outputJournalIdentity) {
      // Even a malformed pin or a dangling sidecar link rules out an unpublished Session.
      if (
        Object.hasOwn(state, "outputJournalBinding") ||
        Object.hasOwn(state, "outputJournalHead") ||
        Object.hasOwn(state, "outputJournalStorage") ||
        [outputJournalHeadName(), OUTPUT_SEGMENTS, HISTORY_ARCHIVE_NAME].some((name) =>
          lstatSync(join(location.directory, name), { throwIfNoEntry: false }),
        )
      )
        throw broken("Output journal identity is missing despite publication evidence");
      if (lstatSync(location.file, { throwIfNoEntry: false }))
        throw broken("Output journal identity was never committed");
      return {
        status: "absent",
        reason: "This Session has not published output",
        coverageIdentity: outputCoverageIncarnation(
          location.root,
          sessionId,
          state.startedAt!,
          state.outputJournalBinding ?? null,
        ),
      };
    }
    const pin = state.outputJournalHead;
    if (!state.outputJournalBinding || !pin || pin.version === 1)
      throw new JournalError("unavailable", "Session output is not in the current journal format");
    // Publication before file length: a concurrent append may advance both,
    // and the earlier durable prefix stays a valid frozen view.
    const head = readPublishedOutputHead(location.directory, pin);
    fd = openRegular(location.file, constants.O_RDONLY);
    const loaded = readHeader(fd, location);
    if (head.identity !== loaded.identity || pin.identity !== loaded.identity)
      throw broken("Published output watermark belongs to another journal");
    if (state.outputJournalStorage)
      storage = new SegmentedOutputFile(
        fd,
        location.directory,
        location.file,
        loaded.start.offset,
        state.outputJournalStorage,
        loaded.identity,
      );
    const output = storage ?? fd;
    const floor = at(storage?.floor ?? loaded.start);
    const published = at(head);
    const coverageIdentity = outputCoverageIncarnation(
      location.root,
      sessionId,
      state.startedAt!,
      state.outputJournalBinding,
    );
    const archive = storage?.manifest.archive;
    const identity: OutputStreamIdentity = {
      incarnation: digest(`${coverageIdentity}\n${loaded.identity}`),
      coverageIdentity,
      journalIdentity: loaded.identity,
      floor,
      archivedThrough: floor.sequence ? (archive?.retained[0]?.offset ?? archive?.bytes ?? 0) : 0,
      published,
    };
    const size = storage ? storage.currentSize() : fstatSync(fd).size;
    if (
      published.sequence < floor.sequence ||
      published.offset < floor.offset ||
      published.offset > size
    )
      throw broken("Published output prefix was lost");
    if (after && after.incarnation !== identity.incarnation)
      return { status: "restart", reason: "identity", ...identity };
    const from = after ? at(after.position) : floor;
    if (from.sequence < floor.sequence)
      return { status: "restart", reason: "retention", ...identity };
    const through = options.through ? at(options.through) : published;
    if (
      from.offset < floor.offset ||
      from.sequence > through.sequence ||
      from.offset > through.offset ||
      through.sequence > published.sequence ||
      through.offset > published.offset ||
      (through.sequence === published.sequence && !same(through, published)) ||
      (from.sequence === through.sequence && !same(from, through)) ||
      (from.sequence === floor.sequence && !same(from, floor))
    )
      throw broken("Output position is not on the published prefix");

    // Boundaries the Session state already pins: the watermark admission and
    // every sealed range. The records read must pass through each of them.
    const pinned: Position[] = [];
    if (storage && pin.sequence < floor.sequence) {
      if (!same(pin, storage.pin.origin))
        throw broken("Output admission no longer matches storage origin");
    } else pinned.push(at(pin));
    if (storage) {
      const { anchor, segments } = storage.manifest;
      if (anchor.retained) pinned.push(anchor.end);
      for (const segment of segments) if (segment.end) pinned.push(segment.end);
    }
    const proofs = pinned
      .filter((proof) => proof.offset >= from.offset && proof.offset <= through.offset)
      .sort((a, b) => a.offset - b.offset);
    let proved = 0;
    const prove = (current: Position, wholeEvent: boolean) => {
      for (; proved < proofs.length && proofs[proved]!.offset <= current.offset; proved++)
        if (!wholeEvent || !same(proofs[proved]!, current))
          throw broken("Output records do not pass through a pinned boundary");
    };
    prove(from, true);

    let current = from;
    let eventStart = from;
    let group: RecordValue[] = [];
    let events = 0;
    let complete = true;
    for (const line of lines(output, from.offset, through.offset)) {
      const parsed = parseRecord(line, current);
      current = parsed.position;
      const { value } = parsed;
      const first = group[0];
      if (
        first &&
        ((value.runId ?? value.run?.id) !== (first.runId ?? first.run?.id) ||
          !isDeepStrictEqual(value.producer, first.producer))
      )
        throw broken("Output fragments have different owners");
      group.push(value);
      const part = value.fragment;
      if (part && group.length < part.total) {
        prove(current, false);
        continue;
      }
      const decoded = outputHistoryEvents(group);
      if (decoded.length !== 1) throw broken("Output records do not form one event");
      prove(current, true);
      const runId = value.runId ?? value.run?.id;
      const delivered: OutputStreamEvent = {
        event: decoded[0]!,
        from: eventStart,
        through: current,
        ...(runId !== undefined ? { runId } : {}),
        ...(value.producer ? { producer: value.producer } : {}),
      };
      try {
        consume(delivered);
      } catch (error) {
        consumer = { error };
        throw error;
      }
      events++;
      eventStart = current;
      group = [];
      if (
        maxBytes !== undefined &&
        current.offset - from.offset >= maxBytes &&
        current.sequence < through.sequence
      ) {
        complete = false;
        break;
      }
    }
    if (group.length || (complete && !same(current, through)))
      throw broken("Output records do not end at the published boundary");

    // The identities proved at the start must still name the files that were read.
    const named = lstatSync(location.file);
    const opened = fstatSync(fd);
    if (
      !named.isFile() ||
      named.isSymbolicLink() ||
      named.dev !== opened.dev ||
      named.ino !== opened.ino
    )
      throw broken("Output journal was replaced during the read");
    storage?.assertNamed();
    const final = sessionLocation(root, sessionId);
    if (
      final.stat.dev !== location.stat.dev ||
      final.stat.ino !== location.stat.ino ||
      final.state.startedAt !== state.startedAt ||
      final.state.outputJournalIdentity !== loaded.start.hash ||
      final.state.outputRecoveryIncomplete ||
      !isDeepStrictEqual(final.state.outputJournalBinding, state.outputJournalBinding) ||
      !isDeepStrictEqual(final.state.outputJournalHead, pin) ||
      !isDeepStrictEqual(final.state.outputJournalStorage, state.outputJournalStorage)
    )
      throw broken("Session was replaced during the read");
    return {
      status: "ok",
      ...identity,
      from,
      next: current,
      complete,
      events,
      bytesRead: current.offset - from.offset,
    };
  } catch (error) {
    if (consumer) throw consumer.error;
    const reason = error instanceof Error ? error.message : String(error);
    const code = (error as NodeJS.ErrnoException).code;
    if (
      (error instanceof JournalError && error.status === "unavailable") ||
      (code === "ENOENT" && !initial)
    )
      return { status: "unavailable", reason };
    if (initial && fd !== undefined && reshaped(root, sessionId, initial, fd, storage))
      return { status: "changed", reason };
    return { status: "damaged", reason };
  } finally {
    releaseOutputResources(
      () => storage?.close(),
      () => {
        if (fd !== undefined) closeSync(fd);
      },
    );
  }
}

/**
 * A failure while a writer admitted segments or retired a range is not
 * evidence of damage: the same Session now has another valid storage layout.
 */
function reshaped(
  root: string,
  sessionId: string,
  initial: ReturnType<typeof sessionLocation>,
  fd: number,
  before: SegmentedOutputFile | undefined,
): boolean {
  let view: SegmentedOutputFile | undefined;
  try {
    const current = sessionLocation(root, sessionId);
    const pin = current.state.outputJournalStorage;
    if (
      current.stat.dev !== initial.stat.dev ||
      current.stat.ino !== initial.stat.ino ||
      current.state.startedAt !== initial.state.startedAt ||
      current.state.outputJournalIdentity !== initial.state.outputJournalIdentity ||
      !isDeepStrictEqual(current.state.outputJournalBinding, initial.state.outputJournalBinding)
    )
      return false;
    if (!pin) return false;
    if (!initial.state.outputJournalStorage) return true;
    const loaded = readHeader(fd, current);
    view = new SegmentedOutputFile(
      fd,
      current.directory,
      current.file,
      loaded.start.offset,
      pin,
      loaded.identity,
    );
    // The layout could not even be opened before and can be now: it was in motion.
    if (!before) return true;
    const names = (file: SegmentedOutputFile) => file.manifest.segments.map(({ name }) => name);
    return !same(view.floor, before.floor) || !isDeepStrictEqual(names(view), names(before));
  } catch {
    return false;
  } finally {
    try {
      view?.close();
    } catch {
      // Classification only: the caller reports the original failure.
    }
  }
}
