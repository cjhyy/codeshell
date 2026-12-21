/**
 * A test-only SQLite index with the tables of the plan's §4.1. Every write is
 * one fold op loaded into a scratch snapshot, passed through the reference
 * `applyFoldOps`, and stored back, so there is no second set of fold rules.
 * Production storage (step 2) and its service (step 4) are not built here.
 *
 *   const index = ReplayIndex.open(path);
 *   index.project(sessionId, frames);            // one batch = one transaction
 *   index.view(sessionId);                       // read back in SQL order
 *   index.changes(sessionId, since, limit);      // one `sessions/changes` page
 *   index.close();
 */
import { copyFileSync } from "node:fs";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  parseFoldState,
  serializeFoldState,
  summarizeTurn,
  type FoldInput,
  type FoldOp,
  type FoldSnapshot,
  type FoldState,
  type TurnRow,
} from "../../../packages/core/src/session/item-fold/index.js";
import {
  sessionTurn,
  type SessionItem,
} from "../../../packages/core/src/protocol/session-v3-items.js";
import { sqliteDriver, type StorageDatabase } from "../../../packages/core/src/storage/driver.js";
import { removedOrder, type ReplayView } from "./replay-cases.js";

// §4.1. Only structured turn fields are stored as JSON.
const SCHEMA = `
CREATE TABLE turns (
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL,
  ordinal INTEGER NOT NULL, endOrdinal INTEGER, updatedOrdinal INTEGER NOT NULL,
  status TEXT NOT NULL, reason TEXT, completionKind TEXT, error TEXT,
  startedAt INTEGER, completedAt INTEGER, durationMs INTEGER,
  trigger TEXT, wakeWorkIds TEXT,
  firstUserItemId TEXT, finalAgentItemId TEXT, usage TEXT, stats TEXT,
  PRIMARY KEY (sessionId, turnId)
);
CREATE TABLE items (
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL, itemId TEXT NOT NULL,
  parentItemId TEXT,
  ordinal INTEGER NOT NULL, ordinalInFrame INTEGER NOT NULL, updatedOrdinal INTEGER NOT NULL,
  type TEXT NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL,
  detailFrom TEXT, detailThrough TEXT, startedAt INTEGER, completedAt INTEGER,
  PRIMARY KEY (sessionId, turnId, itemId)
);
CREATE TABLE removed_items (
  sessionId TEXT NOT NULL, turnId TEXT NOT NULL, itemId TEXT NOT NULL,
  removedOrdinal INTEGER NOT NULL,
  PRIMARY KEY (sessionId, turnId, itemId)
);
CREATE TABLE projection_state (
  sessionId TEXT PRIMARY KEY, incarnation TEXT NOT NULL, archivedThrough INTEGER NOT NULL,
  nextSequence INTEGER NOT NULL, nextOffset INTEGER NOT NULL, hash TEXT NOT NULL,
  foldState TEXT NOT NULL
);
CREATE INDEX turns_page    ON turns(sessionId, ordinal, turnId);
CREATE INDEX turns_changes ON turns(sessionId, updatedOrdinal, turnId);
CREATE INDEX items_page    ON items(sessionId, turnId, parentItemId, ordinal, ordinalInFrame, itemId);
CREATE INDEX items_session_page ON items(sessionId, parentItemId, ordinal, ordinalInFrame, itemId);
CREATE INDEX items_changes ON items(sessionId, updatedOrdinal, turnId, itemId);
CREATE INDEX removed_changes ON removed_items(sessionId, removedOrdinal, turnId, itemId);
`;

type Row = Record<string, string | number | null>;
/** `(updatedOrdinal, kind, turnId, itemId)`: turns 0, items 1, removals 2. */
interface ChangePosition {
  u: number;
  k: number;
  t: string;
  i: string;
}
type ItemPosition = Pick<SessionItem, "ordinal" | "ordinalInFrame" | "itemId">;

const encode = (tag: string, value: unknown) =>
  tag + Buffer.from(JSON.stringify(value)).toString("base64url");
function decode<T>(tag: string, cursor: string): T {
  if (!cursor.startsWith(tag)) throw new Error("Cursor of another kind");
  return JSON.parse(Buffer.from(cursor.slice(tag.length), "base64url").toString()) as T;
}
const AFTER = "(?, ?, ?, ?)";

function turnOf(row: Row): TurnRow {
  const fields = Object.entries(row).filter(
    ([key, value]) => key !== "sessionId" && value !== null,
  );
  const turn = Object.fromEntries(fields);
  for (const key of ["error", "usage", "stats", "wakeWorkIds"])
    if (key in turn) turn[key] = JSON.parse(turn[key] as string);
  return sessionTurn.parse(turn);
}
function itemOf(row: Row): SessionItem {
  const { parentItemId: _, ...rest } = JSON.parse(row.json as string) as SessionItem;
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

export class ReplayIndex {
  private constructor(
    private readonly db: StorageDatabase,
    readonly path: string,
  ) {}

  /** Creates the tables in an empty file; an existing index is opened as it is. */
  static open(path: string): ReplayIndex {
    const open = sqliteDriver();
    if (!open) throw new Error("No SQLite driver in this runtime");
    const db = open(path);
    // Throwaway files: no fsync and no rollback file, so the index is always one file.
    db.exec("PRAGMA synchronous = OFF");
    db.get("PRAGMA journal_mode = MEMORY");
    if (!db.get("SELECT name FROM sqlite_master WHERE name = 'turns'")) db.exec(SCHEMA);
    return new ReplayIndex(db, path);
  }

  close(): void {
    this.db.close();
  }

  /** Opens a private copy of a closed index, to continue one prefix more than one way. */
  static fork(from: string, to: string): ReplayIndex {
    copyFileSync(from, to);
    return ReplayIndex.open(to);
  }

  /** The ordinal the index is projected to; 0 before anything was. */
  watermark(sessionId: string): number {
    const row = this.db.get<Row>("SELECT nextSequence FROM projection_state WHERE sessionId = ?", [
      sessionId,
    ]);
    return row ? (row.nextSequence as number) - 1 : 0;
  }

  foldState(sessionId: string): FoldState {
    const row = this.db.get<Row>("SELECT foldState FROM projection_state WHERE sessionId = ?", [
      sessionId,
    ]);
    return row ? parseFoldState(row.foldState as string, sessionId) : createFoldState(sessionId);
  }

  /** One batch in one transaction, continuing from the stored fold state only. */
  project(sessionId: string, frames: readonly FoldInput[]): void {
    this.db.transaction(() => {
      const state = this.foldState(sessionId);
      let through = this.watermark(sessionId);
      for (const frame of frames) {
        if (frame.ordinal <= through) throw new Error("Frame at or before the watermark");
        for (const op of foldEvent(state, frame)) this.apply(sessionId, op);
        through = frame.ordinal;
      }
      this.saveState(sessionId, state, through);
    });
  }

  /** Ops folded before their journal segment was retired, and the state they left. */
  restoreArchive(
    sessionId: string,
    ops: readonly FoldOp[],
    checkpoint: { through: number; foldState: string },
  ): void {
    this.db.transaction(() => {
      if (this.watermark(sessionId) !== 0) throw new Error("Archive goes into an empty index");
      for (const op of ops) this.apply(sessionId, op);
      const state = parseFoldState(checkpoint.foldState, sessionId);
      this.saveState(sessionId, state, checkpoint.through, checkpoint.through);
    });
  }

  private saveState(sessionId: string, state: FoldState, through: number, archived?: number) {
    this.db.run(
      `INSERT INTO projection_state VALUES (?, 'replay', ?, ?, 0, '', ?)
       ON CONFLICT(sessionId) DO UPDATE SET nextSequence = excluded.nextSequence,
         foldState = excluded.foldState`,
      [sessionId, archived ?? 0, through + 1, serializeFoldState(state)],
    );
  }

  private apply(sessionId: string, op: FoldOp): void {
    const turnIds =
      op.op === "startTurn"
        ? [op.turn.turnId]
        : op.op === "patchTurn" || op.op === "endTurn"
          ? [op.turnId]
          : [];
    const keys: [string, string][] =
      op.op === "upsertItem"
        ? [[op.item.turnId, op.item.itemId]]
        : op.op === "removeItems"
          ? op.itemIds.map((itemId) => [op.turnId, itemId])
          : op.op === "patchItem" || op.op === "appendItem"
            ? [[op.turnId, op.itemId]]
            : [];
    const receipt = op.op === "patchItem" ? op.receiptFrom : undefined;
    const scratch = createFoldSnapshot();
    for (const turnId of turnIds) {
      const row = this.db.get<Row>("SELECT * FROM turns WHERE sessionId = ? AND turnId = ?", [
        sessionId,
        turnId,
      ]);
      if (row) scratch.turns[turnId] = turnOf(row);
    }
    for (const [turnId, itemId] of receipt ? [...keys, [receipt.turnId, receipt.itemId]] : keys) {
      const at = [sessionId, turnId, itemId];
      const where = "WHERE sessionId = ? AND turnId = ? AND itemId = ?";
      const row = this.db.get<Row>(`SELECT * FROM items ${where}`, at);
      if (row) (scratch.items[turnId] ??= {})[itemId] = itemOf(row);
      const gone = this.db.get<Row>(`SELECT removedOrdinal FROM removed_items ${where}`, at);
      if (gone)
        scratch.removed.push({ turnId, itemId, removedOrdinal: gone.removedOrdinal as number });
    }
    applyFoldOps(scratch, [op]);
    for (const turnId of turnIds) {
      const turn = scratch.turns[turnId];
      if (!turn) continue;
      const text = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
      this.db.run(
        "INSERT OR REPLACE INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          sessionId,
          turnId,
          turn.ordinal,
          turn.endOrdinal ?? null,
          turn.updatedOrdinal,
          turn.status,
          turn.reason ?? null,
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
    }
    for (const [turnId, itemId] of keys) {
      const at = [sessionId, turnId, itemId];
      const where = "WHERE sessionId = ? AND turnId = ? AND itemId = ?";
      const item = scratch.items[turnId]?.[itemId];
      if (!item) this.db.run(`DELETE FROM items ${where}`, at);
      else
        this.db.run(
          "INSERT OR REPLACE INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
          [
            ...at,
            item.parentItemId ?? null,
            item.ordinal,
            item.ordinalInFrame,
            item.updatedOrdinal,
            item.type,
            item.status,
            JSON.stringify(item),
            item.startedAt ?? null,
            item.completedAt ?? null,
          ],
        );
      this.db.run(`DELETE FROM removed_items ${where}`, at);
      const gone = scratch.removed.find(
        (entry) => entry.turnId === turnId && entry.itemId === itemId,
      );
      if (gone)
        this.db.run("INSERT INTO removed_items VALUES (?, ?, ?, ?)", [...at, gone.removedOrdinal]);
    }
  }

  turns(sessionId: string): TurnRow[] {
    return this.db
      .all<Row>("SELECT * FROM turns WHERE sessionId = ? ORDER BY ordinal, turnId", [sessionId])
      .map(turnOf);
  }

  /** One `items/list` page in `(ordinal, ordinalInFrame, itemId)` order. */
  itemsPage(
    sessionId: string,
    turnId: string | undefined,
    parentItemId: string | undefined,
    limit: number,
    cursor?: string,
  ): { data: SessionItem[]; nextCursor?: string } {
    const after = cursor === undefined ? undefined : decode<ItemPosition>("i1.", cursor);
    const rows = this.db.all<Row>(
      `SELECT * FROM items WHERE sessionId = ? ${turnId === undefined ? "" : "AND turnId = ?"}
         AND parentItemId IS ?
         ${after ? "AND (ordinal, ordinalInFrame, itemId) > (?, ?, ?)" : ""}
       ORDER BY ordinal, ordinalInFrame, itemId LIMIT ?`,
      [
        sessionId,
        ...(turnId === undefined ? [] : [turnId]),
        parentItemId ?? null,
        ...(after ? [after.ordinal, after.ordinalInFrame, after.itemId] : []),
        limit + 1,
      ],
    );
    const data = rows.slice(0, limit).map(itemOf);
    const last = data.at(-1);
    if (rows.length <= limit || !last) return { data };
    const { ordinal, ordinalInFrame, itemId } = last;
    return { data, nextCursor: encode("i1.", { ordinal, ordinalInFrame, itemId }) };
  }

  private list(sessionId: string, turnId: string, parentItemId?: string): SessionItem[] {
    return this.itemsPage(sessionId, turnId, parentItemId, 1_000_000).data;
  }

  /** Every row as a client would hold it. Carries no order of its own. */
  snapshot(sessionId: string): FoldSnapshot {
    const snapshot = createFoldSnapshot();
    for (const turn of this.turns(sessionId)) snapshot.turns[turn.turnId] = turn;
    for (const row of this.db.all<Row>("SELECT * FROM items WHERE sessionId = ?", [sessionId]))
      (snapshot.items[row.turnId as string] ??= {})[row.itemId as string] = itemOf(row);
    snapshot.removed = this.db.all(
      "SELECT turnId, itemId, removedOrdinal FROM removed_items WHERE sessionId = ?",
      [sessionId],
    );
    return snapshot;
  }

  /** Turns, items and children exactly in the order SQL returns them. */
  view(sessionId: string): ReplayView {
    const snapshot = this.snapshot(sessionId);
    return {
      turns: this.turns(sessionId).map((turn) => {
        const parents = this.db.all<Row>(
          `SELECT DISTINCT parentItemId FROM items
           WHERE sessionId = ? AND turnId = ? AND parentItemId IS NOT NULL`,
          [sessionId, turn.turnId],
        );
        return {
          ...turn,
          items: this.list(sessionId, turn.turnId),
          children: Object.fromEntries(
            parents.map(({ parentItemId }) => [
              parentItemId,
              this.list(sessionId, turn.turnId, parentItemId as string),
            ]),
          ),
          summary: summarizeTurn(snapshot, turn.turnId),
        };
      }),
      removed: removedOrder(snapshot.removed),
    };
  }

  /**
   * One `sessions/changes` page built from the rows changed after `since`: a
   * watermark, or the cursor of the previous page. There is no end watermark,
   * so a row updated while paging is read again further on.
   */
  changes(sessionId: string, since: number | string, limit: number) {
    const from: ChangePosition =
      typeof since === "number" ? { u: since, k: 3, t: "", i: "" } : decode("c1.", since);
    const args = [sessionId, from.u, from.k, from.t, from.i, limit + 1];
    const page = (table: string, ordinal: string, kind: number, item: string) =>
      this.db
        .all<Row>(
          `SELECT * FROM ${table} WHERE sessionId = ?
             AND (${ordinal}, ${kind}, turnId, ${item}) > ${AFTER}
           ORDER BY ${ordinal}, turnId${kind ? ", itemId" : ""} LIMIT ?`,
          args,
        )
        .map((row) => ({
          row,
          at: { u: row[ordinal], k: kind, t: row.turnId, i: kind ? row.itemId : "" },
        }));
    const found = [
      ...page("turns", "updatedOrdinal", 0, "''"),
      ...page("items", "updatedOrdinal", 1, "itemId"),
      ...page("removed_items", "removedOrdinal", 2, "itemId"),
    ] as { row: Row; at: ChangePosition }[];
    // Ids repeat the SQL comparison through one more query, never a JS collation.
    const order = (a: ChangePosition, b: ChangePosition) =>
      a.u - b.u || a.k - b.k || this.compareText(a.t, b.t) || this.compareText(a.i, b.i);
    const taken = found.sort((a, b) => order(a.at, b.at)).slice(0, limit);
    const more = found.length > limit;
    const of = (kind: number) => taken.filter((entry) => entry.at.k === kind);
    return {
      reset: false as const,
      turns: of(0).map(({ row }) => turnOf(row)),
      items: of(1).map(({ row }) => itemOf(row)),
      removed: of(2).map(({ row }) => ({
        turnId: row.turnId as string,
        itemId: row.itemId as string,
        removedOrdinal: row.removedOrdinal as number,
      })),
      next: more ? encode("c1.", taken.at(-1)!.at) : this.watermark(sessionId),
      more,
    };
  }

  private compareText(a: string, b: string): number {
    if (a === b) return 0;
    return this.db.get<Row>("SELECT ? < ? AS less", [a, b])!.less ? -1 : 1;
  }
}
