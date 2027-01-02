/**
 * `history-2.sqlite`: the tables of the Session history index and the one way
 * fold operations are written to them.
 *
 * A `HistoryBatch` lives inside one transaction. Each operation loads only the
 * rows it addresses into a scratch snapshot, runs the reference `applyFoldOps`
 * (there is no second set of fold rules here) and the changed rows are written
 * back by `write()`. Nothing else of the Session is ever in memory.
 *
 *   db.transaction(() => {
 *     const batch = new HistoryBatch(db, sessionId);
 *     batch.apply(ops, attachmentRefs, { from, through });   // per event
 *     batch.write();
 *   });
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  applyHistoryArchiveOps,
  type ArchivedFoldOp,
  type HistoryAttachmentRef,
  type OutputStreamPosition,
} from "@cjhyy/code-shell-core/internal";
import {
  sqliteDriver,
  type SqlValue,
  type StorageDatabase,
} from "@cjhyy/code-shell-core/internal/storage";
import {
  createFoldSnapshot,
  removedItemIds,
  type FoldSnapshot,
  type SessionItem,
  type TurnRow,
} from "@cjhyy/code-shell-core/session-v2";
import {
  sourceChecksum,
  updateDetailSources,
  type DetailSources,
} from "./session-history-detail-sources.js";

/** The version is part of the name: a new projection format is a new file. */
export const SESSION_HISTORY_FILE = "history-2.sqlite";

export type HistoryPosition = OutputStreamPosition;
export type HistoryAttachmentFile = HistoryAttachmentRef["file"];
/** Probes the runtime's SQLite. Tests and hosts may supply their own. */
export type HistoryDriver = () =>
  | ((file: string, readOnly?: boolean) => StorageDatabase)
  | undefined;

/**
 * `items.detailFrom`. `partial`: the range does not begin with the event that
 * wrote the whole item, because that event was already archived.
 */
export type HistoryDetailStart = HistoryPosition & {
  partial?: true;
  sources?: DetailSources;
  sourceHash?: string;
};

// Shared verbatim with the keyset query so SQLite can use the partial index.
export const SUMMARY_PENDING =
  "(type IN ('question', 'approval') AND status = 'waiting')" +
  " OR (type = 'question' AND status = 'inProgress')" +
  " OR (type = 'notice' AND parentItemId IS NULL AND json_extract(json, '$.level') = 'error')";

const SCHEMA = `
CREATE TABLE turns (
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  endOrdinal INTEGER,
  updatedOrdinal INTEGER NOT NULL,
  status TEXT NOT NULL,
  reason TEXT, completionKind TEXT, error TEXT,
  startedAt INTEGER, completedAt INTEGER, durationMs INTEGER,
  trigger TEXT, wakeWorkIds TEXT,
  firstUserItemId TEXT, finalAgentItemId TEXT,
  usage TEXT,
  stats TEXT,
  PRIMARY KEY (sessionId, turnId)
);
CREATE TABLE items (
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL, itemId TEXT NOT NULL,
  parentItemId TEXT,
  ordinal INTEGER NOT NULL,
  ordinalInFrame INTEGER NOT NULL,
  updatedOrdinal INTEGER NOT NULL,
  type TEXT NOT NULL, status TEXT NOT NULL,
  json TEXT NOT NULL,
  detailFrom TEXT, detailThrough TEXT,
  attachmentRefs TEXT,
  startedAt INTEGER, completedAt INTEGER,
  PRIMARY KEY (sessionId, turnId, itemId)
);
CREATE TABLE removed_items (
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL, itemId TEXT NOT NULL,
  removedOrdinal INTEGER NOT NULL,
  PRIMARY KEY (sessionId, turnId, itemId)
);
CREATE TABLE projection_state (
  sessionId TEXT PRIMARY KEY,
  incarnation TEXT NOT NULL,
  archivedThrough INTEGER NOT NULL,
  nextSequence INTEGER NOT NULL, nextOffset INTEGER NOT NULL,
  hash TEXT NOT NULL,
  foldState TEXT NOT NULL
);
CREATE INDEX turns_page    ON turns(sessionId, ordinal, turnId);
CREATE INDEX turns_changes ON turns(sessionId, updatedOrdinal, turnId);
CREATE INDEX items_page    ON items(sessionId, turnId, parentItemId, ordinal, ordinalInFrame, itemId);
CREATE INDEX items_session_page ON items(sessionId, parentItemId, ordinal, ordinalInFrame, itemId);
CREATE INDEX items_summary_reply ON items(sessionId, turnId, parentItemId, type, ordinal, ordinalInFrame, itemId)
  WHERE type = 'agentMessage' AND parentItemId IS NULL;
CREATE INDEX items_changes ON items(sessionId, updatedOrdinal, turnId, itemId);
CREATE INDEX removed_changes ON removed_items(sessionId, removedOrdinal, turnId, itemId);
`;

/** Creates the file and its tables when absent. Fails explicitly without SQLite. */
export function openSessionHistoryDatabase(
  directory: string,
  driver: HistoryDriver = sqliteDriver,
): StorageDatabase {
  const open = driver();
  if (!open) throw new Error("The Session history index requires SQLite");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = open(join(directory, SESSION_HISTORY_FILE));
  try {
    db.exec("PRAGMA busy_timeout=100; PRAGMA synchronous=FULL");
    db.transaction(() => {
      if (!db.get("SELECT name FROM sqlite_master WHERE name = 'projection_state'"))
        db.exec(SCHEMA);
      // The stored items and checkpoint are unchanged. Rebuild only the derived lookup.
      // Models and sources have tables of their own: an earlier build that shares
      // this file writes `turns` by position, and one more column would stop it.
      db.exec(`
        CREATE TABLE IF NOT EXISTS turn_models (
          sessionId TEXT NOT NULL, turnId TEXT NOT NULL, model TEXT NOT NULL,
          PRIMARY KEY (sessionId, turnId)
        );
        CREATE TABLE IF NOT EXISTS turn_sources (
          sessionId TEXT NOT NULL, turnId TEXT NOT NULL, sources TEXT NOT NULL,
          PRIMARY KEY (sessionId, turnId)
        );
        DROP INDEX IF EXISTS items_summary_pending;
        CREATE INDEX IF NOT EXISTS items_summary_pending_v2 ON items(sessionId, turnId, ordinal, ordinalInFrame, itemId)
          WHERE ${SUMMARY_PENDING};
        CREATE INDEX IF NOT EXISTS items_activity ON items(sessionId,updatedOrdinal,ordinal,ordinalInFrame,turnId,itemId)
          WHERE completedAt IS NOT NULL OR startedAt IS NOT NULL;
        CREATE INDEX IF NOT EXISTS items_conversation ON items(sessionId,turnId,ordinal,ordinalInFrame,itemId)
          WHERE type IN ('userMessage','agentMessage') AND parentItemId IS NULL;
        CREATE INDEX IF NOT EXISTS items_first_user ON items(sessionId,ordinal,ordinalInFrame,itemId,turnId)
          WHERE type='userMessage' AND parentItemId IS NULL;
        CREATE INDEX IF NOT EXISTS items_sub_agents ON items(sessionId,parentItemId,ordinal,ordinalInFrame,itemId)
          WHERE type='subAgent';
      `);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type Row = Record<string, SqlValue>;
const TURN_JSON = ["error", "usage", "stats", "wakeWorkIds", "model", "sources"];
/** Every table that holds rows of a Session. */
export const HISTORY_TABLES = [
  "items",
  "removed_items",
  "turns",
  "turn_models",
  "turn_sources",
  "projection_state",
] as const;
/** What `historyTurnOf` reads: a turn's row with its model and sources. */
export const TURN_COLUMNS =
  "turns.*, (SELECT m.model FROM turn_models m" +
  " WHERE m.sessionId = turns.sessionId AND m.turnId = turns.turnId) AS model," +
  " (SELECT s.sources FROM turn_sources s" +
  " WHERE s.sessionId = turns.sessionId AND s.turnId = turns.turnId) AS sources";

export function historyTurnOf(row: Row): TurnRow {
  const turn: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(row)) {
    if (name === "sessionId" || value === null) continue;
    if (name === "reason") {
      const { reason, modelStop } = JSON.parse(value as string);
      if (
        typeof reason !== "string" ||
        (modelStop !== undefined &&
          (reason !== "completed" || (modelStop !== "refused" && modelStop !== "filtered")))
      )
        throw new Error("Damaged Session completion");
      turn.reason = reason;
      if (modelStop !== undefined) turn.modelStop = modelStop;
    } else turn[name] = TURN_JSON.includes(name) ? JSON.parse(value as string) : value;
  }
  return turn as unknown as TurnRow;
}

/**
 * The public item. Its private columns (`detail*`, `attachmentRefs`) are not
 * part of it, nor is Core's delivery copy of a child Session id: a reader adds
 * only a verified link (`session-child-links.ts`).
 */
export function historyItemOf(row: Row): SessionItem {
  const { childSessionId: _, ...item } = storedHistoryItemOf(row) as SessionItem & {
    childSessionId?: string;
  };
  return item as SessionItem;
}

/** The item exactly as folded, for the projection's own scratch state. */
function storedHistoryItemOf(row: Row): SessionItem {
  const { parentItemId: _, ...rest } = JSON.parse(row.json as string) as SessionItem;
  if (rest.turnId !== row.turnId || rest.itemId !== row.itemId)
    throw new Error("Damaged Session history item address");
  return {
    ...rest,
    ...(row.parentItemId !== null ? { parentItemId: row.parentItemId } : {}),
    ordinal: row.ordinal,
    ordinalInFrame: row.ordinalInFrame,
    updatedOrdinal: row.updatedOrdinal,
    type: row.type,
    status: row.status,
  } as SessionItem;
}

export interface ProjectionState {
  incarnation: string;
  archivedThrough: number;
  /** Boundary after the last projected event; its sequence is the watermark. */
  position: HistoryPosition;
  foldState: string;
}

export function readProjectionState(
  db: StorageDatabase,
  sessionId: string,
): ProjectionState | undefined {
  const row = db.get<Row>("SELECT * FROM projection_state WHERE sessionId = ?", [sessionId]);
  if (!row) return;
  return {
    incarnation: row.incarnation as string,
    archivedThrough: row.archivedThrough as number,
    position: {
      sequence: (row.nextSequence as number) - 1,
      offset: row.nextOffset as number,
      hash: row.hash as string,
    },
    foldState: row.foldState as string,
  };
}

export function writeProjectionState(
  db: StorageDatabase,
  sessionId: string,
  state: ProjectionState,
): void {
  db.run("INSERT OR REPLACE INTO projection_state VALUES (?, ?, ?, ?, ?, ?, ?)", [
    sessionId,
    state.incarnation,
    state.archivedThrough,
    state.position.sequence + 1,
    state.position.offset,
    state.position.hash,
    state.foldState,
  ]);
}

/** Finish the stream proof without rewriting the last whole batch's fold state. */
export function setProjectionIdentity(
  db: StorageDatabase,
  sessionId: string,
  incarnation: string,
  archivedThrough: number,
): void {
  db.run("UPDATE projection_state SET incarnation = ?, archivedThrough = ? WHERE sessionId = ?", [
    incarnation,
    archivedThrough,
    sessionId,
  ]);
}

/** Every row of one Session. Other Sessions in the file are not touched. */
export function deleteSessionHistory(db: StorageDatabase, sessionId: string): void {
  for (const table of HISTORY_TABLES)
    db.run(`DELETE FROM ${table} WHERE sessionId = ?`, [sessionId]);
}

interface ItemMeta {
  turnId: string;
  itemId: string;
  detailFrom: HistoryDetailStart | null;
  detailThrough: HistoryPosition | null;
  attachmentRefs: HistoryAttachmentFile[] | null;
  dirty: boolean;
}
const AT = "WHERE sessionId = ? AND turnId = ? AND itemId = ?";
const text = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
const itemKey = (turnId: string, itemId: string) => JSON.stringify([turnId, itemId]);

export class HistoryBatch {
  private readonly scratch: FoldSnapshot = createFoldSnapshot();
  private readonly turns = new Map<string, boolean>();
  private readonly items = new Map<string, ItemMeta>();

  constructor(
    private readonly db: StorageDatabase,
    private readonly sessionId: string,
  ) {}

  private loadTurn(turnId: string): void {
    if (this.turns.has(turnId)) return;
    this.turns.set(turnId, false);
    const row = this.db.get<Row>(
      `SELECT ${TURN_COLUMNS} FROM turns WHERE sessionId = ? AND turnId = ?`,
      [this.sessionId, turnId],
    );
    if (row) this.scratch.turns[turnId] = historyTurnOf(row);
  }

  private loadItem(turnId: string, itemId: string): ItemMeta {
    const id = itemKey(turnId, itemId);
    let meta = this.items.get(id);
    if (meta) return meta;
    const at = [this.sessionId, turnId, itemId];
    const row = this.db.get<Row>(`SELECT * FROM items ${AT}`, at);
    meta = {
      turnId,
      itemId,
      detailFrom: row?.detailFrom ? JSON.parse(row.detailFrom as string) : null,
      detailThrough: row?.detailThrough ? JSON.parse(row.detailThrough as string) : null,
      attachmentRefs: row?.attachmentRefs ? JSON.parse(row.attachmentRefs as string) : null,
      dirty: false,
    };
    const start = meta.detailFrom;
    if (
      start?.sources &&
      start.sourceHash !== sourceChecksum(this.sessionId, turnId, itemId, start.sources)
    )
      throw new Error("Damaged Session history field selector");
    this.items.set(id, meta);
    if (row)
      (this.scratch.items[turnId] ??= Object.create(null))[itemId] = storedHistoryItemOf(row);
    const gone = this.db.get<Row>(`SELECT removedOrdinal FROM removed_items ${AT}`, at);
    if (gone)
      this.scratch.removed.push({ turnId, itemId, removedOrdinal: gone.removedOrdinal as number });
    return meta;
  }

  /** Loads what a removal reaches, so the shared rule picks the same items here. */
  private removalTargets(op: Extract<ArchivedFoldOp, { op: "removeItems" }>): string[] {
    const { turnId, since } = op;
    for (const itemId of op.itemIds) this.loadItem(turnId, itemId);
    if (since) {
      const rows = this.db.all<Row>(
        `SELECT itemId FROM items WHERE sessionId = ? AND turnId = ? AND parentItemId IS ?
           AND type IN ('agentMessage', 'reasoning')
           AND (ordinal > ? OR (ordinal = ? AND ordinalInFrame >= ?))`,
        [
          this.sessionId,
          turnId,
          since.parentItemId ?? null,
          since.ordinal,
          since.ordinal,
          since.ordinalInFrame,
        ],
      );
      for (const row of rows) this.loadItem(turnId, row.itemId as string);
    }
    return removedItemIds(this.scratch.items[turnId], op);
  }

  /**
   * The operations of one event. `span` is where that event lies in the
   * journal; archived operations have none and leave no detail range.
   * Only an operation that really changed an item moves its range or files:
   *  - an upsert writes the whole item, so its range restarts at this event
   *    and its private files become exactly those bound in this event;
   *  - a patch or text append extends the range and keeps the files;
   *  - a removal drops the row with both.
   */
  apply(
    ops: readonly ArchivedFoldOp[],
    refs: readonly HistoryAttachmentRef[],
    span?: { from: HistoryPosition; through: HistoryPosition },
  ): void {
    for (const op of ops) {
      if (op.op === "startTurn" || op.op === "patchTurn" || op.op === "endTurn") {
        const turnId = op.op === "startTurn" ? op.turn.turnId : op.turnId;
        this.loadTurn(turnId);
        const before = this.scratch.turns[turnId];
        applyHistoryArchiveOps(this.scratch, [op]);
        if (this.scratch.turns[turnId] !== before) this.turns.set(turnId, true);
        continue;
      }
      const turnId = op.op === "upsertItem" ? op.item.turnId : op.turnId;
      const itemIds =
        op.op === "upsertItem"
          ? [op.item.itemId]
          : op.op === "removeItems"
            ? this.removalTargets(op)
            : [op.itemId];
      const targets = itemIds.map((itemId) => this.loadItem(turnId, itemId));
      const receipt =
        op.op === "patchItem" && op.receiptFrom
          ? this.loadItem(op.receiptFrom.turnId, op.receiptFrom.itemId)
          : undefined;
      const before = itemIds.map((itemId) => this.scratch.items[turnId]?.[itemId]);
      applyHistoryArchiveOps(this.scratch, [op]);
      for (const [index, meta] of targets.entries()) {
        const now = this.scratch.items[turnId]?.[meta.itemId];
        if (now === before[index]) continue;
        meta.dirty = true;
        if (!now) {
          meta.detailFrom = meta.detailThrough = meta.attachmentRefs = null;
        } else if (op.op !== "removeItems") {
          if (op.op === "upsertItem") {
            const owned = refs.filter((ref) => ref.turnId === turnId && ref.itemId === meta.itemId);
            meta.attachmentRefs = owned.length ? owned.map((ref) => ref.file) : null;
            meta.detailFrom = meta.detailThrough = null;
          }
          if (!span) continue;
          const sources = updateDetailSources(
            op,
            span.from,
            before[index],
            now,
            meta.detailFrom?.sources,
            receipt?.detailFrom?.sources,
          );
          let from: HistoryDetailStart =
            op.op === "upsertItem"
              ? span.from
              : (meta.detailFrom ?? { ...span.from, partial: true });
          // A receipt indexed before its owner brings its physical boundary,
          // never its entire field map. The temporary row will be removed.
          if (receipt?.detailFrom && receipt.detailFrom.sequence < from.sequence)
            from = receipt.detailFrom;
          const { sequence, offset, hash, partial } = from;
          meta.detailFrom = {
            sequence,
            offset,
            hash,
            ...(partial ? { partial } : {}),
            ...(sources ? { sources } : {}),
          };
          meta.detailThrough = { ...span.through };
        }
      }
    }
  }

  /** Writes every changed row. Call once, inside the batch's transaction. */
  write(): void {
    for (const [turnId, dirty] of this.turns) {
      const turn = this.scratch.turns[turnId];
      if (!dirty || !turn) continue;
      this.db.run(
        "INSERT OR REPLACE INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          this.sessionId,
          turnId,
          turn.ordinal,
          turn.endOrdinal ?? null,
          turn.updatedOrdinal,
          turn.status,
          // One completion has two independent facts. Keep the provider's
          // optional stop reason together with the run reason in this index.
          turn.reason === undefined
            ? null
            : text({ reason: turn.reason, modelStop: turn.modelStop }),
          turn.completionKind ?? null,
          text(turn.error),
          turn.startedAt ?? null,
          turn.completedAt ?? null,
          turn.durationMs ?? null,
          turn.trigger ?? null,
          text(turn.wakeWorkIds),
          turn.firstUserItemId ?? null,
          turn.finalAgentItemId ?? null,
          text(turn.usage),
          text(turn.stats),
        ],
      );
      if (turn.model)
        this.db.run("INSERT OR REPLACE INTO turn_models VALUES (?, ?, ?)", [
          this.sessionId,
          turnId,
          JSON.stringify(turn.model),
        ]);
      if (turn.sources)
        this.db.run("INSERT OR REPLACE INTO turn_sources VALUES (?, ?, ?)", [
          this.sessionId,
          turnId,
          JSON.stringify(turn.sources),
        ]);
    }
    for (const meta of this.items.values()) {
      if (!meta.dirty) continue;
      const { turnId, itemId } = meta;
      const at = [this.sessionId, turnId, itemId];
      const item = this.scratch.items[turnId]?.[itemId];
      if (meta.detailFrom?.sources)
        meta.detailFrom.sourceHash = sourceChecksum(
          this.sessionId,
          turnId,
          itemId,
          meta.detailFrom.sources,
        );
      if (!item) this.db.run(`DELETE FROM items ${AT}`, at);
      else
        this.db.run(
          "INSERT OR REPLACE INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            ...at,
            item.parentItemId ?? null,
            item.ordinal,
            item.ordinalInFrame,
            item.updatedOrdinal,
            item.type,
            item.status,
            JSON.stringify(item),
            meta.detailFrom && JSON.stringify(meta.detailFrom),
            meta.detailThrough && JSON.stringify(meta.detailThrough),
            meta.attachmentRefs && JSON.stringify(meta.attachmentRefs),
            item.startedAt ?? null,
            item.completedAt ?? null,
          ],
        );
      this.db.run(`DELETE FROM removed_items ${AT}`, at);
      const gone = this.scratch.removed.find(
        (entry) => entry.turnId === turnId && entry.itemId === itemId,
      );
      if (gone)
        this.db.run("INSERT INTO removed_items VALUES (?, ?, ?, ?)", [...at, gone.removedOrdinal]);
    }
  }
}
