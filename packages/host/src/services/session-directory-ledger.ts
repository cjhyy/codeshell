import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  isBusy,
  isCorrupt,
  sqliteDriver,
  type StorageDatabase,
} from "@cjhyy/code-shell-core/internal/storage";
import { salvageLedger } from "./session-directory-salvage.js";
import { DIRECTORY_FILE as LEDGER, prepareDirectorySchema } from "./session-directory-schema.js";

const SIDECARS = ["-journal", "-wal", "-shm"];
const QUARANTINE = "quarantine-";
/** The replacement, complete and durable before the damaged file moves. */
const NEXT = "next.sqlite";
/** A private copy of the damaged file. Only the copy is ever opened or patched. */
const READABLE = "readable.sqlite";

type Open = NonNullable<ReturnType<typeof sqliteDriver>>;
class DamagedLedger extends Error {}
const isDamaged = (error: unknown) => error instanceof DamagedLedger || isCorrupt(error);
const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });

export interface DirectoryLedger {
  db: StorageDatabase;
  hostId: string;
  close(): void;
}

function driver(): Open {
  const open = sqliteDriver();
  if (!open) throw new Error("Session v2 requires SQLite");
  return open;
}

/** A reader neither creates nor repairs. It needs a ledger a writer has opened. */
export function readDirectoryLedger(directory: string): DirectoryLedger {
  const db = driver()(join(directory, LEDGER), true);
  try {
    db.exec("PRAGMA query_only=1; PRAGMA busy_timeout=0");
    const row = db.get<{ hostId: string }>("SELECT hostId FROM directory_meta");
    if (!row?.hostId) throw Error("Directory is not ready");
    return { db, hostId: row.hostId, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Opens the ledger for writing. It is a few megabytes and opened once per
 * process, so the whole file is checked every time. A damaged file is set aside
 * with its sidecars, never deleted, and the ledger that takes its place starts
 * with every row that could still be read. `directory_restore` then tells the
 * Host to look for Sessions on disk. A file that is only busy, forbidden or
 * unreachable is not damaged: it stays, and the caller gets the error.
 *
 * `hostId` is the id a running Host already goes by, in case the damaged file
 * no longer tells it.
 */
export function openDirectoryLedger(
  directory: string,
  now: () => number,
  recoverPermission: (id: string) => string,
  hostId?: string,
): DirectoryLedger {
  const open = driver();
  const path = join(directory, LEDGER);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const connect = () => {
    // SQLite would quietly turn an emptied file into a new database.
    if (statSync(path, { throwIfNoEntry: false })?.size === 0)
      throw new DamagedLedger("The session directory is empty");
    const db = open(path);
    try {
      db.exec("PRAGMA busy_timeout=100; PRAGMA synchronous=FULL");
      const check = db.get<{ quick_check: string }>("PRAGMA quick_check(1)")?.quick_check;
      if (check !== "ok") throw new DamagedLedger(check);
      return { db, hostId: db.transaction(() => prepareDirectorySchema(db, now())) };
    } catch (error) {
      db.close();
      throw error;
    }
  };
  const presence = joinWriters(open, directory);
  try {
    if (!exists(path)) alone(presence, () => finishReplacement(directory));
    let ledger: ReturnType<typeof connect>;
    try {
      ledger = connect();
    } catch (error) {
      if (!isDamaged(error)) throw error;
      alone(presence, () => {
        // Another process may have replaced it while this one waited.
        try {
          connect().db.close();
        } catch (damage) {
          if (!isDamaged(damage)) throw damage;
          replaceLedger(open, directory, now(), recoverPermission, hostId);
        }
      });
      // Not alone means the other process is still creating the file, or uses the damaged one.
      ledger = connect();
    }
    return {
      ...ledger,
      close() {
        try {
          ledger.db.close();
        } finally {
          presence?.close();
        }
      },
    };
  } catch (error) {
    presence?.close();
    throw error;
  }
}

/**
 * Every Host that writes the ledger holds a shared lock on an empty file beside
 * it, and the system drops that lock together with the process. A damaged ledger
 * moves only when no other Host holds it: a connection left on the moved file
 * would put its rollback journal beside the new ledger, which would replay it.
 */
function joinWriters(open: Open, directory: string): StorageDatabase | undefined {
  let db: StorageDatabase | undefined;
  try {
    db = open(join(directory, "directory.lock"));
    db.exec("PRAGMA busy_timeout=2000; PRAGMA journal_mode=MEMORY");
    share(db);
    return db;
  } catch (error) {
    db?.close();
    // The ledger is being replaced right now.
    if (isBusy(error)) throw error;
    // An intact ledger still opens without the lock. A damaged one stays where it is.
  }
}

function share(presence: StorageDatabase) {
  presence.exec("BEGIN");
  presence.all("SELECT name FROM sqlite_master");
}

/** Runs `work` unless another writer has the ledger open. */
function alone(presence: StorageDatabase | undefined, work: () => void) {
  if (!presence) return;
  presence.exec("ROLLBACK");
  try {
    presence.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    if (!isBusy(error)) throw error;
    return share(presence);
  }
  try {
    work();
  } finally {
    presence.exec("ROLLBACK");
    share(presence);
  }
}

function replaceLedger(
  open: Open,
  directory: string,
  now: number,
  recoverPermission: (id: string) => string,
  knownId?: string,
) {
  const path = join(directory, LEDGER);
  // Moving a link would not keep the file it names.
  if (!lstatSync(path).isFile()) return;
  const folder = join(directory, `${QUARANTINE}${now}-${randomUUID()}`);
  mkdirSync(folder, { mode: 0o700 });
  const discard = (name: string) => {
    for (const suffix of ["", "-journal"]) rmSync(join(folder, name + suffix), { force: true });
  };
  try {
    const next = open(join(folder, NEXT));
    try {
      next.exec("PRAGMA synchronous=FULL");
      next.transaction(() => {
        prepareDirectorySchema(next, now);
        const { hostId = knownId, lost } = salvageLedger(
          open, path, join(folder, READABLE), next, recoverPermission,
        );
        if (hostId) next.run("UPDATE directory_meta SET hostId=?", [hostId]);
        next.run("UPDATE directory_clock SET sequence=?", [now]);
        next.run("UPDATE directory_restore SET source=?, lost=?, versionFloor=?", [
          basename(folder),
          JSON.stringify(lost),
          now,
        ]);
      });
    } finally {
      next.close();
    }
    discard(READABLE);
    renameSync(path, join(folder, LEDGER));
  } catch (error) {
    // The damaged file is still in place. Only the unfinished copies go.
    discard(READABLE);
    discard(NEXT);
    rmdirSync(folder);
    throw error;
  }
  takePlace(directory, folder);
}

function takePlace(directory: string, folder: string) {
  for (const suffix of SIDECARS)
    if (exists(join(directory, LEDGER + suffix)))
      renameSync(join(directory, LEDGER + suffix), join(folder, LEDGER + suffix));
  renameSync(join(folder, NEXT), join(directory, LEDGER));
}

/** The damaged main file moves first, so a missing ledger beside a complete
 * replacement is always a move that was cut short. */
function finishReplacement(directory: string) {
  if (exists(join(directory, LEDGER))) return;
  const folder = readdirSync(directory)
    .filter((name) => name.startsWith(QUARANTINE))
    .map((name) => join(directory, name))
    .find((path) => exists(join(path, LEDGER)) && exists(join(path, NEXT)));
  if (folder) takePlace(directory, folder);
}
