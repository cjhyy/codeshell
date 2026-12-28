/**
 * The Session history index: turns and typed items of every Session, projected
 * from its published output journal (and, for a retired prefix, its history
 * archive) into `history-2.sqlite`. Owned by one storage worker.
 *
 *   const index = new SessionHistoryIndex(join(home, "session-v2"), sessionsRoot);
 *   const projection = index.project(sessionId);      // before every read
 *   if (projection.status !== "ok") return projection; // never answer from old rows
 *   // query turns/items up to projection.watermark; index.locateDetail(...) for full bodies
 *
 * The journal is the source of truth and is only ever read. A projection
 * continues from the position, hash and fold state stored with the last
 * committed batch, so its cost follows the new records, not the Session's size.
 * Each batch is one transaction ending on a whole event. Rows are dropped and
 * rebuilt, for that Session only, when its verified identity differs from the
 * stored one, its retention floor passed the stored position, or a stream
 * failed its final proof after writing batches.
 */
import { projectedActivity, type DirectoryActivity } from "./session-directory-activity.js";
import {
  foldHistoryEvent,
  isQuickChatSessionId,
  readPublishedOutputStream,
  restoreOutputHistoryArchive,
  type HistoryArchiveBatch,
  type OutputStreamEvent,
  type OutputStreamIdentity,
} from "@cjhyy/code-shell-core/internal";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  createFoldState,
  parseFoldState,
  serializeFoldState,
  type FoldEvent,
  type FoldState,
} from "@cjhyy/code-shell-core/session-v2";
import {
  deleteSessionHistory,
  HistoryBatch,
  openSessionHistoryDatabase,
  readProjectionState,
  setProjectionIdentity,
  writeProjectionState,
  type HistoryAttachmentFile,
  type HistoryDetailStart,
  type HistoryDriver,
  type HistoryPosition,
  type ProjectionState,
} from "./session-history-store.js";

export interface SessionHistoryOptions {
  driver?: HistoryDriver;
  publish?: (value: DirectoryActivity, history: StorageDatabase) => void;
  /** A batch is committed once it holds this many events, */
  batchEvents?: number;
  /** or this many bytes of journal records or archived operations. One event always fits. */
  batchBytes?: number;
}

interface Failure<Status extends string> {
  status: Status;
  sessionId: string;
  reason: string;
}

export type SessionHistoryProjection =
  | {
      status: "ok";
      sessionId: string;
      /** History is usable even if the separate directory write needs a retry. */
      directoryPending?: true;
      /** Changes when the Session or its journal is another one; cursors must carry it. */
      incarnation: string;
      /** Ordinal of the last projected event: the published head when this call read it. */
      watermark: number;
      /** The journal boundary at `watermark`. */
      head: HistoryPosition;
      /** Oldest boundary whose original records the journal still has. */
      floor: HistoryPosition;
      /** Archive bytes that stand for everything before `floor`; 0 when nothing was retired. */
      archivedThrough: number;
      /** This call dropped the Session's rows and projected them again. */
      rebuilt: boolean;
      /** Work of this call: journal events and record bytes, transactions, archived events. */
      events: number;
      bytesRead: number;
      batches: number;
      archiveBatches: number;
    }
  /** A valid Session that has not published any output. It has no rows. */
  | Failure<"empty">
  /**
   * `unavailable`: no such Session, or its output is not in the current format.
   * `damaged`: an identity, chain or watermark proof failed. `gap`: a retired
   * prefix has no archive. `busy`: a writer kept reshaping storage; retry.
   * None of these may be answered with rows the index still holds.
   */
  | Failure<"unavailable" | "damaged" | "gap" | "busy">;

export type SessionHistoryDetail =
  | {
      status: "retained";
      incarnation: string;
      /** A verifiable journal range holding every retained event that wrote the item. */
      from: HistoryPosition;
      through: HistoryPosition;
      /** The event that wrote the whole item is no longer in the journal. */
      partial: boolean;
      bytes: number;
    }
  /** Only the indexed form remains: large fields are their 64 KiB previews. */
  | { status: "archived" }
  | { status: "missing" }
  | Failure<Exclude<SessionHistoryProjection["status"], "ok">>;

export type SessionHistoryDetailRead =
  | (Extract<SessionHistoryDetail, { status: "retained" }> extends infer Range
      ? Omit<Range, "status"> & { status: "ok"; events: number }
      : never)
  | Exclude<SessionHistoryDetail, { status: "retained" }>
  /** The range was retired or the Session replaced after it was located. Project again. */
  | Failure<"expired">;

const INCARNATION = /^[a-f0-9]{64}$/;
const VERIFYING = "verifying:";
const NOT_REGISTERED = "Session output does not belong to the verified registration";
const UNSET: HistoryPosition = { sequence: 0, offset: 0, hash: "0".repeat(64) };
const same = (a: HistoryPosition, b: HistoryPosition) =>
  a.sequence === b.sequence && a.offset === b.offset && a.hash === b.hash;

// A rolled-back write or a process exit can leave a whole batch whose
// chain still needs to reach the published head. A known failed proof or
// unfinished archive rebuild ("pending:") has no usable position at all.
function journalCheckpoint(stored: ProjectionState | undefined) {
  if (!stored) return;
  const interrupted = stored.incarnation.startsWith(VERIFYING);
  const incarnation = interrupted ? stored.incarnation.slice(VERIFYING.length) : stored.incarnation;
  if (INCARNATION.test(incarnation)) return { ...stored, incarnation, interrupted };
}

export class SessionHistoryIndex {
  private readonly db: StorageDatabase;
  private readonly publish?: SessionHistoryOptions["publish"];
  private readonly batchEvents: number;
  private readonly batchBytes: number;

  /** `directory` holds `history-2.sqlite`; `sessionsRoot` the Session directories. */
  constructor(
    directory: string,
    private readonly sessionsRoot: string,
    options: SessionHistoryOptions = {},
  ) {
    const { batchEvents = 256, batchBytes = 4 * 1024 * 1024 } = options;
    if (![batchEvents, batchBytes].every((n) => Number.isSafeInteger(n) && n > 0))
      throw new RangeError("Invalid Session history batch bound");
    this.publish = options.publish;
    this.batchEvents = batchEvents;
    this.batchBytes = batchBytes;
    this.db = openSessionHistoryDatabase(directory, options.driver);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Drop the rows of one Quick Chat, or of every Quick Chat when no id is
   * given (startup sweep). Called after the Session's files are gone, so a
   * later projection finds nothing to rebuild from.
   */
  purgeQuickChats(sessionId?: string): string[] {
    if (sessionId !== undefined && !isQuickChatSessionId(sessionId))
      throw new Error("Only a Quick Chat can be purged");
    return this.db.transaction(() => {
      const ids =
        sessionId !== undefined
          ? [sessionId]
          : this.db
              .all<{ sessionId: string }>(
                ["items", "removed_items", "turns", "projection_state"]
                  .map((table) => `SELECT sessionId FROM ${table} WHERE sessionId LIKE 'qchat-%'`)
                  .join(" UNION "),
              )
              .map((row) => row.sessionId)
              .filter(isQuickChatSessionId);
      for (const id of ids) deleteSessionHistory(this.db, id);
      return ids;
    });
  }

  /**
   * Brings one Session's rows to its published head. A storage or fold error
   * is thrown after its batch rolled back; earlier batches stay committed and
   * the next call continues from them.
   *
   * A read passes the coverage identity of the registration the Host verified
   * for it. Output that verifies as any other Session's is `unavailable`, and
   * rows already held for the id are neither replaced nor marked verified by
   * that call. Without it (the internal continuation) whatever is on disk is
   * projected: that form admits nobody.
   */
  project(sessionId: string, expectedCoverageIdentity?: string): SessionHistoryProjection {
    const totals = { rebuilt: false, events: 0, bytesRead: 0, batches: 0, archiveBatches: 0 };
    const failed = <Status extends string>(status: Status, reason: string) => ({
      status,
      sessionId,
      reason,
    });
    for (let attempt = 0; attempt < 6; attempt++) {
      const stored = readProjectionState(this.db, sessionId);
      const committed = journalCheckpoint(stored);
      let wrote = false;
      let state: FoldState | undefined;
      let pending: OutputStreamEvent[] = [];
      let pendingBytes = 0;
      const flush = (verified?: OutputStreamIdentity) => {
        const last = pending.at(-1);
        if (!last || !committed) return;
        this.db.transaction(() => {
          state ??= parseFoldState(committed.foldState, sessionId);
          const batch = new HistoryBatch(this.db, sessionId);
          for (const entry of pending) {
            const folded = foldHistoryEvent(state, {
              event: entry.event as FoldEvent,
              ordinal: entry.through.sequence,
            });
            batch.apply(folded.ops, folded.attachmentRefs, entry);
          }
          batch.write();
          writeProjectionState(this.db, sessionId, {
            incarnation: verified?.incarnation ?? VERIFYING + committed.incarnation,
            archivedThrough: verified?.archivedThrough ?? committed.archivedThrough,
            position: last.through,
            foldState: serializeFoldState(state),
          });
        });
        wrote = true;
        totals.events += pending.length;
        totals.batches++;
        pending = [];
        pendingBytes = 0;
      };
      const read = readPublishedOutputStream(
        this.sessionsRoot,
        sessionId,
        {
          after: committed
            ? { incarnation: committed.incarnation, position: committed.position }
            : { incarnation: "", position: UNSET },
        },
        (entry) => {
          pending.push(entry);
          pendingBytes += entry.through.offset - entry.from.offset;
          if (pending.length >= this.batchEvents || pendingBytes >= this.batchBytes) flush();
        },
      );
      const retryInterrupted = committed?.interrupted && read.status === "damaged";
      if (read.status !== "ok" && committed && (wrote || retryInterrupted)) {
        // Never continue a disproved chain. Only the next successful identity
        // probe may replace this Session's rows. If we just discovered a bad
        // interrupted position, try the restored source in this very call.
        setProjectionIdentity(
          this.db,
          sessionId,
          "pending:" + committed.incarnation,
          committed.archivedThrough,
        );
        if (retryInterrupted) continue;
      }
      if (
        expectedCoverageIdentity !== undefined &&
        (read.status === "ok" || read.status === "restart" || read.status === "absent") &&
        read.coverageIdentity !== expectedCoverageIdentity
      )
        return failed("unavailable", NOT_REGISTERED);
      switch (read.status) {
        case "ok": {
          if (pending.length) flush(read);
          else if (
            wrote ||
            committed?.interrupted ||
            committed?.archivedThrough !== read.archivedThrough
          )
            setProjectionIdentity(this.db, sessionId, read.incarnation, read.archivedThrough);
          let directoryPending = false;
          try {
            this.publish?.({
              sessionId,
              coverage: read.coverageIdentity,
              incarnation: read.incarnation,
              watermark: read.next.sequence,
              head: read.next.hash,
              ...projectedActivity(this.db, sessionId),
            }, this.db);
          } catch {
            // Reads can still use this projection. A background publication must retry.
            directoryPending = true;
          }
          totals.bytesRead += read.bytesRead;
          return {
            status: "ok",
            ...(directoryPending && { directoryPending: true as const }),
            sessionId,
            incarnation: read.incarnation,
            watermark: read.next.sequence,
            head: read.next,
            floor: read.floor,
            archivedThrough: read.archivedThrough,
            ...totals,
          };
        }
        case "restart": {
          const failure = this.rebuild(sessionId, read, totals);
          if (failure) return failed(failure.status, failure.reason);
          continue;
        }
        case "changed":
          continue;
        case "absent":
          if (stored) this.db.transaction(() => deleteSessionHistory(this.db, sessionId));
          return failed("empty", read.reason);
        default:
          return failed(read.status, read.reason);
      }
    }
    return failed("busy", "Session output kept changing while it was projected");
  }

  /**
   * Replaces one Session's rows with its archived prefix, positioned at the
   * retention floor. Until the final transaction writes the real incarnation,
   * the rows are marked pending: a failed proof or a killed process leaves
   * nothing a later call would continue from. The archive is applied in
   * bounded transactions, and its verification ends only when restore returns.
   */
  private rebuild(
    sessionId: string,
    identity: OutputStreamIdentity,
    totals: { rebuilt: boolean; archiveBatches: number },
  ): { status: "gap" | "damaged" | "unavailable"; reason: string } | undefined {
    totals.rebuilt = true;
    const base: ProjectionState = {
      incarnation: identity.incarnation,
      archivedThrough: 0,
      position: identity.floor,
      foldState: serializeFoldState(createFoldState(sessionId)),
    };
    this.db.transaction(() => {
      deleteSessionHistory(this.db, sessionId);
      writeProjectionState(this.db, sessionId, {
        ...base,
        incarnation: "pending:" + identity.incarnation,
      });
    });
    if (identity.floor.sequence > 0) {
      let queue: HistoryArchiveBatch[] = [];
      let queued = 0;
      const flush = () => {
        if (!queue.length) return;
        this.db.transaction(() => {
          const batch = new HistoryBatch(this.db, sessionId);
          for (const archived of queue) batch.apply(archived.ops, archived.attachmentRefs);
          batch.write();
        });
        totals.archiveBatches += queue.length;
        queue = [];
        queued = 0;
      };
      const restore = restoreOutputHistoryArchive(this.sessionsRoot, sessionId, (archived) => {
        const bytes = Buffer.byteLength(JSON.stringify(archived));
        if (queued + bytes > this.batchBytes) flush();
        queue.push(archived);
        queued += bytes;
        if (queue.length >= this.batchEvents || queued >= this.batchBytes) flush();
      });
      if (restore.status !== "ok") {
        this.db.transaction(() => deleteSessionHistory(this.db, sessionId));
        return restore;
      }
      // A range retired between the two reads: the pending rows are dropped by the next attempt.
      if (!same(restore.floor, identity.floor)) return;
      flush();
      base.archivedThrough = restore.archivedThrough;
      base.foldState = restore.foldState;
    }
    this.db.transaction(() => writeProjectionState(this.db, sessionId, base));
  }

  /**
   * The read entry of this package's query modules: projects the Session to
   * its published head, then lends this one connection for queries of that
   * state. Nothing is queried unless the projection is `ok`. The one projection
   * of a read also proves `expectedCoverageIdentity`, as in `project`.
   */
  read<T>(
    sessionId: string,
    query: (
      db: StorageDatabase,
      projection: Extract<SessionHistoryProjection, { status: "ok" }>,
    ) => T,
    expectedCoverageIdentity?: string,
  ): { status: "ok"; value: T } | Exclude<SessionHistoryProjection, { status: "ok" }> {
    const projection = this.project(sessionId, expectedCoverageIdentity);
    if (projection.status !== "ok") return projection;
    return { status: "ok", value: query(this.db, projection) };
  }

  /**
   * Where an item's full content lies in the journal, after projecting to the
   * current head. The range covers the item's own first and last retained
   * events; other items' events between them are inside it, so a reader must
   * still select by item. Bodies withheld from the journal are not in it at all.
   */
  locateDetail(sessionId: string, turnId: string, itemId: string): SessionHistoryDetail {
    const projection = this.project(sessionId);
    if (projection.status !== "ok") return projection;
    const row = this.db.get<{ detailFrom: string | null; detailThrough: string | null }>(
      "SELECT detailFrom, detailThrough FROM items WHERE sessionId = ? AND turnId = ? AND itemId = ?",
      [sessionId, turnId, itemId],
    );
    if (!row) return { status: "missing" };
    if (row.detailFrom === null || row.detailThrough === null) return { status: "archived" };
    const through = JSON.parse(row.detailThrough) as HistoryPosition;
    const { partial, ...start } = JSON.parse(row.detailFrom) as HistoryDetailStart;
    const { floor } = projection;
    if (through.sequence <= floor.sequence) return { status: "archived" };
    // Records before the floor were retired after they were projected.
    const retired = start.sequence < floor.sequence;
    const from = retired ? floor : start;
    return {
      status: "retained",
      incarnation: projection.incarnation,
      from,
      through,
      partial: retired || partial === true,
      bytes: through.offset - from.offset,
    };
  }

  /** Reads a located range again from the journal, verified from its first record to its last. */
  readDetail(
    sessionId: string,
    turnId: string,
    itemId: string,
    consume: (event: OutputStreamEvent) => void,
  ): SessionHistoryDetailRead {
    const located = this.locateDetail(sessionId, turnId, itemId);
    if (located.status !== "retained") return located;
    const { incarnation, from, through } = located;
    const read = readPublishedOutputStream(
      this.sessionsRoot,
      sessionId,
      { after: { incarnation, position: from }, through },
      consume,
    );
    if (read.status === "ok") return { ...located, status: "ok", events: read.events };
    const reason =
      read.status === "restart" ? "The located range is no longer current" : read.reason;
    if (read.status === "restart" || read.status === "changed")
      return { status: "expired", sessionId, reason };
    return { status: read.status === "absent" ? "unavailable" : read.status, sessionId, reason };
  }

  /** Host only: the staged files a user item was recorded with. Never part of a response. */
  attachmentRefs(
    sessionId: string,
    turnId: string,
    itemId: string,
  ): HistoryAttachmentFile[] | undefined {
    if (this.project(sessionId).status !== "ok") return;
    const row = this.db.get<{ attachmentRefs: string | null }>(
      "SELECT attachmentRefs FROM items WHERE sessionId = ? AND turnId = ? AND itemId = ?",
      [sessionId, turnId, itemId],
    );
    return row?.attachmentRefs ? JSON.parse(row.attachmentRefs) : undefined;
  }
}
