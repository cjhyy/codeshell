/**
 * The paging queries of the Session history index.
 *
 *   const listing = itemListing({ sessionId, turnId });            // or turnListing, pendingListing
 *   const start = cursor && resolveStart(db, listing, cursor);     // find the anchor by position
 *   for (const key of scanRows(db, listing, "asc", start, limit + 1)) {
 *     const item = readItem(db, key.rowid);                        // one body at a time
 *   }
 *
 * Every listing is a keyset scan in the order of one index: it seeks to its
 * start and reads forwards or backwards, in small chunks, for as long as the
 * caller keeps asking. There is no OFFSET and no sort. Item listings return
 * keys only; a body (`json`, up to megabytes) is read by row id when the page
 * has room for it. The private columns are never selected.
 */
import type { SqlValue, StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import type { ChangeKey } from "./session-history-change-cursor.js";
import type { SessionItem, StepRow } from "@cjhyy/code-shell-core/session-v2";
import { historyItemOf, SUMMARY_PENDING, TURN_COLUMNS } from "./session-history-store.js";

export type PageDirection = "asc" | "desc";
type Row = Record<string, SqlValue>;

export interface HistoryListing {
  select: string;
  table: "turns" | "items" | "removed_items";
  indexedBy?: "items_conversation" | "items_sub_agents";
  where: string;
  params: readonly SqlValue[];
  /** The index order: position columns, then the id that makes it total. */
  order: readonly string[];
}

/** Values for a prefix of `order`. Without the id, the anchor row is gone. */
export interface PageStart {
  at: readonly SqlValue[];
  inclusive: boolean;
}

export interface ItemKey extends Row {
  rowid: number;
  ordinal: number;
  ordinalInFrame: number;
  itemId: string;
}

/** `turns_page`. Rows are whole turns: they have no large private column. */
export function turnListing(sessionId: string): HistoryListing {
  return {
    select: TURN_COLUMNS,
    table: "turns",
    where: "sessionId = ?",
    params: [sessionId],
    order: ["ordinal", "turnId"],
  };
}

const ITEM_KEY = "rowid, ordinal, ordinalInFrame, itemId";
const ITEM_ORDER = ["ordinal", "ordinalInFrame", "itemId"];

/**
 * `items_page` with a turn, `items_session_page` across turns. Without a
 * parent only top-level items are listed. Sub-agents alone come from their own
 * partial index, so the steps between them are never visited.
 */
export function itemListing(filter: {
  sessionId: string;
  turnId?: string;
  parentItemId?: string;
  type?: "subAgent";
}): HistoryListing {
  const { sessionId, turnId, parentItemId, type } = filter;
  return {
    select: ITEM_KEY,
    table: "items",
    ...(type && { indexedBy: "items_sub_agents" }),
    where:
      "sessionId = ?" +
      (turnId === undefined ? "" : " AND turnId = ?") +
      (parentItemId === undefined ? " AND parentItemId IS NULL" : " AND parentItemId = ?") +
      (type ? " AND type = 'subAgent'" : ""),
    params: [sessionId, ...[turnId, parentItemId].filter((value) => value !== undefined)],
    order: ITEM_ORDER,
  };
}

// The user messages of a turn with follow-ups. The IN condition is the index's
// own, so the planner can prove it applies. Without ANALYZE, SQLite prefers items_page for its extra equality on
// parentItemId. Pin the partial index to avoid scanning intervening tool steps.
export function userMessageListing(sessionId: string, turnId: string): HistoryListing {
  const base = itemListing({ sessionId, turnId });
  return {
    ...base,
    indexedBy: "items_conversation",
    where: base.where + " AND type IN ('userMessage','agentMessage') AND type = 'userMessage'",
  };
}

/**
 * `items_summary_pending_v2`: what a summary shows besides the messages.
 * The condition is the index's own, so the planner can prove it applies.
 */
export function pendingListing(sessionId: string, turnId: string): HistoryListing {
  return {
    select: ITEM_KEY,
    table: "items",
    where: `sessionId = ? AND turnId = ? AND (${SUMMARY_PENDING})`,
    params: [sessionId, turnId],
    order: ITEM_ORDER,
  };
}

function listingSql(listing: HistoryListing, direction: PageDirection, start?: PageStart) {
  const index = listing.indexedBy ? ` INDEXED BY ${listing.indexedBy}` : "";
  let sql = `SELECT ${listing.select} FROM ${listing.table}${index} WHERE ${listing.where}`;
  if (start) {
    const columns = listing.order.slice(0, start.at.length);
    const compare = (direction === "asc" ? ">" : "<") + (start.inclusive ? "=" : "");
    sql +=
      columns.length === 1
        ? ` AND ${columns[0]} ${compare} ?`
        : ` AND (${columns.join(", ")}) ${compare} (${columns.map(() => "?").join(", ")})`;
  }
  const order = listing.order.map((column) => (direction === "asc" ? column : column + " DESC"));
  return {
    sql: `${sql} ORDER BY ${order.join(", ")} LIMIT ?`,
    params: [...listing.params, ...(start?.at ?? [])],
  };
}

/**
 * Rows from `start` on, `chunk` at a time. Each later chunk seeks to the row
 * after the last one read, so stopping early costs nothing more.
 */
export function* scanRows<T extends Row>(
  db: StorageDatabase,
  listing: HistoryListing,
  direction: PageDirection,
  start: PageStart | undefined,
  chunk: number,
): Generator<T> {
  for (let from = start; ; ) {
    const { sql, params } = listingSql(listing, direction, from);
    const rows = db.all<T>(sql, [...params, chunk]);
    yield* rows;
    const last = rows.at(-1);
    if (!last || rows.length < chunk) return;
    from = { at: listing.order.map((column) => last[column]!), inclusive: false };
  }
}

/**
 * Where a cursor continues. The row at the cursor's position is the anchor
 * only if its complete id matches; then the scan starts at or after exactly
 * that row. Otherwise the anchor was revoked and the scan starts at its place:
 * a row created later under the same id has another position and is not it.
 */
export function resolveStart(
  db: StorageDatabase,
  listing: HistoryListing,
  cursor: {
    ordinal: number;
    ordinalInFrame: number;
    includeAnchor: boolean;
    matches(id: string): boolean;
  },
): PageStart {
  const id = listing.order.at(-1)!;
  const position = listing.order.slice(0, -1);
  const at = position.length === 1 ? [cursor.ordinal] : [cursor.ordinal, cursor.ordinalInFrame];
  // A position holds one row; a few are read so that a second one cannot hide the anchor.
  const rows = db.all<{ id: string }>(
    `SELECT ${id} AS id FROM ${listing.table} WHERE ${listing.where}` +
      position.map((column) => ` AND ${column} = ?`).join("") +
      ` ORDER BY ${id} LIMIT 8`,
    [...listing.params, ...at],
  );
  const anchor = rows.find((row) => cursor.matches(row.id));
  return anchor
    ? { at: [...at, anchor.id], inclusive: cursor.includeAnchor }
    : { at, inclusive: true };
}

const ITEM_BODY =
  "SELECT rowid, turnId, itemId, parentItemId, ordinal, ordinalInFrame, updatedOrdinal," +
  " type, status, json FROM items WHERE ";

export interface ItemBody {
  rowid: number;
  item: SessionItem;
}
const body = (row: Row | undefined): ItemBody | undefined =>
  row && { rowid: row.rowid as number, item: historyItemOf(row) };

/** The public item of a key a listing returned. */
export function readItem(db: StorageDatabase, rowid: number): SessionItem {
  const read = body(db.get<Row>(ITEM_BODY + "rowid = ?", [rowid]));
  if (!read) throw new Error("A listed history item is no longer indexed");
  return read.item;
}

export function readItemById(
  db: StorageDatabase,
  sessionId: string,
  turnId: string,
  itemId: string,
): ItemBody | undefined {
  return body(
    db.get<Row>(ITEM_BODY + "sessionId = ? AND turnId = ? AND itemId = ?", [
      sessionId,
      turnId,
      itemId,
    ]),
  );
}

/**
 * `items_summary_reply`, backwards: the top-level replies of a turn, newest
 * first. Bodies are read one at a time, for as long as the caller keeps asking.
 */
export function* readReplies(
  db: StorageDatabase,
  sessionId: string,
  turnId: string,
  chunk: number,
): Generator<SessionItem> {
  const listing: HistoryListing = {
    select: "rowid, type, ordinal, ordinalInFrame, itemId",
    table: "items",
    where: "sessionId = ? AND turnId = ? AND parentItemId IS NULL AND type = 'agentMessage'",
    params: [sessionId, turnId],
    order: ITEM_ORDER,
  };
  for (const key of scanRows<ItemKey>(db, listing, "desc", undefined, chunk))
    yield readItem(db, key.rowid);
}

/**
 * What the step rule reads of a turn's top-level items, in display order. No
 * body leaves SQLite: only short types are looked into, and never a step.
 */
export function* readStepRows(
  db: StorageDatabase,
  sessionId: string,
  turnId: string,
  chunk: number,
): Generator<StepRow & ItemKey> {
  const listing: HistoryListing = {
    ...itemListing({ sessionId, turnId }),
    select:
      ITEM_KEY +
      ", type, status, CASE type WHEN 'fileChange' THEN json_extract(json, '$.scope')" +
      " WHEN 'approval' THEN json_extract(json, '$.decision')" +
      " WHEN 'notice' THEN json_extract(json, '$.level')" +
      " WHEN 'agentMessage' THEN substr(json_extract(json, '$.text.text'), 1, 1)" +
      " ELSE CASE WHEN json_extract(json, '$.cancelled') THEN 'cancelled'" +
      " WHEN json_extract(json, '$.browser.takeover.state') = 'waiting' THEN 'waiting' END END AS fact",
  };
  yield* scanRows<StepRow & ItemKey>(db, listing, "asc", undefined, chunk);
}

/** When one listed item ran. */
export function readItemTimes(db: StorageDatabase, rowid: number) {
  return db.get<{ startedAt: number | null; completedAt: number | null }>(
    "SELECT startedAt, completedAt FROM items WHERE rowid = ?",
    [rowid],
  );
}

const kinds = ["turns", "items", "removed"] as const;
type ChangeRow = Row & { rowid: number; turnId: string; itemId?: string };
function* changeKeys(
  db: StorageDatabase,
  sessionId: string,
  kind: ChangeKey["kind"],
  after: number | ChangeKey,
) {
  const table = kind === "removed" ? "removed_items" : kind;
  const update = kind === "removed" ? "removedOrdinal" : "updatedOrdinal";
  const order = [update, "turnId"];
  if (kind !== "turns") order.push("itemId");
  const listing: HistoryListing = {
    table,
    select: ["rowid", ...order].join(", "),
    order,
    where: "sessionId = ?",
    params: [sessionId],
  };
  // Kinds before the anchor have exhausted this ordinal. Kinds after
  // the anchor must include the entire ordinal. Only one needs an id seek.
  const start: PageStart = {
    at: [typeof after === "number" ? after : after.ordinal],
    inclusive: false,
  };
  if (typeof after !== "number") {
    if (kind === after.kind)
      start.at =
        kind === "turns"
          ? [after.ordinal, after.turnId]
          : [after.ordinal, after.turnId, after.itemId];
    else start.inclusive = kinds.indexOf(kind) > kinds.indexOf(after.kind);
  }
  for (const row of scanRows<ChangeRow>(db, listing, "asc", start, 16)) {
    const key: ChangeKey = {
      kind,
      ordinal: row[update] as number,
      turnId: row.turnId,
      itemId: row.itemId ?? "",
    };
    yield { key, rowid: row.rowid };
  }
}

/** Each head is already in SQLite BINARY order. Equal ordinals across
 * streams are resolved by kind alone. No sorting or anchor lookup. */
export function* scanChanges(db: StorageDatabase, sessionId: string, after: number | ChangeKey) {
  const scans = kinds.map((kind) => changeKeys(db, sessionId, kind, after));
  const heads = scans.map((scan) => scan.next().value);
  for (;;) {
    let picked = -1;
    for (let i = 0; i < heads.length; i++) {
      const head = heads[i];
      if (head && (picked < 0 || head.key.ordinal < heads[picked]!.key.ordinal)) picked = i;
    }
    if (picked < 0) return;
    yield heads[picked]!;
    heads[picked] = scans[picked]!.next().value;
  }
}
