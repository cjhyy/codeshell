/** The injected exits happen only in a newly created fixture's child process. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread, workerData } from "node:worker_threads";
import { unassignedSessionProject as projectId } from "@cjhyy/code-shell-core/session-v2";
import { SessionDirectoryService, SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { SessionManager } from "@cjhyy/code-shell-core";
import { openStateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { createSessionIndex } from "@cjhyy/code-shell-server/storage";

assert.equal(process.env.NODE_ENV, "test", "Use the isolated Node smoke runner");
const script = fileURLToPath(import.meta.url);
const compiled = (name) => new URL("../out/main/" + name + ".mjs", import.meta.url);
const retained = {
  schemaVersion: 1,
  taskKey: "external-runtime:legacy",
  source: "external-runtime",
  sourceId: "legacy",
  sessionId: "legacy",
  externalCli: "codex",
  workspacePath: "/fixture",
  title: "Imported task",
  status: "done",
  capabilities: ["open"],
  artifacts: [],
  createdAt: 1,
  updatedAt: 2,
  sourceRevision: "1",
};
const removed = {
  ...retained,
  taskKey: "external-runtime:removed",
  sourceId: "removed",
  sessionId: "removed",
  title: "Deleted task",
};
const pinnedId = "base-one";
// Drafts now belong to a window. Verify durable metadata on an actual
// registered Session instead, including replay of an older operation.
async function checkDirectory(hostId, request, seed = false) {
  // Use the same project snapshot and single-session open as the Desktop Host.
  // The storage inventory proves one registration for an open or write.
  const service = new SessionDirectoryService({
    hostId: async () => hostId,
    project: async (id) => (id === pinnedId ? projectId : null),
    request,
    async repair(ids) {
      assert.fail(`Unexpected directory repair: ${ids.join(", ")}`);
    },
  });
  const present = async (row) => {
    assert.equal(row.projectId, projectId);
    return { ...row, defaults: {}, pendingQuestions: 0, pendingApprovals: 0 };
  };
  const authority = {
    principal: "desktop",
    assertCurrent() {},
    projects: async () => ({ ids: [projectId], scope: "desktop" }),
    present,
    authorize: async (row) => ({ view: await present(row), assertCurrent() {} }),
    async release() {},
  };
  const snapshot = await service.snapshot(authority, projectId);
  assert.deepEqual(
    snapshot.sessions.map((row) => row.sessionId),
    [pinnedId],
  );
  const inventory = await request({
    kind: "inventory",
    projects: [projectId],
    sessionId: pinnedId,
  });
  assert.equal(inventory.kind, "inventory");
  assert.deepEqual(
    inventory.rows.map((r) => r.sessionId),
    [pinnedId],
  );
  const view = await present(inventory.rows[0]);
  const write = async (operationId, patch) => {
    const change = {
      method: "updateMeta",
      input: { hostId, sessionId: pinnedId, operationId, ...patch },
    };
    const reply = await request({
      kind: "write",
      view,
      change,
      principal: "desktop",
      permit: permit(),
    });
    assert.equal(reply.kind, "result");
    return reply.result.session;
  };
  const first = await write("first", { customTitle: "First" });
  assert.equal(first.title, "First");
  if (seed) await write("pin", { customTitle: "Pinned", pinned: true });
  const current = await service.single(authority, pinnedId, view.incarnation);
  assert.equal(current.kind, "single");
  assert.equal(current.session.title, "Pinned");
  assert(current.session.pinnedAt > 0);
}
const permit = () => new Int32Array(new SharedArrayBuffer(4));
function stopAt(home, stage) {
  fs.writeFileSync(join(home, stage + ".receipt"), JSON.stringify({ stage, pid: process.pid }), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  process.kill(process.pid, "SIGKILL");
}
function source(home, id) {
  const manager = new SessionManager(join(home, "sessions"));
  const { state, transcript } = manager.create(
    join(home, "no-repo"),
    "fixture",
    "fixture",
    id,
    null,
    "desktop",
  );
  transcript.appendMessage("user", "Durable " + id);
  state.title = "Recovered " + id;
  assert(manager.saveState(state));
}
const store = (
  home,
  root = join(home, "sessions"),
  workerUrl = compiled("session-index-worker"),
  extra = {},
) =>
  openStateStorage(root, {
    workerUrl,
    reader: false,
    workerConfig: {
      taskInboxDirectory: join(home, "tasks"),
      credentialsUserDir: join(home, "keys"),
      ...extra,
    },
  });
async function keyRead(db) {
  return db.request("credentials/read", { payload: { scope: "user" }, permit: permit() });
}
async function child(home, stage) {
  assert.equal(process.env.CODE_SHELL_HOME, home);
  assert.equal(await readFile(join(home, "fixture-owner"), "utf8"), String(process.ppid));
  if (stage === "v1-only") {
    const target = join(home, "tasks", "v1.json");
    fs.writeFileSync(
      target + ".new",
      JSON.stringify({ schemaVersion: 1, version: 3, errors: [], records: [retained, removed] }),
      { flag: "wx", flush: true, mode: 0o600 },
    );
    fs.renameSync(target + ".new", target);
    stopAt(home, stage);
  }
  if (stage === "source-only") {
    source(home, stage);
    stopAt(home, stage);
  }
  if (stage === "transaction") source(home, stage);
  const db = await store(home, join(home, "sessions"), pathToFileURL(script), { stage, home });
  if (stage === "transaction") await db.request("sessions/reconcile", [stage]);
  throw Error("Expected process exit at " + stage);
}
async function crashWorker() {
  const { home, stage } = workerData.config;
  assert.equal(process.env.CODE_SHELL_HOME, home);
  assert.equal(await readFile(join(home, "fixture-owner"), "utf8"), String(process.ppid));
  if (stage === "transaction") {
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql) {
      const stmt = prepare.call(this, sql);
      if (!/^INSERT INTO sessions\s*\(/i.test(sql)) return stmt;
      const run = stmt.run.bind(stmt);
      stmt.run = (...args) => {
        const result = run(...args);
        if (args[0] === stage) stopAt(home, stage);
        return result;
      };
      return stmt;
    };
    await import(compiled("session-index-maintenance"));
  } else {
    assert.equal(stage, "rebuild");
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (
        basename(from) === "current" &&
        basename(to).startsWith("quarantine-") &&
        dirname(from) === dirname(to)
      )
        stopAt(home, stage);
    };
    syncBuiltinESMExports();
    await import(compiled("session-index-worker"));
  }
}
async function verify(home, stage, wantIds, deleted) {
  const db = await store(home);
  try {
    assert.equal(db.mode, "sqlite");
    await checkDirectory(await db.request("session-v2/hostId"), (command) =>
      db.request("session-v2/directory", command),
    );
    assert.equal((await keyRead(db)).file.credentials[0].secret, "owned-fixture-value");
    const tasks = await db.request("tasks/snapshot", { visibility: "all" });
    assert.equal(tasks.records.filter((r) => r.taskKey === retained.taskKey).length, 1);
    assert.equal(
      tasks.records.some((r) => r.taskKey === removed.taskKey),
      !deleted,
    );
    if (deleted) {
      await db.request("tasks/reconcile", {
        sources: [{ source: "external-runtime", records: [removed], complete: false }],
      });
      assert(
        !(await db.request("tasks/snapshot", { visibility: "all" })).records.some(
          (r) => r.taskKey === removed.taskKey,
        ),
      );
    }
  } finally {
    await db.close();
  }
  const index = createSessionIndex(join(home, "sessions"));
  try {
    const seen = [];
    let cursor;
    do {
      const page = await index.list({ limit: 1, ...(cursor && { cursor }) });
      for (const row of page.sessions) {
        assert(!seen.includes(row.id), "Duplicate session across pages");
        seen.push(row.id);
        assert.equal(row.title, "Recovered " + row.id);
      }
      cursor = page.nextCursor;
      assert(seen.length <= wantIds.length);
    } while (cursor);
    assert.deepEqual(seen.sort(), [...wantIds].sort());
  } finally {
    await index.close();
  }
  console.log("PASS", stage, {
    sessions: wantIds.length,
    pages: wantIds.length,
    pinnedSession: pinnedId,
    deletedTask: deleted,
  });
}
async function run() {
  const home = await mkdtemp(join(tmpdir(), "codeshell-crash-recovery-"));
  process.env.CODE_SHELL_HOME = home;
  process.env.CODE_SHELL_TEST_HOME = home;
  try {
    await writeFile(join(home, "fixture-owner"), String(process.pid));
    await mkdir(join(home, "tasks"));
    await mkdir(join(home, "no-repo"));
    for (const id of ["base-one", "base-two"]) source(home, id);
    const sessions = join(home, "sessions");
    const directory = new SessionV2Directory(
      join(home, "session-v2"),
      sessions,
      join(home, "no-repo"),
    );
    try {
      const state = new SessionManager(sessions).readSessionState(pinnedId);
      assert(
        directory.register({
          sessionId: pinnedId,
          projectId,
          createdAt: state.startedAt,
          source: { origin: "desktop", runtime: "native" },
        }),
      );
      await checkDirectory(directory.hostId, (cmd) => directory.directory.run(cmd), true);
    } finally {
      directory.close();
    }
    // Seed credentials via a different storage root.
    // The projection under test must still be unopened when v1 is published.
    const seed = await openStateStorage(join(home, "seed", "sessions"), {
      workerUrl: compiled("session-index-worker"),
      reader: false,
      workerConfig: {
        taskInboxDirectory: join(home, "seed", "tasks"),
        credentialsUserDir: join(home, "keys"),
      },
    });
    try {
      const before = await keyRead(seed);
      assert(
        await seed.request("credentials/commit", {
          payload: {
            scope: "user",
            expectedRevision: before.revision,
            file: {
              version: 1,
              credentials: [
                {
                  id: "fixture",
                  type: "token",
                  name: "test",
                  secret: "owned-fixture-value",
                  createdAt: 1,
                  updatedAt: 1,
                },
              ],
            },
          },
          permit: permit(),
        }),
      );
    } finally {
      await seed.close();
    }
    const ids = ["base-one", "base-two"];
    let database;
    for (const stage of ["v1-only", "source-only", "transaction", "rebuild"]) {
      if (stage === "rebuild") await writeFile(database, "fixture damage before rebuild");
      const child = spawnSync(process.execPath, [script, "child", home, stage], {
        encoding: "utf8",
        timeout: 45000,
      });
      if (child.error) throw child.error;
      assert(
        child.signal === "SIGKILL" || (process.platform === "win32" && child.status !== 0),
        "Child exited outside injection point: " + child.stderr,
      );
      const receipt = JSON.parse(await readFile(join(home, stage + ".receipt"), "utf8"));
      assert.deepEqual(receipt, { stage, pid: child.pid });
      if (stage === "source-only" || stage === "transaction") {
        const probe = new DatabaseSync(database, { readOnly: true });
        try {
          assert.equal(
            probe.prepare("SELECT id FROM sessions WHERE id=?").get(stage),
            undefined,
            "A partial transaction became visible",
          );
        } finally {
          probe.close();
        }
        ids.push(stage);
      }
      if (stage === "rebuild") {
        const container = dirname(dirname(database));
        const quarantine = (await readdir(container)).find((n) => n.startsWith("quarantine-"));
        assert(quarantine);
        assert.equal(
          await readFile(join(container, quarantine, "state.sqlite"), "utf8"),
          "fixture damage before rebuild",
        );
      }
      await verify(home, stage, ids, stage !== "v1-only");
      if (stage === "v1-only") {
        const base = join(home, ".codeshell-state");
        const [key] = await readdir(base);
        database = join(base, key, "current", "state.sqlite");
        const db = await store(home);
        try {
          await db.request("tasks/intent", {
            type: "delete",
            taskKey: removed.taskKey,
            expectedRevision: "1",
          });
          await db.request("tasks/flush");
        } finally {
          await db.close();
        }
      }
    }
  } finally {
    await rm(home, { force: true, recursive: true });
  }
}
if (!isMainThread) await crashWorker();
else if (process.argv[2] === "child") await child(process.argv[3], process.argv[4]);
else await run();
