import { afterEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdtemp, readdir, rm, utimes, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { openStateStorage, type StateStorage } from "./store.js";
import { sqliteDriver } from "./driver.js";

const stores: StateStorage[] = [];
const dirs: string[] = [];
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "codeshell-state-storage-"));
  dirs.push(dir);
  return dir;
}
function sql<T = Record<string, unknown>>(store: StateStorage, query: string) {
  return store.query<T[]>("sql", { sql: query });
}
async function open(root: string, workerUrl?: URL, readerUrl?: URL) {
  const store = await openStateStorage(root, { workerUrl, readerUrl });
  stores.push(store);
  return store;
}
async function until(done: () => boolean) {
  for (const end = Date.now() + 30_000; !done(); await new Promise((next) => setTimeout(next, 25)))
    if (Date.now() > end) throw new Error("Storage did not recover in time");
}
afterEach(async () => {
  await Promise.all(stores.splice(0).map((s) => s.close()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

test("WAL shares committed batches between hosts, isolates sibling roots, and rolls back the whole failed batch", async () => {
  const dir = await fixture();
  const [a, peer, other] = await Promise.all(
    ["sessions", "sessions", "alternate"].map((root) => open(join(dir, root))),
  );
  expect([a.mode, peer.mode, other.mode]).toEqual(["sqlite", "sqlite", "sqlite"]);
  expect(await sql(a, "PRAGMA journal_mode")).toEqual([{ journal_mode: "wal" }]);
  expect(await sql(a, "PRAGMA query_only")).toEqual([{ query_only: 1 }]);
  const insert = (id: string) => ({
    sql: "INSERT INTO sessions (id,state_mtime_ns) VALUES (?,?)",
    params: [id, "9007199254740993551"],
  });
  expect(await a.write([insert("committed")])).toBe(true);
  expect(await a.write([insert("rolled-back"), insert("committed")])).toBe(false);
  expect(await sql(peer, "SELECT id,state_mtime_ns FROM sessions")).toEqual([
    { id: "committed", state_mtime_ns: "9007199254740993551" },
  ]);
  expect(await sql(other, "SELECT id FROM sessions")).toEqual([]);
  expect(await sql(a, "SELECT version FROM schema_migrations")).toEqual([
    { version: 1 },
    { version: 2 },
    { version: 3 },
    { version: 4 },
    { version: 5 },
    { version: 6 },
    { version: 7 },
  ]);
  await a.close();
  expect(await sql(peer, "SELECT id FROM sessions")).toEqual([{ id: "committed" }]);
  expect((await readdir(join(dir, ".codeshell-state"))).length).toBe(2);
});

test("quarantines corruption and unknown schemas with their sidecars, keeps a newer schema, and never changes JSON facts", async () => {
  const dir = await fixture();
  const root = join(dir, "sessions");
  const first = await open(root);
  const file = (await sql<{ file: string }>(first, "PRAGMA database_list"))![0]!.file;
  await first.close();
  const facts = join(root, "fixture-state.json");
  await writeFile(facts, '{"title":"preserved"}');
  await writeFile(file, "unreadable sqlite fixture");
  const rebuilt = await open(root);
  expect(rebuilt.mode).toBe("sqlite");
  const bucket = dirname(dirname(file));
  const quarantines = async () =>
    (await readdir(bucket)).filter((v) => v.startsWith("quarantine-"));
  expect(await quarantines()).toHaveLength(1);
  expect(await readFile(join(bucket, (await quarantines())[0], "state.sqlite"), "utf8")).toBe(
    "unreadable sqlite fixture",
  );
  await rebuilt.close();
  const db = sqliteDriver()!(file);
  db.run("INSERT INTO schema_migrations VALUES (?,?)", [99, 0]);
  db.close();
  const afterUnknown = await open(root);
  expect(await sql(afterUnknown, "SELECT version FROM schema_migrations")).toEqual([
    { version: 1 },
    { version: 2 },
    { version: 3 },
    { version: 4 },
    { version: 5 },
    { version: 6 },
    { version: 7 },
  ]);
  expect(await quarantines()).toHaveLength(2);
  expect(await readFile(facts, "utf8")).toBe('{"title":"preserved"}');
  await afterUnknown.close();
  // A later release's next migration is valid data this version cannot read:
  // fall back to scanning sources and leave the index where it is.
  const newer = sqliteDriver()!(file);
  newer.run("INSERT INTO schema_migrations VALUES (?,?)", [8, 0]);
  newer.close();
  const older = await open(root);
  expect(older.mode).toBe("json");
  await older.close();
  expect(await quarantines()).toHaveLength(2);
  const kept = sqliteDriver()!(file);
  expect(kept.all("SELECT version FROM schema_migrations ORDER BY version")).toEqual([
    { version: 1 },
    { version: 2 },
    { version: 3 },
    { version: 4 },
    { version: 5 },
    { version: 6 },
    { version: 7 },
    { version: 8 },
  ]);
  kept.close();
});

test("an index migrated by a newer build is read-only evidence: fall back, never quarantine it", async () => {
  const dir = await fixture();
  const root = join(dir, "sessions");
  const first = await open(root);
  const file = (await sql<{ file: string }>(first, "PRAGMA database_list"))![0]!.file;
  const known = (await sql<{ version: number }>(first, "SELECT version FROM schema_migrations"))!
    .length;
  await first.close();
  const db = sqliteDriver()!(file);
  db.run("INSERT INTO schema_migrations VALUES (?,?)", [known + 1, 0]);
  db.close();
  const older = await open(root);
  expect(older.mode).toBe("json");
  await older.close();
  const bucket = dirname(dirname(file));
  expect((await readdir(bucket)).filter((v) => v.startsWith("quarantine-"))).toEqual([]);
  const after = sqliteDriver()!(file);
  expect(after.all<{ version: number }>("SELECT version FROM schema_migrations").length).toBe(
    known + 1,
  );
  after.close();
});

test("an incompatible live peer falls back without renaming another process's open WAL", async () => {
  const dir = await fixture();
  const root = join(dir, "sessions");
  const owner = await open(root);
  expect(await owner.write([{ sql: "INSERT INTO schema_migrations VALUES (99,0)" }])).toBe(true);
  const peer = await open(root);
  expect(peer.mode).toBe("json");
  expect(await peer.write([{ sql: "DELETE FROM sessions" }])).toBe(false);
  expect(await sql(owner, "SELECT version FROM schema_migrations ORDER BY version")).toEqual([
    { version: 1 },
    { version: 2 },
    { version: 3 },
    { version: 4 },
    { version: 5 },
    { version: 6 },
    { version: 7 },
    { version: 99 },
  ]);
  await owner.close();
  const recovered = await open(root);
  expect(recovered.mode).toBe("sqlite");
});

test("a crashed owner's handle does not keep a corrupt index once this process has its number", async () => {
  const dir = await fixture();
  const root = join(dir, "sessions");
  const first = await open(root);
  const file = (await sql<{ file: string }>(first, "PRAGMA database_list"))![0]!.file;
  await first.close();
  const handles = join(dirname(dirname(file)), "handles");
  const dayAgo = Date.now() - 86_400_000;
  const left = { pid: process.pid, at: dayAgo, start: "an earlier process" };
  // Versions before the start value was saved left an empty file.
  for (const content of [JSON.stringify(left), ""]) {
    const handle = join(handles, `${process.pid}.crashed`);
    await writeFile(handle, content);
    await utimes(handle, dayAgo / 1_000, dayAgo / 1_000);
    await writeFile(file, "unreadable sqlite fixture");
    const rebuilt = await open(root);
    expect(rebuilt.mode).toBe("sqlite");
    await rebuilt.close();
    expect(await readdir(handles)).toEqual([]);
  }
});

test("publishes only initialized data, serializes registered JSON mutations, and retires a failed worker", async () => {
  const dir = await fixture();
  const worker = join(dir, "domain.mjs");
  const entry = new URL("./worker.ts", import.meta.url).href;
  await writeFile(
    worker,
    `
    import { join, dirname } from "node:path";
    import { serveStorageWorker } from ${JSON.stringify(entry)};
    await serveStorageWorker({
      async initialize({db}) {
        await new Promise(resolve=>setTimeout(resolve,5));
        db?.run("INSERT INTO sessions(id) VALUES (?)",["prepared"]);
      },
      async handle({sessionsRoot,mutateJsonFile},name) {
        if (name === "crash") { process.exit(23); return new Promise(() => {}); }
        if (name === "busy") throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        if (name !== "increment") throw new Error("Unknown command");
        return mutateJsonFile(join(dirname(sessionsRoot),"counter.json"), {
          parse: raw=>raw ? JSON.parse(raw) : 0, serialize: JSON.stringify,
          mutation: current=>({value:current+1, result:current+1})
        });
      }
    });
  `,
  );
  const root = join(dir, "sessions");
  const s = await open(root, pathToFileURL(worker));
  expect(await sql(s, "SELECT id FROM sessions")).toEqual([{ id: "prepared" }]);
  expect(await Promise.all([s.request("increment"), s.request("increment")])).toEqual([1, 2]);
  expect(await readFile(join(dir, "counter.json"), "utf8")).toBe("2");
  await expect(s.request("unknown")).rejects.toThrow("Unknown command");
  // A lock wait that outlasted busy_timeout fails the call, not the store.
  await expect(s.request("busy")).rejects.toThrow("database is locked");
  expect(s.mode).toBe("sqlite");
  expect(await s.write([{ sql: "INSERT INTO sessions(id) VALUES ('after-busy')" }])).toBe(true);
  await expect(s.request("crash")).rejects.toThrow("acknowledging");
  expect(s.mode).toBe("json");
  expect(await sql(s, "SELECT id FROM sessions")).toBeNull();
  expect(await s.request("increment")).toBeNull();
  expect(await s.write([{ sql: "DELETE FROM sessions" }])).toBe(false);
});

test("worker startup failure and an incapable storage root leave JSON callers in control", async () => {
  const dir = await fixture();
  const root = join(dir, "sessions");
  const s = await open(root, pathToFileURL(join(dir, "missing.mjs")));
  expect(s.mode).toBe("json");
  expect(await s.request("command")).toBeNull();
  await writeFile(root, "a file, not a directory");
  const badRoot = await open(root);
  expect(badRoot.mode).toBe("json");
  expect(await readFile(root, "utf8")).toBe("a file, not a directory");
});

test("a transient file lock retries only BEGIN, never an executed write", async () => {
  const { StorageDatabase } = await import("./driver.js");
  const lock = Object.assign(new Error("lock"), { code: "SQLITE_IOERR_LOCK" });
  const calls: string[] = [];
  const run = (fail: (sql: string) => Error | undefined) => {
    calls.length = 0;
    const db = new StorageDatabase({
      exec(sql) {
        calls.push(sql);
        const error = fail(sql);
        if (error) throw error;
      },
      prepare() {
        throw Error("unexpected statement");
      },
      close() {},
    });
    return db.transaction(() => db.exec("write"));
  };
  const begin = "BEGIN IMMEDIATE";
  run(() => calls.length === 1 ? lock : undefined);
  expect(calls).toEqual([begin, begin, "write", "COMMIT"]);
  expect(() => run(() => lock)).toThrow(lock);
  expect(calls).toEqual([begin, begin]);
  for (const code of ["SQLITE_BUSY", "SQLITE_IOERR", "SQLITE_IOERR_WRITE"]) {
    const other = Object.assign(new Error(code), { code });
    expect(() => run(() => other)).toThrow(other);
    expect(calls).toEqual([begin]);
  }
  for (const stage of ["write", "COMMIT"]) {
    expect(() => run((sql) => sql === stage ? lock : undefined)).toThrow(lock);
    expect(calls).toEqual([begin, "write", ...(stage === "COMMIT" ? ["COMMIT"] : []), "ROLLBACK"]);
  }
});

test("a transaction SQLite already rolled back reports the original failure", async () => {
  const { StorageDatabase } = await import("./driver.js");
  const full = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
  const db = new StorageDatabase({
    exec(sql: string) {
      if (sql === "ROLLBACK") throw new Error("cannot rollback - no transaction is active");
    },
    prepare() {
      throw full;
    },
    close() {},
  });
  expect(() => db.transaction(() => db.run("INSERT INTO t VALUES (1)"))).toThrow(full);
});

test("a command that fails on another database leaves the store's own SQL on", async () => {
  const dir = await fixture();
  const worker = join(dir, "domain.mjs");
  await writeFile(
    worker,
    `
    import { join } from "node:path";
    import { sqliteDriver } from ${JSON.stringify(new URL("./driver.ts", import.meta.url).href)};
    import { serveStorageWorker } from ${JSON.stringify(new URL("./worker.ts", import.meta.url).href)};
    const open = sqliteDriver();
    let other;
    await serveStorageWorker({
      handle(ctx, name) {
        if (name === "cannot-open") return void open(join(${JSON.stringify(dir)}, "missing", "other.sqlite"));
        if (name !== "full" && name !== "recovered") throw new Error("Unknown command");
        if (!other) {
          other = open(join(${JSON.stringify(dir)}, "other.sqlite"));
          other.exec("CREATE TABLE facts (value TEXT)");
        }
        other.exec("PRAGMA max_page_count = " + (name === "full" ? 2 : 1000000));
        // Nested in the store's own transaction: the failing file decides, not the caller.
        return ctx.db.transaction(() => {
          other.run("INSERT INTO facts VALUES (?)", ["x".repeat(100000)]);
          return true;
        });
      },
    });
  `,
  );
  const s = await open(join(dir, "sessions"), pathToFileURL(worker));
  const works = async (id: string) => {
    expect(s.mode).toBe("sqlite");
    expect(await s.write([{ sql: "INSERT INTO sessions(id) VALUES (?)", params: [id] }])).toBe(true);
    expect(await sql(s, `SELECT id FROM sessions WHERE id='${id}'`)).toEqual([{ id }]);
  };
  await expect(s.request("full")).rejects.toThrow("full");
  await works("after-full");
  await expect(s.request("cannot-open")).rejects.toThrow("unable to open");
  await works("after-cannot-open");
  expect(await s.request<boolean>("recovered")).toBe(true);
});

test("a store that lost its own database serves JSON meanwhile and returns to SQL by itself", async () => {
  const dir = await fixture();
  const worker = join(dir, "domain.mjs");
  await writeFile(
    worker,
    `
    import { existsSync } from "node:fs";
    import { serveStorageWorker } from ${JSON.stringify(new URL("./worker.ts", import.meta.url).href)};
    let opened = 0;
    await serveStorageWorker({
      initialize({ db }) {
        if (existsSync(${JSON.stringify(join(dir, "blocked"))})) throw new Error("Not prepared yet");
        db.run("INSERT INTO sessions(id) VALUES (?)", ["opened-" + ++opened]);
      },
      handle({ db }, name) {
        if (name === "sql") return Boolean(db);
        // The limit belongs to this connection, like a disk that is full for now.
        db.exec("PRAGMA max_page_count = 1");
        db.run("INSERT INTO sessions(id) VALUES (?)", ["x".repeat(200000)]);
      },
    });
  `,
  );
  const s = await open(join(dir, "sessions"), pathToFileURL(worker));
  expect(await s.write([{ sql: "INSERT INTO sessions(id) VALUES ('kept')" }])).toBe(true);
  // Every attempt to come back fails until the file is gone.
  await writeFile(join(dir, "blocked"), "");
  await rejects(s.request("fill"), /full/);
  expect(s.mode).toBe("json");
  expect(await sql(s, "SELECT id FROM sessions")).toBeNull();
  expect(await s.write([{ sql: "DELETE FROM sessions" }])).toBe(false);
  expect(await s.request<boolean>("sql")).toBe(false);
  await rm(join(dir, "blocked"));
  await until(() => s.mode === "sqlite");
  expect(await s.request<boolean>("sql")).toBe(true);
  expect(await s.write([{ sql: "INSERT INTO sessions(id) VALUES ('later')" }])).toBe(true);
  expect(await sql(s, "SELECT id FROM sessions ORDER BY id")).toEqual(
    ["kept", "later", "opened-1", "opened-2"].map((id) => ({ id })),
  );
}, 60_000);

test("a storage root that is blocked at startup is picked up once it is usable", async () => {
  const dir = await fixture();
  const root = join(dir, "sessions");
  await writeFile(root, "not a directory yet");
  const s = await open(root);
  expect(s.mode).toBe("json");
  await rm(root);
  await until(() => s.mode === "sqlite");
  expect(await s.write([{ sql: "INSERT INTO sessions(id) VALUES ('one')" }])).toBe(true);
  expect(await sql(s, "SELECT id FROM sessions")).toEqual([{ id: "one" }]);
}, 60_000);

test("reads run on the read thread; busy backs off and requeues without leaving SQL mode", async () => {
  const dir = await fixture();
  const reader = join(dir, "reader.mjs");
  const entry = new URL("./reader.ts", import.meta.url).href;
  await writeFile(
    reader,
    `
    import { threadId } from "node:worker_threads";
    import { serveStorageReader } from ${JSON.stringify(entry)};
    const busy = (code) => Object.assign(new Error("database is locked"), { code });
    let flaky = 0;
    await serveStorageReader({
      thread: () => threadId,
      flaky: ({ db }) => {
        if (++flaky < 3) throw busy("SQLITE_BUSY");
        return { attempts: flaky, rows: db.all("SELECT count(*) AS n FROM sessions") };
      },
      stuck: () => { throw busy("SQLITE_BUSY_SNAPSHOT"); },
      invalid: () => { throw new Error("bad request"); },
      broken: () => { throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); },
    });
  `,
  );
  const s = await open(join(dir, "sessions"), undefined, pathToFileURL(reader));
  const { threadId } = await import("node:worker_threads");
  expect(s.mode).toBe("sqlite");
  expect(await s.query<number>("thread")).not.toBe(threadId);
  expect(await s.query("flaky")).toEqual({ attempts: 3, rows: [{ n: 0 }] });
  expect(await s.query("stuck")).toBeNull();
  expect(s.mode).toBe("sqlite");
  const failure = (name: string) =>
    s.query(name).then(
      () => "resolved",
      (error: Error) => error.message,
    );
  expect(await failure("invalid")).toBe("bad request");
  expect(await failure("missing")).toBe("Unknown storage read");
  expect(s.mode).toBe("sqlite");
  expect(await s.write([{ sql: "INSERT INTO sessions(id) VALUES ('kept')" }])).toBe(true);
  expect(await s.query("broken")).toBeNull();
  expect(s.mode).toBe("json");
  expect(await s.query("flaky")).toBeNull();
  expect(await s.write([{ sql: "DELETE FROM sessions" }])).toBe(false);
});

test("a write-only lane has SQL without a read thread", async () => {
  const dir = await fixture();
  const lane = await openStateStorage(join(dir, "sessions"), { reader: false });
  stores.push(lane);
  expect(lane.mode).toBe("sqlite");
  expect(await lane.query("sql", { sql: "SELECT 1" })).toBeNull();
  expect(await lane.write([{ sql: "INSERT INTO sessions(id) VALUES ('lane')" }])).toBe(true);
  const peer = await open(join(dir, "sessions"));
  expect(await sql(peer, "SELECT id FROM sessions")).toEqual([{ id: "lane" }]);
});

test("the sub-agent re-index migration only invalidates sub-agent rows' state fingerprint", async () => {
  const dir = await fixture();
  const root = join(dir, "sessions");
  const first = await open(root);
  const file = (await sql<{ file: string }>(first, "PRAGMA database_list"))![0]!.file;
  await first.close();
  // Rewind to the previous schema version with rows indexed by the old projection.
  const old = sqliteDriver()!(file);
  old.run("DELETE FROM schema_migrations WHERE version = 7");
  const row = (id: string, origin: string, parent: string | null) =>
    old.run(
      "INSERT INTO sessions (id,origin,parent_session_id,state_mtime_ns,state_size,dir_mtime,metadata_json) VALUES (?,?,?,?,?,?,?)",
      [id, origin, parent, "123", 100, 5, `{"id":"${id}"}`],
    );
  row("child", "subagent", "parent");
  row("orphan-child", "desktop", "gone-parent");
  row("chat", "desktop", null);
  old.close();
  const store = await open(root);
  expect(await sql(store, "SELECT version FROM schema_migrations WHERE version >= 6")).toEqual([
    { version: 6 },
    { version: 7 },
  ]);
  expect(
    await sql(
      store,
      "SELECT id,state_size,state_mtime_ns,dir_mtime,metadata_json FROM sessions ORDER BY id",
    ),
  ).toEqual(
    [
      {
        id: "child",
        state_size: -1,
        state_mtime_ns: "123",
        dir_mtime: 5,
        metadata_json: '{"id":"child"}',
      },
      {
        id: "chat",
        state_size: 100,
        state_mtime_ns: "123",
        dir_mtime: 5,
        metadata_json: '{"id":"chat"}',
      },
      {
        id: "orphan-child",
        state_size: -1,
        state_mtime_ns: "123",
        dir_mtime: 5,
        metadata_json: '{"id":"orphan-child"}',
      },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
});
