import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { reconcileSessionIndex } from "./session-index-reconcile.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function database(): { raw: Database; db: StorageDatabase } {
  const raw = new Database(":memory:");
  raw.exec(`CREATE TABLE sessions (
     id TEXT PRIMARY KEY NOT NULL,
     cwd TEXT, project_id TEXT, title TEXT, origin TEXT, kind TEXT, parent_session_id TEXT,
     status TEXT, completion_kind TEXT, archived_at REAL, created_at REAL, updated_at REAL,
     last_activity_at REAL, external_kind TEXT,
     state_mtime_ns TEXT, state_size INTEGER, external_mtime_ns TEXT, external_size INTEGER,
     indexed_at REAL NOT NULL DEFAULT 0, dir_mtime REAL NOT NULL DEFAULT 0, metadata_json TEXT)`);
  const db = {
    all: (sql: string, params: any[] = []) => raw.query(sql).all(...params),
    get: (sql: string, params: any[] = []) => raw.query(sql).get(...params) ?? undefined,
    run: (sql: string, params: any[] = []) => void raw.query(sql).run(...params),
    exec: (sql: string) => raw.exec(sql),
    transaction: (fn: () => void) => raw.transaction(fn)(),
  } as unknown as StorageDatabase;
  return { raw, db };
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "session-index-reconcile-"));
  directories.push(directory);
  const root = join(directory, "sessions");
  mkdirSync(root);
  for (const id of ["one", "two"]) {
    mkdirSync(join(root, id));
    writeFileSync(
      join(root, id, "state.json"),
      JSON.stringify({ sessionId: id, cwd: directory, startedAt: 1, origin: "desktop" }),
    );
  }
  return { directory, root };
}

const ids = (raw: Database) =>
  (raw.query("SELECT id FROM sessions ORDER BY id").all() as { id: string }[]).map((r) => r.id);

test("a temporarily missing sessions root keeps the index instead of deleting every row", () => {
  const { directory, root } = fixture();
  const { raw, db } = database();
  reconcileSessionIndex(db, root);
  expect(ids(raw)).toEqual(["one", "two"]);
  // An unmounted volume or moved data root is not proof that Sessions were deleted.
  renameSync(root, join(directory, "elsewhere"));
  reconcileSessionIndex(db, root);
  reconcileSessionIndex(db, root, ["one"]);
  expect(ids(raw)).toEqual(["one", "two"]);
  renameSync(join(directory, "elsewhere"), root);
  // A real deletion inside a present root is still observed.
  rmSync(join(root, "two"), { recursive: true });
  reconcileSessionIndex(db, root);
  expect(ids(raw)).toEqual(["one"]);
});
