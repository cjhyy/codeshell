/**
 * 三种历史读取的对外应答，以及未发布会话上的游标核验。全部使用临时目录中的
 * 合成会话：真实的会话管理器、日志写入器、目录登记和存储线程实例。
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { readPublishedOutputStream, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  sessionHistoryTooLarge,
  sessionItemLimits as limits,
  sessionV3,
} from "@cjhyy/code-shell-core/session-v2";
import * as host from "../index.session-v2.js";
import { SessionHistoryIndex } from "./session-history-index.js";

type Command<Read extends string> = Extract<host.SessionHistoryReadCommand, { read: Read }>;
type Trust = Command<"turns/list">["context"];
type ListCommand = Command<"turns/list"> | Command<"items/list">;
type ReadCommand = ListCommand | Command<"items/read">;
type Sent = { result: unknown } | { error: { code: number; message: string } };

const sessionId = "same-name";
const projectId = "project-a";
const rootId = "root-a";
const access = "device:one";
const run = (n: number) => `run-${n}`;
const EMPTY = { status: "empty" } as const;
const EXPIRED = { status: "expired", code: -32021 } as const;
const BAD_CURSOR = { status: "invalid", reason: "cursor" } as const;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** 桌面错误信封预检所按的最大错误对象。 */
const LARGEST_ERROR = size({ code: -32603, message: "会话历史读取响应超过字节上限" });
const INTERNAL = -32603;
const PARAMS = -32602;
const REVOKED = -32010;
const CHANGED = -32021;
const TOO_LARGE = -32023;

/** 每个错误码见过的文案，用来证明文案是固定的。 */
const messages = new Map<number, Set<string>>();
/** 一个只有数字码和短文案的错误应答的错误码。 */
function code(sent: Sent): number {
  if (!("error" in sent)) throw new Error("expected an error: " + JSON.stringify(sent));
  expect(Object.keys(sent)).toEqual(["error"]);
  expect(Object.keys(sent.error).sort()).toEqual(["code", "message"]);
  expect(Number.isInteger(sent.error.code)).toBe(true);
  expect(typeof sent.error.message).toBe("string");
  expect(sent.error.message.length).toBeGreaterThan(0);
  expect(size(sent.error)).toBeLessThanOrEqual(LARGEST_ERROR);
  messages.set(
    sent.error.code,
    (messages.get(sent.error.code) ?? new Set()).add(sent.error.message),
  );
  return sent.error.code;
}
/** 一个只有 `result` 的成功应答的结果。 */
function result<Result>(sent: { result: Result } | { error: object }): Result {
  if (!("result" in sent)) throw new Error("expected a result: " + JSON.stringify(sent));
  expect(Object.keys(sent)).toEqual(["result"]);
  return sent.result;
}
/** 跨线程收到的普通数据，形状不受类型约束。 */
const received = (value: unknown) => JSON.parse(JSON.stringify(value));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-history-reply-")));
  const sessions = join(dir, "sessions");
  const cwd = join(dir, "workspace");
  mkdirSync(sessions);
  mkdirSync(cwd);
  const directory = new host.SessionV2Directory(join(dir, "v2"), sessions);
  // 同名会话的另一份独立登记，只用来给出它的期望身份。
  const second = new host.SessionV2Directory(join(dir, "v2-second"), sessions);
  const worker = host.createSessionHistoryWorker(join(dir, "v2"), sessions);
  cleanups.push(() => {
    worker.close();
    directory.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hostId = directory.hostId;
  const live = join(sessions, sessionId);

  /** 经真实管理器建一个会话，不发布任何输出；每次 `turn` 是独立的一次运行。 */
  function create() {
    const manager = new SessionManager(sessions);
    const created = manager.create(cwd, "fixture-model", "fixture", sessionId);
    manager.saveStateOrUpdateFields(created.state, { project: { projectId, mainRootId: rootId } });
    let turns = 0;
    const turn = (text: string) => {
      const runId = run(turns++);
      manager.startSessionRun(manager.readSessionState(sessionId)!, runId);
      const journal = new SessionOutputJournal(sessions, sessionId, runId);
      const events: StreamEvent[] = [
        { type: "session_started", sessionId, promptTokens: 0 },
        {
          type: "session_user_message",
          sessionId,
          clientMessageId: "request-" + runId,
          text: "ask " + text,
        },
        { type: "text_delta", text },
        { type: "turn_complete", reason: "completed", text },
      ];
      for (const event of events) journal.append({ ...event, runId });
    };
    return { createdAt: created.state.startedAt, turn };
  }

  const identityIn = (from: host.SessionV2Directory) =>
    from.historyIdentity({ hostId: from.hostId, projectId, sessionId }, [rootId], cwd);
  let expectedCoverageIdentity = "";
  /** 上游独立于公开参数给出的可信上下文。地址和访问域始终不变。 */
  const trust = (over: Partial<Trust> = {}): Trust => ({
    hostId,
    sessionId,
    access,
    expectedCoverageIdentity,
    ...over,
  });
  const at = { hostId, sessionId };
  const turns = (params: object = {}, over?: Partial<Trust>): Command<"turns/list"> => ({
    read: "turns/list",
    params: { ...at, ...params },
    context: trust(over),
  });
  const items = (params: object = {}, over?: Partial<Trust>): Command<"items/list"> => ({
    read: "items/list",
    params: { ...at, ...params },
    context: trust(over),
  });
  const batch = (params: object, over?: Partial<Trust>): Command<"items/read"> => ({
    read: "items/read",
    params: { ...at, ...params },
    context: trust(over),
  });
  /** 一次成功的列表读取的下一页游标。 */
  function nextCursor(command: Command<"turns/list"> | Command<"items/list">): string {
    const reply = worker.read(command);
    if (reply.status !== "ok" || !reply.result.nextCursor)
      throw new Error(`${command.read}: ${JSON.stringify(reply)}`);
    return reply.result.nextCursor;
  }

  return {
    dir,
    sessions,
    worker,
    hostId,
    at,
    create,
    turns,
    items,
    batch,
    nextCursor,
    /** 存储线程的真实应答经共用规则变成的对外应答。 */
    send: <Sending extends ReadCommand>(command: Sending) =>
      host.sessionHistoryReply(command, worker.read(command)),
    /** 在主目录登记当前磁盘上的会话，之后的读取带它的身份。 */
    register(createdAt: number, from = directory) {
      expect(from.register({ sessionId, projectId, createdAt })).toBe(true);
      const identity = identityIn(from);
      if (identity === null) throw new Error("not registered");
      return (expectedCoverageIdentity = identity);
    },
    second,
    identityIn,
    /** 磁盘上的日志自己验证出的登记身份，不经任何索引。 */
    sourceIdentity() {
      const read = readPublishedOutputStream(sessions, sessionId, {}, () => {});
      if (read.status !== "ok") throw new Error(`source ${read.status}`);
      return read.coverageIdentity;
    },
    park: (name: string) => renameSync(live, join(dir, name)),
  };
}

/** 已登记已发布的 A 签发各范围的真实游标，再换成同名、独立登记、从未发布的 B。 */
function replaced() {
  const f = fixture();
  const a = f.create();
  for (const text of ["turn zero", "turn one", "turn two"]) a.turn(text);
  const identityA = f.register(a.createdAt);
  const elsewhere = { access: "device:two" };
  const inTurn = { turnId: run(1) };
  const cursors = {
    turns: f.nextCursor(f.turns({ limit: 1 })),
    turnsElsewhere: f.nextCursor(f.turns({ limit: 1 }, elsewhere)),
    items: f.nextCursor(f.items({ limit: 1 })),
    itemsElsewhere: f.nextCursor(f.items({ limit: 1 }, elsewhere)),
    itemsInTurn: f.nextCursor(f.items({ ...inTurn, limit: 1 })),
  };
  expect(new Set(Object.values(cursors)).size).toBe(5);

  f.park("parked-a");
  const b = f.create();
  const identityB = f.register(b.createdAt, f.second);
  expect(identityB).not.toBe(identityA);
  return { f, b, cursors, identityB, inTurn };
}

/** 把一个真实游标改掉一个字符，仍是合法的写法。 */
const tampered = (cursor: string) => (cursor[0] === "A" ? "B" : "A") + cursor.slice(1);

test("未发布的同名会话：两种列表照常核验游标，发布后才过期、参数无效或成功", () => {
  const { f, b, cursors, identityB, inTurn } = replaced();
  const read = (command: Command<"turns/list"> | Command<"items/list">) => f.worker.read(command);
  /** 每一行：请求，以及它在 B 发布前、发布后应得的状态。 */
  const cases: [Command<"turns/list"> | Command<"items/list">, object, object?][] = [
    // 确系该范围的真实游标：当前没有它签发时的日志身份。
    [f.turns({ cursor: cursors.turns }), EXPIRED],
    [f.turns({ cursor: cursors.turns, limit: 7, itemsView: "full" }), EXPIRED],
    [f.turns({ cursor: cursors.turns, sortDirection: "asc" }), EXPIRED],
    [f.turns({ cursor: cursors.turnsElsewhere }, { access: "device:two" }), EXPIRED],
    [f.items({ cursor: cursors.items }), EXPIRED],
    [f.items({ cursor: cursors.items, limit: 3, deferOutput: true }), EXPIRED],
    [f.items({ ...inTurn, cursor: cursors.itemsInTurn }), EXPIRED],
    [f.items({ cursor: cursors.itemsElsewhere }, { access: "device:two" }), EXPIRED],
    // 别的访问域。
    [f.turns({ cursor: cursors.turnsElsewhere }), BAD_CURSOR],
    [f.turns({ cursor: cursors.turns }, { access: "device:two" }), BAD_CURSOR],
    [f.items({ cursor: cursors.itemsElsewhere }), BAD_CURSOR],
    [f.items({ cursor: cursors.items }, { access: "device:two" }), BAD_CURSOR],
    // 别的方法。
    [f.turns({ cursor: cursors.items }), BAD_CURSOR],
    [f.turns({ cursor: cursors.itemsInTurn }), BAD_CURSOR],
    [f.items({ cursor: cursors.turns }), BAD_CURSOR],
    // 别的筛选范围：有无筛选、另一轮、另一个父条目。
    [f.items({ cursor: cursors.itemsInTurn }), BAD_CURSOR],
    [f.items({ ...inTurn, cursor: cursors.items }), BAD_CURSOR],
    [f.items({ turnId: run(2), cursor: cursors.itemsInTurn }), BAD_CURSOR],
    [f.items({ ...inTurn, parentItemId: "parent", cursor: cursors.itemsInTurn }), BAD_CURSOR],
    // 格式错误和改动过的。
    [f.turns({ cursor: "not-a-cursor" }), BAD_CURSOR],
    [f.turns({ cursor: cursors.turns.slice(1) }), BAD_CURSOR],
    [f.turns({ cursor: tampered(cursors.turns) }), BAD_CURSOR],
    [f.items({ cursor: "not-a-cursor" }), BAD_CURSOR],
    [f.items({ cursor: cursors.items + "A" }), BAD_CURSOR],
    [f.items({ cursor: tampered(cursors.items) }), BAD_CURSOR],
    // 无游标：发布前是存储线程原有的 empty，发布后成功。
    [f.turns(), EMPTY, { status: "ok" }],
    [f.turns({ sortDirection: "asc", limit: 1 }), EMPTY, { status: "ok" }],
    [f.items(), EMPTY, { status: "ok" }],
    [f.items(inTurn), EMPTY, { status: "ok" }],
  ];

  const project = spyOn(SessionHistoryIndex.prototype, "project");
  try {
    for (const [command, before] of cases) expect<unknown>(read(command)).toEqual(before);
    // 每次读取仍只投影一次，带着本次的登记身份。
    expect(project.mock.calls).toEqual(Array(cases.length).fill([sessionId, identityB]));
  } finally {
    project.mockRestore();
  }
  // 核验不改变未发布的结论，也不依赖先前的调用。
  expect(read(f.turns())).toEqual(EMPTY);
  expect(read(f.turns({ cursor: cursors.turns }))).toEqual(EXPIRED);

  b.turn("body of B");
  expect(f.sourceIdentity()).toBe(identityB);
  expect(f.identityIn(f.second)).toBe(identityB);
  for (const [command, before, after = before] of cases) expect(read(command)).toMatchObject(after);
  const shown = read(f.turns());
  expect(JSON.stringify(shown)).toContain("body of B");
  expect(JSON.stringify(shown)).not.toContain("turn zero");
});

/** 已登记并发布了三轮的会话。 */
function published() {
  const f = fixture();
  const a = f.create();
  for (const text of ["turn zero", "turn one", "turn two"]) a.turn(text);
  const identity = f.register(a.createdAt);
  return { f, identity };
}

test("成功的读取只交付对应方法的 v3 结果，按存储线程已计量的字节核对预算", () => {
  const { f, identity } = published();
  expect(sessionHistoryTooLarge).toBe(TOO_LARGE);
  const itemIds = [`${run(1)}:agentMessage:0`, "absent", `request-${run(1)}`, "absent"];
  const commands = [
    f.turns({ limit: 2, itemsView: "full" }),
    f.items({ turnId: run(1) }),
    f.batch({ turnId: run(1), itemIds }),
    f.batch({
      turnId: run(1),
      itemIds: [itemIds[0]],
      range: { field: "text", offset: 5, length: 3 },
    }),
  ];
  const shown: unknown[] = [];
  for (const command of commands) {
    const reply = f.worker.read(command);
    if (reply.status !== "ok") throw new Error(JSON.stringify(reply));
    const sent = result(host.sessionHistoryReply(command, reply));
    expect(sent).toBe(reply.result);
    sessionV3[`session-v2/${command.read}`].result.parse(sent);
    expect(size(sent)).toBe(reply.bytes);
    shown.push(sent);

    // 同一个真实成功包：信封恰好装下就交付，再多一个字节就是成功包越了预算。
    const fits = limits.pageBytes - reply.bytes;
    const within = { ...command, context: { ...command.context, historyEnvelopeBytes: fits } };
    const beyond = { ...command, context: { ...command.context, historyEnvelopeBytes: fits + 1 } };
    expect(result(host.sessionHistoryReply(within, reply))).toBe(reply.result);
    expect(code(host.sessionHistoryReply(beyond, reply))).toBe(INTERNAL);
    // 结构不符的成功包不交付。
    const extra = received({ ...reply, result: { ...reply.result, sessionId } });
    expect(code(host.sessionHistoryReply(command, extra))).toBe(INTERNAL);
    for (const broken of [
      { status: "ok", result: reply.result },
      { status: "ok", result: reply.result, bytes: -1 },
      { status: "ok", result: reply.result, bytes: 1.5 },
      { status: "ok", result: reply.result, bytes: String(reply.bytes) },
      { status: "ok", result: null, bytes: 4 },
      { status: "ok", result: { data: [{}] }, bytes: 13 },
    ])
      expect(code(host.sessionHistoryReply(command, received(broken)))).toBe(INTERNAL);
  }
  const [turns, items, read, ranged] = commands.map((command) => result(f.send(command)));
  expect(JSON.stringify(turns)).toContain("turn two");
  expect(items).toMatchObject({ data: [{ itemId: itemIds[2] }, { itemId: itemIds[0] }] });
  expect(read).toMatchObject({
    data: [{ itemId: itemIds[0] }, { itemId: itemIds[2] }],
    missing: ["absent", "absent"],
  });
  expect(ranged).toMatchObject({ range: { status: "ok", text: "one" } });
  // 别的方法的结果不是这个方法的结果。
  const other = f.worker.read(commands[1]);
  expect(code(host.sessionHistoryReply(commands[2], received(other)))).toBe(INTERNAL);
  // 没有预留信封时按 1024 字节算。
  for (const historyEnvelopeBytes of [undefined, 0, 1024]) {
    const command = f.turns({}, { historyEnvelopeBytes });
    const page: host.SessionHistoryReadReply<Command<"turns/list">> & { bytes: number } = {
      status: "ok",
      result: { data: [] },
      bytes: limits.pageBytes - 1024,
    };
    expect(result(host.sessionHistoryReply(command, page))).toEqual({ data: [] });
    const over = { ...page, bytes: page.bytes + 1 };
    expect(code(host.sessionHistoryReply(command, over))).toBe(INTERNAL);
  }
  for (const secret of [identity, f.dir, access])
    expect(JSON.stringify(shown)).not.toContain(secret);
});

test("存储线程的每种失败都变成固定的错误码和短文案，不带内部信息", () => {
  const { f, identity } = published();
  const cursor = f.nextCursor(f.turns({ limit: 1 }));
  const one = { turnId: run(1), itemIds: [`${run(1)}:agentMessage:0`] };
  const full = { historyEnvelopeBytes: limits.pageBytes };
  /** 真实读取：命令、存储线程应有的内部状态、对外的错误码。 */
  const real: [ReadCommand, object, number][] = [
    [f.turns({ limit: 101 }), { status: "invalid", reason: "params" }, PARAMS],
    [f.items({ limit: 0 }), { status: "invalid", reason: "params" }, PARAMS],
    [f.batch({ turnId: run(1), itemIds: [] }), { status: "invalid", reason: "params" }, PARAMS],
    [f.turns({ sessionId: "another" }), { status: "invalid", reason: "address" }, REVOKED],
    [f.items({ hostId: "another" }), { status: "invalid", reason: "address" }, REVOKED],
    [f.batch({ ...one, sessionId: "another" }), { status: "invalid", reason: "address" }, REVOKED],
    [f.turns({ cursor: "not-a-cursor" }), BAD_CURSOR, PARAMS],
    [f.items({ cursor }), BAD_CURSOR, PARAMS],
    [f.turns({ cursor, sortDirection: "asc" }), { status: "invalid", reason: "direction" }, PARAMS],
    [f.turns({}, { historyEnvelopeBytes: -1 }), { status: "invalid", reason: "context" }, INTERNAL],
    [
      f.items({}, { historyEnvelopeBytes: 0.5 }),
      { status: "invalid", reason: "context" },
      INTERNAL,
    ],
    [f.batch(one, { access: "" }), { status: "invalid", reason: "context" }, INTERNAL],
    [f.turns({}, full), { status: "tooLarge", turnId: run(2) }, TOO_LARGE],
    [f.items({}, full), { status: "tooLarge" }, TOO_LARGE],
    [f.batch(one, full), { status: "tooLarge", turnId: run(1) }, TOO_LARGE],
    [
      f.turns({}, { expectedCoverageIdentity: "" }),
      { status: "sourceFailed", cause: "unavailable" },
      INTERNAL,
    ],
    [
      f.batch(one, { expectedCoverageIdentity: "a".repeat(64) }),
      { status: "sourceFailed", cause: "unavailable" },
      INTERNAL,
    ],
  ];
  const sent: unknown[] = [];
  const check = (command: ReadCommand, inside: object, outside: number) => {
    expect(f.worker.read(command)).toMatchObject(inside);
    const reply = f.send(command);
    expect(code(reply)).toBe(outside);
    sent.push(reply);
  };
  for (const [command, inside, outside] of real) check(command, inside, outside);

  // 其余状态按各方法逐个核对：存储线程给出的形状，以及不认识的状态和原因。
  const commands = [f.turns(), f.items(), f.batch(one)];
  const replies: [unknown, number][] = [
    [{ status: "tooLarge", turnId: "private-turn", itemId: "private-item" }, TOO_LARGE],
    [{ status: "tooLarge" }, TOO_LARGE],
    [{ status: "expired", code: -32021 }, CHANGED],
    [{ status: "invalid", reason: "params" }, PARAMS],
    [{ status: "invalid", reason: "cursor" }, PARAMS],
    [{ status: "invalid", reason: "direction" }, PARAMS],
    [{ status: "invalid", reason: "address" }, REVOKED],
    [{ status: "invalid", reason: "context" }, INTERNAL],
    [{ status: "invalid", reason: "private-reason" }, INTERNAL],
    [{ status: "invalid" }, INTERNAL],
    [{ status: "unavailable" }, INTERNAL],
    [{ status: "sourceFailed", cause: "unavailable" }, INTERNAL],
    [{ status: "sourceFailed", cause: "damaged" }, INTERNAL],
    [{ status: "sourceFailed", cause: "gap" }, INTERNAL],
    [{ status: "sourceFailed", cause: "busy" }, INTERNAL],
    [{ status: "missing" }, INTERNAL],
    [{ status: "denied" }, INTERNAL],
    [{ status: "private-status", reason: "/private/dir/history-1.sqlite", errcode: 26 }, INTERNAL],
    [{ status: "ok", file: { leaf: "private-leaf", sha256: "f".repeat(64) } }, INTERNAL],
    [{ result: { data: [] }, bytes: 11 }, INTERNAL],
    [{}, INTERNAL],
    [[], INTERNAL],
    ["ok", INTERNAL],
    [7, INTERNAL],
    [null, INTERNAL],
  ];
  for (const command of commands)
    for (const [reply, outside] of replies) {
      const made = host.sessionHistoryReply(command, received(reply));
      expect(code(made)).toBe(outside);
      sent.push(made);
    }
  // 这个函数只管三种读取。
  for (const read of ["sessions/open", "attachment", "sessions/changes", ""]) {
    const page = { status: "ok", result: { data: [] }, bytes: 11 };
    const command = received({ ...commands[0], read });
    expect(code(host.sessionHistoryReply(command, received(page)))).toBe(INTERNAL);
    expect(code(host.sessionHistoryReply(command, received(EMPTY)))).toBe(INTERNAL);
  }
  for (const command of [null, "turns/list", {}, { read: "turns/list" }])
    expect(code(host.sessionHistoryReply(received(command), received(EMPTY)))).toBe(INTERNAL);

  // 关闭后的存储线程。
  f.worker.close();
  for (const command of commands) check(command, { status: "unavailable" }, INTERNAL);

  const shown = JSON.stringify(sent);
  for (const secret of [identity, f.dir, f.hostId, sessionId, access, "private", "cause"])
    expect(shown).not.toContain(secret);
  expect([...messages.keys()].sort()).toEqual(
    [INTERNAL, PARAMS, CHANGED, REVOKED, TOO_LARGE].sort(),
  );
  for (const seen of messages.values()) expect(seen.size).toBe(1);
});

test("已登记未发布的会话：空列表和按请求保留的缺项，按真实 UTF-8 字节核对预算", () => {
  const { f, b, cursors, identityB } = replaced();
  const fit = (bytes: number) => ({ historyEnvelopeBytes: limits.pageBytes - bytes });

  for (const list of [f.turns, f.items]) {
    expect(f.worker.read(list())).toEqual(EMPTY);
    expect(f.send(list())).toEqual({ result: { data: [] } });
    expect(size(result(f.send(list())))).toBe(11);
    expect(f.send(list({ limit: 1 }, fit(11)))).toEqual({ result: { data: [] } });
    expect(code(f.send(list({ limit: 1 }, fit(10))))).toBe(TOO_LARGE);
    expect(code(f.send(list({}, fit(0))))).toBe(TOO_LARGE);
    // 游标由存储线程核验：真实的过期，其余参数无效。
    const own = list === f.turns ? cursors.turns : cursors.items;
    expect(code(f.send(list({ cursor: own })))).toBe(CHANGED);
    expect(code(f.send(list({ cursor: own }, { access: "device:two" })))).toBe(PARAMS);
    expect(code(f.send(list({ cursor: tampered(own) })))).toBe(PARAMS);
    expect(code(f.send(list({ cursor: "not-a-cursor" })))).toBe(PARAMS);
    // 带游标的 empty 不是存储线程会给的应答，不能当成空列表。
    expect(code(host.sessionHistoryReply(list({ cursor: own }), EMPTY))).toBe(INTERNAL);
    expect(code(host.sessionHistoryReply(list({ cursor: "not-a-cursor" }), EMPTY))).toBe(INTERNAL);
    // empty 只对核对通过的命令成立。
    expect(code(host.sessionHistoryReply(list({ limit: 1000 }), EMPTY))).toBe(PARAMS);
    expect(code(host.sessionHistoryReply(list({ unknown: true }), EMPTY))).toBe(PARAMS);
    expect(code(host.sessionHistoryReply(list({ sessionId: "another" }), EMPTY))).toBe(REVOKED);
    expect(code(host.sessionHistoryReply(list({ hostId: "another" }), EMPTY))).toBe(REVOKED);
    for (const context of [
      { expectedCoverageIdentity: "" },
      { expectedCoverageIdentity: "F".repeat(64) },
      { historyEnvelopeBytes: -1 },
      { access: "" },
    ])
      expect(code(host.sessionHistoryReply(list({}, context), EMPTY))).toBe(INTERNAL);
  }
  expect(f.send(f.items({ turnId: "t", parentItemId: "p", deferOutput: true }))).toEqual({
    result: { data: [] },
  });

  // 转义、多字节和代理对都按发出去的 JSON 计量。
  const itemIds = ["b", '引号"和\\反斜杠', "换\n行\t\u0000", "😀 emoji", "b", "é", "b", "a"];
  const turnId = '轮 "一"';
  const missing = { data: [], missing: itemIds };
  expect(size(missing)).toBeGreaterThan(JSON.stringify(missing).length);
  expect(f.worker.read(f.batch({ turnId, itemIds }))).toEqual(EMPTY);
  expect(f.send(f.batch({ turnId, itemIds }))).toEqual({ result: missing });
  expect(f.send(f.batch({ turnId, itemIds }, fit(size(missing))))).toEqual({ result: missing });
  expect(code(f.send(f.batch({ turnId, itemIds }, fit(size(missing) - 1))))).toBe(TOO_LARGE);
  sessionV3["session-v2/items/read"].result.parse(result(f.send(f.batch({ turnId, itemIds }))));

  const hundred = Array.from({ length: 100 }, (_, n) => (n % 3 ? "重复" : `条目-${n}`));
  expect(result(f.send(f.batch({ turnId, itemIds: hundred })))).toEqual({
    data: [],
    missing: hundred,
  });

  const range = { field: "text", offset: 0, length: 64 };
  const ranged = { data: [], missing: ["条目"], range: { status: "missing" as const } };
  const one = { turnId, itemIds: ["条目"], range };
  expect(f.worker.read(f.batch(one))).toEqual(EMPTY);
  expect(f.send(f.batch(one))).toEqual({ result: ranged });
  expect(f.send(f.batch(one, fit(size(ranged))))).toEqual({ result: ranged });
  expect(code(f.send(f.batch(one, fit(size(ranged) - 1))))).toBe(TOO_LARGE);
  sessionV3["session-v2/items/read"].result.parse(result(f.send(f.batch(one))));
  // 批读的 empty 同样只对核对通过的命令成立。
  expect(code(host.sessionHistoryReply(f.batch({ turnId, itemIds: [] }), EMPTY))).toBe(PARAMS);
  expect(code(host.sessionHistoryReply(f.batch({ turnId, itemIds, range }), EMPTY))).toBe(PARAMS);
  expect(code(host.sessionHistoryReply(f.batch({ ...one, hostId: "another" }), EMPTY))).toBe(
    REVOKED,
  );

  // 发布之后同样的请求读到真实内容，旧游标照常过期。
  b.turn("body of B");
  expect(JSON.stringify(result(f.send(f.turns())))).toContain("body of B");
  expect(result(f.send(f.items()))).toMatchObject({ data: [{ itemId: `request-${run(0)}` }, {}] });
  expect(result(f.send(f.batch({ turnId: run(0), itemIds: ["b", "b"] })))).toEqual({
    data: [],
    missing: ["b", "b"],
  });
  expect(code(f.send(f.turns({ cursor: cursors.turns })))).toBe(CHANGED);
  expect(code(f.send(f.items({ cursor: cursors.items })))).toBe(CHANGED);
  expect(code(f.send(f.items({ cursor: cursors.turns })))).toBe(PARAMS);
  expect(identityB).toMatch(/^[a-f0-9]{64}$/);
});

test("增量从首屏的未发布身份接上，拒绝错水位、超条数、冒用游标和失真的存储回包", async () => {
  const f = fixture();
  const { createdAt, turn } = f.create();
  const identity = f.register(createdAt);
  const context = f.turns().context;
  const { createHash } = await import("node:crypto");
  const incarnation =
    "unpublished:" +
    createHash("sha256")
      .update(JSON.stringify([f.hostId, projectId, sessionId, createdAt, identity]))
      .digest("hex");
  const request = (stream: string, since: number | string): Command<"sessions/changes"> => ({
    read: "sessions/changes",
    params: { ...f.at, incarnation: stream, since, limit: 1 },
    context,
  });
  const quiet = request(incarnation, 0);
  expect(result(host.sessionHistoryReply(quiet, f.worker.read(quiet)))).toMatchObject({
    next: 0,
    more: false,
  });
  expect(code(host.sessionHistoryReply(quiet, EMPTY))).toBe(INTERNAL);
  turn("body");
  expect(code(host.sessionHistoryReply(quiet, f.worker.read(quiet)))).toBe(CHANGED);
  const stream = readPublishedOutputStream(f.sessions, sessionId, {}, () => {});
  if (stream.status !== "ok") throw Error(stream.status);
  const command = request(stream.incarnation, 0);
  const reply = f.worker.read(command);
  if (reply.status !== "ok" || reply.result.reset) throw Error(reply.status);
  const page = reply.result;
  expect(result(host.sessionHistoryReply(command, reply))).toEqual(page);
  expect(code(host.sessionHistoryReply(command, { ...reply, bytes: reply.bytes - 1 }))).toBe(
    INTERNAL,
  );
  for (const bad of [
    { ...page, next: 0 },
    { ...page, more: false },
    { ...page, private: true },
    { ...page, turns: [...page.turns, ...page.turns], items: [...page.items, ...page.items] },
  ])
    expect(
      code(
        host.sessionHistoryReply(
          command,
          received({ status: "ok", result: bad, bytes: size(bad) }),
        ),
      ),
    ).toBe(INTERNAL);
  for (const since of [page.next, stream.published.sequence]) {
    expect(code(host.sessionHistoryReply(request(stream.incarnation, since), reply))).toBe(
      INTERNAL,
    );
  }
});
