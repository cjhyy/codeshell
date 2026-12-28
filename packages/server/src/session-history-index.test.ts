import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSessionIndex } from "./session-index.js";
import { openStateStorage, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { reconcileSessionIndex } from "./session-index-reconcile.js";
import { listDiskSessions, listSessions } from "./sessions-service.js";

test("history preserves flat files, directory precedence and private sessions across reconciliation and restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "codeshell-history-index-"));
  const dir = join(root, "current");
  const entry = new URL("./session-index-worker.ts", import.meta.url);
  let catalog = createSessionIndex(root, { workerUrl: entry });
  try {
    for (const id of ["current", "pet", "sub", "qchat-1", "bad"]) await mkdir(join(root, id));
    await writeFile(join(dir, "state.json"), JSON.stringify({ title: "会话", startedAt: 100 }));
    await writeFile(join(dir, "transcript.jsonl"), "content");
    await writeFile(join(root, "current.jsonl"), "older copy");
    await writeFile(join(root, "legacy.json"), "old");
    await writeFile(join(root, "pet", "state.json"), JSON.stringify({ kind: "pet" }));
    await writeFile(
      join(root, "sub", "state.json"),
      JSON.stringify({ parentSessionId: "current" }),
    );
    await writeFile(join(root, "qchat-1", "state.json"), "{}");
    await writeFile(join(root, "bad", "state.json"), "invalid JSON");
    if (process.platform !== "win32") await symlink(dir, join(root, "alias"));
    await catalog.reconcile();
    expect((await listSessions(root)).map((r) => r.id).sort()).toEqual(["current", "legacy"]);
    await writeFile(join(dir, "transcript.jsonl"), "longer transcript");
    await catalog.changed("current");
    expect(
      (await listSessions(root)).find((row) => row.id === "current")?.size,
    ).toBeGreaterThanOrEqual("longer transcript".length);
    await rm(dir, { recursive: true });
    await catalog.changed("current");
    expect((await listSessions(root)).find((row) => row.id === "current")?.file).toBe(
      join(root, "current.jsonl"),
    );
    await rm(join(root, "legacy.json"));
    await catalog.changed("legacy.json");
    expect((await listSessions(root)).map((row) => row.id)).toEqual(["current"]);
    await catalog.close();
    catalog = createSessionIndex(root, { workerUrl: entry });
    await catalog.reconcile();
    expect((await listSessions(root)).map((row) => row.id)).toEqual(["current"]);
    expect(await readFile(join(root, "current.jsonl"), "utf8")).toBe("older copy");
  } finally {
    await catalog.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("sub-agent rows indexed before the dispatch description existed pick it up after one migration and reconcile", async () => {
  const home = await mkdtemp(join(tmpdir(), "codeshell-subagent-reindex-"));
  const root = join(home, "sessions");
  const entry = new URL("./session-index-worker.ts", import.meta.url);
  const query = { limit: 5, sessionId: "child", includeSubagents: true };
  let catalog = createSessionIndex(root, { workerUrl: entry });
  try {
    await mkdir(join(root, "child"), { recursive: true });
    await writeFile(
      join(root, "child", "state.json"),
      JSON.stringify({
        origin: "subagent",
        parentSessionId: "parent",
        title: "long prompt",
        subAgentContinuation: { description: "Review the cut" },
      }),
    );
    await catalog.reconcile();
    expect((await catalog.list(query)).sessions[0]?.subagentDescription).toBe("Review the cut");
    await catalog.close();
    // Rewind the index to how the previous build left it: old projection, no migration 7.
    const peek = await openStateStorage(root);
    const file = (await peek.query<{ file: string }[]>("sql", { sql: "PRAGMA database_list" }))![0]!
      .file;
    await peek.close();
    const raw = new Database(file);
    const stored = raw.query("SELECT metadata_json AS m FROM sessions WHERE id='child'").get() as {
      m: string;
    };
    const old = JSON.parse(stored.m);
    delete old.subagentDescription;
    raw.query("UPDATE sessions SET metadata_json=? WHERE id='child'").run(JSON.stringify(old));
    raw.query("DELETE FROM schema_migrations WHERE version=7").run();
    raw.close();
    catalog = createSessionIndex(root, { workerUrl: entry });
    await catalog.reconcile();
    expect((await catalog.list(query)).sessions[0]?.subagentDescription).toBe("Review the cut");
  } finally {
    await catalog.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("opening history finds the first SDK session published after its directory was indexed", async () => {
  const home = await mkdtemp(join(tmpdir(), "codeshell-history-late-"));
  const root = join(home, "sessions");
  const catalog = createSessionIndex(root, {
    workerUrl: new URL("./session-index-worker.ts", import.meta.url),
  });
  try {
    expect(await listSessions(root)).toEqual([]);
    const dir = join(root, "external-session");
    await mkdir(dir, { recursive: true });
    await catalog.changed("external-session");
    // An external SDK writes inside an existing directory. No Desktop commit
    // notification and no change to the watched parent accompanies this write.
    await writeFile(join(dir, "state.json"), JSON.stringify({ title: "External SDK" }));
    await catalog.reconcile();
    expect((await listSessions(root)).map((row) => row.title)).toEqual(["External SDK"]);
  } finally {
    await catalog.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("scoped catalog sees legacy state published after the directory was indexed", async () => {
  const home = await mkdtemp(join(tmpdir(), "codeshell-catalog-late-"));
  const root = join(home, "sessions");
  const cwd = join(home, "project");
  const old = join(root, "old-session");
  const writeState = (file: string, title: string, at: number, directory = cwd) =>
    writeFile(
      file,
      JSON.stringify({
        title,
        cwd: directory,
        origin: "desktop",
        parentSessionId: null,
        startedAt: at,
        runActivityAt: at,
        status: "completed",
      }),
    );

  try {
    await mkdir(cwd);
    await mkdir(old, { recursive: true });
    await mkdir(join(root, "new-session"));
    await mkdir(join(root, "other-session"));
    await writeState(join(root, "new-session", "state.json"), "New work", 30);
    await writeState(join(root, "other-session", "state.json"), "Outside scope", 40, home);
    const catalog = createSessionIndex(root);
    try {
      const query = { limit: 10, orderBy: "activity", cwds: [cwd] } as const;
      expect((await catalog.list(query)).sessions.map(({ id }) => id)).toEqual(["new-session"]);
      // An external SDK publishes inside the existing directory, without a
      // Desktop commit notification or another change to the watched root.
      await writeState(join(old, "state.tmp"), "Old work", 20);
      renameSync(join(old, "state.tmp"), join(old, "state.json"));
      const page = await catalog.list(query);
      expect(page).toEqual(await listDiskSessions(query, root));
      expect(page.sessions.map(({ id, status }) => [id, status])).toEqual([
        ["new-session", "completed"],
        ["old-session", "completed"],
      ]);
      const first = await catalog.list({ ...query, limit: 1 });
      expect(first.sessions.map(({ id }) => id)).toEqual(["new-session"]);
      expect(first.nextCursor).toBeTruthy();
      const second = await catalog.list({ ...query, limit: 1, cursor: first.nextCursor! });
      expect(second.sessions.map(({ id }) => id)).toEqual(["old-session"]);
    } finally {
      await catalog.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an unreadable session leaves the other indexed rows available and returns once readable",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "codeshell-history-permissions-"));
    const hidden = join(root, "private");
    const storage = openStateStorage(root, {
      workerUrl: new URL("./session-index-worker.ts", import.meta.url),
      readerUrl: new URL("./session-index-reader.ts", import.meta.url),
    });
    const catalog = createSessionIndex(root, { storage });
    // A peer on the default read thread inspects the committed index.
    const peer = openStateStorage(root);
    try {
      for (const id of ["private", "readable"]) {
        await mkdir(join(root, id));
        await writeFile(join(root, id, "state.json"), JSON.stringify({ title: id }));
      }
      const db = await storage;
      const inspect = await peer;
      expect([db.mode, inspect.mode]).toEqual(["sqlite", "sqlite"]);
      await catalog.reconcile();
      await chmod(hidden, 0);
      await catalog.reconcile();
      const ids = async () =>
        (
          await inspect.query<{ id: string }[]>("sql", {
            sql: "SELECT id FROM session_history WHERE file IS NOT NULL ORDER BY id",
          })
        )?.map((row) => row.id);
      expect(await ids()).toEqual(["readable"]);
      await chmod(hidden, 0o700);
      await catalog.changed("private");
      expect(await ids()).toEqual(["private", "readable"]);
    } finally {
      await chmod(hidden, 0o700).catch(() => {});
      await catalog.close();
      await (await storage).close();
      await (await peer).close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

describe("reconcileSessionIndex", () => {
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
       indexed_at REAL NOT NULL DEFAULT 0, dir_mtime REAL NOT NULL DEFAULT 0, metadata_json TEXT,
       hub_activity_at REAL, hub_has_transcript INTEGER)`);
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

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "retries a visible but unreadable file after permissions recover without any content change",
    async () => {
      const { directory, root } = fixture();
      const { raw, db } = database();
      const state = join(root, "one", "state.json");
      const binding = join(root, "two", "external-runtime.json");
      await writeFile(binding, JSON.stringify({ version: 1, kind: "codex" }));
      const rows = () => raw.query("SELECT cwd, external_kind FROM sessions ORDER BY id").all();
      try {
        reconcileSessionIndex(db, root);
        expect(rows()).toEqual([
          { cwd: directory, external_kind: null },
          { cwd: directory, external_kind: "codex" },
        ]);
        await chmod(state, 0);
        await chmod(binding, 0);
        reconcileSessionIndex(db, root);
        expect(rows()).toEqual([
          { cwd: null, external_kind: null },
          { cwd: directory, external_kind: null },
        ]);
        // A fresh index can also first encounter these files while they are unreadable.
        raw.exec("DELETE FROM sessions");
        reconcileSessionIndex(db, root);
        await chmod(state, 0o600);
        await chmod(binding, 0o600);
        reconcileSessionIndex(db, root, ["one"]);
        reconcileSessionIndex(db, root);
        expect(rows()).toEqual([
          { cwd: directory, external_kind: null },
          { cwd: directory, external_kind: "codex" },
        ]);
      } finally {
        raw.close();
      }
    },
  );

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
});

test("index maintenance and reads do not queue behind a busy business lane", async () => {
  const root = await mkdtemp(join(tmpdir(), "codeshell-history-lanes-"));
  const sessions = join(root, "sessions");
  const business = join(root, "business.mjs");
  await writeFile(
    business,
    `import { serveSessionIndexWorker } from ${JSON.stringify(new URL("./session-index-host.ts", import.meta.url).href)};
    await serveSessionIndexWorker({
      async handle(_ctx, command) {
        if (command === "hold") return new Promise((resolve) => setTimeout(() => resolve("held"), 3000));
        throw new Error("Unknown storage command");
      },
    });`,
  );
  const storage = openStateStorage(sessions, {
    workerUrl: new URL(`file://${business}`),
    readerUrl: new URL("./session-index-reader.ts", import.meta.url),
  });
  const catalog = createSessionIndex(sessions, { storage });
  try {
    await mkdir(join(sessions, "lane"), { recursive: true });
    await writeFile(
      join(sessions, "lane", "state.json"),
      JSON.stringify({
        title: "独立通道",
        origin: "desktop",
        parentSessionId: null,
        cwd: root,
        startedAt: 1,
        status: "completed",
      }),
    );
    const db = await storage;
    expect(db.mode).toBe("sqlite");
    await expect(db.request("sessions/reconcile")).rejects.toThrow("Unknown storage command");
    const held = db.request("hold");
    const started = Date.now();
    await catalog.reconcile();
    expect((await catalog.list({ limit: 10 })).sessions.map((row) => row.id)).toContain("lane");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await held).toBe("held");
  } finally {
    await catalog.close();
    await (await storage).close();
    await rm(root, { recursive: true, force: true });
  }
});
