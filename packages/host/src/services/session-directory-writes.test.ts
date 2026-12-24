import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@cjhyy/code-shell-core";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { resolveSessionSettings } from "./session-settings.js";
import { SessionV2Directory } from "./session-v2-directory.js";

// Synthetic Sessions in a private temporary directory only.
const projectA = "project-a";
const projectB = "project-b";
const rootId = "root-a";
const principal = "desktop:port-1";
const NEW_TABLES = ["session_settings", "session_meta", "session_sources", "directory_writes"];

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-directory-writes-")));
  const sessions = join(dir, "sessions");
  const cwd = join(dir, "workspace");
  const v2 = join(dir, "v2");
  mkdirSync(sessions);
  mkdirSync(cwd);
  let time = 1_000;
  const opened: SessionV2Directory[] = [];
  const open = () => {
    const directory = new SessionV2Directory(v2, sessions, undefined, () => time);
    opened.push(directory);
    return directory;
  };
  cleanups.push(() => {
    for (const directory of opened) directory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const manager = new SessionManager(sessions);
  /** A real Session on disk, registered through the ordinary trusted path. */
  const create = (sessionId: string, projectId = projectA) => {
    const { state } = manager.create(cwd, "fixture-model", "fixture", sessionId);
    manager.saveStateOrUpdateFields(state, { project: { projectId, mainRootId: rootId } });
    return state.startedAt;
  };
  /** A second connection to the same file, for facts no public method exposes. */
  const raw = <T>(
    work: (db: NonNullable<ReturnType<ReturnType<typeof sqliteDriver> & {}>>) => T,
  ) => {
    const db = sqliteDriver()!(join(v2, "directory.sqlite"));
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  const directory = open();
  const access = { principal, rootIds: [rootId] };
  const key = (sessionId: string, operationId: string) => ({
    hostId: directory.hostId,
    sessionId,
    operationId,
  });
  const version = (projectId = projectA) =>
    raw(
      (db) =>
        db.get<{ version: number }>("SELECT version FROM project_versions WHERE projectId = ?", [
          projectId,
        ])?.version ?? 0,
    );
  return {
    dir,
    sessions,
    cwd,
    v2,
    open,
    manager,
    create,
    raw,
    directory,
    access,
    key,
    version,
    tick: (to: number) => (time = to),
    register(sessionId: string, projectId = projectA) {
      const createdAt = create(sessionId, projectId);
      expect(directory.register({ sessionId, projectId, createdAt })).toBe(true);
    },
  };
}

function committed<T>(result: { kind: string } | null) {
  if (result?.kind !== "committed")
    throw new Error(`Expected a commit, got ${JSON.stringify(result)}`);
  const { kind: _kind, ...rest } = result as unknown as {
    kind: string;
    changed: boolean;
    replayed: boolean;
    directoryVersion: number;
    value: T;
  };
  return rest;
}

test("an empty directory reopens with the same host id and every table", () => {
  const f = fixture();
  const { hostId } = f.directory;
  for (let i = 0; i < 3; i++) expect(f.open().hostId).toBe(hostId);
  const tables = f
    .raw((db) => db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'"))
    .map(({ name }) => name);
  expect(tables).toEqual(expect.arrayContaining([...NEW_TABLES, "registered_sessions"]));
  expect(f.directory.sessionRecord({ hostId, sessionId: "nothing" }, [rootId])).toBeNull();
});

test("a library from before the settings tables keeps its host id, drafts, receipts and offsets", () => {
  const f = fixture();
  const { hostId } = f.directory;
  f.register("registered");
  const registeredKey = {
    hostId,
    projectId: projectA,
    sessionId: "registered",
    operationId: "op-1",
    inputId: "in-1",
  };
  const mount = { rootId, identity: "mount-a" };
  const reserve = (directory: SessionV2Directory, k = registeredKey, owner = "desktop:a") =>
    directory.inputReservation(k, [rootId], owner, "digest", true, mount, [mount]);
  const first = reserve(f.directory);
  if (first?.kind !== "reserved") throw new Error("Expected a reservation");
  expect(f.directory.rememberInput(registeredKey, first.token, "turn-1")).toBe("turn-1");
  const draftKey = {
    ...registeredKey,
    sessionId: "mobile-draft",
    operationId: "op-d",
    inputId: "in-d",
  };
  const draft = reserve(f.directory, draftKey, "mobile:device-a");
  if (draft?.kind !== "reserved") throw new Error("Expected a draft reservation");

  // The file as the previous release left it: only its six tables.
  const snapshot = () =>
    f.raw((db) => ({
      meta: db.all("SELECT * FROM directory_meta"),
      versions: db.all("SELECT * FROM project_versions ORDER BY projectId"),
      registered: db.all("SELECT * FROM registered_sessions ORDER BY sessionId"),
      drafts: db.all("SELECT * FROM mobile_session_drafts"),
      inputs: db.all("SELECT * FROM session_inputs ORDER BY operationId"),
      offsets: db.all("SELECT * FROM session_input_offsets ORDER BY token"),
    }));
  f.directory.close();
  f.raw((db) => {
    for (const table of NEW_TABLES) db.exec(`DROP TABLE ${table}`);
  });
  const before = snapshot();
  expect(before.drafts).toHaveLength(1);
  expect(before.offsets).toHaveLength(2);

  for (let start = 0; start < 3; start++) {
    const directory = f.open();
    expect(directory.hostId).toBe(hostId);
    expect(snapshot()).toEqual(before);
    // The original input stays idempotent, and the draft is still unpublished.
    expect(reserve(directory)).toEqual({
      kind: "existing",
      token: first.token,
      turnId: "turn-1",
      rejection: null,
    });
    expect(reserve(directory, draftKey, "mobile:device-a")).toEqual({
      kind: "existing",
      token: draft.token,
      turnId: null,
      rejection: null,
    });
    // Already registered, so directly usable: nothing stored, origin not provable.
    expect(directory.sessionRecord({ hostId, sessionId: "registered" }, [rootId])).toEqual({
      projectId: projectA,
      createdAt: (before.registered[0] as { createdAt: number }).createdAt,
      directoryVersion: 1,
      revision: expect.any(String),
      settings: {},
      meta: {},
      source: { origin: "unknown" },
    });
    expect(directory.sessionRecord({ hostId, sessionId: "mobile-draft" }, [rootId])).toBeNull();
    directory.close();
  }
  // Reading never backfilled a source, settings or metadata row.
  f.raw((db) => {
    for (const table of NEW_TABLES)
      expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n).toBe(0);
  });
});

test("a registration records its proven source in the same change", () => {
  const f = fixture();
  const { hostId } = f.directory;
  const createdAt = f.create("external");
  const source = { runtime: "codex", origin: "desktop" } as const;
  expect(
    f.directory.register({ sessionId: "external", projectId: projectA, createdAt, source }),
  ).toBe(true);
  expect(f.version()).toBe(1);
  expect(f.directory.sessionRecord({ hostId, sessionId: "external" }, [rootId])?.source).toEqual(
    source,
  );

  const named = f.create("named");
  const other = { runtime: "other", runtimeName: "sample-cli", origin: "automation" } as const;
  f.directory.register({
    sessionId: "named",
    projectId: projectA,
    createdAt: named,
    source: other,
  });
  expect(f.directory.sessionRecord({ hostId, sessionId: "named" }, [rootId])?.source).toEqual(
    other,
  );

  // "unknown" is a statement about missing proof and can never be recorded.
  const unproven = f.create("unproven");
  expect(() =>
    f.directory.register({
      sessionId: "unproven",
      projectId: projectA,
      createdAt: unproven,
      source: { runtime: "native", origin: "unknown" } as never,
    }),
  ).toThrow("proven source");
  expect(f.directory.registeredProject("unproven")).toBeUndefined();
  expect(f.version()).toBe(2);
  expect(f.directory.registeredProject("external")).toBe(projectA);
});

test("settings distinguish omitted, cleared and explicit values and only real changes move the version", () => {
  const f = fixture();
  f.register("s");
  const write = (op: string, patch: Parameters<SessionV2Directory["updateSettings"]>[1]) =>
    f.directory.updateSettings(f.key("s", op), patch, f.access);
  const stored = () =>
    f.raw((db) => db.get("SELECT * FROM session_settings WHERE sessionId = 's'"));

  expect(
    committed(write("a", { permission: "acceptEdits", model: "model-1", effort: "high" })),
  ).toEqual({
    changed: true,
    replayed: false,
    directoryVersion: 2,
    value: { permission: "acceptEdits", model: "model-1", effort: "high" },
  });
  expect(stored()).toEqual({
    sessionId: "s",
    permission: "acceptEdits",
    model: "model-1",
    effort: "high",
    written: 7,
    updatedAt: 1_000,
  });

  // A lone null clears that field and leaves the others.
  f.tick(2_000);
  expect(committed(write("b", { permission: null }))).toEqual({
    changed: true,
    replayed: false,
    directoryVersion: 3,
    value: { model: "model-1", effort: "high" },
  });
  expect(stored()).toMatchObject({ permission: null, model: "model-1", updatedAt: 2_000 });

  // Writing what is already stored changes neither the clock nor the version.
  f.tick(3_000);
  expect(committed(write("c", { model: "model-1" }))).toMatchObject({
    changed: false,
    directoryVersion: 3,
    value: { model: "model-1", effort: "high" },
  });
  expect(committed(write("d", { permission: null }))).toMatchObject({
    changed: false,
    directoryVersion: 3,
  });
  expect(stored()).toMatchObject({ updatedAt: 2_000 });
  expect(f.version()).toBe(3);

  // A new model without a new effort drops the previous model's effort.
  expect(committed(write("e", { model: "model-2" }))).toMatchObject({
    changed: true,
    directoryVersion: 4,
    value: { model: "model-2" },
  });
  expect(stored()).toMatchObject({ model: "model-2", effort: null });
  expect(committed(write("f", { model: "model-3", effort: "low" })).value).toEqual({
    model: "model-3",
    effort: "low",
  });
  // Returning the model to the defaults is a model change, too.
  expect(committed(write("g", { model: null })).value).toEqual({});
  expect(stored()).toMatchObject({ permission: null, model: null, effort: null });
  expect(f.version()).toBe(6);

  // An empty patch and unusable values are refused before any transaction work.
  for (const [op, patch] of [
    ["h", {}],
    ["i", { permission: "bypass" }],
    ["j", { permission: "" }],
    ["k", { model: "" }],
    ["l", { model: "m".repeat(513) }],
    ["m", { effort: "e".repeat(65) }],
    ["n", { effort: 3 as never }],
  ] as const)
    expect(write(op, patch)).toEqual({ kind: "invalid" });
  expect(f.version()).toBe(6);
  // A refused write left no receipt, so its id is still free.
  expect(committed(write("h", { effort: "medium" })).changed).toBe(true);
});

test("a stored choice equal to the default is a change and outlives a change of that default", () => {
  const f = fixture();
  f.register("following");
  f.register("explicit");
  const { hostId } = f.directory;
  const defaults = { user: { permission: "default", model: "default-model" } };
  const effective = (sessionId: string, layers = defaults) =>
    resolveSessionSettings(
      f.directory.sessionRecord({ hostId, sessionId }, [rootId])!.settings,
      layers,
    ).effective;
  expect(effective("explicit")).toEqual(effective("following"));
  // Choosing the value the defaults already give is stored and moves the version.
  expect(
    committed(
      f.directory.updateSettings(
        f.key("explicit", "op"),
        { permission: "default", model: "default-model" },
        f.access,
      ),
    ),
  ).toMatchObject({
    changed: true,
    directoryVersion: 3,
    value: { permission: "default", model: "default-model" },
  });
  expect(effective("explicit")).toEqual(effective("following"));

  const changed = { user: { permission: "bypassPermissions", model: "new-model" } };
  expect(effective("following", changed)).toEqual(changed.user);
  expect(effective("explicit", changed)).toEqual({ permission: "default", model: "default-model" });
  // Clearing one field makes only that field follow again.
  f.directory.updateSettings(f.key("explicit", "clear"), { model: null }, f.access);
  expect(effective("explicit", changed)).toEqual({ permission: "default", model: "new-model" });
});

test("metadata keeps a pin's time until it is removed and set again", () => {
  const f = fixture();
  f.register("s");
  const write = (op: string, patch: Parameters<SessionV2Directory["updateMeta"]>[1]) =>
    f.directory.updateMeta(f.key("s", op), patch, f.access);

  expect(committed(write("a", { pinned: true, customTitle: "Named" }))).toEqual({
    changed: true,
    replayed: false,
    directoryVersion: 2,
    value: { customTitle: "Named", pinnedAt: 1_000 },
  });
  f.tick(2_000);
  expect(committed(write("b", { pinned: true }))).toMatchObject({
    changed: false,
    directoryVersion: 2,
    value: { customTitle: "Named", pinnedAt: 1_000 },
  });
  expect(committed(write("c", { pinned: false }))).toMatchObject({
    changed: true,
    directoryVersion: 3,
    value: { customTitle: "Named" },
  });
  expect(committed(write("d", { pinned: false })).changed).toBe(false);
  f.tick(3_000);
  expect(committed(write("e", { pinned: true })).value).toEqual({
    customTitle: "Named",
    pinnedAt: 3_000,
  });
  expect(committed(write("f", { archived: true, customTitle: null })).value).toEqual({
    pinnedAt: 3_000,
    archivedAt: 3_000,
  });
  f.tick(4_000);
  expect(committed(write("g", { archived: true })).changed).toBe(false);
  expect(committed(write("h", { archived: false })).value).toEqual({ pinnedAt: 3_000 });
  expect(f.version()).toBe(6);
  for (const [op, patch] of [
    ["i", {}],
    ["j", { customTitle: "" }],
    ["k", { customTitle: "t".repeat(513) }],
    ["l", { pinned: "yes" as never }],
  ] as const)
    expect(write(op, patch)).toEqual({ kind: "invalid" });
  expect(f.version()).toBe(6);
  expect(
    f.directory.sessionRecord({ hostId: f.directory.hostId, sessionId: "s" }, [rootId]),
  ).toMatchObject({ directoryVersion: 6, settings: {}, meta: { pinnedAt: 3_000 } });
});

test("a replay returns the first result without applying or moving the version, across restarts", () => {
  const f = fixture();
  f.register("s");
  const { hostId } = f.directory;
  const first = committed(
    f.directory.updateSettings(f.key("s", "op"), { model: "model-1" }, f.access),
  );
  expect(first).toMatchObject({ changed: true, replayed: false, directoryVersion: 2 });
  // A later write by someone else must survive the replay.
  f.directory.updateSettings(
    f.key("s", "later"),
    { model: "model-2", permission: "plan" },
    f.access,
  );
  expect(f.version()).toBe(3);

  // The reply was lost and the Host restarted: the same request arrives again.
  f.directory.close();
  const directory = f.open();
  expect(directory.hostId).toBe(hostId);
  for (let i = 0; i < 2; i++)
    expect(directory.updateSettings(f.key("s", "op"), { model: "model-1" }, f.access)).toEqual({
      kind: "committed",
      changed: false,
      replayed: true,
      directoryVersion: 2,
      value: { model: "model-1" },
    });
  expect(f.version()).toBe(3);
  expect(directory.sessionRecord({ hostId, sessionId: "s" }, [rootId])?.settings).toEqual({
    model: "model-2",
    permission: "plan",
  });

  // The same id with another intent is a conflict, including a differently cleared field.
  for (const patch of [{ model: "model-9" }, { model: null }, { model: "model-1", effort: null }])
    expect(directory.updateSettings(f.key("s", "op"), patch, f.access)).toEqual({
      kind: "conflict",
    });
  // Receipts are per method and per principal; a no-change write replays as well.
  expect(
    committed(directory.updateMeta(f.key("s", "op"), { pinned: true }, f.access)).changed,
  ).toBe(true);
  expect(directory.updateMeta(f.key("s", "op"), { pinned: false }, f.access)).toEqual({
    kind: "conflict",
  });
  const other = { ...f.access, principal: "mobile:device-a" };
  const same = committed(directory.updateSettings(f.key("s", "op"), { model: "model-2" }, other));
  expect(same).toMatchObject({ changed: false, replayed: false, directoryVersion: 4 });
  expect(
    committed(directory.updateSettings(f.key("s", "op"), { model: "model-2" }, other)),
  ).toMatchObject({ changed: false, replayed: true, directoryVersion: 4 });
  expect(f.version()).toBe(4);
});

test("a failure in the middle of a write rolls back values, version and receipt together", () => {
  const f = fixture();
  f.register("s");
  const { hostId } = f.directory;
  const state = () =>
    f.raw((db) => ({
      settings: db.all("SELECT * FROM session_settings"),
      meta: db.all("SELECT * FROM session_meta"),
      writes: db.all("SELECT * FROM directory_writes"),
      sources: db.all("SELECT * FROM session_sources"),
      registered: db.all("SELECT sessionId FROM registered_sessions ORDER BY sessionId"),
      versions: db.all("SELECT * FROM project_versions"),
    }));
  f.directory.updateSettings(f.key("s", "seed"), { model: "model-1" }, f.access);
  const before = state();

  // The receipt is the last statement of a write: fail exactly there, after
  // the values and the version were already written inside the transaction.
  const failOn = (table: string) =>
    f.raw((db) =>
      db.exec(
        `CREATE TRIGGER injected BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected'); END`,
      ),
    );
  const heal = () => f.raw((db) => db.exec("DROP TRIGGER injected"));
  failOn("directory_writes");
  expect(() =>
    f.directory.updateSettings(
      f.key("s", "op"),
      { model: "model-2", permission: "plan" },
      f.access,
    ),
  ).toThrow("injected");
  expect(() =>
    f.directory.updateMeta(f.key("s", "op"), { pinned: true, customTitle: "x" }, f.access),
  ).toThrow("injected");
  expect(state()).toEqual(before);
  heal();
  // Nothing of the failed attempts remains, so the same ids commit once now.
  expect(
    committed(
      f.directory.updateSettings(
        f.key("s", "op"),
        { model: "model-2", permission: "plan" },
        f.access,
      ),
    ),
  ).toMatchObject({ changed: true, replayed: false, directoryVersion: 3 });
  expect(
    committed(
      f.directory.updateMeta(f.key("s", "op"), { pinned: true, customTitle: "x" }, f.access),
    ),
  ).toMatchObject({ changed: true, replayed: false, directoryVersion: 4 });

  // A registration whose source cannot be stored does not register at all.
  const after = state();
  const createdAt = f.create("external");
  failOn("session_sources");
  expect(() =>
    f.directory.register({
      sessionId: "external",
      projectId: projectA,
      createdAt,
      source: { runtime: "claude-code", origin: "desktop" },
    }),
  ).toThrow("injected");
  expect(state()).toEqual(after);
  heal();
  expect(f.directory.sessionRecord({ hostId, sessionId: "external" }, [rootId])).toBeNull();
});

test("writes in one project never touch another project's rows or version", () => {
  const f = fixture();
  f.register("a", projectA);
  f.register("b", projectB);
  const { hostId } = f.directory;
  f.directory.updateSettings(f.key("a", "op"), { model: "model-a", permission: "plan" }, f.access);
  f.directory.updateMeta(f.key("a", "op"), { pinned: true }, f.access);
  expect([f.version(projectA), f.version(projectB)]).toEqual([3, 1]);
  expect(f.directory.sessionRecord({ hostId, sessionId: "b" }, [rootId])).toMatchObject({
    projectId: projectB,
    directoryVersion: 1,
    settings: {},
    meta: {},
  });
  // The same operation id on another Session is a different operation.
  expect(
    committed(f.directory.updateSettings(f.key("b", "op"), { model: "model-b" }, f.access)),
  ).toMatchObject({ changed: true, replayed: false, directoryVersion: 2 });
  expect([f.version(projectA), f.version(projectB)]).toEqual([3, 2]);
  expect(f.directory.sessionRecord({ hostId, sessionId: "a" }, [rootId])).toMatchObject({
    projectId: projectA,
    directoryVersion: 3,
    settings: { model: "model-a", permission: "plan" },
    meta: { pinnedAt: 1_000 },
  });
});

test("unregistered, replaced and revoked Sessions refuse writes, replays and reads", () => {
  const f = fixture();
  const { hostId } = f.directory;
  f.register("s");
  const patch = { model: "model-1" };
  const write = (
    key = f.key("s", "op"),
    access: Parameters<SessionV2Directory["updateSettings"]>[2] = f.access,
  ) => f.directory.updateSettings(key, patch, access);
  expect(committed(write()).changed).toBe(true);
  const rows = () =>
    f.raw((db) => [
      db.all("SELECT * FROM session_settings"),
      db.all("SELECT * FROM session_meta"),
      db.all("SELECT * FROM directory_writes"),
      db.all("SELECT * FROM project_versions"),
    ]);
  const before = rows();

  // Never registered: a Session that only exists on disk, and a draft.
  f.create("on-disk-only");
  expect(write(f.key("on-disk-only", "op"))).toBeNull();
  const mount = { rootId, identity: "mount-a" };
  f.directory.inputReservation(
    { hostId, projectId: projectA, sessionId: "mobile-draft", operationId: "o", inputId: "i" },
    [rootId],
    "mobile:device-a",
    "digest",
    true,
    mount,
    [mount],
  );
  expect(write(f.key("mobile-draft", "op"))).toBeNull();
  expect(
    f.directory.updateMeta(f.key("mobile-draft", "op"), { pinned: true }, f.access),
  ).toBeNull();

  // Revoked: the writer's current roots no longer include the Session's root.
  for (const rootIds of [[], ["another-root"]])
    expect(write(f.key("s", "new-op"), { principal, rootIds })).toBeNull();
  expect(write(f.key("s", "new-op"), { ...f.access, cwd: f.dir })).toBeNull();
  // A replay is admitted like a first request, so it leaks nothing after revocation.
  expect(write(f.key("s", "op"), { principal, rootIds: ["another-root"] })).toBeNull();
  expect(f.directory.sessionRecord({ hostId, sessionId: "s" }, ["another-root"])).toBeNull();
  expect(write({ ...f.key("s", "new-op"), hostId: "another-host" })).toBeNull();
  expect(write(f.key("s", "new-op"), { ...f.access, principal: "" })).toBeNull();
  expect(write(f.key("s", "op"))).toMatchObject({ kind: "committed", replayed: true });

  // Replaced: another Session now answers to the registered id.
  rmSync(join(f.sessions, "s"), { recursive: true, force: true });
  const replacement = new SessionManager(f.sessions).create(f.cwd, "fixture-model", "fixture", "s");
  new SessionManager(f.sessions).saveStateOrUpdateFields(replacement.state, {
    project: { projectId: projectA, mainRootId: rootId },
    startedAt: replacement.state.startedAt + 1,
  });
  expect(write(f.key("s", "new-op"))).toBeNull();
  expect(write(f.key("s", "op"))).toBeNull();
  expect(f.directory.updateMeta(f.key("s", "new-op"), { archived: true }, f.access)).toBeNull();
  expect(f.directory.sessionRecord({ hostId, sessionId: "s" }, [rootId])).toBeNull();
  expect(rows()).toEqual(before);
});

test("two connections writing different fields lose nothing", () => {
  const f = fixture();
  f.register("s");
  const second = f.open();
  const { hostId } = f.directory;
  f.directory.updateSettings(f.key("s", "a1"), { permission: "plan" }, f.access);
  second.updateSettings(f.key("s", "b1"), { model: "model-1", effort: "high" }, f.access);
  f.directory.updateMeta(f.key("s", "a2"), { pinned: true }, f.access);
  second.updateMeta(f.key("s", "b2"), { customTitle: "Named" }, f.access);
  f.directory.updateSettings(f.key("s", "a3"), { permission: "default" }, f.access);
  for (const directory of [f.directory, second])
    expect(directory.sessionRecord({ hostId, sessionId: "s" }, [rootId])).toMatchObject({
      directoryVersion: 6,
      settings: { permission: "default", model: "model-1", effort: "high" },
      meta: { customTitle: "Named", pinnedAt: 1_000 },
    });
});

test("two processes writing at once commit every change exactly once", async () => {
  const f = fixture();
  f.register("s");
  const { hostId } = f.directory;
  const count = 20;
  // Each child opens the shared file like another Host process and commits a
  // run of writes that all differ, retrying only while SQLite reports it busy.
  // Opening takes the write lock too, so it can meet the other child's writes.
  const script = `
    import { SessionV2Directory } from ${JSON.stringify(
      fileURLToPath(new URL("./session-v2-directory.ts", import.meta.url)),
    )};
    const [v2, sessions, kind] = process.argv.slice(-3);
    const busy = async (attempt, error) => {
      if (!String(error?.code ?? error).includes("BUSY") || attempt >= 400) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    let directory;
    for (let attempt = 0; !directory; attempt++) {
      try {
        directory = new SessionV2Directory(v2, sessions);
      } catch (error) {
        await busy(attempt, error);
      }
    }
    const access = { principal: "writer:" + kind, rootIds: [${JSON.stringify(rootId)}] };
    const modes = ["default", "acceptEdits", "plan"];
    for (let i = 0; i < ${count}; i++) {
      const key = { hostId: directory.hostId, sessionId: "s", operationId: kind + "-" + i };
      for (let attempt = 0; ; attempt++) {
        try {
          const result = kind === "settings"
            ? directory.updateSettings(key, { permission: modes[i % 3] }, access)
            : directory.updateMeta(key, { customTitle: "title-" + i }, access);
          if (result?.kind !== "committed" || !result.changed) throw new Error("lost: " + JSON.stringify(result));
          break;
        } catch (error) {
          await busy(attempt, error);
        }
      }
    }
    directory.close();
  `;
  const children = ["settings", "meta"].map((kind) =>
    Bun.spawn([process.execPath, "-e", script, f.v2, f.sessions, kind], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
      killSignal: "SIGKILL",
    }),
  );
  cleanups.push(() => children.forEach((child) => child.kill("SIGKILL")));
  for (const child of children) {
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  }
  // One registration plus every one of the 2 × count changes, none merged or dropped.
  expect(f.version()).toBe(1 + 2 * count);
  expect(f.directory.sessionRecord({ hostId, sessionId: "s" }, [rootId])).toMatchObject({
    directoryVersion: 1 + 2 * count,
    settings: { permission: ["default", "acceptEdits", "plan"][(count - 1) % 3]! },
    meta: { customTitle: `title-${count - 1}` },
  });
  expect(
    f.raw((db) => db.get<{ n: number }>("SELECT count(*) AS n FROM directory_writes")!.n),
  ).toBe(2 * count);
}, 90_000);

test("creation, no-op updates and clears retain distinct field authority after reopening", () => {
  const f = fixture();
  const sessionId = "settings-origin";
  const createdAt = f.create(sessionId);
  const settings = { model: "first", permission: "default" };
  expect(f.directory.register({ sessionId, projectId: projectA, createdAt, settings })).toBe(true);
  const key = f.key(sessionId, "same");
  const read = () => f.open().sessionRecord(key, [rootId]);
  expect(read()).toMatchObject({ settings, writtenSettings: [] });
  const update = (
    operationId: string,
    patch: Parameters<SessionV2Directory["updateSettings"]>[1],
  ) => f.directory.updateSettings(f.key(sessionId, operationId), patch, f.access);
  expect(committed(update("same", { permission: "default" }))).toEqual({
    value: settings,
    changed: false,
    replayed: false,
    directoryVersion: 1,
  });
  expect(read()?.writtenSettings).toEqual(["permission"]);
  expect(update("same", { model: "first" })).toEqual({ kind: "conflict" });
  expect(read()?.writtenSettings).toEqual(["permission"]);
  expect(committed(update("empty", { effort: null })).changed).toBe(false);
  expect(committed(update("same", { permission: "default" })).replayed).toBe(true);
  expect(read()).toMatchObject({
    settings,
    writtenSettings: ["permission", "effort"],
    directoryVersion: 1,
  });
  expect(committed(update("clear", { model: null })).value).toEqual({ permission: "default" });
  expect(read()?.writtenSettings).toEqual(["permission", "model", "effort"]);
});
