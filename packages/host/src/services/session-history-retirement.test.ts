import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import {
  foldHistoryEvent,
  outputUserMessage,
  restoreOutputHistoryArchive,
  SessionOutputJournal,
  type OutputStreamEvent,
} from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  listTurns,
  parseFoldState,
  type FoldEvent,
  type FoldSnapshot,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionHistoryPages } from "./session-history-pages.js";
import { SessionHistoryIndex, type SessionHistoryOptions } from "./session-history-index.js";
import { historyItemOf, historyTurnOf, SESSION_HISTORY_FILE } from "./session-history-store.js";

/**
 * One Session written through the real writer until its oldest ranges are
 * really retired (more than 256 MiB of records), shared by the tests below in
 * order. Synthetic placeholder content only.
 */
const dir = fs.mkdtempSync(join(tmpdir(), "codeshell-history-retired-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const root = join(dir, "sessions");
fs.mkdirSync(root);
const id = "retired";
const directory = join(root, id);
const archivePath = join(directory, "history-archive.jsonl");
const runId = "run-1";
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const sequenceOf = (cursor: string): number =>
  JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")).sequence;

const manager = new SessionManager(root);
const created = manager.create(root, "fixture-model", "fixture", id);
let owner: string | undefined;
let writer: SessionOutputJournal | undefined;
const inputs: { event: FoldEvent; ordinal: number }[] = [];
function append(event: Record<string, unknown>): number {
  const run = event.runId as string;
  if (!writer || run !== owner) {
    owner = run;
    manager.startSessionRun(created.state, run);
    writer = new SessionOutputJournal(root, id, run);
  }
  const ordinal = sequenceOf(writer.append(event as StreamEvent));
  inputs.push({ event: event as FoldEvent, ordinal });
  return ordinal;
}
const manifest = () =>
  JSON.parse(fs.readFileSync(join(directory, "output-journal-segments.json"), "utf8")).manifest;

const fileBytes = Buffer.from("SYNTHETIC-FILE-CONTENT");
const sha256 = new Bun.CryptoHasher("sha256").update(fileBytes).digest("hex");
const attachment = {
  attachmentId: "att_" + sha256.slice(0, 16) + "_11111111-1111-1111-1111-111111111111",
  leaf: sha256.slice(0, 16) + "-report.pdf",
  sha256,
  name: "report.pdf",
  mime: "application/pdf",
  size: fileBytes.length,
};
const prefix: Record<string, unknown>[] = [
  { type: "session_started", sessionId: id, promptTokens: 0, runId, timestamp: 1000 },
  {
    ...outputUserMessage(
      {
        content: "<attached-file>/fixture/MODEL-ONLY</attached-file>",
        clientMessageId: "attached",
        historyAttachments: { text: "recorded attachment", files: [attachment] },
      },
      id,
      "/fixture",
    ),
    runId,
  },
  { type: "stream_request_start", turnNumber: 1, messageId: "m1", runId },
  { type: "text_delta", text: "Half an ans", runId },
  { type: "tool_use_start", toolCall: { id: "call-x", toolName: "Read", args: {} }, runId },
  { type: "tombstone", messageId: "m1", runId },
  { type: "tombstone", messageId: "call-x", runId },
  { type: "stream_request_start", turnNumber: 1, messageId: "m2", runId },
  {
    type: "tool_use_start",
    toolCall: { id: "call-late", toolName: "Bash", args: { command: "sleep" } },
    runId,
  },
  { type: "tool_use_start", toolCall: { id: "call-done", toolName: "Read", args: {} }, runId },
  { type: "tool_result", result: { id: "call-done", toolName: "Read", result: "early" }, runId },
  { type: "text_delta", text: "Split pair A\ud83d", runId },
  { type: "text_delta", text: "\ude00 then 中文", runId },
];
/** About 14 MiB of records in two-byte characters: every one seals the segment before it. */
const bulk = (lead = "") => ({ type: "text_delta", text: lead + "é".repeat(5_500_000), runId });

const v2 = (name: string) => join(dir, name);
const open = (name: string, options?: SessionHistoryOptions) =>
  new SessionHistoryIndex(v2(name), root, options);
function projected(index: SessionHistoryIndex) {
  const result = index.project(id);
  if (result.status !== "ok") throw new Error(`${result.status}: ${result.reason}`);
  return result;
}
function stored(name: string) {
  const db = sqliteDriver()!(join(v2(name), SESSION_HISTORY_FILE), true);
  try {
    const snapshot = createFoldSnapshot();
    const all = (table: string) =>
      db.all<Record<string, any>>(`SELECT * FROM ${table} WHERE sessionId = ?`, [id]);
    for (const row of all("turns")) snapshot.turns[row.turnId] = historyTurnOf(row);
    const items = all("items");
    for (const row of items) (snapshot.items[row.turnId] ??= {})[row.itemId] = historyItemOf(row);
    snapshot.removed = all("removed_items").map(({ turnId, itemId, removedOrdinal }) => ({
      turnId,
      itemId,
      removedOrdinal,
    }));
    return { snapshot, items, state: all("projection_state")[0] };
  } finally {
    db.close();
  }
}
/** Every event folded once into memory, straight from what was appended. */
function direct() {
  const state = createFoldState(id);
  const snapshot = createFoldSnapshot();
  for (const input of inputs) applyFoldOps(snapshot, foldHistoryEvent(state, input).ops);
  return { snapshot, state };
}
const filled = (items: FoldSnapshot["items"]) =>
  Object.fromEntries(Object.entries(items).filter(([, bucket]) => Object.keys(bucket).length));
function expectDirect(name: string, reference = direct()) {
  const actual = stored(name);
  expect(plain(listTurns(actual.snapshot))).toEqual(plain(listTurns(reference.snapshot)));
  expect(plain(filled(actual.snapshot.items))).toEqual(plain(filled(reference.snapshot.items)));
  expect(actual.snapshot.removed).toEqual(reference.snapshot.removed);
  expect(parseFoldState(actual.state.foldState, id)).toEqual(plain(reference.state));
  expect(actual.state.nextSequence - 1).toBe(inputs.at(-1)!.ordinal);
  return actual;
}
const restored = () => {
  const restore = restoreOutputHistoryArchive(root, id, () => {});
  if (restore.status !== "ok") throw new Error(restore.reason);
  return restore;
};
let lateResult = 0;
let late: { from: OutputStreamEvent["from"]; through: OutputStreamEvent["through"] };

test("an index that keeps up never rereads or rebuilds while ranges are sealed and retired", () => {
  for (const event of prefix) append(event);
  const keptUp = open("kept-up", { batchEvents: 2 });
  const stale = open("stale");
  try {
    projected(stale);
    let read = projected(keptUp);
    expect(read.rebuilt).toBe(true);
    const { incarnation, watermark: since } = read;
    const pages = new SessionHistoryPages(keptUp);
    const poll = (position: number | string, limit: number) =>
      pages.changes(
        { hostId: "host", sessionId: id, incarnation, since: position, limit },
        { hostId: "host", access: "reader" },
      );
    const first = poll(0, 1);
    if (first.status !== "ok" || first.result.reset || !first.result.more)
      throw Error("expected a cursor");
    const retired = () =>
      fs.existsSync(join(directory, "output-journal-segments.json")) && manifest().floor.sequence;
    for (let n = 0; n < 30 && !retired(); n++) {
      append(bulk(n ? "" : "😀"));
      const before = read.head.offset;
      read = projected(keptUp);
      // Each step costs the new records only, through every seal and the retirement.
      expect(read).toMatchObject({ rebuilt: false, incarnation, events: 1 });
      expect(read.bytesRead).toBe(read.head.offset - before);
    }
    const floor = manifest().floor;
    expect(floor.sequence).toBeGreaterThan(prefix.length);
    expect(read.floor).toEqual(floor);
    // A result for a tool whose call is already archived, then a second turn.
    lateResult = append({
      type: "tool_result",
      result: { id: "call-late", toolName: "Bash", result: "late output" },
      runId,
    });
    append({ type: "text_delta", text: " tail", runId });
    append({ type: "turn_complete", reason: "completed", runId });
    append({ type: "session_started", sessionId: id, promptTokens: 0, runId: "run-2" });
    append({ type: "session_user_message", text: "after", runId: "run-2", clientMessageId: "c-2" });
    append({ type: "turn_complete", reason: "completed", runId: "run-2" });
    read = projected(keptUp);
    expect(read).toMatchObject({ rebuilt: false, events: 6, archiveBatches: 0 });
    for (const position of [since, first.result.next]) {
      const result = poll(position, 500);
      if (result.status !== "ok" || result.result.reset) throw Error("expected retained changes");
      expect(result.result.next).toBe(read.watermark);
      expect(result.result.items.find((i) => i.itemId === "call-late")).toMatchObject({
        updatedOrdinal: lateResult,
        status: "completed",
      });
    }
    const actual = expectDirect("kept-up");

    // The retired length is known without reading the archive, and is what a restore reports.
    const restore = restored();
    expect(read.archivedThrough).toBe(restore.archivedThrough);
    expect(actual.state.archivedThrough).toBe(restore.archivedThrough);
    expect(restore.archivedThrough).toBeGreaterThan(0);
    expect(restore.archivedThrough).toBeLessThan(fs.statSync(archivePath).size);

    // Rows projected from records that are gone now: the index tells which details remain.
    const row = (itemId: string) => actual.items.find((item) => item.itemId === itemId)!;
    for (const itemId of ["attached", "call-done"]) {
      expect(JSON.parse(row(itemId).detailThrough).sequence).toBeLessThan(floor.sequence);
      expect(keptUp.locateDetail(id, runId, itemId)).toEqual({ status: "archived" });
    }
    expect(keptUp.attachmentRefs(id, runId, "attached")).toEqual([attachment]);
    const located = keptUp.locateDetail(id, runId, "call-late");
    expect(JSON.parse(row("call-late").detailFrom).sequence).toBeLessThan(floor.sequence);
    expect(located).toMatchObject({ status: "retained", partial: true, from: floor });
    if (located.status !== "retained") throw new Error("unreachable");
    expect(located.through.sequence).toBe(lateResult);
    late = { from: located.from, through: located.through };
    // The long reply was appended across every segment in multi-byte text: one bounded item.
    const reply = actual.items.find(
      (item) => item.type === "agentMessage" && item.json.includes("Split pair A"),
    )!;
    const text = JSON.parse(reply.json).text;
    expect(text.truncated).toBe(true);
    expect(Buffer.byteLength(text.text)).toBeLessThanOrEqual(64 * 1024);
    expect(text.text.startsWith("Split pair A😀 then 中文😀é")).toBe(true);
    expect(text.totalLength).toBeGreaterThan(150_000_000);
  } finally {
    keptUp.close();
    stale.close();
  }
});

test("an empty index restores the archived prefix, then the retained journal", () => {
  let begins = 0;
  const driver = () => {
    const openDatabase = sqliteDriver()!;
    return (file: string, readOnly?: boolean): StorageDatabase => {
      const db = openDatabase(file, readOnly);
      const exec = db.exec.bind(db);
      db.exec = (sql) => {
        if (sql.startsWith("BEGIN")) begins++;
        exec(sql);
      };
      return db;
    };
  };
  const index = open("empty", { driver, batchEvents: 2 });
  try {
    begins = 0;
    const read = projected(index);
    const restore = restored();
    expect(read).toMatchObject({
      rebuilt: true,
      floor: restore.floor,
      archivedThrough: restore.archivedThrough,
      archiveBatches: restore.batches,
    });
    expect(read.archiveBatches).toBeGreaterThan(prefix.length - 4);
    // The archive went in as several bounded transactions, the journal after it likewise.
    expect(begins).toBeGreaterThan(read.archiveBatches / 2 + read.batches);
    expect(read.bytesRead).toBe(read.head.offset - read.floor.offset);
    const actual = expectDirect("empty");
    // The same rows as the index that projected every record while it was still there.
    const keptUp = stored("kept-up");
    expect(actual.snapshot).toEqual(keptUp.snapshot);
    expect(actual.state.foldState).toBe(keptUp.state.foldState);
    expect(actual.state).toMatchObject({
      incarnation: keptUp.state.incarnation,
      archivedThrough: keptUp.state.archivedThrough,
      nextOffset: keptUp.state.nextOffset,
      hash: keptUp.state.hash,
    });

    // Archived items have no range; the private file reference came back from the archive.
    const row = (itemId: string) => actual.items.find((item) => item.itemId === itemId)!;
    for (const itemId of ["attached", "call-done"]) {
      expect(row(itemId)).toMatchObject({ detailFrom: null, detailThrough: null });
      expect(index.locateDetail(id, runId, itemId)).toEqual({ status: "archived" });
    }
    expect(index.attachmentRefs(id, runId, "attached")).toEqual([attachment]);
    expect(row("attached").json).not.toContain(attachment.leaf);
    // The late result is located exactly, though its call is only in the archive.
    const located = index.locateDetail(id, runId, "call-late");
    expect(located).toMatchObject({ status: "retained", partial: true, through: late.through });
    if (located.status !== "retained") throw new Error("unreachable");
    expect(located.from.sequence).toBe(lateResult - 1);
    const events: OutputStreamEvent[] = [];
    expect(index.readDetail(id, runId, "call-late", (entry) => events.push(entry)).status).toBe(
      "ok",
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({ type: "tool_result", result: { id: "call-late" } });
    // An item of the second turn, written after the retirement, is whole.
    expect(index.locateDetail(id, "run-2", "c-2")).toMatchObject({
      status: "retained",
      partial: false,
    });
  } finally {
    index.close();
  }
});

test("a stale position behind the floor restarts; an interrupted rebuild is never continued", () => {
  const control = { countdown: 0 };
  const driver = () => {
    const openDatabase = sqliteDriver()!;
    return (file: string, readOnly?: boolean): StorageDatabase => {
      const db = openDatabase(file, readOnly);
      const run = db.run.bind(db);
      db.run = (sql, params) => {
        if (control.countdown && --control.countdown === 0) throw new Error("process ended");
        run(sql, params);
      };
      return db;
    };
  };
  // This index was projected before anything was retired and not since.
  const before = stored("stale");
  expect(before.state.nextSequence - 1).toBe(prefix.length);
  let index = open("stale", { driver, batchEvents: 2 });
  try {
    // The process dies while archived operations are being written.
    control.countdown = 14;
    expect(() => index.project(id)).toThrow("process ended");
    const interrupted = stored("stale");
    expect(interrupted.state.incarnation).toBe("pending:" + before.state.incarnation);
    expect(interrupted.items.length).toBeGreaterThan(0);
    index.close();
    // The marked rows are dropped, not continued, and never reported as a projection.
    index = open("stale", { batchEvents: 64 });
    const read = projected(index);
    expect(read).toMatchObject({ rebuilt: true, incarnation: before.state.incarnation });
    expect(read.archiveBatches).toBe(restored().batches);
    const actual = expectDirect("stale");
    expect(actual.snapshot).toEqual(stored("empty").snapshot);
    expect(actual.items.map((item) => [item.itemId, item.detailFrom, item.detailThrough])).toEqual(
      stored("empty").items.map((item) => [item.itemId, item.detailFrom, item.detailThrough]),
    );
  } finally {
    index.close();
  }
});

test("a damaged archive fails the rebuild and leaves no rows behind", () => {
  const bytes = fs.readFileSync(archivePath);
  const at = bytes.indexOf("recorded attachment");
  expect(at).toBeGreaterThan(0);
  const write = (value: number) => {
    const fd = fs.openSync(archivePath, "r+");
    try {
      fs.writeSync(fd, Buffer.from([value]), 0, 1, at);
    } finally {
      fs.closeSync(fd);
    }
  };
  write(bytes[at]! ^ 1);
  const index = open("damaged", { batchEvents: 2 });
  try {
    const failed = index.project(id);
    expect(failed.status).toBe("damaged");
    // Batches were written before the archive failed its proof: none of them stays.
    const left = stored("damaged");
    expect(left.items).toEqual([]);
    expect(Object.keys(left.snapshot.turns)).toEqual([]);
    expect(left.state).toBeUndefined();
    expect(index.locateDetail(id, runId, "attached").status).toBe("damaged");
    write(bytes[at]!);
    expect(projected(index).rebuilt).toBe(true);
    expectDirect("damaged");
  } finally {
    write(bytes[at]!);
    index.close();
  }
});
