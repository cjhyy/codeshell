import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import {
  foldHistoryEvent,
  readPublishedOutputStream,
  restoreOutputHistoryArchive,
  SessionOutputJournal,
  type HistoryArchiveBatch,
  type OutputStreamEvent,
} from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  serializeFoldState,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionHistoryIndex, type SessionHistoryOptions } from "./session-history-index.js";
import {
  historyItemOf,
  historyTurnOf,
  readProjectionState,
  SESSION_HISTORY_FILE,
} from "./session-history-store.js";

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const id = "restored";
const runId = "run-1";
const bystander = "other";
function attachment(label: string) {
  const sha256 = createHash("sha256").update(label).digest("hex");
  const prefix = sha256.slice(0, 16);
  return {
    attachmentId: "att_" + prefix + "_11111111-1111-1111-1111-111111111111",
    leaf: prefix + "-" + label + ".pdf",
    name: "report.pdf",
    mime: "application/pdf",
    size: Buffer.byteLength(label),
    sha256,
  };
}

function fixture() {
  const home = fs.mkdtempSync(join(tmpdir(), "history-proof-"));
  homes.push(home);
  const root = join(home, "sessions");
  fs.mkdirSync(root);
  const directory = join(home, "session-v2");
  const manager = new SessionManager(root);
  const start = (sessionId: string) => {
    const session = manager.create(root, "fixture", "fixture", sessionId);
    manager.startSessionRun(session.state, runId);
    const writer = new SessionOutputJournal(root, sessionId, runId);
    writer.append({ type: "session_started", sessionId, promptTokens: 0, runId, timestamp: 1000 });
    return writer;
  };
  const writer = start(id);
  const journal = join(root, id, "output-journal.jsonl");
  const head = join(root, id, "output-journal-head.json");
  const save = () => ({ body: fs.readFileSync(journal), head: fs.readFileSync(head) });
  const restore = (pair: ReturnType<typeof save>) => {
    for (const [path, bytes] of [
      [journal, pair.body],
      [head, pair.head],
    ] as const) {
      const inode = fs.statSync(path).ino;
      fs.writeFileSync(path, bytes);
      expect(fs.statSync(path).ino).toBe(inode);
    }
  };
  const open = (options?: SessionHistoryOptions) =>
    new SessionHistoryIndex(directory, root, { batchEvents: 1, ...options });
  const inspect = <T>(read: (db: StorageDatabase) => T) => {
    const db = sqliteDriver()!(join(directory, SESSION_HISTORY_FILE), true);
    try {
      return read(db);
    } finally {
      db.close();
    }
  };
  return { root, directory, writer, start, save, restore, open, inspect };
}
type Fixture = ReturnType<typeof fixture>;

function fork(f: Fixture, files: boolean) {
  const base = f.save();
  const branch = (label: string) => {
    const writer = new SessionOutputJournal(f.root, id, runId);
    const text = label + " request";
    writer.append({
      type: "session_user_message",
      text,
      runId,
      clientMessageId: "m",
      ...(files && { historyAttachments: { text, files: [attachment(label)] } }),
    } as StreamEvent);
    for (const delta of ["first", "second"])
      writer.append({ type: "text_delta", text: delta, runId } as StreamEvent);
    expect(readPublishedOutputStream(f.root, id, {}, () => {})).toMatchObject({
      status: "ok",
      complete: true,
      events: 4,
    });
    return f.save();
  };
  const a = branch("A");
  f.restore(base);
  const b = branch("B");
  expect(a.body.length).toBe(b.body.length);
  expect(a.head.equals(b.head)).toBe(false);
  f.restore({ body: b.body, head: a.head });
  return a;
}

function expectRestored(f: Fixture, index: SessionHistoryIndex, files: boolean) {
  const expected = createFoldSnapshot();
  const state = createFoldState(id);
  const entries: OutputStreamEvent[] = [];
  const source = readPublishedOutputStream(f.root, id, {}, (entry) => {
    entries.push(entry);
    applyFoldOps(
      expected,
      foldHistoryEvent(state, {
        event: entry.event,
        ordinal: entry.through.sequence,
      }).ops,
    );
  });
  if (source.status !== "ok") throw new Error(source.reason);
  expect(index.project(id)).toMatchObject({ status: "ok", head: source.next, watermark: 4 });
  f.inspect((db) => {
    const actual = createFoldSnapshot();
    for (const row of db.all("SELECT * FROM turns WHERE sessionId = ?", [id])) {
      const turn = historyTurnOf(row);
      actual.turns[turn.turnId] = turn;
    }
    for (const row of db.all("SELECT * FROM items WHERE sessionId = ?", [id])) {
      const item = historyItemOf(row);
      (actual.items[item.turnId] ??= {})[item.itemId] = item;
    }
    expect(JSON.parse(JSON.stringify(actual))).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(readProjectionState(db, id)).toEqual({
      incarnation: source.incarnation,
      position: source.next,
      archivedThrough: 0,
      foldState: serializeFoldState(state),
    });
  });
  const detail: OutputStreamEvent[] = [];
  expect(index.readDetail(id, runId, "m", (entry) => detail.push(entry)).status).toBe("ok");
  expect(detail).toEqual([entries[1]!]);
  expect(detail[0]!.event).toMatchObject({ text: "A request" });
  expect(index.attachmentRefs(id, runId, "m")).toEqual(files ? [attachment("A")] : undefined);
  expect(index.project(id)).toMatchObject({ events: 0, bytesRead: 0, rebuilt: false });
}

for (const mode of ["incremental", "initial", "partial batch"] as const) {
  test(`a mixed journal and head fail after whole commits and recover on reopen (${mode})`, () => {
    const f = fixture();
    f.start(bystander);
    let index = f.open({ batchEvents: mode === "partial batch" ? 2 : 1 });
    try {
      const other = index.project(bystander);
      if (other.status !== "ok") throw new Error(other.reason);
      if (mode !== "initial") expect(index.project(id)).toMatchObject({ watermark: 1 });
      const files = mode !== "incremental";
      const a = fork(f, files);
      expect(index.project(id)).toMatchObject({
        status: "damaged",
        reason: "Output records do not end at the published boundary",
      });
      // The last whole batch reached disk before the proof failed. Reopen
      // immediately in the original incremental case, without another read.
      const checkpoint = f.inspect((db) => readProjectionState(db, id)!);
      expect(checkpoint.position.sequence).toBe(mode === "partial batch" ? 3 : 4);
      expect(checkpoint.incarnation.startsWith("pending:")).toBe(true);
      if (mode !== "incremental") {
        expect(index.locateDetail(id, runId, "m").status).toBe("damaged");
        const detail: OutputStreamEvent[] = [];
        expect(index.readDetail(id, runId, "m", (entry) => detail.push(entry)).status).toBe(
          "damaged",
        );
        expect(detail).toEqual([]);
      }
      index.close();
      f.restore(a);
      index = f.open();
      expectRestored(f, index, files);
      expect(index.project(bystander)).toEqual({
        ...other,
        rebuilt: false,
        events: 0,
        bytesRead: 0,
        batches: 0,
      });
    } finally {
      index.close();
    }
  });
}

test("an unverified user item cannot release its private attachment", () => {
  const f = fixture();
  const index = f.open();
  try {
    expect(index.project(id)).toMatchObject({ watermark: 1 });
    const a = fork(f, true);
    expect(index.project(id).status).toBe("damaged");
    expect(index.attachmentRefs(id, runId, "m")).toBeUndefined();
    f.restore(a);
    expectRestored(f, index, true);
  } finally {
    index.close();
  }
});

// Kill the actual projector after SQLite has committed a batch, before the
// stream can check the published hash or report any failure to its caller.
for (const nextSequence of [3, 5]) {
  test(`a process exit after committing sequence ${nextSequence - 1} cannot pin the wrong fork`, () => {
    const f = fixture();
    let index = f.open();
    expect(index.project(id)).toMatchObject({ watermark: 1 });
    index.close();
    const a = fork(f, true);
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        `
      import { SessionHistoryIndex } from ${JSON.stringify(import.meta.resolve("./session-history-index.ts"))};
      import { sqliteDriver } from ${JSON.stringify(import.meta.resolve("@cjhyy/code-shell-core/internal/storage"))};
      const driver = () => (file) => {
        const db = sqliteDriver()(file);
        const exec = db.exec.bind(db);
        db.exec = (sql) => {
          exec(sql);
          if (sql === "COMMIT" && db.get("SELECT nextSequence FROM projection_state WHERE sessionId = ?", ["restored"])?.nextSequence === ${nextSequence})
            process.exit(73);
        };
        return db;
      };
      new SessionHistoryIndex(${JSON.stringify(f.directory)}, ${JSON.stringify(f.root)}, { batchEvents: 1, driver }).project("restored");
    `,
      ],
      { encoding: "utf8" },
    );
    expect(child.stderr).toBe("");
    expect(child.status).toBe(73);
    expect(f.inspect((db) => readProjectionState(db, id)?.position.sequence)).toBe(
      nextSequence - 1,
    );
    f.restore(a);
    index = f.open();
    try {
      expectRestored(f, index, true);
    } finally {
      index.close();
    }
  });
}

test("a database TypeError rolls back only its batch and preserves the exact resume offset", () => {
  const f = fixture();
  const a = fork(f, true);
  f.restore(a);
  const failure = new TypeError("injected SQLite failure");
  const driver = () => (file: string) => {
    const db = sqliteDriver()!(file);
    const run = db.run.bind(db);
    db.run = (sql, params) => {
      run(sql, params);
      if (sql.includes("INTO projection_state") && params?.[3] === 4) throw failure;
    };
    return db;
  };
  let index = f.open({ driver });
  try {
    let caught: unknown;
    try {
      index.project(id);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    const committed = f.inspect((db) => readProjectionState(db, id)!);
    expect(committed.position.sequence).toBe(2);
    index.close();
    index = f.open();
    expect(index.project(id)).toMatchObject({
      status: "ok",
      rebuilt: false,
      events: 2,
      bytesRead: a.body.length - committed.position.offset,
    });
    expectRestored(f, index, true);
  } finally {
    index.close();
  }
});

test("archive transactions count UTF-8 bytes of whole events including private references", () => {
  const f = fixture();
  for (const [key, text] of [
    ["cjk", "中かな한글".repeat(500)],
    ["file", "attached"],
    ["next", "tail"],
  ] as const) {
    f.writer.append({
      type: "session_user_message",
      runId,
      clientMessageId: key,
      text,
      ...(key === "file" && {
        historyAttachments: { text, files: [attachment("文件かな한글".repeat(30))] },
      }),
    } as StreamEvent);
  }
  // Retire the actual anchor. Only keep sizes of its first three archived events.
  const bulk = { type: "text_delta", text: "é".repeat(5_500_000), runId } as StreamEvent;
  const sizes: number[] = [];
  for (let n = 0; n < 20 && !sizes.length; n++) {
    f.writer.append(bulk);
    const restored = restoreOutputHistoryArchive(f.root, id, (entry: HistoryArchiveBatch) => {
      if (entry.ordinal === 3) expect(entry.attachmentRefs).toHaveLength(1);
      if (entry.ordinal <= 3) sizes.push(Buffer.byteLength(JSON.stringify(entry)));
    });
    expect(restored.status).toBe("ok");
  }
  expect(sizes).toHaveLength(3);
  const cjk = sizes[0]! + sizes[1]!;
  const withFile = cjk + sizes[2]!;
  expect(cjk).toBeGreaterThan(7500);
  // Observe actual SQL commits. Stop before reading the large retained suffix.
  const groups = (batchBytes: number) => {
    const commits: string[][] = [];
    const stop = new Error("observed archived items");
    const driver = () => (file: string) => {
      const db = sqliteDriver()!(file);
      const exec = db.exec.bind(db);
      const run = db.run.bind(db);
      let items: string[] = [];
      db.run = (sql, params) => {
        if (sql.includes("INTO items")) items.push(String(params![2]));
        run(sql, params);
      };
      db.exec = (sql) => {
        if (sql.startsWith("BEGIN") && commits.some((group) => group.includes("next"))) throw stop;
        exec(sql);
        if (sql === "COMMIT" && items.length) {
          commits.push(items);
          items = [];
        }
      };
      return db;
    };
    const index = new SessionHistoryIndex(join(f.directory, String(batchBytes)), f.root, {
      driver,
      batchBytes,
    });
    try {
      expect(() => index.project(id)).toThrow(stop);
      return commits;
    } finally {
      index.close();
    }
  };
  expect(groups(cjk)).toEqual([["cjk"], ["file", "next"]]);
  expect(groups(withFile - 1)).toEqual([["cjk"], ["file", "next"]]);
  expect(groups(withFile)).toEqual([["cjk", "file"], ["next"]]);
  expect(groups(1)).toEqual([["cjk"], ["file"], ["next"]]);
});
