/** Read the real Host tables in display order, independently of the step 1 ReplayIndex. */
import { expect } from "bun:test";
import { join } from "node:path";
import {
  applyHistoryArchiveOps,
  restoreOutputHistoryArchive,
} from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  createFoldSnapshot,
  parseFoldState,
  sessionItemLimits,
  summarizeTurn,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionHistoryIndex } from "../../../packages/host/src/services/session-history-index.js";
import {
  historyItemOf,
  historyTurnOf,
  SESSION_HISTORY_FILE,
  type HistoryDriver,
  type HistoryPosition,
} from "../../../packages/host/src/services/session-history-store.js";
import {
  foldLive,
  viewOf,
  type LiveResult,
  type ReplayCase,
  type ReplayTurn,
  type ReplayView,
} from "./replay-cases.js";

export function cursorPosition(cursor: string): HistoryPosition {
  const { sequence, offset, hash } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  return { sequence, offset, hash };
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** Keep the SQL order, including within each parent. Never re-sort rows with the live fold. */
export function expectStored(
  db: StorageDatabase,
  live: LiveResult,
  watermark: number,
  label: string,
) {
  const id = live.state.sessionId;
  const snapshot = createFoldSnapshot();
  const turns = new Map<string, ReplayTurn>();
  for (const row of db.all("SELECT * FROM turns WHERE sessionId = ? ORDER BY ordinal, turnId", [
    id,
  ])) {
    const turn = historyTurnOf(row);
    snapshot.turns[turn.turnId] = turn;
    turns.set(turn.turnId, { ...turn, items: [], children: {}, summary: [] });
  }
  const rows = db.all(
    "SELECT * FROM items WHERE sessionId = ? ORDER BY ordinal, ordinalInFrame, itemId",
    [id],
  );
  for (const row of rows) {
    const item = historyItemOf(row);
    // The public reader overlays several indexed columns on the stored JSON.
    // Check both representations, including columns it doesn't overlay.
    expect(item, label).toEqual(JSON.parse(row.json as string));
    expect([row.turnId, row.itemId, row.startedAt, row.completedAt], label).toEqual([
      item.turnId,
      item.itemId,
      item.startedAt ?? null,
      item.completedAt ?? null,
    ]);
    (snapshot.items[item.turnId] ??= {})[item.itemId] = item;
    const turn = turns.get(item.turnId)!;
    if (item.parentItemId === undefined) turn.items.push(item);
    else (turn.children[item.parentItemId] ??= []).push(item);
  }
  for (const turn of turns.values()) turn.summary = summarizeTurn(snapshot, turn.turnId);
  const view: ReplayView = {
    turns: [...turns.values()],
    removed: db.all(
      `SELECT turnId, itemId, removedOrdinal FROM removed_items
       WHERE sessionId = ? ORDER BY removedOrdinal, turnId, itemId`,
      [id],
    ),
  };
  expect(view, label).toEqual(plain(live.view));
  const state = db.get<{
    nextSequence: number;
    nextOffset: number;
    hash: string;
    incarnation: string;
    archivedThrough: number;
    foldState: string;
  }>("SELECT * FROM projection_state WHERE sessionId = ?", [id])!;
  expect(state.nextSequence, label).toBe(watermark + 1);
  expect(parseFoldState(state.foldState, id), label).toEqual(plain(live.state));
  return { view, state };
}

/** Observe committed rows on a separate read-only connection, leaving SQLite transactions intact. */
export function withHistoryIndex<T>(
  directory: string,
  root: string,
  run: (index: SessionHistoryIndex, reader: StorageDatabase) => T,
  options: { batchEvents?: number; afterCommit?: (reader: StorageDatabase) => void } = {},
): T {
  const { batchEvents, afterCommit } = options;
  let reader: StorageDatabase | undefined;
  const observe: HistoryDriver = () => (file, readOnly) => {
    const db = sqliteDriver()!(file, readOnly);
    const transaction = db.transaction.bind(db);
    db.transaction = (write) => {
      const value = transaction(write);
      if (reader) afterCommit?.(reader);
      return value;
    };
    return db;
  };
  const index = new SessionHistoryIndex(directory, root, {
    batchEvents,
    driver: afterCommit ? observe : undefined,
  });
  try {
    reader = sqliteDriver()!(join(directory, SESSION_HISTORY_FILE), true);
    return run(index, reader);
  } finally {
    reader?.close();
    index.close();
  }
}

/** The expected head comes from the independent journal reader or the writer's last cursor. */
export function expectProjection(
  index: SessionHistoryIndex,
  reader: StorageDatabase,
  live: LiveResult,
  head: HistoryPosition,
) {
  const id = live.state.sessionId;
  const result = index.project(id);
  if (result.status !== "ok") throw new Error(`${result.status}: ${result.reason}`);
  expect(result).toMatchObject({ sessionId: id, head, watermark: head.sequence });
  const { view, state } = expectStored(reader, live, head.sequence, "published journal");
  expect(state).toMatchObject({
    nextOffset: head.offset,
    hash: head.hash,
    incarnation: result.incarnation,
    archivedThrough: result.archivedThrough,
  });
  return { result, view };
}

/** Reuse the physical rotation. Only cursors, never copies of the retained bodies, accumulate. */
export function expectRetiredProjection(
  directory: string,
  root: string,
  sample: ReplayCase,
  after: number,
  cursors: string[],
) {
  const { sessionId } = sample;
  const positions = cursors.map(cursorPosition);
  const frames = sample.frames.map((frame, i) => ({ ...frame, ordinal: positions[i]!.sequence }));
  const disk = { ...sample, frames };
  const prefix = foldLive(disk, after);
  const archived = createFoldSnapshot();
  const restore = restoreOutputHistoryArchive(root, sessionId, ({ ops }) =>
    applyHistoryArchiveOps(archived, ops),
  );
  if (restore.status !== "ok") throw new Error(restore.reason);
  expect(restore.after).toBe(cursors[after - 1]);
  expect(restore.floor).toEqual(positions[after - 1]!);
  expect(restore.archivedThrough).toBeGreaterThan(0);
  expect(restore.archivedThrough).toBeLessThan(restore.bytes);
  expect(viewOf(archived)).toEqual(plain(prefix.view));
  expect(parseFoldState(restore.foldState, sessionId)).toEqual(plain(prefix.state));

  const start = frames.find(
    ({ event }) => event.type === "tool_use_start" && event.toolCall.id === "id5",
  )!;
  const finish = frames.findIndex(
    ({ event }) => event.type === "tool_result" && event.result.id === "id5",
  );
  expect(archived.items.id2!.id5).toMatchObject({ ordinal: start.ordinal, status: "inProgress" });
  expect(positions[finish]!.sequence).toBeGreaterThan(restore.floor.sequence);

  withHistoryIndex(directory, root, (index, db) => {
    const head = positions.at(-1)!;
    const { result, view } = expectProjection(index, db, foldLive(disk), head);
    expect(result).toMatchObject({
      rebuilt: true,
      floor: restore.floor,
      archiveBatches: restore.batches,
      archivedThrough: restore.archivedThrough,
      events: frames.length - after,
      bytesRead: head.offset - restore.floor.offset,
    });
    const turn = view.turns[0]!;
    expect(turn).toMatchObject({ turnId: "id2", status: "interrupted", endOrdinal: head.sequence });
    expect(turn.items[0]).toMatchObject({ itemId: "id3", text: { text: "Input" } });
    const large = frames.find(
      ({ event }) => event.type === "tool_result" && event.result.id === "id4",
    )!.event;
    if (large.type !== "tool_result" || typeof large.result.result !== "string")
      throw new Error("Missing rotation pressure result");
    expect(turn.items.find((i) => i.itemId === "id4")).toMatchObject({
      result: {
        truncated: true,
        totalLength: Buffer.byteLength(large.result.result),
        text: large.result.result.slice(0, sessionItemLimits.largeField),
      },
    });
    for (const itemId of ["id3", "id4"])
      expect(index.locateDetail(sessionId, "id2", itemId)).toEqual({ status: "archived" });
    expect(turn.items.find((i) => i.itemId === "id5")).toMatchObject({
      ordinal: start.ordinal,
      updatedOrdinal: positions[finish]!.sequence,
      status: "completed",
      result: { text: "Result" },
    });
    expect(index.locateDetail(sessionId, "id2", "id5")).toMatchObject({
      status: "retained",
      partial: true,
      through: positions[finish],
    });
  });
}
