/**
 * 存储线程里的私有读命令。全部使用临时目录中的合成会话：真实的会话管理器、
 * 日志写入器、目录登记和 SQLite，不访问真实会话。
 */
import { afterEach, expect, spyOn, test } from "bun:test";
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
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import {
  historyAttachmentInput,
  readPublishedOutputStream,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";
import { sessionItemLimits as limits, sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import * as host from "../index.session-v2.js";
import { readSessionAttachment } from "./session-attachment.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import { entry, nothingPending } from "./session-history-pages.fixture.js";
import { SessionHistoryPages, type HistoryRead } from "./session-history-pages.js";
import { readSessionHistoryItems } from "./session-history-read.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";

const sessionId = "same-name";
const projectId = "project-a";
const rootId = "root-a";
const access = "device:one";
const run = (n: number) => `run-${n}`;
const REFUSED = { status: "sourceFailed", cause: "unavailable" } as const;
const UNAVAILABLE = { status: "unavailable" } as const;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-history-worker-read-")));
  const sessions = join(dir, "sessions");
  const cwd = join(dir, "workspace");
  const v2 = join(dir, "v2");
  mkdirSync(sessions);
  mkdirSync(cwd);
  const directory = new host.SessionV2Directory(v2, sessions);
  const worker = host.createSessionHistoryWorker(v2, sessions);
  cleanups.push(() => {
    worker.close();
    directory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hostId = directory.hostId;
  const live = join(sessions, sessionId);

  /** 给一条用户消息暂存一个合成附件。 */
  function stage(label: string, id: string) {
    const bytes = Buffer.from("合成内容 " + label);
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
      originalName: label + ".png",
      mime: "image/png",
      width: 2,
      height: 3,
      createdAt: 1,
    };
    return { meta, bytes };
  }

  /** 经真实管理器和写入器建一个会话；每个轮是独立的一次运行。 */
  function create(body: string, id = sessionId) {
    const manager = new SessionManager(sessions);
    const created = manager.create(cwd, "fixture-model", "fixture", id);
    manager.saveStateOrUpdateFields(created.state, { project: { projectId, mainRootId: rootId } });
    let turns = 0;
    const turn = (text: string, attachments: string[] = []) => {
      const runId = run(turns++);
      manager.startSessionRun(manager.readSessionState(id)!, runId);
      const journal = new SessionOutputJournal(sessions, id, runId);
      const staged = attachments.map((label) => stage(label, id));
      const historyAttachments = staged.length
        ? historyAttachmentInput(
            staged.map(({ meta }) => meta),
            id,
            "ask " + text,
          )!
        : undefined;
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
      return { runId, itemId: "request-" + runId, staged, files: historyAttachments?.files };
    };
    return { createdAt: created.state.startedAt, turn, first: turn(body) };
  }

  /** 磁盘上的日志自己验证出的登记身份，不经任何索引。 */
  function sourceIdentity(id = sessionId) {
    const read = readPublishedOutputStream(sessions, id, {}, () => {});
    if (read.status !== "ok") throw new Error(`source ${read.status}`);
    return read.coverageIdentity;
  }

  const identity = (id = sessionId) =>
    directory.historyIdentity({ hostId, projectId, sessionId: id }, [rootId], cwd);
  /** 上游独立于公开参数给出的可信上下文。 */
  const trust = (over: Record<string, unknown> = {}) =>
    ({ hostId, sessionId, access, expectedCoverageIdentity: identity(), ...over }) as never;
  const session = (id = sessionId) => ({ ...entry(id), hostId, projectId });
  const at = { hostId, sessionId };

  type Method = "sessions/open" | "sessions/changes" | "turns/list" | "items/list" | "items/read";
  const ask = (read: Method | "attachment", params: unknown, over?: Record<string, unknown>) =>
    worker.read({
      read,
      params,
      context: trust({
        ...(read === "sessions/open" && { session: session(), pending: nothingPending }),
        ...over,
      }),
    } as never) as any;
  /** 成功的公开读取：符合 v3 结果 schema，`bytes` 是纯结果的长度。 */
  function ok(read: Method, params: unknown, over?: Record<string, unknown>) {
    const reply = ask(read, params, over);
    if (reply.status !== "ok") throw new Error(`${read}: ${JSON.stringify(reply)}`);
    sessionV3[`session-v2/${read}`].result.parse(reply.result);
    expect(reply.bytes).toBe(size(reply.result));
    expect(Object.keys(reply).sort()).toEqual(["bytes", "result", "status"]);
    return reply.result;
  }
  /** 四个公开方法加范围读取，共五条查询。 */
  const five = (over?: Record<string, unknown>, turnId = run(0)) => {
    const itemId = `${turnId}:agentMessage:0`;
    return [
      ask("sessions/open", at, over),
      ask("turns/list", at, over),
      ask("items/list", at, over),
      ask("items/read", { ...at, turnId, itemIds: [itemId] }, over),
      ask(
        "items/read",
        { ...at, turnId, itemIds: [itemId], range: { field: "text", offset: 0, length: 64 } },
        over,
      ),
    ];
  };

  return {
    dir,
    cwd,
    sessions,
    v2,
    directory,
    worker,
    hostId,
    at,
    create,
    sourceIdentity,
    identity,
    trust,
    session,
    ask,
    ok,
    five,
    file: join(v2, SESSION_HISTORY_FILE),
    register: (createdAt: number, id = sessionId) =>
      directory.register({ sessionId: id, projectId, createdAt }),
    park: (name: string) => renameSync(live, join(dir, name)),
    restore: (name: string) => renameSync(join(dir, name), live),
  };
}

test("读链路把登记身份带进唯一一次投影：登记 A 后换入同名 B，五条查询都不返回 B", () => {
  const f = fixture();
  const a = f.create("body of A");
  expect(f.register(a.createdAt)).toBe(true);
  const identityA = f.identity()!;
  const index = new SessionHistoryIndex(join(f.dir, "direct"), f.sessions);
  cleanups.push(() => index.close());
  const pages = new SessionHistoryPages(index);
  const turnId = run(0);
  const itemIds = [`${turnId}:agentMessage:0`];
  const five = (expectedCoverageIdentity?: string): HistoryRead<unknown>[] => {
    const context = { hostId: f.hostId, access, expectedCoverageIdentity };
    return [
      pages.open(f.at, { ...context, session: f.session(), pending: nothingPending }),
      pages.turns(f.at, context),
      pages.items(f.at, context),
      readSessionHistoryItems(index, f.sessions, { ...f.at, turnId, itemIds }, context),
      readSessionHistoryItems(
        index,
        f.sessions,
        { ...f.at, turnId, itemIds, range: { field: "text", offset: 0, length: 64 } },
        context,
      ),
    ];
  };
  const shows = (reads: HistoryRead<unknown>[], body: string) => {
    for (const read of reads) {
      expect(read.status).toBe("ok");
      expect(JSON.stringify(read)).toContain(body);
    }
  };
  shows(five(identityA), "body of A");

  f.park("parked-a");
  f.create("body of B");
  const identityB = f.sourceIdentity();
  expect(identityB).not.toBe(identityA);
  expect(f.identity()).toBeNull();
  // 直接投影会拒绝；每条查询也必须带着同一个身份去投影。
  expect(index.project(sessionId, identityA)).toMatchObject({ status: "unavailable" });
  const project = spyOn(SessionHistoryIndex.prototype, "project");
  try {
    const refused = five(identityA);
    expect(refused).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
    expect(project.mock.calls).toEqual(Array(5).fill([sessionId, identityA]));
    project.mockClear();
    // 内部测试和仅通知的续投不带身份，仍投影磁盘上的内容。
    shows(five(), "body of B");
    expect(project.mock.calls).toEqual(Array(5).fill([sessionId, undefined]));
    expect(five(identityA)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
    shows(five(identityB), "body of B");
  } finally {
    project.mockRestore();
  }

  f.park("parked-b");
  f.restore("parked-a");
  expect(f.identity()).toBe(identityA);
  const back = five(identityA);
  shows(back, "body of A");
  expect(JSON.stringify(back)).not.toContain("body of B");
  expect(five(identityB)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
});

test("四种读取走同一长驻索引；游标跨调用和索引重开有效，换访问域无效，增量可见", () => {
  const f = fixture();
  const a = f.create("turn zero");
  a.turn("turn one");
  a.turn("turn two");
  expect(f.register(a.createdAt)).toBe(true);
  const project = spyOn(SessionHistoryIndex.prototype, "project");
  try {
    const pending = {
      questions: [],
      approvals: [{ requestId: "approve", turnId: run(2), itemId: "item" }],
    };
    const open = f.ok("sessions/open", { ...f.at, initialTurnsPage: { limit: 1 } }, { pending });
    expect(open.session).toEqual(f.session());
    expect(open.pending).toEqual(pending);
    expect(open.turns.map((turn: { turnId: string }) => turn.turnId)).toEqual([run(2)]);
    expect(open.backwardsCursor).toBeDefined();

    const older = f.ok("turns/list", { ...f.at, limit: 1, cursor: open.backwardsCursor });
    expect(older.data.map((turn: { turnId: string }) => turn.turnId)).toEqual([run(1)]);
    expect(f.ask("turns/list", { ...f.at, cursor: open.backwardsCursor }, { access: "b" })).toEqual(
      { status: "invalid", reason: "cursor" },
    );
    expect(f.ask("items/list", { ...f.at, cursor: open.backwardsCursor })).toEqual({
      status: "invalid",
      reason: "cursor",
    });

    const items = f.ok("items/list", { ...f.at, turnId: run(1), limit: 1 });
    expect(items.data).toHaveLength(1);
    const rest = f.ok("items/list", { ...f.at, turnId: run(1), cursor: items.nextCursor });
    const itemIds = [...items.data, ...rest.data].map((item: { itemId: string }) => item.itemId);
    expect(itemIds).toEqual([`request-${run(1)}`, `${run(1)}:agentMessage:0`]);
    const read = f.ok("items/read", { ...f.at, turnId: run(1), itemIds: [...itemIds, "absent"] });
    expect(read.data).toEqual([...items.data, ...rest.data]);
    expect(read.missing).toEqual(["absent"]);
    const ranged = f.ok("items/read", {
      ...f.at,
      turnId: run(1),
      itemIds: [itemIds[1]],
      range: { field: "text", offset: 5, length: 3 },
    });
    expect(ranged.range).toEqual({
      status: "ok",
      field: "text",
      offset: 5,
      text: "one",
      totalLength: 8,
      end: true,
    });

    // 每次读取只投影一次，带着本次的登记身份，用的是同一个索引实例。
    expect(project.mock.calls).toEqual(Array(8).fill([sessionId, f.identity()]));
    expect(new Set(project.mock.contexts).size).toBe(1);

    // 索引连接失败后重开，游标密钥不换。
    project.mockImplementationOnce(() => {
      throw Object.assign(new Error("内部路径与诊断"), { errcode: 26 });
    });
    expect(f.ask("turns/list", f.at)).toEqual(UNAVAILABLE);
    const again = f.ok("turns/list", { ...f.at, limit: 1, cursor: older.nextCursor });
    expect(again.data.map((turn: { turnId: string }) => turn.turnId)).toEqual([run(0)]);
    expect(project.mock.contexts.at(-1)).not.toBe(project.mock.contexts[0]);

    // 已发布的增量：下一次读取先续投再查。
    a.turn("turn three");
    const grown = f.ok("sessions/open", f.at);
    expect(grown.watermark).toBeGreaterThan(open.watermark);
    expect(grown.turns).toHaveLength(4);
    expect(grown.incarnation).toBe(open.incarnation);

    // 传输层实测的信封随可信上下文传入。
    const wide = f.ok("turns/list", f.at, { historyEnvelopeBytes: 1571 });
    expect(wide.data).toHaveLength(4);
    expect(f.ask("turns/list", f.at, { historyEnvelopeBytes: limits.pageBytes })).toEqual({
      status: "tooLarge",
      turnId: run(3),
    });

    // 公开结果不带登记身份、目录或原始异常。
    const shown = JSON.stringify([open, older, items, rest, read, ranged, again, grown, wide]);
    for (const secret of [f.identity()!, f.dir, "内部路径"]) expect(shown).not.toContain(secret);
  } finally {
    project.mockRestore();
  }
});

test("替换后拒绝、恢复后原登记继续可用，同名的另一个会话只认它自己的身份", () => {
  const f = fixture();
  const a = f.create("body of A");
  expect(f.register(a.createdAt)).toBe(true);
  const identityA = f.identity()!;
  const before = f.five();
  for (const read of before) expect(read.status).toBe("ok");
  expect(JSON.stringify(before)).toContain("body of A");

  f.park("parked-a");
  const b = f.create("body of B");
  const identityB = f.sourceIdentity();
  expect(f.identity()).toBeNull();
  const stale = { expectedCoverageIdentity: identityA };
  expect(f.five(stale)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
  // 通知续投不带身份，把索引换成了 B 的行；A 的身份仍然读不到它们。
  expect(f.worker.project(sessionId)).toEqual({ status: "ok" });
  expect(f.five(stale)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
  b.turn("more of B");
  expect(f.five(stale)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
  const other = f.five({ expectedCoverageIdentity: identityB });
  for (const read of other) expect(read.status).toBe("ok");
  expect(JSON.stringify(other)).toContain("body of B");
  expect(JSON.stringify(other)).not.toContain("body of A");

  f.park("parked-b");
  f.restore("parked-a");
  expect(f.identity()).toBe(identityA);
  const back = f.five();
  for (const read of back) expect(read.status).toBe("ok");
  expect(JSON.stringify(back)).toContain("body of A");
  expect(JSON.stringify(back)).not.toContain("of B");
  expect(f.five({ expectedCoverageIdentity: identityB })).toEqual(Array(5).fill(REFUSED));
});

test("生产读命令必须带真实的登记身份；未发布的会话是 empty，不补登记", () => {
  const f = fixture();
  const a = f.create("body of A");
  const attachment = {
    ...f.at,
    turnId: run(0),
    itemId: "i",
    attachmentId: "att_" + "0".repeat(16),
  };
  const address = { ...attachment, attachmentId: attachment.attachmentId + "_" + "1".repeat(36) };
  const project = spyOn(SessionHistoryIndex.prototype, "project");
  try {
    // 没登记：目录给不出身份，读命令不会自己去认磁盘上的会话。
    expect(f.identity()).toBeNull();
    for (const missing of [null, undefined, "", "f".repeat(63), "F".repeat(64), 7, {}]) {
      const over = { expectedCoverageIdentity: missing };
      expect(f.five(over)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
      expect(f.ask("attachment", address, over)).toEqual(REFUSED);
    }
    expect(project).not.toHaveBeenCalled();
    expect(existsSync(f.file)).toBe(false);
    expect(f.directory.registeredProject(sessionId)).toBeUndefined();

    expect(f.register(a.createdAt)).toBe(true);
    for (const read of f.five()) expect(read.status).toBe("ok");

    // 已登记但还没有发布任何输出。
    const manager = new SessionManager(f.sessions);
    const quiet = manager.create(f.cwd, "fixture-model", "fixture", "quiet");
    manager.saveStateOrUpdateFields(quiet.state, { project: { projectId, mainRootId: rootId } });
    expect(f.register(quiet.state.startedAt, "quiet")).toBe(true);
    const over = {
      sessionId: "quiet",
      expectedCoverageIdentity: f.identity("quiet"),
      session: f.session("quiet"),
    };
    expect(over.expectedCoverageIdentity).toMatch(/^[a-f0-9]{64}$/);
    const where = { hostId: f.hostId, sessionId: "quiet" };
    expect(f.ask("sessions/open", where, over)).toEqual({ status: "empty" });
    expect(f.ask("turns/list", where, over)).toEqual({ status: "empty" });
    expect(f.ask("items/list", where, over)).toEqual({ status: "empty" });
    expect(f.ask("items/read", { ...where, turnId: "t", itemIds: ["i"] }, over)).toEqual({
      status: "empty",
    });
    expect(f.ask("attachment", { ...address, sessionId: "quiet" }, over)).toEqual({
      status: "missing",
    });

    // 从未存在的会话。
    const never = { hostId: f.hostId, sessionId: "never-created" };
    expect(
      f.ask("turns/list", never, {
        sessionId: "never-created",
        expectedCoverageIdentity: "a".repeat(64),
      }),
    ).toEqual(REFUSED);
  } finally {
    project.mockRestore();
  }
});

test("畸形参数、混用字段、越界和归属错误都在投影前拒绝", () => {
  const f = fixture();
  const a = f.create("body of A");
  const other = f.create("body of another Session", "other");
  expect(f.register(a.createdAt)).toBe(true);
  expect(f.register(other.createdAt, "other")).toBe(true);
  const turnId = run(0);
  const project = spyOn(SessionHistoryIndex.prototype, "project");
  try {
    const params = { status: "invalid", reason: "params" };
    const address = { status: "invalid", reason: "address" };
    const context = { status: "invalid", reason: "context" };
    const reading = { ...f.at, turnId, itemIds: ["a"] };
    for (const [read, bad] of [
      ["sessions/changes", f.at],
      ["sessions/open", null],
      ["sessions/open", { ...f.at, extra: true }],
      ["sessions/open", { ...f.at, cursor: "c" }],
      ["sessions/open", { ...f.at, initialTurnsPage: { limit: 101 } }],
      ["sessions/open", { ...f.at, projectId }],
      ["turns/list", { ...f.at, limit: 0 }],
      ["turns/list", { ...f.at, limit: 101 }],
      ["turns/list", { ...f.at, turnId }],
      ["turns/list", { ...f.at, sortDirection: "up" }],
      ["turns/list", { ...f.at, expectedCoverageIdentity: f.identity() }],
      ["turns/list", { ...f.at, historyEnvelopeBytes: 0 }],
      ["turns/list", { ...f.at, access }],
      ["turns/list", { hostId: f.hostId, sessionId: "../" + sessionId }],
      ["items/list", { ...f.at, limit: 201 }],
      ["items/list", { ...f.at, sortDirection: "asc" }],
      ["items/list", { ...f.at, itemIds: ["a"] }],
      ["items/read", { ...f.at, turnId, itemIds: [] }],
      ["items/read", { ...f.at, itemIds: ["a"] }],
      ["items/read", { ...reading, itemIds: Array(101).fill("a") }],
      ["items/read", { ...reading, limit: 1 }],
      [
        "items/read",
        { ...reading, itemIds: ["a", "b"], range: { field: "text", offset: 0, length: 1 } },
      ],
      [
        "items/read",
        { ...reading, range: { field: "text", offset: 0, length: limits.readRangeBytes + 1 } },
      ],
      ["items/read", { ...reading, range: { field: "diff", offset: 0, length: 1 } }],
    ] as const)
      expect([read, bad, f.ask(read, bad)]).toEqual([read, bad, params]);

    // 地址只认上游给的 Host 和会话，公开参数改不了读哪个会话。
    const elsewhere = { hostId: f.hostId, sessionId: "other" };
    for (const where of [elsewhere, { hostId: "other-host", sessionId }]) {
      expect(f.ask("sessions/open", where)).toEqual(address);
      expect(f.ask("turns/list", where)).toEqual(address);
      expect(f.ask("items/list", where)).toEqual(address);
      expect(f.ask("items/read", { ...where, turnId, itemIds: ["a"] })).toEqual(address);
    }
    // open 的会话记录必须就是这个会话的。
    expect(f.ask("sessions/open", f.at, { session: f.session("other") })).toEqual(address);
    expect(
      f.ask("sessions/open", f.at, { session: { ...f.session(), hostId: "other-host" } }),
    ).toEqual(address);

    // 可信上下文自身不完整：不猜、不补造会话记录和待处理请求。
    for (const over of [
      { hostId: "" },
      { hostId: 1 },
      { sessionId: undefined },
      { access: "" },
      { access: undefined },
      { historyEnvelopeBytes: -1 },
      { historyEnvelopeBytes: 1.5 },
      { historyEnvelopeBytes: Number.NaN },
      { historyEnvelopeBytes: "1571" },
    ])
      for (const read of f.five(over)) expect([over, read]).toEqual([over, context]);
    for (const over of [
      { session: undefined },
      { pending: undefined },
      { session: { ...f.session(), internal: f.cwd } },
      { pending: { questions: [] } },
      { pending: { questions: [], approvals: [{ requestId: "r" }] } },
    ])
      expect([over, f.ask("sessions/open", f.at, over)]).toEqual([over, context]);
    for (const command of [
      null,
      undefined,
      "turns/list",
      [],
      {},
      { read: "sessions/subscribe", params: f.at, context: f.trust() },
      { read: "session-v2/turns/list", params: f.at, context: f.trust() },
      { read: "project", params: sessionId, context: f.trust() },
      { read: "turns/list", params: f.at },
      { read: "turns/list", params: f.at, context: null },
    ])
      expect<unknown>([command, f.worker.read(command as never)]).toEqual([command, context]);

    expect(project).not.toHaveBeenCalled();
    expect(existsSync(f.file)).toBe(false);
    for (const read of f.five()) expect(read.status).toBe("ok");
  } finally {
    project.mockRestore();
  }
});

test("附件定位把核对后的文件只交给内部读取，缺失、错址和身份错配各有明确结果", async () => {
  const f = fixture();
  const a = f.create("body of A");
  const sent = a.turn("with files", ["first", "second"]);
  expect(f.register(a.createdAt)).toBe(true);
  const identityA = f.identity()!;
  const files = sent.files!;
  const params = {
    ...f.at,
    turnId: sent.runId,
    itemId: sent.itemId,
    attachmentId: files[1]!.attachmentId,
  };
  const located = f.ask("attachment", params) as
    | { status: "ok"; file: (typeof files)[number] }
    | { status: "missing" };
  expect(located).toEqual({ status: "ok", file: files[1]! });
  if (located.status !== "ok") throw new Error(located.status);
  const bytes = await readSessionAttachment(
    f.cwd,
    sessionId,
    located.file,
    new AbortController().signal,
  );
  expect(bytes).toEqual({
    status: "ok",
    name: "second.png",
    mime: "image/png",
    bytes: sent.staged[1]!.bytes,
  });

  // 四个公开方法看得到展示字段，看不到暂存文件名和完整摘要。
  const item = f.ok("items/read", { ...f.at, turnId: sent.runId, itemIds: [sent.itemId] });
  expect(item.data[0].attachments.map((file: { name: string }) => file.name)).toEqual([
    "first.png",
    "second.png",
  ]);
  const shown = JSON.stringify([item, ...f.five(undefined, sent.runId)]);
  for (const file of files)
    for (const secret of [file.leaf, file.sha256, f.cwd, identityA])
      expect(shown).not.toContain(secret);

  const unknown = "att_" + "0".repeat(16) + "_" + "1".repeat(36);
  expect(f.ask("attachment", { ...params, attachmentId: unknown })).toEqual({ status: "missing" });
  expect(f.ask("attachment", { ...params, itemId: "absent" })).toEqual({ status: "missing" });
  expect(f.ask("attachment", { ...params, turnId: run(0) })).toEqual({ status: "missing" });
  for (const bad of [
    null,
    { ...params, attachmentId: "att_x" },
    { ...params, variant: "thumbnail" },
    { ...params, projectId },
    { ...f.at, turnId: sent.runId, itemId: sent.itemId },
  ])
    expect(f.ask("attachment", bad)).toEqual({ status: "invalid" });
  expect(f.ask("attachment", { ...params, sessionId: "other" })).toEqual({ status: "denied" });
  expect(f.ask("attachment", { ...params, hostId: "other-host" })).toEqual({ status: "denied" });

  f.park("parked-a");
  const b = f.create("body of B");
  b.turn("with files", ["first", "second"]);
  expect(f.ask("attachment", params, { expectedCoverageIdentity: identityA })).toEqual(REFUSED);
  f.park("parked-b");
  f.restore("parked-a");
  expect(f.ask("attachment", params)).toEqual(located);
});

test("历史库损坏时只有历史读取不可用，原件不动；移走后重建，关闭后明确不可用", () => {
  const f = fixture();
  const a = f.create("body of A");
  expect(f.register(a.createdAt)).toBe(true);
  const damaged = Buffer.alloc(8192, 0x44);
  writeFileSync(f.file, damaged);
  const failed = [...f.five(), f.ask("attachment", { ...f.at, turnId: "t", itemId: "i" })];
  expect(failed.slice(0, 5)).toEqual(Array(5).fill(UNAVAILABLE));
  // 参数不合法的附件请求在打开历史库之前就已拒绝。
  expect(failed[5]).toEqual({ status: "invalid" });
  expect(f.worker.project(sessionId)).toEqual(UNAVAILABLE);
  expect(readFileSync(f.file)).toEqual(damaged);
  // 目录和登记是另一个库，不受影响。
  expect(f.identity()).toMatch(/^[a-f0-9]{64}$/);

  renameSync(f.file, f.file + ".saved");
  const rebuilt = f.five();
  for (const read of rebuilt) expect(read.status).toBe("ok");
  expect(JSON.stringify(rebuilt)).toContain("body of A");

  f.worker.close();
  expect(f.five()).toEqual(Array(5).fill(UNAVAILABLE));
  expect(f.ask("attachment", f.at)).toEqual(UNAVAILABLE);
  expect(f.worker.read(null as never)).toEqual(UNAVAILABLE);
  expect(f.worker.project(sessionId)).toEqual(UNAVAILABLE);
  f.worker.close();
});

test("增量命令核对登记、日志、访问域和水位，正文不含附件私有引用", () => {
  const f = fixture();
  const a = f.create("first");
  const read = "sessions/changes";
  expect(f.ask(read, { ...f.at, incarnation: "public", since: 0 })).toEqual(REFUSED);
  expect(f.register(a.createdAt)).toBe(true);
  const { incarnation, watermark } = f.ok("sessions/open", f.at);
  const params = { ...f.at, incarnation, since: watermark };
  expect(f.ok(read, params)).toEqual({
    reset: false,
    more: false,
    next: watermark,
    turns: [],
    items: [],
    removed: [],
  });
  expect(f.ask(read, { ...params, since: watermark + 1 })).toMatchObject({
    status: "invalid",
    reason: "params",
  });
  expect(f.ask(read, { ...params, incarnation: "other" })).toEqual({
    status: "expired",
    code: -32021,
  });
  const { files } = a.turn("second", ["display"]);
  const first = f.ok(read, { ...params, limit: 1 });
  expect(first.more).toBe(true);
  const follow = { ...params, since: first.next };
  for (const over of [{ access: "another" }, { hostId: "other-host" }]) {
    const address = { ...follow, ...("hostId" in over ? { hostId: over.hostId } : {}) };
    expect(f.ask(read, address, over)).toMatchObject({ status: "invalid", reason: "cursor" });
  }
  expect(f.ask("items/list", { ...f.at, cursor: first.next })).toMatchObject({
    status: "invalid",
    reason: "cursor",
  });
  expect(f.ask(read, { ...follow, since: first.next.slice(0, -1) + "!" })).toMatchObject({
    status: "invalid",
    reason: "cursor",
  });
  expect(f.ask(read, follow, { expectedCoverageIdentity: "0".repeat(64) })).toEqual(REFUSED);
  const page = f.ok(read, params);
  expect(page.items).toHaveLength(2);
  expect(page.turns).toHaveLength(1);
  expect(f.ok(read, follow).next).toBe(page.next);
  for (const value of [
    files![0]!.leaf,
    files![0]!.sha256,
    f.identity()!,
    "attachmentRefs",
    "detailFrom",
  ])
    expect(JSON.stringify(page)).not.toContain(value);
  const path = join(f.sessions, sessionId, "output-journal.jsonl");
  renameSync(path, path + ".away");
  expect(f.ask(read, follow)).toMatchObject({ status: "sourceFailed" });
  renameSync(path + ".away", path);
  expect(f.ok(read, follow).next).toBe(page.next);
});
