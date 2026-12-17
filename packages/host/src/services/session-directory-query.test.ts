import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { SessionOutputJournal, historyAttachmentInput } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { sessionV3, type SessionMetaPatch } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "./session-v2-directory.js";
import {
  directoryMethods as methods,
  SessionDirectoryService,
  type DirectoryAuthority,
} from "./session-directory-service.js";
import {
  SessionDirectorySubscriptions,
  type DirectoryNotice,
} from "./session-directory-subscriptions.js";
import { applyDirectoryActivity, readDirectoryActivity } from "./session-directory-activity.js";
import { createSessionHistoryWorker } from "./session-history-worker.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "directory-api-")));
  const sessions = join(root, "sessions"),
    path = join(root, "v2");
  const manager = new SessionManager(sessions);
  let time = 1000;
  const open = () => new SessionV2Directory(path, sessions, undefined, () => time);
  let store = open(),
    worker = createSessionHistoryWorker(path, sessions);
  const { hostId } = store;
  const db = sqliteDriver()!(join(path, "directory.sqlite"));
  cleanups.push(() => {
    worker.close();
    store.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const hidden = new Set<string>();
  const config = { permission: "default", model: "one" };
  const state = {
    revoked: false,
    allowWrite: true,
    scope: "a",
    pendingQuestions: 0,
    repairs: 0,
    unavailableModels: [] as string[],
  };
  const projects = ["a", "b"];
  const auth: DirectoryAuthority = {
    principal: "tester",
    assertCurrent() {
      if (state.revoked) throw Error("revoked");
    },
    async projects(id) {
      return { ids: id ? projects.filter((p) => p === id) : projects, scope: state.scope };
    },
    async authorize(row, write) {
      if (hidden.has(row.sessionId) || (write && !state.allowWrite)) return;
      return {
        view: {
          ...row,
          defaults: { user: { ...config } },
          unavailableModels: state.unavailableModels,
          pendingApprovals: 0,
          pendingQuestions: state.pendingQuestions,
        },
        assertCurrent: () => auth.assertCurrent(),
      };
    },
    async release() {},
  };
  const service = new SessionDirectoryService({
    hostId: async () => hostId,
    project: async (id) => store.registeredProject(id) ?? null,
    request: async (cmd) => store.directory.run(cmd),
    repair: async (ids) => {
      state.repairs += ids.length;
      for (const id of ids) worker.project(id);
    },
  });
  const register = (sessionId: string, projectId = "a", registered = true) => {
    const { state } = manager.create(root, "model", "provider", sessionId);
    manager.saveStateOrUpdateFields(state, { project: { projectId, mainRootId: "r" } });
    if (registered)
      expect(
        store.register({
          sessionId,
          projectId,
          createdAt: state.startedAt,
          source: { origin: "desktop", runtime: "native" },
        }),
      ).toBe(true);
    return state;
  };
  const start = (id: string, text: string, timestamp = 10, empty = false) => {
    const runId = "run";
    manager.startSessionRun(manager.readSessionState(id)!, runId);
    const output = new SessionOutputJournal(sessions, id, runId);
    const append = (event: object) => output.append({ ...event, runId } as StreamEvent);
    append({ type: "session_started", sessionId: id, promptTokens: 0 });
    append({
      type: "session_user_message",
      sessionId: id,
      clientMessageId: "u",
      timestamp,
      text,
      ...(empty && {
        historyAttachments: historyAttachmentInput(
          [
            {
              id: "att_aaaaaaaaaaaaaaaa_11111111-1111-1111-1111-111111111111",
              kind: "image",
              origin: "picker",
              path: ".code-shell/attachments/" + id + "/aaaaaaaaaaaaaaaa-x.png",
              absPath: join(root, ".code-shell", "attachments", id, "aaaaaaaaaaaaaaaa-x.png"),
              sessionId: id,
              size: 1,
              sha256: "a".repeat(64),
              width: 1,
              height: 1,
              mime: "image/png",
              createdAt: 1,
            },
          ],
          id,
          "",
        ),
      }),
    });
    return append;
  };
  let op = 0;
  const list = async (params: object = {}) =>
    sessionV3[methods.list].result.parse(
      await service.read(methods.list, { hostId, projectId: "a", ...params }, auth),
    );
  const meta = async (sessionId: string, patch: SessionMetaPatch, operationId = "op" + ++op) =>
    sessionV3[methods.meta].result.parse(
      await service.read(methods.meta, { hostId, sessionId, operationId, ...patch }, auth),
    );
  const settings = (sessionId: string, patch: object, operationId = "op" + ++op) =>
    service.read(methods.settings, { hostId, sessionId, operationId, ...patch }, auth);
  const watch = async (projectId?: string) => {
    const notices: DirectoryNotice[] = [];
    const out = { backlog: false };
    const sub = new SessionDirectorySubscriptions({
      hostId,
      interval: 60000,
      current: () => !state.revoked,
      snapshot: (id) => service.snapshot(auth, id),
      send: (n) => {
        if (out.backlog) return false;
        notices.push(n);
        return true;
      },
    });
    cleanups.push(() => sub.close());
    const reply = sessionV3[methods.subscribe].result.parse(
      await sub.handle(methods.subscribe, { hostId, projectId }),
    );
    return { notices, sub, reply, out };
  };
  return {
    hostId,
    db,
    sessions,
    manager,
    register,
    auth,
    state,
    config,
    hidden,
    service,
    list,
    meta,
    settings,
    start,
    watch,
    get store() {
      return store;
    },
    tick(n: number) {
      time = n;
    },
    reopen() {
      store.close();
      store = open();
    },
    project(id: string) {
      return worker.project(id);
    },
    rebuild() {
      worker.close();
      rmSync(join(path, "history-1.sqlite"));
      db.run("DELETE FROM directory_activity", []);
      worker = createSessionHistoryWorker(path, sessions);
    },
  };
}

test("列表按可见项定页界，并列按 id，置顶组内按活动，游标绑定访问域、版本和筛选", async () => {
  const f = fixture();
  f.register("legacy", "a", false);
  for (const id of ["a", "b", "c", "pet-work-hide", "secret"]) {
    f.register(id);
    f.start(id, id, id === "c" ? 20 : 10);
  }
  f.hidden.add("secret");
  f.register("other", "b");
  await f.meta("b", { pinned: true });
  const page = await f.list({ limit: 1 });
  expect(page.sessions.map((s) => s.sessionId)).toEqual(["b"]);
  const cursor = page.nextCursor!;
  expect(cursor).toBeTruthy();
  const next = await f.list({ cursor, limit: 5 });
  expect(next.sessions.map((s) => s.sessionId)).toEqual(["c", "a"]);
  expect(next.nextCursor).toBeUndefined();
  expect(f.store.registeredProject("legacy")).toBeUndefined();
  expect(f.store.registeredProject("pet-work-hide")).toBe("a");
  for (const params of [
    { cursor: cursor + "x" },
    { cursor, projectId: "b" },
    { cursor, includeArchived: true },
  ]) {
    await expect(f.list(params)).rejects.toMatchObject({ code: -32021 });
  }
  f.state.scope = "other";
  await expect(f.list({ cursor })).rejects.toMatchObject({ code: -32021 });
  f.state.scope = "a";
  await f.meta("a", { pinned: true });
  await expect(f.list({ cursor })).rejects.toMatchObject({ code: -32021 });
  expect((await f.list()).sessions.map((s) => s.sessionId)).toEqual(["a", "b", "c"]);
});

test("首条展示正文按 Unicode 取 80 字，空展示不读取模型文本，标题四级回落", async () => {
  const f = fixture();
  const state = f.register("s");
  expect((await f.list()).sessions[0]).toMatchObject({
    title: "s",
    titleSource: "sessionId",
    lastActivityAt: state.startedAt,
  });
  const text = "字".repeat(79) + "🚀";
  f.start("s", text + "末尾");
  f.register("empty");
  f.start("empty", "private", 11, true);
  const rows = (await f.list()).sessions;
  expect(rows[0]).toMatchObject({ title: "empty", titleSource: "sessionId" });
  expect(rows[1]).toMatchObject({ title: text, titleSource: "firstMessage" });
  f.manager.saveGeneratedTitle("s", "生成", () => {});
  expect((await f.meta("s", { customTitle: "手工" })).session).toMatchObject({
    title: "手工",
    titleSource: "custom",
  });
  expect((await f.meta("s", { customTitle: null })).session).toMatchObject({
    title: "生成",
    titleSource: "generated",
  });
});

test("通知丢失补投、撤销后时间回退、陈旧及其他流摘要拒收、删库重建", async () => {
  const f = fixture();
  f.register("s");
  const append = f.start("s", "标题");
  append({ type: "stream_request_start", turnNumber: 1, messageId: "m" });
  append({ type: "text_delta", text: "中间", timestamp: 55 });
  expect((await f.list()).sessions[0]?.lastActivityAt).toBe(55);
  const old = readDirectoryActivity(f.db, "s")!;
  const repairs = f.state.repairs;
  await f.list();
  expect(f.state.repairs).toBe(repairs);
  append({ type: "tombstone", messageId: "m", timestamp: 99 });
  f.project("s");
  const after = await f.list();
  expect(after.sessions[0]?.lastActivityAt).toBe(10);
  const latest = readDirectoryActivity(f.db, "s")!;
  for (const value of [
    old,
    { ...latest, coverage: "other" },
    { ...latest, incarnation: "other" },
  ]) {
    expect(applyDirectoryActivity(f.db, f.sessions, value)).toBe(false);
  }
  expect(readDirectoryActivity(f.db, "s")).toEqual(latest);
  f.rebuild();
  expect(await f.list()).toEqual(after);
});

test("写入复核根与身份，重试返回第一次完整结果，冲突及未确认的提权被拒绝", async () => {
  const f = fixture();
  f.register("s");
  const first = await f.meta("s", { customTitle: "first" }, "m");
  await f.meta("s", { customTitle: "later" });
  expect(await f.meta("s", { customTitle: "first" }, "m")).toEqual(first);
  await expect(f.meta("s", { pinned: true }, "m")).rejects.toMatchObject({ code: -32022 });
  const saved = await f.settings("s", { permission: "plan" }, "a");
  f.config.model = "second";
  await f.settings("s", { permission: null });
  expect(await f.settings("s", { permission: "plan" }, "a")).toEqual(saved);
  await expect(f.settings("s", { model: null }, "a")).rejects.toMatchObject({ code: -32022 });
  f.state.unavailableModels = ["missing"];
  await expect(f.settings("s", { model: "missing" })).rejects.toMatchObject({ code: -32602 });
  await expect(f.settings("s", { permission: "bypassPermissions" })).rejects.toMatchObject({
    code: -32010,
  });
  f.state.allowWrite = false;
  await expect(f.meta("s", { pinned: true })).rejects.toMatchObject({ code: -32010 });
  f.state.allowWrite = true;
  f.auth.release = async () => {
    f.state.revoked = true;
  };
  await expect(f.meta("s", { archived: true })).rejects.toThrow("revoked");
  f.state.revoked = false;
  expect((await f.list()).sessions[0]?.title).toBe("later");
});

test("归档释放先挡发送，失败不提交，提交后磁盘故障由重开修复，旧命令与取消归档同源", async () => {
  const f = fixture();
  f.register("s");
  const key = {
    hostId: f.hostId,
    sessionId: "s",
    projectId: "a",
    inputId: "i",
    operationId: "send",
  };
  const reserve = () => f.store.inputReservation(key, ["r"], "tester", "digest");
  f.auth.release = async () => {
    expect(reserve()).toBeNull();
    throw Error("release failed");
  };
  await expect(f.meta("s", { archived: true })).rejects.toThrow("release failed");
  expect((await f.list()).sessions).toHaveLength(1);
  f.auth.release = async () => {
    expect(reserve()).toBeNull();
  };
  const fault = spyOn(SessionManager.prototype, "setSessionArchived").mockImplementationOnce(() => {
    throw Error("disk");
  });
  try {
    await expect(f.meta("s", { archived: true }, "archive")).rejects.toThrow("disk");
  } finally {
    fault.mockRestore();
  }
  expect(reserve()).toBeNull();
  f.reopen();
  expect(f.manager.readSessionState("s")?.archivedAt).toBe(1000);
  expect((await f.list()).sessions).toHaveLength(0);
  expect((await f.list({ includeArchived: true })).sessions[0]?.archivedAt).toBe(1000);
  expect((await f.meta("s", { archived: true }, "archive")).session.archivedAt).toBe(1000);
  await f.meta("s", { archived: false });
  expect(f.manager.readSessionState("s")?.archivedAt).toBeUndefined();
  const { token } = f.store.beginArchiveRelease("s");
  expect(token).toBeTruthy();
  expect(reserve()).toBeNull();
  expect(() => f.store.archiveState("s")).toThrow();
  expect(f.store.archiveRegistered("s", true, token)).toBe(true);
  expect(f.store.archiveState("s")).toEqual({ registered: true, archivedAt: 1000 });
  expect(reserve()).toBeNull();
  expect(f.store.archiveRegistered("s", false)).toBe(true);
  expect(reserve()?.kind).toBe("reserved");
});

test("项目、跨项目订阅使用各自版本和连续 n，重连对账，只有看过的行可移除，积压后重同步", async () => {
  const f = fixture();
  f.register("s");
  f.register("unseen");
  f.register("other", "b");
  await f.meta("s", { pinned: true });
  const a = await f.watch("a"),
    b = await f.watch();
  expect(a.reply.epoch).toBe(b.reply.epoch);
  const page = await f.list({ limit: 1 });
  a.sub.listed(page);
  b.sub.listed(page);
  const flush = async () => {
    await a.sub.flush();
    await b.sub.flush();
  };
  const change = await f.meta("s", { customTitle: "live" });
  await flush();
  expect(a.notices[0]?.params).toMatchObject({
    n: 1,
    directoryVersion: change.directoryVersion,
    session: change.session,
  });
  expect(b.notices[0]?.params).toMatchObject({ n: 1, session: change.session });
  expect(b.notices[0]!.params.directoryVersion).toBeGreaterThan(change.directoryVersion);
  await f.meta("s", { pinned: true });
  await flush();
  expect(a.notices).toHaveLength(1);
  await f.meta("other", { archived: true });
  await flush();
  expect(b.notices[1]?.params).toMatchObject({
    n: 2,
    session: { sessionId: "other", archivedAt: 1000 },
  });
  f.hidden.add("unseen");
  f.hidden.add("s");
  await flush();
  expect(a.notices[1]).toMatchObject({
    method: "session-v2/session/removed",
    params: { n: 2, sessionId: "s" },
  });
  expect(JSON.stringify(a.notices)).not.toContain("unseen");
  await a.sub.handle(methods.unsubscribe, {
    hostId: f.hostId,
    subscriptionId: a.reply.subscriptionId,
  });
  f.hidden.clear();
  b.out.backlog = true;
  await flush();
  b.out.backlog = false;
  await flush();
  expect(b.notices.at(-1)?.method).toBe("host/streamResync");
  expect(a.notices).toHaveLength(2);
  await f.meta("s", { customTitle: "断线期间" });
  const c = await f.watch("a");
  expect(c.reply.subscriptionId).not.toBe(a.reply.subscriptionId);
  expect((await f.list()).sessions[0]?.title).toBe("断线期间");
  f.config.model = "next";
  f.state.pendingQuestions = 1;
  await c.sub.flush();
  expect(c.notices[0]!.params.session).toMatchObject({
    effective: { model: "next" },
    runState: "waiting",
  });
});

test("回执清理按七天限时，每次最多 64 条，近期高频写不会挤掉重试", async () => {
  const f = fixture();
  f.register("s");
  for (let i = 0; i < 70; i++) await f.meta("s", { pinned: true });
  f.tick(1000 + 7 * 86400000);
  const answer = await f.meta("s", { pinned: false }, "retry");
  const count = () => f.db.get<{ n: number }>("SELECT count(*) n FROM directory_writes")!.n;
  expect(count()).toBe(71);
  f.tick(1001 + 7 * 86400000);
  await f.meta("s", { pinned: true });
  expect(count()).toBe(8);
  await f.meta("s", { pinned: true });
  expect(count()).toBe(3);
  expect(await f.meta("s", { pinned: false }, "retry")).toEqual(answer);
});

test("缺摘要的项目分批补投，同一页重读不回放已就绪历史", async () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) {
    const id = "s" + i;
    f.register(id);
    f.start(id, id, 100 + i);
  }
  await expect(f.list({ limit: 1 })).rejects.toMatchObject({ code: -32012 });
  expect(f.state.repairs).toBe(8);
  const page = await f.list({ limit: 1 });
  expect(page.sessions[0]?.sessionId).toBe("s9");
  expect(f.state.repairs).toBe(10);
  await f.list({ cursor: page.nextCursor });
  expect(f.state.repairs).toBe(10);
});

test("撤销写许可和旧命令的未提交中断都不留下归档，已登记的磁盘标志没有独立决定权", async () => {
  const f = fixture();
  f.register("s");
  const permit = new Int32Array(new SharedArrayBuffer(4));
  f.auth.permit = permit;
  f.auth.release = async () => {
    Atomics.compareExchange(permit, 0, 0, -1);
  };
  await expect(f.meta("s", { archived: true })).rejects.toMatchObject({ code: -32010 });
  expect(f.store.archiveState("s").archivedAt).toBeUndefined();
  f.store.beginArchiveRelease("s");
  f.reopen();
  f.manager.setSessionArchived("s", 1234);
  expect(f.store.archiveState("s").archivedAt).toBeUndefined();
  expect((await f.list()).sessions).toHaveLength(1);
  f.store.archiveRegistered("s", true);
  f.manager.setSessionArchived("s", undefined);
  expect(f.store.archiveState("s").archivedAt).toBe(1000);
  expect((await f.list()).sessions).toEqual([]);
});

test("模型配置变更同时重算跟随默认值和显式指定模型的行，重复读取保持同版本", async () => {
  const f = fixture();
  f.register("a");
  f.register("b");
  await f.settings("b", { model: "two" });
  const before = await f.list();
  f.config.model = "next";
  f.state.unavailableModels = ["two"];
  const after = await f.list();
  expect(after.sessions.find((s) => s.sessionId === "a")?.effective.model).toBe("next");
  const explicit = after.sessions.find((s) => s.sessionId === "b")!;
  expect(explicit.settings.model).toBe("two");
  expect(explicit.effective.model).toBeUndefined();
  expect(after.directoryVersion).toBeGreaterThan(before.directoryVersion);
  expect(await f.list()).toEqual(after);
});
