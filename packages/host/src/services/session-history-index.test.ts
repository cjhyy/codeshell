import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import {
  foldHistoryEvent,
  outputUserMessage,
  readPublishedOutputStream,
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
import { SessionHistoryIndex, type SessionHistoryOptions } from "./session-history-index.js";
import { historyItemOf, historyTurnOf, SESSION_HISTORY_FILE } from "./session-history-store.js";

// Sanitized recordings and synthetic placeholders only: no real paths, prompts or usage figures.
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const pool: { runtime: string; scenes: string[]; events: FoldEvent[] }[] = JSON.parse(
  fs.readFileSync(
    fileURLToPath(new URL("../../../../tests/fixtures/session-v2/recorded.json", import.meta.url)),
    "utf8",
  ),
);
const sample = (scene: string) => pool.find((entry) => entry.scenes.includes(scene))!.events;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const key = (turnId: string, itemId: string) => JSON.stringify([turnId, itemId]);

function home() {
  const dir = fs.mkdtempSync(join(tmpdir(), "codeshell-history-index-"));
  directories.push(dir);
  const root = join(dir, "sessions");
  fs.mkdirSync(root);
  return { dir, root, v2: join(dir, "session-v2") };
}
type Home = ReturnType<typeof home>;

/** Publishes through the real writer; each run is its own owner, runless events a Host producer. */
function session(h: Home, id: string) {
  const manager = new SessionManager(h.root);
  const created = manager.create(h.root, "fixture-model", "fixture", id);
  let owner: string | undefined;
  let writer: SessionOutputJournal | undefined;
  const s = {
    id,
    directory: join(h.root, id),
    journal: join(h.root, id, "output-journal.jsonl"),
    append(event: Record<string, unknown>): void {
      const runId = event.runId as string | undefined;
      if (!writer || runId !== owner) {
        owner = runId;
        if (runId !== undefined) manager.startSessionRun(created.state, runId);
        writer = new SessionOutputJournal(h.root, id, runId ?? { kind: "host", id: "fixture" });
      }
      writer.append(event as StreamEvent);
    },
    write(events: readonly object[]): void {
      for (const event of events) s.append(event as Record<string, unknown>);
    },
    payloadFiles: () =>
      fs
        .readdirSync(s.directory)
        .filter((name) => name === "output-journal.jsonl" || name.startsWith("output-segment-"))
        .map((name) => join(s.directory, name)),
  };
  return s;
}
type Session = ReturnType<typeof session>;

interface Detail {
  from: OutputStreamEvent["from"] & { partial?: true };
  through: OutputStreamEvent["through"];
}
/**
 * The reference: the journal read from its start and folded into one
 * in-memory snapshot. Detail ranges and private file references follow the
 * rule the index documents, applied to that snapshot instead of to SQL rows.
 */
function direct(h: Home, id: string) {
  const state = createFoldState(id);
  const snapshot = createFoldSnapshot();
  const detail = new Map<string, Detail>();
  const refs = new Map<string, unknown[]>();
  const events: OutputStreamEvent[] = [];
  /** Which kinds of operation this Session really exercised. */
  const seen = new Set<string>();
  const read = readPublishedOutputStream(h.root, id, {}, (entry) => {
    events.push(entry);
    const { ops, attachmentRefs } = foldHistoryEvent(state, {
      event: entry.event,
      ordinal: entry.through.sequence,
    });
    for (const op of ops) {
      const keys: [string, string][] =
        op.op === "upsertItem"
          ? [[op.item.turnId, op.item.itemId]]
          : op.op === "removeItems"
            ? op.itemIds.map((itemId): [string, string] => [op.turnId, itemId])
            : op.op === "patchItem" || op.op === "appendItem"
              ? [[op.turnId, op.itemId]]
              : [];
      const before = keys.map(([turnId, itemId]) => snapshot.items[turnId]?.[itemId]);
      if (op.op === "upsertItem") {
        const [[turnId, itemId]] = keys as [[string, string]];
        if (before[0]) seen.add("upsert of an existing item");
        if (op.item.parentItemId !== undefined) seen.add("child item");
        if (snapshot.removed.some((gone) => gone.turnId === turnId && gone.itemId === itemId))
          seen.add("removed id used again");
      } else if (op.op === "patchItem") {
        if (op.clear?.length) seen.add("patch clearing fields");
        if (op.receiptFrom) seen.add("receipt moved to its owner");
      } else if (op.op === "appendItem") seen.add("text append");
      else if (op.op === "removeItems") seen.add("removal");
      if (keys.length && snapshot.turns[keys[0]![0]]?.status !== "inProgress")
        seen.add("event for a turn that already ended");
      applyFoldOps(snapshot, [op]);
      for (const [index, [turnId, itemId]] of keys.entries()) {
        const now = snapshot.items[turnId]?.[itemId];
        const id = key(turnId, itemId);
        if (now === before[index]) continue;
        if (!now) {
          detail.delete(id);
          refs.delete(id);
        } else if (op.op === "upsertItem") {
          detail.set(id, { from: entry.from, through: entry.through });
          const owned = attachmentRefs.filter(
            (ref) => ref.turnId === turnId && ref.itemId === itemId,
          );
          if (owned.length)
            refs.set(
              id,
              owned.map((ref) => ref.file),
            );
          else refs.delete(id);
        } else {
          let from = detail.get(id)?.from ?? { ...entry.from, partial: true as const };
          const receipt = op.op === "patchItem" && op.receiptFrom;
          const other = receipt && detail.get(key(receipt.turnId, receipt.itemId));
          if (other && other.from.sequence < from.sequence) from = other.from;
          detail.set(id, { from, through: entry.through });
        }
      }
    }
  });
  if (read.status !== "ok") throw new Error(`reference read ${read.status}: ${read.reason}`);
  return { snapshot, state, detail, refs, events, read, seen };
}

/** Everything the index stored for one Session, through a separate read-only connection. */
function stored(h: Home, id: string) {
  const db = sqliteDriver()!(join(h.v2, SESSION_HISTORY_FILE), true);
  try {
    const snapshot = createFoldSnapshot();
    const detail = new Map<string, Detail>();
    const refs = new Map<string, unknown[]>();
    const all = (table: string) =>
      db.all<Record<string, any>>(`SELECT * FROM ${table} WHERE sessionId = ?`, [id]);
    for (const row of all("turns")) snapshot.turns[row.turnId] = historyTurnOf(row);
    const items = all("items");
    for (const row of items) {
      const item = historyItemOf(row);
      (snapshot.items[row.turnId] ??= {})[row.itemId] = item;
      const id = key(row.turnId, row.itemId);
      expect(row.detailFrom === null).toBe(row.detailThrough === null);
      if (row.detailFrom !== null) {
        const { sources, sourceHash, ...from } = JSON.parse(row.detailFrom);
        const through = JSON.parse(row.detailThrough);
        detail.set(id, { from, through });
        // All old position checks below compare the whole physical cursor.
        // Check the additional private selectors independently against the item.
        const expected = ["text", "args", "command", "result", "error", "action"].filter(
          (field) =>
            (item as Record<string, any>)[field]?.truncated &&
            !("withheld" in item && item.withheld && ["result", "error"].includes(field)),
        );
        if (
          item.type === "fileChange" &&
          item.files?.some((file) => file.diffDeferred || file.diff?.truncated)
        )
          expected.push("diff");
        if (!expected.length) {
          expect(sources).toBeUndefined();
          expect(sourceHash).toBeUndefined();
        } else {
          expect(sourceHash).toMatch(/^[A-Za-z0-9_-]{22}$/);
          expect(Object.keys(sources).sort()).toEqual(expected.sort());
          for (const field of expected) {
            const source = sources[field];
            if ("at" in source) {
              expect(source.at).toBeGreaterThan(from.sequence);
              expect(source.at).toBeLessThanOrEqual(through.sequence);
            } else {
              expect(field).toBe("text");
              expect(source.runs.length).toBeGreaterThan(0);
              expect(source.runs[0][0]).toBeGreaterThanOrEqual(from.sequence);
              expect(source.runs.at(-1)[1]).toBeLessThanOrEqual(through.sequence);
            }
          }
        }
      }
      if (row.attachmentRefs !== null) refs.set(id, JSON.parse(row.attachmentRefs));
    }
    snapshot.removed = all("removed_items").map(({ turnId, itemId, removedOrdinal }) => ({
      turnId,
      itemId,
      removedOrdinal,
    }));
    const [state] = all("projection_state");
    return { snapshot, detail, refs, state, items };
  } finally {
    db.close();
  }
}

const removedOrder = (removed: FoldSnapshot["removed"]) =>
  [...removed].sort((a, b) => (key(a.turnId, a.itemId) < key(b.turnId, b.itemId) ? -1 : 1));
const filled = (items: FoldSnapshot["items"]) =>
  Object.fromEntries(Object.entries(items).filter(([, bucket]) => Object.keys(bucket).length));

/** Rows, order, removals, fold state, positions, detail ranges and file references. */
function expectProjected(h: Home, id: string, reference = direct(h, id)) {
  const actual = stored(h, id);
  expect(plain(listTurns(actual.snapshot))).toEqual(plain(listTurns(reference.snapshot)));
  expect(plain(filled(actual.snapshot.items))).toEqual(plain(filled(reference.snapshot.items)));
  expect(removedOrder(actual.snapshot.removed)).toEqual(removedOrder(reference.snapshot.removed));
  expect(parseFoldState(actual.state.foldState, id)).toEqual(plain(reference.state));
  const head = reference.read.next;
  expect(actual.state).toMatchObject({
    incarnation: reference.read.incarnation,
    nextSequence: head.sequence + 1,
    nextOffset: head.offset,
    hash: head.hash,
  });
  expect(Object.fromEntries(actual.detail)).toEqual(Object.fromEntries(reference.detail));
  expect(Object.fromEntries(actual.refs)).toEqual(plain(Object.fromEntries(reference.refs)));
  return { actual, reference };
}

function open(h: Home, options?: SessionHistoryOptions) {
  return new SessionHistoryIndex(h.v2, h.root, options);
}
function projected(index: SessionHistoryIndex, id: string) {
  const result = index.project(id);
  if (result.status !== "ok") throw new Error(`${result.status}: ${result.reason}`);
  return result;
}

/** Bytes actually read from the journal payload files. */
function measure<T>(s: Session, run: () => T): { value: T; bytes: number } {
  const inodes = new Set(s.payloadFiles().map((path) => fs.statSync(path).ino));
  const read = fs.readSync;
  let bytes = 0;
  const spy = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
    const n = (read as any)(...args);
    if (inodes.has(fs.fstatSync(args[0]).ino)) bytes += n;
    return n;
  }) as typeof fs.readSync);
  try {
    return { value: run(), bytes };
  } finally {
    spy.mockRestore();
  }
}

test("the index refuses to open without SQLite", () => {
  const h = home();
  expect(() => open(h, { driver: () => undefined })).toThrow("SQLite");
  expect(fs.existsSync(join(h.v2, SESSION_HISTORY_FILE))).toBe(false);
});

for (const option of ["batchEvents", "batchBytes"] as const) {
  test(`${option} must be a positive safe integer before the file is opened`, () => {
    const h = home();
    for (const value of [0, -1, NaN, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, null, "2"]) {
      expect(() => open(h, { [option]: value }).close()).toThrow(RangeError);
      expect(fs.existsSync(join(h.v2, SESSION_HISTORY_FILE))).toBe(false);
    }
    open(h, { [option]: Number.MAX_SAFE_INTEGER }).close();
  });
}

test("the file holds exactly the planned tables and indexes", () => {
  const h = home();
  open(h).close();
  const db = sqliteDriver()!(join(h.v2, SESSION_HISTORY_FILE), true);
  try {
    const columns = (table: string) =>
      db
        .all<{ name: string; type: string; notnull: number; pk: number }>(
          `PRAGMA table_info(${table})`,
        )
        .map(({ name, type, notnull, pk }) => [name, type, notnull ? "NOT NULL" : "", pk].join(" "))
        .map((column) => column.replace(/\s+/g, " ").trim());
    const T = "TEXT",
      N = "INTEGER";
    const column = (names: string, type: string, required = false, pk = 0) =>
      names.split(" ").map((name) => `${name} ${type}${required ? " NOT NULL" : ""} ${pk}`);
    expect(columns("turns")).toEqual([
      "sessionId TEXT NOT NULL 1",
      "turnId TEXT NOT NULL 2",
      ...column("ordinal", N, true),
      ...column("endOrdinal", N),
      ...column("updatedOrdinal", N, true),
      ...column("status", T, true),
      ...column("reason completionKind error", T),
      ...column("startedAt completedAt durationMs", N),
      ...column("trigger wakeWorkIds firstUserItemId finalAgentItemId usage stats", T),
    ]);
    expect(columns("items")).toEqual([
      "sessionId TEXT NOT NULL 1",
      "turnId TEXT NOT NULL 2",
      "itemId TEXT NOT NULL 3",
      ...column("parentItemId", T),
      ...column("ordinal ordinalInFrame updatedOrdinal", N, true),
      ...column("type status json", T, true),
      ...column("detailFrom detailThrough attachmentRefs", T),
      ...column("startedAt completedAt", N),
    ]);
    expect(columns("removed_items")).toEqual([
      "sessionId TEXT NOT NULL 1",
      "turnId TEXT NOT NULL 2",
      "itemId TEXT NOT NULL 3",
      ...column("removedOrdinal", N, true),
    ]);
    expect(columns("projection_state")).toEqual([
      "sessionId TEXT 1",
      ...column("incarnation", T, true),
      ...column("archivedThrough nextSequence nextOffset", N, true),
      ...column("hash foldState", T, true),
    ]);
    const indexes = db
      .all<{
        name: string;
        sql: string;
      }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
      )
      .map(({ sql }) => sql.replace(/\s+/g, " ").replace(/^CREATE INDEX /, ""));
    expect(indexes).toEqual([
      "items_activity ON items(sessionId,updatedOrdinal,ordinal,ordinalInFrame,turnId,itemId) WHERE completedAt IS NOT NULL OR startedAt IS NOT NULL",
      "items_changes ON items(sessionId, updatedOrdinal, turnId, itemId)",
      "items_conversation ON items(sessionId,turnId,ordinal,ordinalInFrame,itemId) WHERE type IN ('userMessage','agentMessage') AND parentItemId IS NULL",
      "items_first_user ON items(sessionId,ordinal,ordinalInFrame,itemId,turnId) WHERE type='userMessage' AND parentItemId IS NULL",
      "items_page ON items(sessionId, turnId, parentItemId, ordinal, ordinalInFrame, itemId)",
      "items_session_page ON items(sessionId, parentItemId, ordinal, ordinalInFrame, itemId)",
      "items_sub_agents ON items(sessionId,parentItemId,ordinal,ordinalInFrame,itemId) WHERE type='subAgent'",
      "items_summary_pending_v2 ON items(sessionId, turnId, ordinal, ordinalInFrame, itemId) WHERE (type IN ('question', 'approval') AND status = 'waiting') OR (type = 'question' AND status = 'inProgress') OR (type = 'notice' AND parentItemId IS NULL AND json_extract(json, '$.level') = 'error')",
      "items_summary_reply ON items(sessionId, turnId, parentItemId, type, ordinal, ordinalInFrame, itemId) WHERE type = 'agentMessage' AND parentItemId IS NULL",
      "removed_changes ON removed_items(sessionId, removedOrdinal, turnId, itemId)",
      "turns_changes ON turns(sessionId, updatedOrdinal, turnId)",
      "turns_page ON turns(sessionId, ordinal, turnId)",
    ]);
    expect(
      db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"),
    ).toHaveLength(6);
  } finally {
    db.close();
  }
});

const SECRET = "SENSITIVE-PLAINTEXT";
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
/** A turn with a private file, a revoked request, a hidden result, a late tool and one multi-block frame. */
function scripted(id: string): Record<string, unknown>[] {
  const runId = "run-1";
  const next = "run-2";
  return [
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
    { type: "thinking_delta", text: "considering", runId },
    { type: "text_delta", text: "Half an ans", runId },
    { type: "tool_use_start", toolCall: { id: "call-x", toolName: "Read", args: {} }, runId },
    { type: "tombstone", messageId: "m1", runId },
    { type: "tombstone", messageId: "call-x", runId },
    { type: "stream_request_start", turnNumber: 1, messageId: "m2", runId },
    // The retry uses the revoked call id again.
    { type: "tool_use_start", toolCall: { id: "call-x", toolName: "Read", args: {} }, runId },
    {
      type: "tool_use_start",
      toolCall: { id: "call-x", toolName: "Read", args: { again: 1 } },
      runId,
    },
    { type: "tool_result", result: { id: "call-x", toolName: "Read", result: "retried" }, runId },
    { type: "text_delta", text: "Split pair A\ud83d", runId },
    { type: "text_delta", text: "\ude00 then 中文", runId },
    { type: "tool_use_start", toolCall: { id: "call-s", toolName: "Vault", args: {} }, runId },
    {
      type: "tool_result",
      result: {
        id: "call-s",
        toolName: "Vault",
        result: SECRET,
        sensitive: true,
        displayResult: "safe summary",
      },
      runId,
    },
    {
      type: "tool_use_start",
      toolCall: { id: "call-late", toolName: "Bash", args: { command: "sleep" } },
      runId,
    },
    {
      type: "tool_use_start",
      toolCall: { id: "call-big", toolName: "Bash", args: { command: "x".repeat(100_000) } },
      runId,
    },
    {
      type: "tool_result",
      result: { id: "call-big", toolName: "Bash", result: "é".repeat(90_000) },
      runId,
    },
    { type: "text_delta", text: "é中😀".repeat(40_000), runId },
    // A background command whose failure receipt is journaled before its registration.
    {
      type: "tool_use_start",
      toolCall: { id: "t", toolName: "Bash", args: {}, presentation: "commandExecution" },
      runId,
    },
    {
      type: "background_agent_completed",
      agentId: "w",
      description: "placeholder work",
      status: "failed",
      enqueuedAt: 9000,
      workKind: "shell",
      exitCode: 7,
      error: "failed",
    },
    {
      type: "background_work_started",
      workId: "w",
      toolCallId: "t",
      workKind: "shell",
      description: "task",
      background: true,
      runId,
    },
    {
      type: "tool_result",
      result: { id: "t", toolName: "Bash", result: "started", timestamp: 1 },
      runId,
    },
    { type: "turn_complete", reason: "completed", runId },
    { type: "session_started", sessionId: id, promptTokens: 0, runId: next, timestamp: 2000 },
    { type: "session_user_message", text: "second request", runId: next, clientMessageId: "c-2" },
    {
      type: "assistant_message",
      message: {
        role: "assistant",
        content: Array.from({ length: 12 }, (_, n) => ({ type: "text", text: "block " + n })),
      },
      itemSource: { channel: "fileTracker", itemId: "m" },
      runId: next,
    },
    // The first turn's tool only answers now, after another turn began.
    {
      type: "tool_result",
      result: { id: "call-late", toolName: "Bash", result: "late output" },
      runId,
    },
    { type: "turn_complete", reason: "completed", runId: next },
  ];
}

// The whole pool three ways: one batch, one event per batch, and projected while it is written.
for (const [mode, batchEvents] of [
  ["in one batch", 1_000],
  ["one event per batch", 1],
  ["while it is being written", 3],
] as const)
  test(`every recorded sample projects to the published head ${mode}`, () => {
    const h = home();
    // One shared file for all Sessions; a projection only touches the one it is asked for.
    const index = open(h, { batchEvents });
    let items = 0;
    const seen = new Set<string>();
    try {
      const cases = [...pool.map((entry) => entry.events), scripted(`sample-${pool.length}`)];
      for (const [position, events] of cases.entries()) {
        const s = session(h, `sample-${position}`);
        let result: ReturnType<typeof projected>;
        if (batchEvents === 3) {
          for (const [at, event] of events.entries()) {
            s.append(event as Record<string, unknown>);
            if (at % 4 === 0) projected(index, s.id);
          }
          result = projected(index, s.id);
          expect(result.rebuilt).toBe(false);
        } else {
          s.write(events);
          result = projected(index, s.id);
          expect(result.rebuilt).toBe(true);
          expect(result.batches).toBe(batchEvents === 1 ? result.events : 1);
        }
        const { actual, reference } = expectProjected(h, s.id);
        // Ignored events still advance the position; fragments stay one event.
        expect(result.watermark).toBe(reference.events.at(-1)!.through.sequence);
        expect(actual.state.nextSequence - 1).toBe(result.watermark);
        expect(result).toMatchObject({ archivedThrough: 0, head: reference.read.next });
        expect(result.floor.sequence).toBe(0);
        items += actual.items.length;
        for (const kind of reference.seen) seen.add(kind);
      }
      expect(items).toBeGreaterThan(100);
      expect([...seen].sort()).toEqual([
        "child item",
        "event for a turn that already ended",
        "patch clearing fields",
        "receipt moved to its owner",
        "removal",
        "removed id used again",
        "text append",
      ]);
    } finally {
      index.close();
    }
  });

test("detail ranges, private file references and hidden bodies stay with their own item", () => {
  const h = home();
  const index = open(h, { batchEvents: 2 });
  try {
    const sessions = [
      { s: session(h, "scripted"), events: scripted("scripted") },
      ...["turn-diff", "retry", "parallel", "agent-cross-turn", "large-result", "cc-receipt"].map(
        (scene) => ({ s: session(h, "scene-" + scene), events: sample(scene) }),
      ),
    ];
    for (const { s, events } of sessions) {
      s.write(events);
      const result = projected(index, s.id);
      const { actual, reference } = expectProjected(h, s.id);
      expect(actual.items.length).toBeGreaterThan(0);
      for (const row of actual.items) {
        // The public item carries display fields only.
        expect(row.json).not.toContain(attachment.leaf);
        expect(row.json).not.toContain(attachment.sha256);
        const located = index.locateDetail(s.id, row.turnId, row.itemId);
        expect(located).toMatchObject({
          status: "retained",
          incarnation: result.incarnation,
          from: JSON.parse(row.detailFrom),
          through: JSON.parse(row.detailThrough),
        });
        // The range is read back verified, and is exactly the item's own first and last event.
        const events: OutputStreamEvent[] = [];
        const read = index.readDetail(s.id, row.turnId, row.itemId, (entry) => events.push(entry));
        expect(read.status).toBe("ok");
        const { from, through } = reference.detail.get(key(row.turnId, row.itemId))!;
        expect(from.partial).toBeUndefined();
        expect(events[0]!.from).toEqual(from);
        expect(events.at(-1)!.through).toEqual(through);
        expect(events).toEqual(
          reference.events.filter(
            (entry) =>
              entry.from.sequence >= from.sequence && entry.through.sequence <= through.sequence,
          ),
        );
        expect(JSON.stringify(events)).not.toContain(SECRET);
      }
      expect(index.locateDetail(s.id, "no-turn", "no-item")).toEqual({ status: "missing" });
    }

    const { actual, reference } = expectProjected(h, "scripted");
    const row = (itemId: string) => actual.items.find((item) => item.itemId === itemId)!;
    const sequenceOf = (type: string, nth = 0) =>
      reference.events.filter((entry) => entry.event.type === type)[nth]!;
    // The user item owns its file privately; nothing else does.
    expect([...actual.refs.values()]).toEqual([[attachment]]);
    expect(JSON.parse(row("attached").json).attachments).toEqual([
      {
        attachmentId: attachment.attachmentId,
        name: "report.pdf",
        mime: "application/pdf",
        size: 22,
      },
    ]);
    expect(index.attachmentRefs("scripted", row("attached").turnId, "attached")).toEqual([
      attachment,
    ]);
    expect(index.attachmentRefs("scripted", row("call-late").turnId, "call-late")).toBeUndefined();
    // Revoked items are gone with their ranges; the retried reply is a new item.
    const removed = actual.snapshot.removed.map((entry) => entry.itemId);
    expect(removed).toHaveLength(3);
    expect(removed).toContain("w");
    // The retry reused the revoked call id: a row again, with a range of its own events only.
    expect(removed).not.toContain("call-x");
    expect(JSON.parse(row("call-x").detailFrom)).toEqual(sequenceOf("tool_use_start", 1).from);
    expect(JSON.parse(row("call-x").json).result.text).toBe("retried");
    // The receipt indexed under its work id moved to the command that owns it.
    expect(row("w")).toBeUndefined();
    expect(JSON.parse(row("t").json)).toMatchObject({ workId: "w", exitCode: 7, status: "failed" });
    // One item, two fields, two events a turn apart: the range spans both.
    const late = actual.detail.get(key(row("call-late").turnId, "call-late"))!;
    expect(late.from).toEqual(sequenceOf("tool_use_start", 4).from);
    expect(late.through).toEqual(reference.events.at(-2)!.through);
    expect(reference.events.at(-2)!.event).toMatchObject({ result: { id: "call-late" } });
    expect(row("call-late").turnId).toBe("run-1");
    // Twelve items of one frame share that frame, each in its own row and order.
    const blocks = actual.items.filter((item) => item.itemId.startsWith("m:block:"));
    expect(blocks).toHaveLength(12);
    for (const block of blocks) {
      expect(JSON.parse(block.detailFrom)).toEqual(sequenceOf("assistant_message").from);
      expect(JSON.parse(block.detailThrough)).toEqual(sequenceOf("assistant_message").through);
      expect(JSON.parse(block.json).text.text).toBe("block " + block.ordinalInFrame);
    }
    // Large fields are previews; the hidden body is nowhere in the file.
    for (const item of actual.items) expect(item.json.length).toBeLessThan(400_000);
    const big = JSON.parse(row("call-big").json);
    expect(big.args).toMatchObject({ truncated: true, totalLength: 100_014 });
    expect(big.result).toMatchObject({ truncated: true, totalLength: 180_000 });
    index.close();
    for (const name of fs.readdirSync(h.v2))
      expect(fs.readFileSync(join(h.v2, name)).includes(SECRET)).toBe(false);
    // Several files of one diff stay inside one item.
    const diff = stored(h, "scene-turn-diff").items.filter((item) => item.type === "fileChange");
    expect(diff.length).toBeGreaterThan(0);
  } finally {
    index.close();
  }
});

test("an item written again keeps its first position and restarts its detail range", () => {
  const h = home();
  const s = session(h, "replayed");
  const runId = "run-1";
  const message = (n: number, text = "message " + n) => ({
    type: "assistant_message",
    message: { role: "assistant", content: text },
    itemSource: { channel: "roomAgent", itemId: "external-" + n },
    runId,
  });
  // More finished external items than the fold remembers, then the first one once more.
  const events = [
    { type: "session_started", sessionId: s.id, promptTokens: 0, runId },
    ...Array.from({ length: 520 }, (_, n) => message(n)),
    message(0, "message 0, replayed"),
  ];
  s.write(events);
  const index = open(h, { batchEvents: 7 });
  try {
    projected(index, s.id);
    const { actual, reference } = expectProjected(h, s.id);
    expect([...reference.seen]).toContain("upsert of an existing item");
    const row = actual.items.find((item) => item.itemId === "external-0")!;
    const first = reference.events[1]!;
    const replay = reference.events.at(-1)!;
    expect(row).toMatchObject({
      ordinal: first.through.sequence,
      ordinalInFrame: 0,
      updatedOrdinal: replay.through.sequence,
    });
    expect(JSON.parse(row.json).text.text).toBe("message 0, replayed");
    // The replay wrote the whole item: its full content is that one event.
    expect(JSON.parse(row.detailFrom)).toEqual(replay.from);
    expect(JSON.parse(row.detailThrough)).toEqual(replay.through);
    // It is still listed first.
    const order = sqliteDriver()!(join(h.v2, SESSION_HISTORY_FILE), true);
    try {
      const [top] = order.all<{ itemId: string }>(
        "SELECT itemId FROM items WHERE sessionId = ? ORDER BY ordinal, ordinalInFrame, itemId LIMIT 1",
        [s.id],
      );
      expect(top!.itemId).toBe("external-0");
    } finally {
      order.close();
    }
  } finally {
    index.close();
  }
});

/** A real driver whose connection fails, or is copied as a power cut would leave it, at one write. */
function faulty(h: Home) {
  const control = {
    countdown: 0,
    writes: 0,
    begins: 0,
    crashCopy: undefined as string | undefined,
  };
  const driver = () => {
    const openDatabase = sqliteDriver()!;
    return (file: string, readOnly?: boolean): StorageDatabase => {
      const db = openDatabase(file, readOnly);
      const run = db.run.bind(db);
      const exec = db.exec.bind(db);
      db.exec = (sql) => {
        if (sql.startsWith("BEGIN")) control.begins++;
        exec(sql);
      };
      db.run = (sql, params) => {
        control.writes++;
        if (control.countdown && --control.countdown === 0) {
          if (!control.crashCopy) throw new Error("injected write failure");
          // Mid-transaction: the pages and rollback journal exactly as they are on disk now.
          fs.cpSync(h.v2, control.crashCopy, { recursive: true });
          control.crashCopy = undefined;
        }
        run(sql, params);
      };
      return db;
    };
  };
  return { control, driver };
}

test("a failed batch rolls back whole and the next projection continues correctly", () => {
  const h = home();
  const s = session(h, "faulted");
  const events = sample("agent");
  s.write(events.slice(0, 30));
  const { control, driver } = faulty(h);
  let index = open(h, { driver, batchEvents: 4 });
  try {
    projected(index, s.id);
    const before = stored(h, s.id);
    s.write(events.slice(30));
    const perRun = (() => {
      control.writes = 0;
      const probe = open({ ...h, v2: join(h.dir, "probe") }, { driver, batchEvents: 4 });
      try {
        projected(probe, s.id);
      } finally {
        probe.close();
      }
      return control.writes;
    })();
    expect(perRun).toBeGreaterThan(40);
    // Fail at several different writes inside different batches.
    for (const at of [1, 2, 7, 19, Math.floor(perRun / 3)]) {
      const committed = stored(h, s.id).state;
      control.countdown = at;
      expect(() => index.project(s.id)).toThrow("injected write failure");
      const after = stored(h, s.id);
      // Only whole batches were kept, each at an event boundary with its own fold state.
      expect(after.state.nextSequence).toBeGreaterThanOrEqual(committed.nextSequence);
      const partial = createFoldSnapshot();
      const state = createFoldState(s.id);
      for (const entry of direct(h, s.id).events)
        if (entry.through.sequence < after.state.nextSequence)
          applyFoldOps(
            partial,
            foldHistoryEvent(state, { event: entry.event, ordinal: entry.through.sequence }).ops,
          );
      expect(plain(listTurns(after.snapshot))).toEqual(plain(listTurns(partial)));
      expect(parseFoldState(after.state.foldState, s.id)).toEqual(plain(state));
      if (at === 1) expect(after.state).toEqual(before.state);
      // A reopened process continues from what was committed.
      index.close();
      index = open(h, { driver, batchEvents: 4 });
      if (at !== 19) continue;
      projected(index, s.id);
      expectProjected(h, s.id);
      s.write(sample("retry"));
    }
    projected(index, s.id);
    expectProjected(h, s.id);
  } finally {
    index.close();
  }
});

test("a power cut in the middle of a transaction leaves a file that recovers", () => {
  const h = home();
  const s = session(h, "power-cut");
  s.write(sample("agent"));
  for (const at of [3, 25, 60]) {
    const { control, driver } = faulty(h);
    fs.rmSync(h.v2, { recursive: true, force: true });
    const copy = join(h.dir, "cut-" + at);
    const index = open(h, { driver, batchEvents: 8 });
    try {
      control.crashCopy = copy;
      control.countdown = at;
      projected(index, s.id);
      expect(control.crashCopy).toBeUndefined();
    } finally {
      index.close();
    }
    // The copy is what a process killed at that write left behind.
    const crashed = { ...h, v2: copy };
    const reopened = open(crashed, { batchEvents: 8 });
    try {
      projected(reopened, s.id);
      expectProjected(crashed, s.id);
    } finally {
      reopened.close();
    }
  }
});

test("continuing costs only the new records: another process, a restart, the same watermark", () => {
  const h = home();
  const s = session(h, "costs");
  s.write(sample("agent"));
  s.append({ type: "text_delta", text: "x".repeat(300_000), runId: sample("agent")[0]!.runId });
  let index = open(h);
  try {
    const first = measure(s, () => projected(index, s.id));
    expect(first.value.bytesRead).toBe(first.value.head.offset - first.value.floor.offset);
    expect(first.value.rebuilt).toBe(true);

    // The same watermark again: no record is read, in this process or a new one.
    const idle = measure(s, () => projected(index, s.id));
    expect(idle.value).toMatchObject({ events: 0, bytesRead: 0, batches: 0, rebuilt: false });
    expect(idle.value.watermark).toBe(first.value.watermark);
    expect(idle.bytes).toBeLessThanOrEqual(4096);
    index.close();
    index = open(h);
    const restarted = measure(s, () => projected(index, s.id));
    expect(restarted.value).toMatchObject({ events: 0, bytesRead: 0, rebuilt: false });
    expect(restarted.bytes).toBeLessThanOrEqual(4096);

    // Another process appends through its own writer.
    const script = join(h.dir, "append.mjs");
    fs.writeFileSync(
      script,
      `import { SessionOutputJournal } from ${JSON.stringify(import.meta.resolve("@cjhyy/code-shell-core/internal"))};
const [root, id, count] = process.argv.slice(2);
const writer = new SessionOutputJournal(root, id, { kind: "host", id: "other-process" });
for (let i = 0; i < Number(count); i++)
  writer.append({ type: "error", error: "synthetic notice " + i + " " + "x".repeat(3000) });
`,
    );
    const appendElsewhere = (count: number) => {
      const size = fs.statSync(s.journal).size;
      const child = spawnSync(process.execPath, [script, h.root, s.id, String(count)], {
        encoding: "utf8",
      });
      expect(child.stderr).toBe("");
      expect(child.status).toBe(0);
      return fs.statSync(s.journal).size - size;
    };
    const added = appendElsewhere(5);
    expect(added).toBeGreaterThan(15_000);
    const grown = measure(s, () => projected(index, s.id));
    expect(grown.value).toMatchObject({ events: 5, bytesRead: added, rebuilt: false });
    expect(grown.bytes).toBeGreaterThanOrEqual(added);
    expect(grown.bytes).toBeLessThanOrEqual(added + 4096);
    expect(grown.bytes).toBeLessThan(first.value.bytesRead / 2);
    expectProjected(h, s.id);

    // After a restart the stored position is enough: again only the new bytes.
    const again = appendElsewhere(2);
    index.close();
    index = open(h);
    const resumed = measure(s, () => projected(index, s.id));
    expect(resumed.value).toMatchObject({ events: 2, bytesRead: again, rebuilt: false });
    expect(resumed.bytes).toBeLessThanOrEqual(again + 4096);

    // Half an append, then a complete record that was never published.
    const intact = fs.readFileSync(s.journal);
    for (const tail of ['{"version":2,"sequence":', '{"version":2,"sequence":1,"event":{}}\n']) {
      fs.appendFileSync(s.journal, tail);
      const held = measure(s, () => projected(index, s.id));
      expect(held.value).toMatchObject({ events: 0, bytesRead: 0 });
      expect(held.value.watermark).toBe(resumed.value.watermark);
      expect(held.bytes).toBeLessThanOrEqual(4096);
      fs.writeFileSync(s.journal, intact);
    }
    expectProjected(h, s.id);

    // The journal becomes segmented: same incarnation, and only the new bytes.
    const before = projected(index, s.id);
    const bulk = { type: "text_delta", text: "é".repeat(5_500_000), runId: "bulk-run" };
    s.write([{ type: "session_started", sessionId: s.id, promptTokens: 0, runId: "bulk-run" }]);
    for (let n = 0; n < 3; n++) s.append(bulk);
    expect(s.payloadFiles().length).toBeGreaterThan(2);
    const switched = measure(s, () => projected(index, s.id));
    expect(switched.value).toMatchObject({
      incarnation: before.incarnation,
      rebuilt: false,
      events: 4,
      archivedThrough: 0,
    });
    expect(switched.value.bytesRead).toBe(switched.value.head.offset - before.head.offset);
    expect(switched.bytes).toBeLessThanOrEqual(switched.value.bytesRead + 8192);
    expectProjected(h, s.id);
    // A sealed segment that disappears is damage, never a shorter history.
    const manifest = JSON.parse(
      fs.readFileSync(join(s.directory, "output-journal-segments.json"), "utf8"),
    ).manifest;
    const sealed = join(s.directory, manifest.segments.find((segment: any) => segment.end).name);
    s.append({ type: "text_delta", text: "after the loss", runId: "bulk-run" });
    const kept = stored(h, s.id).state;
    fs.renameSync(sealed, sealed + ".lost");
    expect(index.project(s.id).status).toBe("damaged");
    expect(stored(h, s.id).state).toEqual(kept);
    fs.renameSync(sealed + ".lost", sealed);
    expect(projected(index, s.id)).toMatchObject({ events: 1, rebuilt: false });
    // No reader ever wrote to the Session.
    const stamp = () =>
      fs.readdirSync(s.directory).map((name) => {
        const at = fs.statSync(join(s.directory, name), { bigint: true });
        return [name, at.size, at.mtimeNs, at.ctimeNs, at.ino].join(":");
      });
    const untouched = stamp();
    projected(index, s.id);
    index.locateDetail(s.id, "bulk-run", "none");
    expect(stamp()).toEqual(untouched);
  } finally {
    index.close();
  }
});

for (const file of ["output-journal.jsonl", "output-journal-head.json", "state.json"]) {
  test(`projection and detail refuse damaged ${file} without discarding verified rows`, () => {
    const h = home();
    const s = session(h, "source-damage");
    s.write(scripted(s.id).slice(0, 2));
    const index = open(h, { batchEvents: 1 });
    try {
      const before = projected(index, s.id);
      const committed = stored(h, s.id);
      s.append({ type: "text_delta", text: "last record", runId: "run-1" });
      const path = join(s.directory, file);
      const intact = fs.readFileSync(path);
      const damaged = file === "state.json" ? Buffer.from("null") : Buffer.from(intact);
      if (file !== "state.json") damaged[damaged.length - 2] = 0xff;
      fs.writeFileSync(path, damaged);
      const failure = index.project(s.id);
      expect(failure).toMatchObject({ status: "damaged", sessionId: s.id });
      expect(index.locateDetail(s.id, "run-1", "attached")).toMatchObject(failure);
      expect(index.attachmentRefs(s.id, "run-1", "attached")).toBeUndefined();
      expect(stored(h, s.id)).toEqual(committed);
      fs.writeFileSync(path, intact);
      expect(projected(index, s.id)).toMatchObject({
        rebuilt: false,
        events: 1,
        bytesRead: fs.statSync(s.journal).size - before.head.offset,
      });
      expect(index.locateDetail(s.id, "run-1", "attached").status).toBe("retained");
      expect(index.attachmentRefs(s.id, "run-1", "attached")).toEqual([attachment]);
      expectProjected(h, s.id);
    } finally {
      index.close();
    }
  });
}

test("damage, rollback or a replaced source never answers from old rows", () => {
  const h = home();
  const s = session(h, "damaged");
  const other = session(h, "bystander");
  other.write(sample("retry"));
  s.write(sample("agent").slice(0, 40));
  const index = open(h);
  try {
    projected(index, other.id);
    const good = projected(index, s.id);
    const committed = stored(h, s.id);
    const head = join(s.directory, "output-journal-head.json");
    const oldHead = fs.readFileSync(head);
    s.write(sample("agent").slice(40));
    const intact = fs.readFileSync(s.journal);
    const refused = (status: "damaged" | "unavailable" = "damaged") => {
      const result = index.project(s.id);
      expect(result.status).toBe(status);
      expect(index.locateDetail(s.id, "t", "i").status).toBe(status);
      expect(index.readDetail(s.id, "t", "i", () => {}).status).toBe(status);
      // Nothing was rebuilt, registered or advanced on a failed proof.
      expect(stored(h, s.id).state).toEqual(committed.state);
      return result;
    };
    const overwrite = (path: string, data: Buffer) => {
      const fd = fs.openSync(path, "r+");
      try {
        fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, data, 0, data.length, 0);
      } finally {
        fs.closeSync(fd);
      }
    };

    // A same-length edit in the suffix that was not projected yet.
    const edited = Buffer.from(intact);
    edited[good.head.offset + 200] ^= 1;
    overwrite(s.journal, edited);
    refused();
    overwrite(s.journal, intact);

    // Records of another Session, spliced in under this journal's name and inode.
    overwrite(s.journal, fs.readFileSync(other.journal));
    refused();
    overwrite(s.journal, intact);

    // Catch up, then present an older watermark: the index is ahead of it.
    projected(index, s.id);
    const ahead = stored(h, s.id).state;
    const newHead = fs.readFileSync(head);
    overwrite(head, oldHead);
    expect(index.project(s.id).status).toBe("damaged");
    expect(stored(h, s.id).state).toEqual(ahead);
    overwrite(head, newHead);
    expect(projected(index, s.id).events).toBe(0);

    // The same bytes under another inode are not this journal.
    fs.writeFileSync(s.journal + ".copy", intact);
    fs.renameSync(s.journal + ".copy", s.journal);
    const replaced = index.project(s.id);
    expect(["damaged", "unavailable"]).toContain(replaced.status);
    expect(stored(h, s.id).state).toEqual(ahead);
    expect(index.locateDetail(s.id, "t", "i")).toMatchObject({ status: replaced.status });

    // The other Session was never affected.
    expect(projected(index, other.id)).toMatchObject({ events: 0, rebuilt: false });
    expectProjected(h, other.id);
  } finally {
    index.close();
  }
});

test("a deleted index file and a trusted new Session identity rebuild from the source", () => {
  const h = home();
  const s = session(h, "rebuilt");
  const other = session(h, "bystander");
  s.write(sample("agent"));
  other.write(sample("retry"));
  let index = open(h);
  try {
    const first = projected(index, s.id);
    projected(index, other.id);
    const rows = stored(h, s.id);
    index.close();
    for (const name of fs.readdirSync(h.v2)) fs.rmSync(join(h.v2, name));
    index = open(h);
    const again = projected(index, s.id);
    expect(again).toMatchObject({
      rebuilt: true,
      incarnation: first.incarnation,
      watermark: first.watermark,
      bytesRead: first.bytesRead,
    });
    expect(stored(h, s.id)).toEqual(rows);
    projected(index, other.id);
    const bystander = stored(h, other.id);

    // The Session directory is deleted and created again under the same id.
    fs.rmSync(s.directory, { recursive: true });
    const fresh = session(h, s.id);
    // Before the new Session publishes anything, the old rows are not its history.
    expect(index.project(s.id).status).toBe("empty");
    expect(stored(h, s.id).items).toEqual([]);
    expect(stored(h, s.id).state).toBeUndefined();
    fresh.write(sample("parallel"));
    const renewed = projected(index, s.id);
    expect(renewed.rebuilt).toBe(true);
    expect(renewed.incarnation).not.toBe(first.incarnation);
    expectProjected(h, s.id);
    // Only that Session's rows were dropped.
    expect(stored(h, other.id)).toEqual(bystander);
    expect(projected(index, other.id)).toMatchObject({ events: 0, rebuilt: false });

    // An unknown Session is neither registered nor given rows.
    expect(index.project("never-created").status).toBe("unavailable");
    expect(stored(h, "never-created").state).toBeUndefined();
  } finally {
    index.close();
  }
});
