import { afterEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  openStateStorage,
  sqliteDriver,
  type StateStorage,
} from "@cjhyy/code-shell-core/internal/storage";
import { createSessionIndex } from "./session-index.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function setup() {
  const home = mkdtempSync(join(tmpdir(), "session-history-worker-"));
  homes.push(home);
  const sessions = join(home, "relocated", "sessions");
  const historyDirectory = join(home, "data", "session-v2");
  const manager = new SessionManager(sessions);
  const { state } = manager.create(home, "fixture", "fixture", "sample");
  manager.startSessionRun(state, "run");
  const journal = new SessionOutputJournal(sessions, "sample", "run");
  const append = (text: string) => journal.append({ type: "text_delta", runId: "run", text });
  append("一");
  const file = join(historyDirectory, "history-2.sqlite");
  return { home, sessions, historyDirectory, file, append };
}

const command = "session-history/project";
const project = (db: StateStorage, payload: unknown) =>
  db.request<{ status: string }>(command, payload);
const workerUrl = new URL("./session-index-worker.ts", import.meta.url);

test("真实业务线程只用启动配置，未配置、错误载荷与非业务通道均无法打开历史库", async () => {
  const f = setup();
  const db = await openStateStorage(f.sessions, { workerUrl });
  const maintenance = await openStateStorage(f.sessions, {
    workerUrl: new URL("./session-index-maintenance.ts", import.meta.url),
    reader: false,
    workerConfig: { historyDirectory: f.historyDirectory },
  });
  try {
    expect(db.mode).toBe("sqlite");
    expect(await project(db, "sample")).toEqual({ status: "unavailable" });
    expect(
      await project(db, { sessionId: "sample", historyDirectory: f.historyDirectory }),
    ).toEqual({ status: "unavailable" });
    await rejects(db.query(command, "sample"), { message: "Unknown storage read" });
    await rejects(maintenance.request(command, "sample"), { message: "Unknown storage command" });
    expect(existsSync(f.file)).toBe(false);
  } finally {
    await db.close();
    await maintenance.close();
  }
});

test("首次投影提交后尚未应答时追加，合并追投读取最新落盘位置", async () => {
  const f = setup();
  const db = await openStateStorage(f.sessions, {
    workerUrl,
    workerConfig: { historyDirectory: f.historyDirectory },
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let projected!: (value: unknown) => void;
  const first = new Promise<unknown>((resolve) => (projected = resolve));
  let calls = 0;
  const storage: StateStorage = {
    ...db,
    async request<T>(name: string, payload?: unknown) {
      const reply = await db.request<T>(name, payload);
      if (++calls === 1) {
        projected(reply);
        await held;
      }
      return reply;
    },
  };
  const index = createSessionIndex(f.sessions, {
    storage: Promise.resolve(storage),
    historyDirectory: f.historyDirectory,
  });
  try {
    const other = join(f.home, "other");
    expect(await project(db, { sessionId: "sample", historyDirectory: other })).toEqual({
      status: "unavailable",
    });
    expect(existsSync(other)).toBe(false);
    expect(existsSync(f.file)).toBe(false);
    index.outputPublished("sample");
    expect(await first).toEqual({ status: "ok" });
    f.append("二");
    index.outputPublished("sample");
    index.outputPublished("sample");
    f.append("三");
    release();
    await index.close();
    expect(calls).toBe(2);
  } finally {
    release();
    await index.close();
    await db.close();
  }
  const history = sqliteDriver()!(f.file, true);
  try {
    expect(
      history.get<{ nextSequence: number }>("SELECT nextSequence FROM projection_state"),
    ).toEqual({ nextSequence: 4 });
    expect(history.all("SELECT json_extract(json, '$.text.text') AS text FROM items")).toEqual([
      { text: "一二三" },
    ]);
  } finally {
    history.close();
  }
});

test("同线程其他处理器的初始化、原错误语义和关闭保持独立", async () => {
  const f = setup();
  const worker = join(f.home, "extra.mjs");
  writeFileSync(
    worker,
    `
    import { serveSessionIndexWorker } from ${JSON.stringify(new URL("./session-index-host.ts", import.meta.url).href)};
    import * as host from ${JSON.stringify(import.meta.resolve("@cjhyy/code-shell-host/session-v2"))};
    import { writeFileSync } from "node:fs";
    let ready = false;
    await serveSessionIndexWorker({
      createHistory: host.createSessionHistoryWorker,
      async initialize() { ready = true; },
      async handle(ctx, command, payload) {
        if (command === "session-v2/test") return [ready, payload];
        if (command === "state/failure") throw Object.assign(new Error("state failed"), {errcode:26});
        if (command === "state/readonly") {
          ctx.db.exec("PRAGMA query_only=ON");
          ctx.db.run("INSERT INTO sessions(id) VALUES ('blocked')");
        }
        throw new Error("extra rejected");
      },
      async close() { writeFileSync(${JSON.stringify(join(f.home, "closed"))}, "closed"); }
    });`,
  );
  const db = await openStateStorage(f.sessions, {
    workerUrl: pathToFileURL(worker),
    reader: false,
    workerConfig: { historyDirectory: f.historyDirectory },
  });
  try {
    expect(await db.request<[boolean, number]>("session-v2/test", 42)).toEqual([true, 42]);
    expect(await project(db, "sample")).toEqual({ status: "ok" });
    await rejects(db.request("session-history/project/other"), { message: "extra rejected" });
    // A domain error can carry a SQLite code without coming from this database.
    await rejects(db.request("state/failure"), { message: "state failed" });
    expect(db.mode).toBe("sqlite");
    expect(await project(db, "sample")).toEqual({ status: "ok" });
    // A failure raised by the real state writer must still disable projections.
    await rejects(db.request("state/readonly"), /readonly|read.only/i);
    expect(db.mode).toBe("json");
    expect(await project(db, "sample")).toEqual({ status: "unavailable" });
  } finally {
    await db.close();
  }
  expect(existsSync(join(f.home, "closed"))).toBe(true);
});

test("Node 业务线程隔离 NOTADB，禁用 SQLite 后明确不可用", () => {
  const f = setup();
  mkdirSync(f.historyDirectory, { recursive: true });
  const entry = join(f.home, "node.mjs");
  writeFileSync(
    entry,
    `
    import assert from "node:assert/strict";
    import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
    import { openStateStorage } from ${JSON.stringify(import.meta.resolve("@cjhyy/code-shell-core/internal/storage"))};
    const db = await openStateStorage(${JSON.stringify(f.sessions)}, {
      workerUrl: new URL(${JSON.stringify(new URL("../dist/session-index-worker.js", import.meta.url).href)}),
      workerConfig: { historyDirectory: ${JSON.stringify(f.historyDirectory)} },
    });
    const file = ${JSON.stringify(f.file)};
    const project = () => db.request("session-history/project", "sample");
    try {
      if (process.argv[2] === "disabled") {
        assert.deepEqual(await project(), { status: "unavailable" });
        assert.equal(existsSync(file), false);
      } else {
        const verify = async (value) => {
          assert.equal(db.mode, "sqlite");
          assert.deepEqual(await db.query("sql", {sql:"SELECT id FROM session_history"}), []);
          assert.equal(await db.write([{sql:"INSERT INTO task_session_state VALUES (?,?)", params:[value,"active"]}]), true);
          assert.deepEqual(await db.query("sql", {sql:"SELECT state FROM task_session_state WHERE session_id=?",params:[value]}), [{state:"active"}]);
        };
        await verify("before");
        const damaged = Buffer.alloc(8192, 0x44);
        writeFileSync(file, damaged);
        assert.deepEqual(await project(), { status: "unavailable" });
        assert.deepEqual(readFileSync(file), damaged);
        await verify("during");
        renameSync(file, file + ".saved");
        assert.deepEqual(await project(), { status: "ok" });
        await verify("after");
        const { DatabaseSync } = await import("node:sqlite");
        const saved = new DatabaseSync(file + ".saved", { readOnly: true });
        try {
          assert.throws(() => saved.prepare("SELECT * FROM sqlite_master").all(), { errcode: 26 });
        } finally {
          saved.close();
        }
      }
    } finally {
      await db.close();
    }`,
  );
  for (const args of [["--no-experimental-sqlite", entry, "disabled"], [entry]]) {
    const result = spawnSync("node", args, { encoding: "utf8", timeout: 10000 });
    expect(result.status, result.stderr).toBe(0);
  }
});
