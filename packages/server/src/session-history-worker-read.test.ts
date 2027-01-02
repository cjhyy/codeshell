/**
 * 历史读命令经真实的业务存储线程和 SQLite 往返。临时目录里的合成会话，
 * 不访问真实会话，不联网。
 */
import { afterEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import {
  historyAttachmentInput,
  readPublishedOutputStream,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";
import {
  openStateStorage,
  sqliteDriver,
  type StateStorage,
} from "@cjhyy/code-shell-core/internal/storage";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import {
  readSessionAttachment,
  SessionV2Directory,
  type createSessionHistoryWorker,
  type SessionHistoryReadReply,
} from "@cjhyy/code-shell-host/session-v2";
import { createSessionIndex, type SessionIndex } from "./session-index.js";

type HistoryWorker = ReturnType<typeof createSessionHistoryWorker>;
type ProjectReply = ReturnType<HistoryWorker["project"]>;

const sessionId = "same-name";
const projectId = "project-a";
const rootId = "root-a";
const command = "session-history/read";
const run = (n: number) => `run-${n}`;
const REFUSED = { status: "sourceFailed", cause: "unavailable" } as const;
const UNAVAILABLE = { status: "unavailable" } as const;
const fiveReplies = <T extends SessionHistoryReadReply>(reply: T): [T, T, T, T, T] => [
  reply,
  reply,
  reply,
  reply,
  reply,
];
const workerUrl = new URL("./session-index-worker.ts", import.meta.url);
const readerUrl = new URL("./session-index-reader.ts", import.meta.url);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(configured = true) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "session-history-worker-read-")));
  const sessions = join(home, "relocated", "sessions");
  const historyDirectory = join(home, "data", "session-v2");
  const cwd = join(home, "workspace");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(cwd);
  const directory = new SessionV2Directory(historyDirectory, sessions);
  const db = await openStateStorage(sessions, {
    workerUrl,
    readerUrl,
    workerConfig: configured ? { historyDirectory } : undefined,
  });
  const index = createSessionIndex(sessions, {
    storage: Promise.resolve(db),
    ...(configured && { historyDirectory }),
  });
  cleanups.push(async () => {
    await index.close();
    await db.close();
    directory.close();
    rmSync(home, { recursive: true, force: true });
  });
  const hostId = directory.hostId;
  const live = join(sessions, sessionId);

  function create(body: string, id = sessionId) {
    const manager = new SessionManager(sessions);
    const created = manager.create(cwd, "fixture-model", "fixture", id);
    // 旧目录列表只列桌面来源的会话。
    manager.saveStateOrUpdateFields(created.state, {
      project: { projectId, mainRootId: rootId },
      origin: "desktop",
    });
    let turns = 0;
    const turn = (text: string, attachment?: string) => {
      const runId = run(turns++);
      manager.startSessionRun(manager.readSessionState(id)!, runId);
      const journal = new SessionOutputJournal(sessions, id, runId);
      let staged: { bytes: Buffer; attachmentId: string } | undefined;
      let historyAttachments: ReturnType<typeof historyAttachmentInput>;
      if (attachment) {
        const bytes = Buffer.from("合成内容 " + attachment);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const prefix = sha256.slice(0, 16);
        const path = `.code-shell/attachments/${id}/${prefix}-staged.png`;
        mkdirSync(join(cwd, ".code-shell/attachments", id), { recursive: true });
        writeFileSync(join(cwd, path), bytes);
        const meta = {
          id: `att_${prefix}_11111111-1111-1111-1111-111111111111`,
          sessionId: id,
          kind: "image" as const,
          origin: "picker" as const,
          path,
          absPath: join(cwd, path),
          size: bytes.length,
          sha256,
          originalName: attachment + ".png",
          mime: "image/png",
          width: 2,
          height: 3,
          createdAt: 1,
        };
        historyAttachments = historyAttachmentInput([meta], id, "ask " + text);
        staged = { bytes, attachmentId: meta.id };
      }
      for (const event of [
        { type: "session_started", sessionId: id, promptTokens: 0 },
        {
          type: "session_user_message",
          sessionId: id,
          clientMessageId: "request-" + runId,
          text: "ask " + text,
          ...(historyAttachments && { historyAttachments }),
        },
        { type: "text_delta", text },
        { type: "turn_complete", reason: "completed", text },
      ])
        journal.append({ ...event, runId } as unknown as StreamEvent);
      return { runId, itemId: "request-" + runId, staged };
    };
    return { createdAt: created.state.startedAt, turn, first: turn(body) };
  }

  const identity = () => directory.historyIdentity({ hostId, projectId, sessionId }, [rootId], cwd);
  function sourceIdentity() {
    const read = readPublishedOutputStream(sessions, sessionId, {}, () => {});
    if (read.status !== "ok") throw new Error(`source ${read.status}`);
    return read.coverageIdentity;
  }
  const session = {
    hostId,
    projectId,
    sessionId,
    kind: "work" as const,
    source: { runtime: "native" as const, origin: "hub" as const },
    title: "Synthetic",
    titleSource: "generated" as const,
    createdAt: 1,
    lastActivityAt: 2,
    runState: "idle" as const,
    settings: {},
    effective: {},
    pendingQuestions: 0,
    pendingApprovals: 0,
  };
  const at = { hostId, sessionId };
  type Method = "sessions/open" | "sessions/changes" | "turns/list" | "items/list" | "items/read";
  const ask = (
    read: Method | "attachment",
    params: unknown,
    over: Record<string, unknown> = {},
    through: Pick<SessionIndex, "readHistory"> = index,
  ): Promise<any> =>
    through.readHistory({
      read,
      params,
      context: {
        hostId,
        sessionId,
        access: "hub:one",
        expectedCoverageIdentity: identity(),
        ...(read === "sessions/open" && {
          session,
          pending: { questions: [], approvals: [] },
        }),
        ...over,
      },
    } as never);
  async function ok(read: Method, params: unknown, over?: Record<string, unknown>) {
    const reply = await ask(read, params, over);
    if (reply.status !== "ok") throw new Error(`${read}: ${JSON.stringify(reply)}`);
    sessionV3[`session-v2/${read}`].result.parse(reply.result);
    expect(reply.bytes).toBe(Buffer.byteLength(JSON.stringify(reply.result)));
    return reply.result;
  }
  const five = (over?: Record<string, unknown>) => {
    const reading = { ...at, turnId: run(0), itemIds: [`${run(0)}:agentMessage:0`] };
    return Promise.all([
      ask("sessions/open", at, over),
      ask("turns/list", at, over),
      ask("items/list", at, over),
      ask("items/read", reading, over),
      ask("items/read", { ...reading, range: { field: "text", offset: 0, length: 64 } }, over),
    ]);
  };

  /** 任务与目录：同一业务线程上的 state.sqlite 写入、只读线程的会话列表和历史页。 */
  async function stateWorks(taskId: string) {
    expect(db.mode).toBe("sqlite");
    expect(
      await db.write([
        { sql: "INSERT INTO task_session_state VALUES (?,?)", params: [taskId, "active"] },
      ]),
    ).toBe(true);
    const root = realpathSync(sessions);
    const key = createHash("sha256").update(basename(root)).digest("hex");
    const state = sqliteDriver()!(
      join(dirname(root), ".codeshell-state", key, "current", "state.sqlite"),
      true,
    );
    try {
      expect(
        state.get<{ state: string }>("SELECT state FROM task_session_state WHERE session_id = ?", [
          taskId,
        ]),
      ).toEqual({ state: "active" });
    } finally {
      state.close();
    }
    await index.reconcile();
    const listed = await index.list({ limit: 16, sessionId });
    expect(listed.sessions.map((row) => row.id)).toEqual([sessionId]);
  }

  return {
    home,
    cwd,
    sessions,
    historyDirectory,
    file: join(historyDirectory, "history-2.sqlite"),
    directory,
    db,
    index,
    hostId,
    at,
    create,
    identity,
    sourceIdentity,
    ask,
    ok,
    five,
    stateWorks,
    register: (createdAt: number) => directory.register({ sessionId, projectId, createdAt }),
    park: (name: string) => renameSync(live, join(home, name)),
    restore: (name: string) => renameSync(join(home, name), live),
  };
}

test("四种读取和附件定位经真实业务线程往返，游标跨命令有效，增量可见", async () => {
  const f = await setup();
  const a = f.create("turn zero");
  a.turn("turn one");
  const sent = a.turn("turn two", "photo");
  expect(f.register(a.createdAt)).toBe(true);
  expect(existsSync(f.file)).toBe(false);

  const open = await f.ok("sessions/open", { ...f.at, initialTurnsPage: { limit: 1 } });
  expect(existsSync(f.file)).toBe(true);
  expect(open.session.hostId).toBe(f.hostId);
  expect(open.pending).toEqual({ questions: [], approvals: [] });
  expect(open.turns.map((turn: { turnId: string }) => turn.turnId)).toEqual([run(2)]);
  const older = await f.ok("turns/list", { ...f.at, limit: 1, cursor: open.backwardsCursor });
  expect(older.data.map((turn: { turnId: string }) => turn.turnId)).toEqual([run(1)]);
  expect(
    await f.ask("turns/list", { ...f.at, cursor: open.backwardsCursor }, { access: "hub:two" }),
  ).toEqual({ status: "invalid", reason: "cursor" });

  const items = await f.ok("items/list", { ...f.at, turnId: run(2) });
  const itemIds = items.data.map((item: { itemId: string }) => item.itemId);
  expect(itemIds).toEqual([sent.itemId, `${run(2)}:agentMessage:0`]);
  const read = await f.ok("items/read", { ...f.at, turnId: run(2), itemIds });
  expect(read.data).toEqual(items.data);
  const ranged = await f.ok("items/read", {
    ...f.at,
    turnId: run(2),
    itemIds: [itemIds[1]],
    range: { field: "text", offset: 5, length: 3 },
  });
  expect(ranged.range).toMatchObject({ status: "ok", text: "two", end: true });

  const where = {
    ...f.at,
    turnId: run(2),
    itemId: sent.itemId,
    attachmentId: sent.staged!.attachmentId,
  };
  const located = await f.ask("attachment", where);
  expect(located.status).toBe("ok");
  expect(
    await readSessionAttachment(f.cwd, sessionId, located.file, new AbortController().signal),
  ).toEqual({ status: "ok", name: "photo.png", mime: "image/png", bytes: sent.staged!.bytes });
  expect(await f.ask("attachment", { ...where, itemId: "absent" })).toEqual({ status: "missing" });
  expect(await f.ask("attachment", { ...where, sessionId: "other" })).toEqual({
    status: "denied",
  });
  // 公开结果不带暂存文件名、完整摘要、工作目录和登记身份。
  const shown = JSON.stringify([open, older, items, read, ranged]);
  for (const secret of [located.file.leaf, located.file.sha256, f.cwd, f.identity()!])
    expect(shown).not.toContain(secret);

  a.turn("turn three");
  const request = { ...f.at, incarnation: open.incarnation, since: open.watermark };
  const first = await f.ok("sessions/changes", { ...request, limit: 1 });
  expect(first.more).toBe(true);
  const follow = { ...request, since: first.next };
  expect(await f.ask("sessions/changes", follow, { access: "hub:two" })).toEqual({
    status: "invalid",
    reason: "cursor",
  });
  const last = await f.ok("sessions/changes", follow);
  expect(last.more).toBe(false);
  expect([...first.turns, ...last.turns].map((t) => t.turnId)).toEqual([run(3)]);
  expect([...first.items, ...last.items]).toHaveLength(2);
  expect((await f.ok("sessions/changes", { ...request, since: last.next })).items).toEqual([]);
  const grown = await f.ok("turns/list", f.at, { historyEnvelopeBytes: 1571 });
  expect(grown.data).toHaveLength(4);
  // 通知续投和读取共用同一个索引，旧命令不变。
  expect(await f.db.request<ProjectReply>("session-history/project", sessionId)).toEqual({
    status: "ok",
  });
  await f.stateWorks("after-reads");
});

test("替换后拒绝再恢复、缺少登记、未发布、畸形参数和归属错误，都由线程明确应答", async () => {
  const f = await setup();
  const a = f.create("body of A");
  // 没登记时目录给不出身份。
  expect(f.identity()).toBeNull();
  expect(await f.five()).toEqual(fiveReplies(REFUSED));
  expect(await f.five({ expectedCoverageIdentity: "" })).toEqual(fiveReplies(REFUSED));
  expect(existsSync(f.file)).toBe(false);
  expect(f.directory.registeredProject(sessionId)).toBeUndefined();

  expect(f.register(a.createdAt)).toBe(true);
  const identityA = f.identity()!;
  const first = await f.five();
  for (const read of first) expect(read.status).toBe("ok");
  expect(JSON.stringify(first)).toContain("body of A");

  f.park("parked-a");
  f.create("body of B");
  const identityB = f.sourceIdentity();
  expect(f.identity()).toBeNull();
  const stale = { expectedCoverageIdentity: identityA };
  expect(await f.five(stale)).toEqual(fiveReplies(REFUSED));
  f.index.outputPublished(sessionId);
  expect(await f.db.request<ProjectReply>("session-history/project", sessionId)).toEqual({
    status: "ok",
  });
  expect(await f.five(stale)).toEqual(fiveReplies(REFUSED));
  const other = await f.five({ expectedCoverageIdentity: identityB });
  expect(JSON.stringify(other)).toContain("body of B");
  expect(JSON.stringify(other)).not.toContain("body of A");
  f.park("parked-b");
  f.restore("parked-a");
  const back = await f.five();
  for (const read of back) expect(read.status).toBe("ok");
  expect(JSON.stringify(back)).toContain("body of A");
  expect(JSON.stringify(back)).not.toContain("body of B");

  const manager = new SessionManager(f.sessions);
  const quiet = manager.create(f.cwd, "fixture-model", "fixture", "quiet");
  manager.saveStateOrUpdateFields(quiet.state, { project: { projectId, mainRootId: rootId } });
  expect(
    f.directory.register({ sessionId: "quiet", projectId, createdAt: quiet.state.startedAt }),
  ).toBe(true);
  const unpublished = {
    sessionId: "quiet",
    expectedCoverageIdentity: f.directory.historyIdentity(
      { hostId: f.hostId, projectId, sessionId: "quiet" },
      [rootId],
      f.cwd,
    ),
  };
  expect(await f.ask("turns/list", { hostId: f.hostId, sessionId: "quiet" }, unpublished)).toEqual({
    status: "empty",
  });

  expect(await f.ask("turns/list", { ...f.at, limit: 101 })).toEqual({
    status: "invalid",
    reason: "params",
  });
  expect(await f.ask("sessions/open", { ...f.at, cursor: "c" })).toEqual({
    status: "invalid",
    reason: "params",
  });
  expect(await f.ask("items/list", { hostId: f.hostId, sessionId: "quiet" })).toEqual({
    status: "invalid",
    reason: "address",
  });
  expect(await f.ask("turns/list", f.at, { historyEnvelopeBytes: -1 })).toEqual({
    status: "invalid",
    reason: "context",
  });
  for (const payload of [null, sessionId, { read: "sessions/changes", params: f.at }])
    expect(await f.db.request<SessionHistoryReadReply>(command, payload)).toEqual({
      status: "invalid",
      reason: "context",
    });
  // 不能结构化克隆的命令到不了线程，也不抛给上游。
  expect(await f.ask("turns/list", f.at, { signal: () => {} })).toEqual(UNAVAILABLE);
  await f.stateWorks("after-refusals");
});

test("历史库损坏只影响历史读取，任务和目录照常；移走后重建，关闭后明确不可用", async () => {
  const f = await setup();
  const a = f.create("body of A");
  expect(f.register(a.createdAt)).toBe(true);
  await f.stateWorks("before");
  const damaged = Buffer.alloc(8192, 0x44);
  writeFileSync(f.file, damaged);
  expect(await f.five()).toEqual(fiveReplies(UNAVAILABLE));
  expect(readFileSync(f.file)).toEqual(damaged);
  await f.stateWorks("during");

  renameSync(f.file, f.file + ".saved");
  const rebuilt = await f.five();
  for (const read of rebuilt) expect(read.status).toBe("ok");
  expect(JSON.stringify(rebuilt)).toContain("body of A");
  await f.stateWorks("after");

  // 只读线程和维护线程都不认识这条命令，不会另开历史库。
  await rejects(f.db.query(command, null), { message: "Unknown storage read" });
  const maintenance = await openStateStorage(f.sessions, {
    workerUrl: new URL("./session-index-maintenance.ts", import.meta.url),
    reader: false,
    workerConfig: { historyDirectory: f.historyDirectory },
  });
  try {
    await rejects(maintenance.request(command, null), { message: "Unknown storage command" });
  } finally {
    await maintenance.close();
  }

  await f.index.close();
  expect(await f.five()).toEqual(fiveReplies(UNAVAILABLE));
  expect(await f.ask("attachment", f.at)).toEqual(UNAVAILABLE);
});

test("没有配置历史目录、存储不是 SQLite 或请求失败时不可用，不回退也不建库", async () => {
  const f = await setup(false);
  const a = f.create("body of A");
  expect(f.register(a.createdAt)).toBe(true);
  expect(await f.five()).toEqual(fiveReplies(UNAVAILABLE));
  // 线程没有历史目录的启动配置时，命令本身也不可用，载荷里带目录无效。
  for (const payload of [null, { read: "turns/list", historyDirectory: f.historyDirectory }])
    expect(await f.db.request<SessionHistoryReadReply>(command, payload)).toEqual(UNAVAILABLE);
  expect(existsSync(f.file)).toBe(false);
  await f.stateWorks("disabled");

  let requests = 0;
  const failing = (mode: StateStorage["mode"], request: () => Promise<null>) =>
    createSessionIndex(f.sessions, {
      storage: Promise.resolve({
        ...f.db,
        mode,
        request<T>() {
          requests++;
          return request() as Promise<T | null>;
        },
      }),
      maintenance: Promise.resolve({ ...f.db, mode: "json" as const }),
      historyDirectory: f.historyDirectory,
    });
  const json = failing("json", async () => null);
  const gone = failing("sqlite", async () => null);
  const broken = failing("sqlite", () => Promise.reject(new Error("内部路径与诊断")));
  try {
    expect(await f.ask("turns/list", f.at, {}, json)).toEqual(UNAVAILABLE);
    expect(requests).toBe(0);
    expect(await f.ask("turns/list", f.at, {}, gone)).toEqual(UNAVAILABLE);
    expect(await f.ask("turns/list", f.at, {}, broken)).toEqual(UNAVAILABLE);
    expect(requests).toBe(2);
  } finally {
    await Promise.all([json.close(), gone.close(), broken.close()]);
  }
});

test("最后一批帧投影时目录被占用，释放后无需打开会话就能补齐目录", async () => {
  const f = await setup();
  const session = f.create("first");
  expect(f.register(session.createdAt)).toBe(true);
  await f.index.projectDirectory!([sessionId]);
  const reader = sqliteDriver()!(join(f.historyDirectory, "directory.sqlite"));
  try {
    // These reads may meet the very write they are waiting for.
    reader.exec("PRAGMA busy_timeout=5000");
    const watermark = () =>
      reader.get<{ watermark: number }>(
        "SELECT watermark FROM directory_activity WHERE sessionId=?",
        [sessionId],
      )!.watermark;
    const original = watermark();
    session.turn("last");
    const journal = readPublishedOutputStream(f.sessions, sessionId, {}, () => {});
    if (journal.status !== "ok") throw new Error(journal.status);
    expect(journal.next.sequence).toBeGreaterThan(original);
    reader.exec("BEGIN IMMEDIATE");
    try {
      await f.index.projectDirectory!([sessionId]);
      expect(watermark()).toBe(original);
    } finally {
      reader.exec("ROLLBACK");
    }
    for (let i = 0; i < 100 && watermark() === original; i++) await Bun.sleep(10);
    expect(watermark()).toBe(journal.next.sequence);
  } finally {
    reader.close();
  }
}, 15_000);
