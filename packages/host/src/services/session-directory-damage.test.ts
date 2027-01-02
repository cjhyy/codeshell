import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import type { SessionDirectoryEntry, SessionInputKey } from "@cjhyy/code-shell-core/session-v2";
import type { RestoreProgress } from "./session-directory-restore.js";
import {
  directoryMethods as methods,
  SessionDirectoryService,
  type DirectoryAuthority,
} from "./session-directory-service.js";
import * as files from "./session-files.js";
import { createSessionHistoryWorker } from "./session-history-worker.js";
import { SessionV2Directory } from "./session-v2-directory.js";

// Synthetic Sessions in private temporary directories only. They are created,
// listed, opened and continued the way a Host does it.
const projectId = "project-a";
const rootId = "root-a";
const principal = "desktop";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "directory-damage-")));
  const sessions = join(home, "sessions");
  const cwd = join(home, "workspace");
  const v2 = join(home, "session-v2");
  const ledger = join(v2, "directory.sqlite");
  mkdirSync(sessions);
  mkdirSync(cwd);
  const manager = new SessionManager(sessions);
  let created = 0;

  /** One run of a Host over the same data directory, later than all before it. */
  function host(batch?: number) {
    while (Date.now() <= created);
    const directory = new SessionV2Directory(v2, sessions);
    const history = createSessionHistoryWorker(v2, sessions);
    const service = new SessionDirectoryService({
      hostId: async () => directory.hostId,
      project: async (id) => directory.registeredProject(id) ?? null,
      request: async (command) =>
        directory.directory.run(
          command.kind === "restore" || command.kind === "reconcile"
            ? { ...command, limit: batch }
            : command,
        ),
      repair: async (ids) => {
        for (const id of ids) history.project(id);
      },
    });
    const auth: DirectoryAuthority = {
      principal,
      assertCurrent() {},
      projects: async (id) => ({ ids: [id ?? projectId], scope: "all" }),
      authorize: async (row) => ({ view: await auth.present(row), assertCurrent() {} }) as never,
      present: async (row) => ({
        ...row,
        defaults: { user: { permission: "acceptEdits", model: "default" } },
        unavailableModels: [],
        pendingApprovals: 0,
        pendingQuestions: 0,
      }),
      async release() {},
    };
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      history.close();
      directory.close();
    };
    cleanups.push(close);
    const { hostId } = directory;
    const address = (sessionId: string) => ({ hostId, projectId, sessionId });
    const list = async (options = {}) =>
      (await service.read(methods.list, { hostId, projectId, ...options }, auth)) as {
        directoryVersion: number;
        sessions: SessionDirectoryEntry[];
      };
    return {
      directory,
      service,
      hostId,
      address,
      close,
      list,
      snapshot: () => service.snapshot(auth, projectId),
      ids: async () => (await list()).sessions.map((s) => s.sessionId).sort(),
      meta: (sessionId: string, patch: object) =>
        service.read(
          methods.meta,
          { hostId, sessionId, operationId: randomUUID(), ...patch },
          auth,
        ),
      settings: (sessionId: string, patch: object) =>
        service.read(
          methods.settings,
          { hostId, sessionId, operationId: randomUUID(), ...patch },
          auth,
        ),
      /** `sessions/open` and the reservation of its next input. */
      async resume(sessionId: string) {
        const coverage = directory.historyIdentity(address(sessionId), [rootId], cwd);
        await service.single(auth, sessionId, coverage!);
        const key = { ...address(sessionId), inputId: randomUUID(), operationId: randomUUID() };
        return directory.inputReservation(key, [rootId], principal, "digest")?.kind;
      },
      receipt: (key: Omit<SessionInputKey, "hostId">) =>
        directory.inputReservation({ ...key, hostId }, [rootId], principal, "digest", false),
    };
  }

  type Host = ReturnType<typeof host>;
  /** A Session as its Host creates it, with one run. */
  function create(
    owner: Host,
    sessionId: string,
    { runtime = "native" as "native" | "codex", proven = true, registered = true } = {},
  ) {
    const source = { origin: "desktop", runtime } as const;
    const proof = {
      id: randomUUID(),
      ...source,
      ...(runtime !== "native" && { ready: true as const }),
    };
    const { state } = manager.create(
      cwd,
      "model",
      runtime === "native" ? "provider" : runtime,
      sessionId,
      null,
      "desktop",
      "work",
      false,
      undefined,
      { project: { projectId, mainRootId: rootId }, capture: true, ...(proven && { proof }) },
    );
    created = state.startedAt;
    if (registered)
      expect(
        proven
          ? owner.directory.commitCreation({
              sessionId,
              projectId,
              rootId,
              cwd,
              source,
              createdAt: state.startedAt,
              proofId: proof.id,
              incarnation: state.sessionV2Creation!.coverage,
            })
          : owner.directory.register({
              sessionId,
              projectId,
              source,
              createdAt: state.startedAt,
            }) && "created",
      ).toBe("created");
    const runId = `run-${sessionId}`;
    manager.startSessionRun(manager.readSessionState(sessionId)!, runId);
    const output = new SessionOutputJournal(sessions, sessionId, runId);
    for (const event of [
      { type: "session_started", sessionId, promptTokens: 0 },
      {
        type: "session_user_message",
        sessionId,
        clientMessageId: "first",
        timestamp: state.startedAt,
        text: `question of ${sessionId}`,
      },
    ])
      output.append({ ...event, runId } as StreamEvent);
    manager.updateSessionState(sessionId, { status: "completed" });
    owner.directory.directory.run({ kind: "refresh", ids: [sessionId] });
  }

  const raw = <T>(work: (db: StorageDatabase) => T) => {
    const db = sqliteDriver()!(ledger);
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  /** The damaged files a replacement has set aside. */
  const kept = () =>
    readdirSync(v2)
      .filter((name) => name.startsWith("quarantine-"))
      .map((name) => join(v2, name));
  return { home, sessions, cwd, v2, ledger, manager, host, create, raw, kept };
}

/** Overwrites part of a file without changing its size. */
function overwrite(file: string, position: number, length: number, value = 0xa5) {
  const fd = openSync(file, "r+");
  try {
    writeSync(fd, Buffer.alloc(length, value), 0, length, position);
  } finally {
    closeSync(fd);
  }
}

type Fixture = ReturnType<typeof fixture>;
function edit(f: Fixture, id: string, change: (state: Record<string, any>) => void) {
  const path = join(f.sessions, id, "state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  change(state);
  writeFileSync(path, JSON.stringify(state));
}
/** The same bytes in new files, as after a backup. */
function copyBack(f: Fixture, id: string) {
  const path = join(f.sessions, id);
  cpSync(path, path + ".bak", { recursive: true });
  rmSync(path, { recursive: true });
  renameSync(path + ".bak", path);
}
const page = (f: Fixture, name: string) =>
  f.raw(
    (db) =>
      db.get<{ rootpage: number }>("SELECT rootpage FROM sqlite_master WHERE name=?", [name])!,
  ).rootpage;
/** `keeps`: whether the ledger's own facts can still be read from what is left. */
const damages: Record<
  string,
  { damage(f: Fixture): void; keeps: { host: boolean; title: boolean } }
> = {
  "a header that is not SQLite's": {
    damage: (f) => overwrite(f.ledger, 0, 100),
    keeps: { host: true, title: true },
  },
  "a bad page among the registrations": {
    damage: (f) => overwrite(f.ledger, (page(f, "registered_sessions") - 1) * 4096, 4096),
    keeps: { host: true, title: true },
  },
  "half of the file": {
    damage: (f) => truncateSync(f.ledger, statSync(f.ledger).size / 2),
    keeps: { host: true, title: true },
  },
  "a schema page cut off after its header": {
    damage: (f) => {
      // Preserve the first leaves and the first byte of the last leaf.
      // An incomplete leaf must not prevent reading the earlier tables.
      const root = readFileSync(f.ledger);
      expect(root[100]).toBe(5);
      const rightmost = root.readUInt32BE(108);
      expect(root[(rightmost - 1) * 4096]).toBe(13);
      truncateSync(f.ledger, (rightmost - 1) * 4096 + 1);
    },
    keeps: { host: true, title: true },
  },
  "no bytes at all": {
    damage: (f) => truncateSync(f.ledger, 0),
    keeps: { host: false, title: false },
  },
  "no file": { damage: (f) => rmSync(f.ledger), keeps: { host: false, title: false } },
};

for (const [name, { damage, keeps }] of Object.entries(damages))
  test(`a ledger with ${name}: every Session is listed, opens and continues, and the old file is kept`, async () => {
    const f = fixture();
    const before = f.host();
    f.create(before, "native");
    f.create(before, "phone", { proven: false });
    f.create(before, "external", { runtime: "codex" });
    await before.service.reconcile();
    const ids = ["external", "native", "phone"];
    expect(await before.ids()).toEqual(ids);
    await before.meta("native", { customTitle: "Chosen title" });
    const { directoryVersion } = await before.list();
    const { sequence } = await before.snapshot();
    before.close();
    damage(f);
    const old = existsSync(f.ledger) ? readFileSync(f.ledger) : undefined;

    const after = f.host();
    await after.service.reconcile();
    const listing = await after.list();
    expect(listing.sessions.map((s) => s.sessionId).sort()).toEqual(ids);
    for (const id of ids) {
      expect(listing.sessions.find((s) => s.sessionId === id)).toMatchObject({
        source: { origin: "desktop", runtime: id === "external" ? "codex" : "native" },
        title: id === "native" && keeps.title ? "Chosen title" : `question of ${id}`,
      });
      expect(await after.resume(id)).toBe("reserved");
    }
    if (keeps.host) {
      // Clients of this Host go on, and none of them has seen a later version.
      expect(after.hostId).toBe(before.hostId);
      expect(listing.directoryVersion).toBeGreaterThan(directoryVersion);
      expect((await after.snapshot()).sequence).toBeGreaterThan(sequence);
    }
    // A repeated request to create one of them is still recognized.
    const receipts = "SELECT sessionId FROM session_creation_receipts ORDER BY sessionId";
    expect(f.raw((db) => db.all(receipts))).toEqual([
      { sessionId: "external" },
      { sessionId: "native" },
    ]);
    expect(f.kept().map((folder) => readFileSync(join(folder, "directory.sqlite")))).toEqual(
      old ? [old] : [],
    );
  });

test("a healthy ledger never looks for Sessions on disk", async () => {
  const f = fixture();
  const first = f.host();
  f.create(first, "listed");
  await first.service.reconcile();
  // Its registration was refused or taken back: nothing registers it behind the user's back.
  f.create(first, "unlisted", { registered: false });
  first.close();
  // A ledger from a release that knows nothing about restoring.
  f.raw((db) => db.exec("DROP TABLE directory_restore; DROP TABLE directory_restore_sessions"));
  const scan = spyOn(files, "scanSessionDirectoriesSync");
  try {
    const next = f.host();
    await next.service.reconcile();
    expect(await next.ids()).toEqual(["listed"]);
    expect(scan).not.toHaveBeenCalled();
  } finally {
    scan.mockRestore();
  }
  expect(f.kept()).toEqual([]);
});

test("a Session that cannot be registered again is named with its reason and stops no other", async () => {
  const f = fixture();
  const before = f.host();
  const refusals = {
    torn: "unreadable",
    odd: "unreadable",
    untitled: "unreadable",
    undated: "unreadable",
    forged: "unproven",
    redated: "unproven",
    copied: "damaged",
    tampered: "damaged",
  } as const;
  for (const id of ["good", "imported", ...Object.keys(refusals)]) f.create(before, id);
  f.create(before, "older", { proven: false, registered: false });
  before.close();
  writeFileSync(join(f.sessions, "torn", "state.json"), '{"sessionId":"torn"');
  // The ledger does not take the first of these values, and a list cannot show the others.
  edit(f, "odd", (state) => (state.workspace = { kind: "main", root: {} }));
  edit(f, "untitled", (state) => (state.title = 5));
  edit(f, "undated", (state) => (state.archivedAt = "yesterday"));
  edit(f, "forged", (state) => (state.sessionV2Creation.coverage = "0".repeat(64)));
  edit(f, "redated", (state) => state.sessionV2CreatedAt--);
  edit(f, "older", (state) => delete state.sessionV2CreatedAt);
  copyBack(f, "copied");
  overwrite(join(f.sessions, "copied", "output-journal-head.json"), 0, 1);
  const journal = join(f.sessions, "tampered", "output-journal.jsonl");
  writeFileSync(journal, readFileSync(journal, "utf8").replace("question of", "question or"));
  truncateSync(f.ledger, 0);

  const after = f.host();
  const notices: RestoreProgress[] = [];
  after.service.onRestore((progress) => notices.push(progress));
  await after.service.reconcile();
  expect(await after.ids()).toEqual(["good", "imported"]);
  // Copy proofs yield to the next batch, which can add an in-progress notice.
  const completed = notices.filter(({ more }) => !more);
  expect(completed).toHaveLength(1);
  const [{ refused, ...rest }] = completed;
  const settledCount = notices.length;
  expect(rest).toEqual({ restored: 2, legacy: 1, replaced: true, first: true, more: false });
  expect(Object.fromEntries(refused.map((r) => [r.sessionId, r.reason]))).toEqual(refusals);
  after.close();

  // The next start says nothing new, until one of them can be read again.
  const quiet = f.host();
  quiet.service.onRestore((progress) => notices.push(progress));
  await quiet.service.reconcile();
  expect(notices).toHaveLength(settledCount);
  quiet.close();
  edit(f, "forged", (state) => delete state.sessionV2Creation);
  const later = f.host();
  await later.service.reconcile();
  // Whoever listens first hears about it, however late.
  later.service.onRestore((progress) => notices.push(progress));
  expect(notices[settledCount]).toMatchObject({ restored: 3, first: false, more: false });
  expect(await later.ids()).toEqual(["forged", "good", "imported"]);
});

test("Sessions that lost their ledger are named even when none can be listed, older ones are not", async () => {
  const f = fixture();
  const start = async () => {
    const host = f.host();
    const notices: RestoreProgress[] = [];
    host.service.onRestore((progress) => notices.push(progress));
    await host.service.reconcile();
    expect(await host.ids()).toEqual([]);
    host.close();
    return notices.filter(({more})=>!more);
  };
  const before = f.host();
  for (const id of ["older", "moved"]) {
    f.create(before, id, { proven: false, registered: false });
    edit(f, id, (state) => delete state.sessionV2CreatedAt);
  }
  copyBack(f, "moved");
  before.close();
  // The first start of a release that has a ledger: nothing was ever lost.
  rmSync(f.ledger);
  expect(await start()).toEqual([]);

  const created = f.host();
  f.create(created, "copied");
  created.close();
  copyBack(f, "copied");
  overwrite(join(f.sessions, "copied", "output-journal-head.json"), 0, 1);
  rmSync(f.ledger);
  expect(await start()).toEqual([
    {
      restored: 0,
      refused: [{ sessionId: "copied", reason: "damaged" }],
      legacy: 2,
      replaced: false,
      first: true,
      more: false,
    },
  ]);
});

test("a restore that stops half way is told once, and goes on with the next list or the next start", async () => {
  const f = fixture();
  const before = f.host();
  const ids = ["a", "b", "c", "d", "e"];
  for (const id of ids) f.create(before, id);
  before.close();
  truncateSync(f.ledger, 0);

  const first = f.host(2);
  const notices: RestoreProgress[] = [];
  first.service.onRestore((progress) => notices.push(progress));
  const { directory } = first.directory;
  const run = directory.run.bind(directory);
  const batches = spyOn(directory, "run").mockImplementation((command) => {
    if (command.kind === "restore" && notices.length) throw Error("database or disk is full");
    return run(command);
  });
  await expect(first.service.reconcile()).rejects.toThrow("full");
  expect(notices).toMatchObject([{ more: true, restored: 2, refused: [], replaced: true }]);
  // The latest Sessions come first.
  expect(await first.ids()).toEqual(["d", "e"]);
  // It is too early for a list to begin another pass.
  expect(batches.mock.calls.filter(([command]) => command.kind === "restore")).toHaveLength(2);
  batches.mockRestore();
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
  try {
    expect(await first.ids()).toEqual(["d", "e"]);
    // The list began a pass of its own, and concurrent callers share it.
    await first.service.reconcile();
  } finally {
    clock.mockRestore();
  }
  expect(await first.ids()).toEqual(ids);
  expect(notices.slice(1)).toMatchObject([{ more: false, restored: 5 }]);
  first.close();

  truncateSync(f.ledger, 0);
  const stopped = f.host();
  const versions: number[] = [];
  for (const [one, other] of ["ed", "cb"]) {
    expect(stopped.directory.directory.run({ kind: "restore", limit: 2 })).toMatchObject({
      changed: [{ sessionId: one }, { sessionId: other }],
    });
    versions.push((await stopped.list()).directoryVersion);
  }
  // A client takes the second list for a new one.
  expect(versions[1]).toBeGreaterThan(versions[0]);
  stopped.close();
  const next = f.host();
  await next.service.reconcile();
  expect(await next.ids()).toEqual(ids);
});

test("a Session that is still being created, or is only a draft, is left to its creator", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "one");
  // Its first input is reserved, but not accepted yet.
  f.create(before, "draft", { registered: false });
  const draft = ["draft", projectId, principal, rootId, "identity", "incarnation"];
  f.raw((db) => db.run("INSERT INTO mobile_session_drafts VALUES (?,?,?,?,?,?)", draft));
  const inputs = (page(f, "session_inputs") - 1) * 4096;
  before.close();
  overwrite(f.ledger, 0, 100);
  const after = f.host();
  f.create(after, "starting", { registered: false });
  const notices: RestoreProgress[] = [];
  after.service.onRestore((progress) => notices.push(progress));
  await after.service.reconcile();
  expect(await after.ids()).toEqual(["one"]);
  expect(notices).toMatchObject([{ restored: 1, refused: [], legacy: 0 }]);
  after.close();

  // Without the receipt of its input nothing can publish the draft any more.
  overwrite(f.ledger, inputs, 4096);
  const lost = f.host();
  await lost.service.reconcile();
  expect(await lost.ids()).toEqual(["draft", "one", "starting"]);
});

test("values of a damaged ledger that mean nothing stay behind, and hold up nothing", async () => {
  const f = fixture();
  const before = f.host();
  const ids = ["archiving", "queued", "stated", "titled"];
  for (const id of ids) f.create(before, id);
  await before.meta("stated", { customTitle: "Chosen title" });
  before.close();
  f.raw((db) => {
    const add = (table: string, values: string, id: string) =>
      db.run(
        `INSERT INTO ${table} SELECT sessionId, incarnation, ${values} FROM registered_sessions WHERE sessionId=?`,
        [id],
      );
    // The Host that was archiving it is gone, although its process id is in use again.
    add("directory_archives", `'${process.pid}/host/token', 0`, "archiving");
    add("session_turn_queue", "1, 0, '['", "queued");
    db.run("UPDATE directory_state SET facts='{' WHERE sessionId='stated'");
    db.run("INSERT INTO session_meta VALUES ('titled', x'00', NULL, NULL, 1)");
  });
  overwrite(f.ledger, 0, 100);
  const after = f.host();
  await after.service.reconcile();
  const { sessions } = await after.list();
  expect(Object.fromEntries(sessions.map((s) => [s.sessionId, s.title]))).toEqual({
    archiving: "question of archiving",
    queued: "question of queued",
    stated: "Chosen title",
    titled: "question of titled",
  });
  for (const id of ids) expect(await after.resume(id)).toBe("reserved");
  expect(f.raw((db) => db.all("SELECT * FROM session_turn_queue"))).toEqual([]);
});

test("how a restore ended is told even when the startup pass fails after it", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "one");
  before.close();
  rmSync(f.ledger);
  const after = f.host();
  const notices: RestoreProgress[] = [];
  after.service.onRestore((progress) => notices.push(progress));
  const { directory } = after.directory;
  const run = directory.run.bind(directory);
  spyOn(directory, "run").mockImplementation((command) => {
    if (command.kind === "reconcile") throw Error("database is locked");
    return run(command);
  });
  await expect(after.service.reconcile()).rejects.toThrow("locked");
  expect(notices).toMatchObject([{ restored: 1, refused: [], replaced: false, more: false }]);
});

test("a ledger that cannot be opened for now is not taken for a damaged one", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "one");
  await before.meta("one", { customTitle: "Chosen title" });
  before.close();
  const old = readFileSync(f.ledger);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(f.ledger, 0);
    expect(() => f.host()).toThrow();
    chmodSync(f.ledger, 0o600);
  }
  expect(readFileSync(f.ledger)).toEqual(old);
  // Another process is writing.
  const db = sqliteDriver()!(f.ledger);
  db.exec("BEGIN EXCLUSIVE");
  expect(() => f.host()).toThrow();
  db.exec("ROLLBACK");
  db.close();
  const after = f.host();
  expect((await after.list()).sessions).toMatchObject([{ title: "Chosen title" }]);
  expect(f.kept()).toEqual([]);
});

test("a full disk fails the write that needs room, not the ledger or anything after it", async () => {
  const f = fixture();
  const host = f.host();
  f.create(host, "one");
  // The limit belongs to this connection, like a disk that is full for now.
  const { db } = host.directory as unknown as { db: StorageDatabase };
  db.exec(
    `PRAGMA max_page_count=${db.get<{ page_count: number }>("PRAGMA page_count")!.page_count}`,
  );
  const fill = async () => {
    for (;;) await host.meta("one", { customTitle: randomUUID().repeat(12) });
  };
  await expect(fill()).rejects.toThrow("full");
  expect(host.directory.damaged).toBe(false);
  expect(await host.ids()).toEqual(["one"]);
  db.exec("PRAGMA max_page_count=1000000");
  await host.meta("one", { customTitle: "Chosen title" });
  expect((await host.list()).sessions).toMatchObject([{ title: "Chosen title" }]);
  expect(await host.resume("one")).toBe("reserved");
  host.close();
  const next = f.host();
  expect((await next.list()).sessions).toMatchObject([{ title: "Chosen title" }]);
  expect(f.kept()).toEqual([]);
});

test("a damaged ledger is only replaced once no other Host uses it", async () => {
  const f = fixture();
  const other = f.host();
  f.create(other, "one");
  overwrite(f.ledger, (page(f, "registered_sessions") - 1) * 4096, 4096);
  expect(() => f.host()).toThrow();
  expect(f.kept()).toEqual([]);
  other.close();
  const after = f.host();
  await after.service.reconcile();
  expect(await after.ids()).toEqual(["one"]);
  expect(f.kept()).toHaveLength(1);
});

test("a replacement that was cut short is finished at the next start", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "one");
  await before.meta("one", { customTitle: "Chosen title" });
  before.close();
  overwrite(f.ledger, 0, 100);
  // The files beside it belong to it. This one has nothing to roll back.
  const journal = f.ledger + "-journal";
  writeFileSync(journal, Buffer.alloc(512));
  f.host().close();
  const [folder] = f.kept();
  const kept = ["directory.sqlite", "directory.sqlite-journal"];
  expect(readdirSync(folder).sort()).toEqual(kept);
  expect(existsSync(journal)).toBe(false);
  // The process ended after the damaged file was moved, before the new one took its place.
  renameSync(f.ledger, join(folder, "next.sqlite"));
  renameSync(join(folder, kept[1]), journal);
  const after = f.host();
  expect(after.hostId).toBe(before.hostId);
  await after.service.reconcile();
  expect((await after.list()).sessions).toMatchObject([
    { sessionId: "one", title: "Chosen title" },
  ]);
  expect(f.kept()).toEqual([folder]);
  expect(readdirSync(folder).sort()).toEqual(kept);
  expect(existsSync(journal)).toBe(false);
});

test("damage found while the Host runs: opening the ledger again keeps the Host's id", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "one");
  // It keeps a connection of its own, and outlives the ledger.
  const history = createSessionHistoryWorker(f.v2, f.sessions);
  cleanups.push(() => history.close());
  history.project("one");
  overwrite(f.ledger, 0, statSync(f.ledger).size);
  await expect(before.list()).rejects.toThrow();
  expect(before.directory.damaged).toBe(true);
  before.close();
  const directory = new SessionV2Directory(
    f.v2,
    f.sessions,
    undefined,
    Date.now,
    undefined,
    before.hostId,
  );
  cleanups.push(() => directory.close());
  expect(directory.hostId).toBe(before.hostId);
  expect(directory.directory.run({ kind: "restore" })).toMatchObject({
    changed: [{ projectId, sessionId: "one" }],
  });
  history.project("one");
  expect(directory.directory.run({ kind: "rows", projects: [projectId] })).toMatchObject({
    rows: [{ activity: { firstMessage: "question of one" } }],
  });
});

test("an input whose receipt is lost is unknown, and one that was never sent is not", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "one");
  const sent = { projectId, sessionId: "one", inputId: "input", operationId: "send" };
  const key = { ...sent, hostId: before.hostId };
  expect(before.directory.inputReservation(key, [rootId], principal, "digest")?.kind).toBe(
    "reserved",
  );
  before.close();
  const never = { ...sent, inputId: "never", operationId: "never" };
  overwrite(f.ledger, 0, 100);
  const readable = f.host();
  expect(readable.receipt(sent)?.kind).toBe("existing");
  expect(readable.receipt(never)?.kind).toBe("missing");
  readable.close();
  const inputs = (page(f, "session_inputs") - 1) * 4096;
  const readableLedger = readFileSync(f.ledger);
  for (const damage of [
    () => overwrite(f.ledger, inputs, 4096),
    // The page can still be read, but says that it holds no rows.
    () => overwrite(f.ledger, inputs + 3, 2, 0),
    // The page is sound, but one of its values is not.
    () => {
      f.raw((db) => db.exec("UPDATE session_inputs SET digest=x'00'"));
      overwrite(f.ledger, 0, 100);
    },
  ]) {
    writeFileSync(f.ledger, readableLedger);
    damage();
    const lost = f.host();
    // Sending it again could run it twice, so nothing may call it missing.
    expect(lost.receipt(sent)).toMatchObject({ kind: "existing", turnId: null, rejection: null });
    lost.close();
  }
  const later = f.host();
  f.create(later, "two");
  expect(later.receipt({ ...never, sessionId: "two" })?.kind).toBe("missing");
});

test("rows that are out of order in a damaged ledger do not hold up the start", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "one");
  before.close();
  f.raw((db) =>
    db.transaction(() => {
      for (let row = 1; row <= 600; row++)
        db.run("INSERT INTO session_input_offsets VALUES (?, 0)", [`row-${row}`]);
    }),
  );
  // Row 256 now claims to be row 0, so reading on after it begins anew.
  const at = readFileSync(f.ledger).indexOf("\x82\x00\x03\x1b\x08row-256", "latin1");
  expect(at).toBeGreaterThan(0);
  overwrite(f.ledger, at, 1, 0x80);
  const after = f.host();
  await after.service.reconcile();
  expect(await after.ids()).toEqual(["one"]);
  expect(f.raw((db) => db.all("SELECT token FROM session_input_offsets"))).toHaveLength(600);
});

test("an archived Session comes back archived", async () => {
  const f = fixture();
  const before = f.host();
  for (const id of ["active", "archived"]) f.create(before, id);
  await before.meta("archived", { archived: true });
  const all = { includeArchived: true };
  const marks = async (host: typeof before) =>
    Object.fromEntries((await host.list(all)).sessions.map((s) => [s.sessionId, s.archivedAt]));
  const expected = await marks(before);
  expect(expected).toEqual({ active: undefined, archived: expect.any(Number) });
  before.close();
  truncateSync(f.ledger, 0);
  const after = f.host();
  await after.service.reconcile();
  expect(await after.ids()).toEqual(["active"]);
  expect(await marks(after)).toEqual(expected);
});

test("an external Session cannot gain edit access when the directory loses its permission", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "external", { runtime: "codex" });
  await before.settings("external", { permission: "default" });
  before.close();
  truncateSync(f.ledger, 0);
  const after = f.host();
  await after.service.reconcile();
  const { sessions } = await after.list();
  expect(sessions[0]?.settings.permission).toBe("default");
});

test("a permission that only the ledger held falls back to the defaults, but never past the last run's limits", async () => {
  const f = fixture();
  const before = f.host();
  const last = {
    planned: "plan",
    asked: "default",
    edited: "acceptEdits",
    trusted: "bypassPermissions",
    earlier: "plan",
  };
  for (const [id, permissionMode] of Object.entries(last)) {
    f.create(before, id);
    // The last one is not the mode of its last run.
    const runId = `run-${id === "earlier" ? "before" : id}`;
    f.manager.updateSessionState(id, {
      runPermissionProfile: { runId, permissionMode } as never,
    });
  }
  await before.settings("edited", { permission: "acceptEdits" });
  before.close();
  truncateSync(f.ledger, 0);
  const after = f.host();
  await after.service.reconcile();
  const { sessions } = await after.list();
  expect(Object.fromEntries(sessions.map((s) => [s.sessionId, s.settings]))).toEqual({
    planned: { permission: "plan" },
    asked: { permission: "default" },
    // The defaults may allow more than edits by now, or less.
    edited: { permission: "default" },
    trusted: {},
    earlier: { permission: "default" },
  });
});

for (const missing of [false, true])
  test(
    "copied Sessions prove their content before continuation, ledger missing " + missing,
    async () => {
      const f = fixture();
      const before = f.host();
      for (const id of ["one", "two", "damaged", "foreign"]) f.create(before, id);
      await before.service.reconcile();
      before.close();
      const old = f.manager.readSessionState("one")!.outputJournalBinding!;
      for (const id of ["one", "two", "damaged"]) copyBack(f, id);
      const file = join(f.sessions, "damaged", "output-journal.jsonl");
      const bytes = readFileSync(file);
      overwrite(file, bytes.indexOf("question of"), 1, 0x70);
      const foreign = join(f.sessions, "foreign");
      rmSync(foreign, { recursive: true });
      cpSync(join(f.sessions, "two"), foreign, { recursive: true });
      if (missing) rmSync(f.ledger);
      const after = f.host(1);
      const notices: RestoreProgress[] = [];
      after.service.onRestore((value) => notices.push(value));
      await after.service.reconcile();
      expect(await after.ids()).toEqual(missing ? ["one", "two"] : ["damaged", "one", "two"]);
      const notice = notices.at(-1)!;
      expect(notice.restored).toBe(2);
      expect(notice.refused).toContainEqual({ sessionId: "damaged", reason: "damaged" });
      if (!missing)
        expect((await after.list()).sessions.find((s) => s.sessionId === "damaged")?.runState).toBe(
          "failed",
        );
      expect(
        after.directory.historyIdentity(after.address("damaged"), [rootId], f.cwd),
      ).toBeFalsy();
      expect(
        after.directory.historyIdentity(after.address("foreign"), [rootId], f.cwd),
      ).toBeFalsy();
      expect(await after.resume("one")).toBe("reserved");
      expect(await after.resume("two")).toBe("reserved");
      const state = f.manager.readSessionState("one")!;
      expect(state.outputJournalReclaimed?.previous).toEqual(old);
      expect(state.outputJournalBinding?.coverageIdentity).toBe(old.coverageIdentity);
      expect(state.outputJournalBinding?.journalIdentity).toBe(old.journalIdentity);
      expect(state.outputJournalBinding?.directory).not.toEqual(old.directory);
      f.manager.startSessionRun(state, "next-run");
      new SessionOutputJournal(f.sessions, "one", "next-run").append({
        type: "text_delta",
        text: "resumed",
      });
    },
  );

test("an unreadable settings row cannot widen a Session while its neighbours still inherit", async () => {
  const f = fixture();
  const before = f.host();
  for (const id of ["invalid", "inherited", "limited", "model", "empty", "bytes"])
    f.create(before, id);
  await before.settings("invalid", { permission: "plan" });
  await before.settings("limited", { permission: "plan" });
  await before.settings("model", { permission: "dontAsk", model: "model" });
  await before.settings("empty", { permission: "default", model: "retained" });
  await before.settings("bytes", { permission: "plan", effort: "high" });
  f.manager.updateSessionState("invalid", {
    runPermissionProfile: { runId: "run-invalid", permissionMode: "plan" } as never,
  });
  before.close();
  f.raw((db) => {
    db.run("UPDATE session_settings SET permission='invalid' WHERE sessionId='invalid'");
    db.run("UPDATE session_settings SET permission='' WHERE sessionId='empty'");
    db.run("UPDATE session_settings SET model='' WHERE sessionId='model'");
    db.run("UPDATE session_settings SET effort=x'00' WHERE sessionId='bytes'");
  });
  overwrite(f.ledger, 0, 100);
  const after = f.host();
  await after.service.reconcile();
  const choices = async (host: typeof before) =>
    Object.fromEntries((await host.list()).sessions.map((s) => [s.sessionId, s.settings]));
  const expected = {
    invalid: { permission: "plan" },
    inherited: {},
    model: { permission: "dontAsk" },
    empty: { permission: "default", model: "retained" },
    bytes: { permission: "plan" },
    limited: { permission: "plan" },
  };
  expect(await choices(after)).toEqual(expected);
  after.close();
  const reopened = f.host();
  await reopened.service.reconcile();
  expect(await choices(reopened)).toEqual(expected);
});

test("recovery can restore a group but cannot reissue a deleted Bot address", async () => {
  const f = fixture();
  const before = f.host();
  f.create(before, "lead", { proven: false, registered: false });
  const lead = f.manager.readSessionState("lead")!;
  const teamId = "team.example";
  f.manager.saveStateOrUpdateFields(lead, {
    workspaceProfile: "manager",
    sessionMessagePlan: {
      teamId,
      members: ["writer"],
      group: {
        name: "编辑部",
        roster: [
          { profileName: "manager", label: "编辑" },
          { profileName: "writer", label: "作者" },
        ],
      },
    },
  });
  expect(
    before.directory.register({
      sessionId: "lead",
      projectId,
      createdAt: lead.startedAt,
      source: { origin: "desktop", runtime: "native" },
    }),
  ).toBe(true);
  await before.service.reconcile();
  const issued = (host: typeof before) =>
    host.directory.directory.issuedBotMember(projectId, rootId, "writer");
  expect(issued(before)).toMatchObject({ profile: "writer" });
  f.create(before, "writer");
  await before.directory.deleteSession("writer", async () => {
    rmSync(join(f.sessions, "writer"), { recursive: true, force: true });
  });
  expect(issued(before)).toBeUndefined();
  before.close();

  // The lead still has its original plan but the registration record is gone.
  rmSync(f.ledger);
  const after = f.host();
  await after.service.reconcile();
  expect(await after.ids()).toEqual(["lead"]);
  expect(issued(after)).toBeUndefined();
  after.close();
  const later = f.host();
  await later.service.reconcile();
  expect(issued(later)).toBeUndefined();
});
