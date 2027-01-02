import { SessionQueueDispatcher, type QueueDispatchPort } from "./session-queue-dispatch.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  renameSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import {
  SessionOutputCoverageStore,
  SessionOutputJournal,
  historyAttachmentInput,
} from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import {
  sessionV3,
  type SessionDirectoryEntry,
  type SessionMetaPatch,
} from "@cjhyy/code-shell-core/session-v2";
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
import * as activity from "./session-directory-activity.js";
import { applyDirectoryActivity, readDirectoryActivity } from "./session-directory-activity.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import { createSessionHistoryWorker } from "./session-history-worker.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
function fixture(access: { grant: string; principal: string }[] = []) {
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
    link: undefined as SessionDirectoryEntry["link"],
    idle: undefined as ((id: string) => boolean) | undefined,
  };
  const projects = ["a", "b"];
  let captures = 0;
  const view = (row: import("./session-directory-query.js").DirectoryCandidate) => ({
    ...row,
    defaults: { user: { ...config } },
    unavailableModels: state.unavailableModels,
    pendingApprovals: 0,
    pendingQuestions: state.pendingQuestions,
    ...(state.link && { link: state.link }),
  });
  const auth: DirectoryAuthority = {
    principal: "tester",
    assertCurrent() {
      if (state.revoked) throw Error("revoked");
    },
    async projects(id) {
      return { ids: id ? projects.filter((p) => p === id) : projects, scope: state.scope };
    },
    async authorize(row, write) {
      captures++;
      if (hidden.has(row.sessionId) || (write && !state.allowWrite)) return;
      return { view: view(row), assertCurrent: () => auth.assertCurrent() };
    },
    async present(row) {
      if (hidden.has(row.sessionId)) return;
      return view(row);
    },
    async release() {},
  };
  let inventories = 0;
  let command: import("./session-directory-query.js").DirectoryCommand | undefined;
  const service = new SessionDirectoryService({
    gatewayAccess: () => access,
    hostId: async () => hostId,
    project: async (id) => store.registeredProject(id) ?? null,
    request: async (cmd) => {
      command = cmd;
      if (cmd.kind === "inventory") inventories++;
      return store.directory.run(cmd);
    },
    repair: async (ids) => {
      state.repairs += ids.length;
      for (const id of ids) worker.project(id);
    },
    idle: async (id) => state.idle?.(id) ?? false,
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
    // The state.json commit notification. Output below is not yet announced.
    store.directory.run({ kind: "refresh", ids: [id] });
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
    path,
    manager,
    register,
    auth,
    projects,
    state,
    config,
    hidden,
    service,
    list,
    meta,
    settings,
    start,
    watch,
    get command() {
      return command!;
    },
    get inventories() {
      return inventories;
    },
    get captures() {
      return captures;
    },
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
    /** A state.json commit notification. */
    refresh: (id: string) => service.refresh([id]),
    /** `sessions/open`: proves and repairs one Session. */
    open: (id: string) =>
      service.single(
        auth,
        id,
        db.get<{ incarnation: string }>(
          "SELECT incarnation FROM registered_sessions WHERE sessionId=?",
          [id],
        )!.incarnation,
      ),
    rebuild() {
      worker.close();
      rmSync(join(path, "history-2.sqlite"));
      db.run("DELETE FROM directory_activity", []);
      worker = createSessionHistoryWorker(path, sessions);
    },
  };
}

test("列表只读已提交行，每次按当前可见性、设置及运行状态呈现，不核验文件也不抓取工作区", async () => {
  const f = fixture();
  f.register("a");
  f.start("a", "a");
  f.project("a");
  const first = await f.list({});
  // No Session file is opened: the whole sessions root can be gone.
  const probe = spyOn(activity, "publishedHead");
  renameSync(f.sessions, f.sessions + ".away");
  try {
    expect(await f.list({})).toEqual(first);
    f.state.pendingQuestions = 2;
    f.config.permission = "acceptEdits";
    const next = await f.list({});
    expect(next.sessions[0]).toMatchObject({
      sessionId: "a",
      pendingQuestions: 2,
      effective: { permission: "acceptEdits" },
    });
    expect(probe).not.toHaveBeenCalled();
  } finally {
    renameSync(f.sessions + ".away", f.sessions);
    probe.mockRestore();
  }
  expect(f.inventories).toBe(0);
  expect(f.captures).toBe(0);
  f.hidden.add("a");
  expect((await f.list({})).sessions).toEqual([]);
  f.hidden.clear();
  expect((await f.list({})).sessions).toHaveLength(1);
  f.register("b");
  expect((await f.list({})).sessions).toHaveLength(2);
  f.state.revoked = true;
  await expect(f.list({})).rejects.toThrow("revoked");
});

test("列表按可见项定页界，并列按 id，置顶组内按活动，游标绑定访问域、版本和筛选", async () => {
  const f = fixture();
  f.register("legacy", "a", false);
  for (const id of ["a", "b", "c", "pet-work-d", "secret"]) {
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
  expect(next.sessions.map((s) => s.sessionId)).toEqual(["pet-work-d", "c", "a"]);
  expect(next.nextCursor).toBeUndefined();
  expect(f.store.registeredProject("legacy")).toBeUndefined();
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
  expect((await f.list()).sessions.map((s) => s.sessionId)).toEqual([
    "a",
    "b",
    "pet-work-d",
    "c",
  ]);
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
  f.project("s");
  f.project("empty");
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

test("通知丢失由打开补投并通知订阅，列表不补；撤销后时间回退、陈旧及其他流摘要拒收、删库重建", async () => {
  const f = fixture();
  const { startedAt } = f.register("s");
  const append = f.start("s", "标题");
  append({ type: "stream_request_start", turnNumber: 1, messageId: "m" });
  append({ type: "text_delta", text: "中间", timestamp: 55 });
  const stale = await f.list();
  expect(stale.sessions[0]?.lastActivityAt).toBe(startedAt);
  const w = await f.watch("a");
  w.sub.listed(stale);
  expect(await f.list()).toEqual(stale);
  expect(f.state.repairs).toBe(0);
  // Opening the Session proves its journal and repairs the directory.
  expect((await f.open("s")).session.lastActivityAt).toBe(55);
  expect(f.state.repairs).toBe(1);
  await w.sub.flush();
  expect(w.notices[0]?.params.session).toMatchObject({ sessionId: "s", lastActivityAt: 55 });
  expect((await f.list()).sessions[0]?.lastActivityAt).toBe(55);
  const old = readDirectoryActivity(f.db, "s")!;
  await f.open("s");
  expect(f.state.repairs).toBe(1);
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
  // A rebuilt index is caught up by the Host's startup reconcile.
  await f.service.reconcile();
  expect((await f.list()).sessions).toEqual(after.sessions);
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

test("显式同值只改变 Host 的字段来源，列表、回执和订阅始终只公开选择值", async () => {
  const f = fixture();
  const initial = { permission: "plan", model: "first", effort: "high" };
  const createdAt = f.register("s", "a", false).startedAt;
  expect(f.store.register({ sessionId: "s", projectId: "a", createdAt, settings: initial })).toBe(
    true,
  );
  const record = () => f.store.sessionRecord({ hostId: f.hostId, sessionId: "s" }, ["r"]);
  expect(record()?.writtenSettings).toEqual([]);
  const page = await f.list();
  const { directoryVersion } = page;
  const row = page.sessions[0]!;
  expect(row.settings).toEqual(initial);
  expect(row.effective).toEqual(initial);
  expect(row).not.toHaveProperty("writtenSettings");
  const w = await f.watch("a");
  w.sub.listed(page);

  const same = await f.settings("s", { permission: "plan" }, "same");
  expect(same).toEqual({ settings: initial, effective: initial, directoryVersion });
  expect(record()?.writtenSettings).toEqual(["permission"]);
  expect(await f.list()).toEqual(page);
  await w.sub.flush(true);
  expect(w.notices).toEqual([]);

  const next = { permission: "plan", model: "second" };
  const changed = await f.settings("s", { model: "second" }, "change");
  expect(changed).toEqual({
    settings: next,
    effective: next,
    directoryVersion: directoryVersion + 1,
  });
  await w.sub.flush();
  const updated = { ...row, settings: next, effective: next };
  expect((await f.list()).sessions).toEqual([updated]);
  expect(w.notices[0]?.params.session).toEqual(updated);

  const renamed = await f.meta("s", { customTitle: "new" }, "rename");
  expect(renamed.session).toEqual({ ...updated, title: "new", titleSource: "custom" });
  await w.sub.flush();
  expect(w.notices[1]?.params.session).toEqual(renamed.session);

  const clear = { permission: null, model: null };
  const cleared = await f.settings("s", clear, "clear");
  expect(cleared).toEqual({
    settings: {},
    effective: { ...f.config },
    directoryVersion: renamed.directoryVersion + 1,
  });
  expect(record()?.writtenSettings).toEqual(["permission", "model"]);
  await w.sub.flush();
  expect(w.notices[2]?.params.session).toEqual({
    ...renamed.session,
    settings: {},
    effective: f.config,
  });
  f.config.model = "later";
  await w.sub.flush(true);
  const latest = await f.list();
  expect(latest.sessions).toEqual([{ ...renamed.session, settings: {}, effective: f.config }]);
  expect(w.notices[3]?.params.session).toEqual(latest.sessions[0]);

  expect(await f.settings("s", { permission: "plan" }, "same")).toEqual(same);
  expect(await f.settings("s", { model: "second" }, "change")).toEqual(changed);
  expect(await f.meta("s", { customTitle: "new" }, "rename")).toEqual(renamed);
  expect(await f.settings("s", clear, "clear")).toEqual(cleared);
  expect(await f.list()).toEqual(latest);
  await w.sub.flush();
  expect(w.notices).toHaveLength(4);
});

test("写入前模型被另一写者替换，旧授权作废，按新模型重新核对后再写；一直在变才回重新读取，不当作撤权", async () => {
  const f = fixture();
  const createdAt = f.register("s", "a", false).startedAt;
  expect(
    f.store.register({ sessionId: "s", projectId: "a", createdAt, settings: { model: "first" } }),
  ).toBe(true);
  const authorize = f.auth.authorize;
  const observed: (string | undefined)[] = [];
  let replacements = 1;
  f.auth.authorize = async (row, write, model) => {
    const grant = await authorize(row, write, model);
    observed.push(row.model);
    if (replacements-- > 0) {
      const next = "other" + observed.length;
      expect(
        f.store.updateSettings(
          { hostId: f.hostId, sessionId: "s", operationId: next },
          { model: next },
          { principal: "other", rootIds: ["r"] },
        ),
      ).toMatchObject({ kind: "committed", changed: true });
    }
    return grant;
  };
  await f.settings("s", { permission: "plan" });
  expect(observed).toEqual(["first", "other1"]);
  expect((await f.list()).sessions[0]?.settings).toEqual({ model: "other1", permission: "plan" });
  replacements = Infinity;
  await expect(f.settings("s", { permission: null })).rejects.toMatchObject({ code: -32021 });
  expect((await f.list()).sessions[0]?.settings).toMatchObject({ permission: "plan" });
});

test("重试一项已写入的修改时会话已换了工作目录，回重新读取，不当作撤权", async () => {
  const f = fixture();
  f.register("s");
  const root = join(f.path, "..", "worktree");
  fs.mkdirSync(root);
  await f.meta("s", { customTitle: "first" }, "rename");
  f.manager.setSessionWorkspace("s", {
    root,
    kind: "worktree",
    worktree: { path: root, branch: "b", baseRef: "main", createdBy: "codeshell" },
  });
  await expect(f.meta("s", { customTitle: "first" }, "rename")).rejects.toMatchObject({
    code: -32021,
  });
  expect((await f.list()).sessions[0]).toMatchObject({ title: "first", workspace: { root } });
});

test("目录不能替代 CLI 房间的权限链路", async () => {
  const f = fixture();
  const createdAt = f.register("room", "a", false).startedAt;
  expect(
    f.store.register({
      sessionId: "room",
      projectId: "a",
      createdAt,
      source: { origin: "cli-room", runtime: "codex" },
      settings: { permission: "default" },
    }),
  ).toBe(true);
  await expect(f.settings("room", { permission: "plan" })).rejects.toMatchObject({ code: -32010 });
  expect((await f.list()).sessions[0]?.settings).toEqual({ permission: "default" });
});

test("CLI 房间的观察、接管和被占用状态写在会话记录上，随房间变化重算", async () => {
  const f = fixture();
  const createdAt = f.register("room-link", "a", false).startedAt;
  f.store.register({
    sessionId: "room-link",
    projectId: "a",
    createdAt,
    source: { origin: "cli-room", runtime: "codex" },
  });
  expect((await f.list()).sessions[0]).not.toHaveProperty("link");
  for (const link of ["observing", "controlled", "occupied"] as const) {
    f.state.link = link;
    expect((await f.list()).sessions[0]?.link).toBe(link);
  }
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
    await a.sub.flush(true);
    await b.sub.flush(true);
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
  await c.sub.flush(true);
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

test("启动对账分批补投漏通知的项目并修正事实，列表从不补投，再次对账不回放已就绪历史", async () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) {
    const id = "s" + i;
    f.register(id);
    f.start(id, id, 100 + i);
  }
  // More Sessions than one page: the list is still one committed read.
  const stale = await f.list({ limit: 1 });
  expect(stale.nextCursor).toBeTruthy();
  expect(f.state.repairs).toBe(0);
  f.manager.saveGeneratedTitle("s3", "生成", () => {});
  rmSync(join(f.sessions, "s4", "state.json"));
  const w = await f.watch("a");
  w.sub.listed(await f.list());
  await f.service.reconcile();
  // s4 no longer proves its registration, so it is removed, not replayed.
  expect(f.state.repairs).toBe(9);
  const page = await f.list({ limit: 1 });
  expect(page.sessions[0]?.sessionId).toBe("s9");
  const all = (await f.list()).sessions;
  expect(all.map((row) => row.sessionId)).not.toContain("s4");
  expect(all.find((row) => row.sessionId === "s3")).toMatchObject({ title: "生成" });
  await w.sub.flush();
  expect(w.notices.map((n) => n.method)).toContain("session-v2/session/removed");
  await f.list({ cursor: page.nextCursor });
  await f.service.reconcile();
  expect(f.state.repairs).toBe(9);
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

test("模型配置变更同时重算跟随默认值和显式指定模型的行，版本只随已提交行变化", async () => {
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
  // Defaults are presented per read; only committed rows move the version.
  expect(after.directoryVersion).toBe(before.directoryVersion);
  expect(await f.list()).toEqual(after);
});

// Replace the name after the reader opened state.json, without changing a byte
// of the Session or its journal. Arm only inside project, after the worker has
// captured a stable rejection guard, just as a concurrent state save can do.
for (const timing of ["initial", "final", "unlinked", "continuous"] as const) {
  test("原子替换 state.json 时会话仍在订阅目录中 " + timing, async () => {
    const f = fixture();
    f.register("s");
    f.start("s", "hello");
    expect(f.project("s").status).toBe("ok");
    const watch = await f.watch("a");
    const before = await f.list();
    watch.sub.listed(before);
    const activity = readDirectoryActivity(f.db, "s");
    const file = join(f.sessions, "s", "state.json");
    const project = SessionHistoryIndex.prototype.project;
    let checks = 0;
    const hook = spyOn(SessionHistoryIndex.prototype, "project").mockImplementationOnce(function (
      this: SessionHistoryIndex,
      ...args
    ) {
      const stat = fs.lstatSync;
      const read = spyOn(fs, "lstatSync").mockImplementation(((...params: [string]) => {
        if (params[0] === file) {
          checks++;
          if (timing === "continuous" || checks === (timing === "initial" ? 1 : 2)) {
            const old = timing === "unlinked" ? stat(file, { bigint: true }) : undefined;
            writeFileSync(file + ".next", readFileSync(file));
            renameSync(file + ".next", file);
            if (old) return Object.assign(old, { nlink: 0n, ctimeNs: old.ctimeNs + 1n });
          }
        }
        return stat(...params);
      }) as typeof fs.lstatSync);
      try {
        return project.apply(this, args);
      } finally {
        read.mockRestore();
      }
    });
    try {
      expect(f.project("s").status).toBe(timing === "continuous" ? "busy" : "ok");
    } finally {
      hook.mockRestore();
    }
    expect(checks).toBeGreaterThan(2);
    expect(readDirectoryActivity(f.db, "s")).toEqual(activity);
    await watch.sub.flush(true);
    expect(watch.notices).toEqual([]);
    expect(await f.list()).toEqual(before);
    expect(f.project("s").status).toBe("ok");
  });
}

for (const fault of ["missing", "replaced", "truncated"] as const) {
  test("已发布的日志异常只隔离本行，原件恢复后重新核对 " + fault, async () => {
    const f = fixture();
    for (const id of ["s", "ok", "last"]) {
      f.register(id);
      f.start(id, id, id === "last" ? 10 : 20);
      expect(f.project(id).status).toBe("ok");
    }
    const known = await f.watch("a"),
      stranger = await f.watch("a");
    known.sub.listed(await f.list());
    const file = join(f.sessions, "s", "output-journal.jsonl");
    const saved = readDirectoryActivity(f.db, "s");
    const history = sqliteDriver()!(join(f.path, "history-2.sqlite"), true);
    cleanups.push(() => history.close());
    const indexed = () => history.all("SELECT * FROM items WHERE sessionId='s'");
    const before = indexed();
    expect(before.length).toBeGreaterThan(0);
    renameSync(file, file + ".bak");
    if (fault === "replaced")
      writeFileSync(file, readFileSync(join(f.sessions, "ok", "output-journal.jsonl")));
    if (fault === "truncated") writeFileSync(file, "");
    try {
      expect(f.project("s").status).toBe("damaged");
      const change = await f.meta("ok", { customTitle: "updated" });
      const page = await f.list({ limit: 1 });
      expect(page.sessions).toEqual([change.session]);
      expect(page.nextCursor).toBeTruthy();
      const last = await f.list({ cursor: page.nextCursor });
      expect(last.sessions.map((row) => row.sessionId)).toEqual(["last"]);
      expect(last.nextCursor).toBeUndefined();
      for (const w of [known, stranger]) await w.sub.flush();
      expect(known.notices.map((n) => n.method)).toEqual([
        "session-v2/session/upserted",
        "session-v2/session/removed",
      ]);
      expect(known.notices[1]?.params).toMatchObject({ n: 2, sessionId: "s" });
      expect(stranger.notices).toHaveLength(1);
      expect(stranger.notices[0]?.params.session).toEqual(change.session);
      const fresh = await f.watch("a");
      await f.meta("ok", { customTitle: "second" });
      await fresh.sub.flush();
      expect(fresh.notices).toHaveLength(1);
      expect(fresh.notices[0]?.params.session).toMatchObject({ title: "second" });
      expect(f.store.registeredProject("s")).toBe("a");
      expect(f.state.repairs).toBe(0);
      // The projection records the rejection in place of the verified head.
      const rejected = readDirectoryActivity(f.db, "s")!;
      expect(rejected).toMatchObject({
        coverage: saved!.coverage,
        incarnation: saved!.incarnation,
        watermark: saved!.watermark,
      });
      expect(rejected.head.startsWith("damaged:")).toBe(true);
      expect(indexed()).toEqual(before);
      await expect(f.meta("s", { pinned: true })).rejects.toMatchObject({ code: -32010 });
      await f.service.reconcile();
      expect(readDirectoryActivity(f.db, "s")).toEqual(rejected);
    } finally {
      renameSync(file + ".bak", file);
    }
    // The restored journal is proved again, here by the startup reconcile.
    await f.service.reconcile();
    expect((await f.list()).sessions.find((row) => row.sessionId === "s")).toMatchObject({
      title: "s",
      titleSource: "firstMessage",
      lastActivityAt: 20,
    });
    await known.sub.flush(true);
    expect(
      known.notices.filter((n) => (n.params.session as { sessionId?: string })?.sessionId === "s"),
    ).toHaveLength(1);
  });
}

for (const project of ["a", undefined]) {
  test("迟到的旧页只登记交付事实，不能漏移除或回冲新版本 " + (project ?? "global"), async () => {
    const f = fixture();
    f.register("s");
    f.register("other");
    f.register("hidden");
    f.register("b", "b");
    await f.meta("b", { pinned: true });
    const w = await f.watch(project),
      other = await f.watch(project);
    f.hidden.add("hidden");
    const first = await f.list();
    f.hidden.add("s");
    const latest = await f.meta("other", { pinned: true });
    await w.sub.flush();
    await other.sub.flush();
    const current = await f.list();
    w.sub.listed(current);
    w.sub.listed(first);
    await w.sub.flush();
    expect(w.notices).toHaveLength(2);
    await w.sub.flush(true);
    await other.sub.flush(true);
    expect(w.notices.map((n) => n.method)).toEqual([
      "session-v2/session/upserted",
      "session-v2/session/removed",
    ]);
    expect(w.notices[0]?.params).toMatchObject({ n: 1, session: latest.session });
    expect(w.notices[1]?.params).toMatchObject({
      n: 2,
      sessionId: "s",
      directoryVersion: w.notices[0]!.params.directoryVersion,
    });
    if (project) expect(w.notices[0]?.params.directoryVersion).toBe(latest.directoryVersion);
    else expect(w.notices[0]!.params.directoryVersion).toBeGreaterThan(latest.directoryVersion);
    expect(other.notices).toHaveLength(1);
    expect(other.notices[0]?.params.session).toEqual(latest.session);
  });
}

test("空闲的百行目录无重复授权，项目与全局同连接合并刷新，定期复核外部变化", async () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) f.register("s" + i);
  const w = await f.watch("a");
  const original = f.auth.present;
  let calls = 0;
  f.auth.present = async (...args) => {
    calls++;
    return original(...args);
  };
  for (let i = 0; i < 3; i++) await w.sub.flush();
  expect(calls).toBe(0);
  expect(w.notices).toHaveLength(0);
  const global = sessionV3[methods.subscribe].result.parse(
    await w.sub.handle(methods.subscribe, { hostId: f.hostId }),
  );
  await f.meta("s0", { customTitle: "one" });
  await f.meta("s0", { customTitle: "two" });
  calls = 0;
  await w.sub.flush();
  expect(calls).toBe(100);
  expect(w.notices.map((n) => n.params.session)).toEqual([
    expect.objectContaining({ title: "two" }),
    expect.objectContaining({ title: "two" }),
  ]);
  await w.sub.handle(methods.unsubscribe, {
    hostId: f.hostId,
    subscriptionId: global.subscriptionId,
  });
  f.state.pendingQuestions = 1;
  f.config.model = "externally-changed";
  f.hidden.add("s0");
  await w.sub.flush(true);
  expect(w.notices.at(-1)).toMatchObject({
    method: "session-v2/session/removed",
    params: { sessionId: "s0" },
  });
  expect(w.notices[2]?.params.session).toMatchObject({
    runState: "waiting",
    effective: { model: "externally-changed" },
  });
  await w.sub.handle(methods.unsubscribe, {
    hostId: f.hostId,
    subscriptionId: w.reply.subscriptionId,
  });
  await f.meta("s1", { pinned: true });
  calls = 0;
  await w.sub.flush(true);
  expect(calls).toBe(0);
});

test("已有登记的来源未知时保留非内建运行时名称", async () => {
  const f = fixture();
  const state = f.register("x", "a", false);
  expect(f.store.register({ sessionId: "x", projectId: "a", createdAt: state.startedAt })).toBe(
    true,
  );
  expect((await f.list()).sessions[0]?.source).toEqual({
    origin: "unknown",
    runtime: "other",
    runtimeName: "provider",
  });
});

test("已发布的增量记录损坏不重复补投，修复后从原断点恢复", async () => {
  const f = fixture();
  f.register("s");
  f.register("ok");
  const append = f.start("s", "first");
  append({ type: "stream_request_start", turnNumber: 1, messageId: "m" });
  expect(f.project("s").status).toBe("ok");
  append({ type: "text_delta", text: "new", timestamp: 88 });
  const file = join(f.sessions, "s", "output-journal.jsonl");
  const intact = readFileSync(file);
  const bad = Buffer.from(intact);
  bad[bad.length - 2] = 0xff;
  writeFileSync(file, bad);
  try {
    // The list trusts the last committed row and never reads the journal.
    expect((await f.list()).sessions.map((item) => item.sessionId)).toEqual(["ok", "s"]);
    // The publication's projection rejects the record and hides the row.
    expect(f.project("s").status).toBe("damaged");
    for (let i = 0; i < 3; i++)
      expect((await f.list()).sessions.map((item) => item.sessionId)).toEqual(["ok"]);
    await expect(f.open("s")).rejects.toMatchObject({ code: -32012 });
    await f.service.reconcile();
    expect(f.state.repairs).toBe(0);
    await expect(f.meta("s", { pinned: true })).rejects.toMatchObject({ code: -32010 });
  } finally {
    writeFileSync(file, intact);
  }
  expect((await f.open("s")).session).toMatchObject({ title: "first", lastActivityAt: 88 });
  expect((await f.list()).sessions.find((row) => row.sessionId === "s")).toMatchObject({
    title: "first",
    lastActivityAt: 88,
  });
  expect(f.state.repairs).toBe(1);
});

test("目录遇到并发替换只重新核验一次，不复用旧的会话身份", () => {
  const f = fixture();
  f.register("s");
  f.start("s", "fixture");
  const state = join(f.sessions, "s", "state.json");
  const original = readFileSync(state);
  const probe = () => activity.publishedHead(f.sessions, "s");
  const before = probe();
  expect(before).toHaveProperty("coverage");
  const read = fs.readSync;
  let saves = 0;
  let remaining = 1;
  let inode = fs.statSync(state).ino;
  let bytes = original;
  const spy = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
    const n = (read as any)(...args);
    if (remaining > 0 && fs.fstatSync(args[0]).ino === inode) {
      writeFileSync(state + ".next", bytes);
      renameSync(state + ".next", state);
      inode = fs.statSync(state).ino;
      remaining--;
      saves++;
    }
    return n;
  }) as typeof fs.readSync);
  try {
    expect(probe()).toEqual(before);
    expect(saves).toBe(1);
    remaining = 3;
    expect(probe()).toEqual({ status: "changed" });
    expect(saves).toBe(3);
    bytes = Buffer.from(JSON.stringify({ ...JSON.parse(original.toString()), sessionId: "foreign" }));
    expect(probe()).toEqual({ status: "damaged" });
    expect(saves).toBe(4);
  } finally {
    spy.mockRestore();
  }
});

for (const status of ["changed", "unavailable"] as const)
  test("从未发布可读，暂态探测失败保留已交付行 " + status, async () => {
    const f = fixture();
    const state = f.register("s");
    const page = await f.list();
    expect(page.sessions[0]).toMatchObject({
      sessionId: "s",
      lastActivityAt: state.startedAt,
      titleSource: "sessionId",
    });
    const w = await f.watch("a");
    w.sub.listed(page);
    const probe = spyOn(activity, "publishedHead").mockReturnValue({ status });
    try {
      // Lists never probe; an open waits for the journal instead.
      expect(await f.list()).toEqual(page);
      await expect(f.open("s")).rejects.toMatchObject({ code: -32012 });
      // A queue refresh can overlap the worker's state save. Treat a moving
      // head as busy here as well; refusal would revoke the selected chat.
      await expect(
        f.service.read(
          methods.queue,
          { hostId: f.hostId, sessionId: "s", action: { kind: "read" } },
          f.auth,
        ),
      ).rejects.toMatchObject({ code: -32012 });
      await w.sub.flush(true);
      expect(w.notices).toEqual([]);
      expect(f.state.repairs).toBe(0);
    } finally {
      probe.mockRestore();
    }
    expect(await f.list()).toEqual(page);
  });

test("列表读取期间取消重订、断开或撤权不能向后继订阅交付移除", async () => {
  const f = fixture();
  f.register("secret");
  f.register("known");
  const w = await f.watch("a");
  const deliver = w.sub.captureList();
  const page = await f.list();
  await w.sub.handle(methods.unsubscribe, {
    hostId: f.hostId,
    subscriptionId: w.reply.subscriptionId,
  });
  f.hidden.add("secret");
  await w.sub.handle(methods.subscribe, { hostId: f.hostId, projectId: "a" });
  deliver(page);
  await w.sub.flush(true);
  expect(w.notices).toEqual([]);
  for (const close of [false, true]) {
    const pending = await f.watch("a");
    await f.meta("known", { customTitle: close ? "close" : "revoked" });
    const reading = pending.sub.flush(true);
    if (close) pending.sub.close();
    else f.state.revoked = true;
    await reading;
    await pending.sub.flush(true);
    f.state.revoked = false;
    expect(pending.notices).toEqual([]);
  }
});

test("跨项目刷新按项目收回授权，仍可见项目继续推送，撤权后不自动重订", async () => {
  const f = fixture();
  f.register("s");
  f.register("other", "b");
  const w = await f.watch("a");
  const b = sessionV3[methods.subscribe].result.parse(
    await w.sub.handle(methods.subscribe, { hostId: f.hostId, projectId: "b" }),
  );
  w.sub.listed(await f.list());
  f.projects.shift();
  await f.settings("other", { model: "two" });
  await w.sub.flush(true);
  expect(w.notices).toHaveLength(1);
  expect(w.notices[0]?.params).toMatchObject({
    subscriptionId: b.subscriptionId,
    n: 1,
    session: { sessionId: "other", effective: { model: "two" } },
  });
  f.projects.unshift("a");
  await f.meta("s", { pinned: true });
  await w.sub.flush(true);
  expect(w.notices).toHaveLength(1);
});

test("刷新过程中再提交会继续刷新，多个信号合并为一次，不会丢最后一条更新", async () => {
  const f = fixture();
  f.register("s");
  const w = await f.watch("a");
  const read = f.service.snapshot.bind(f.service);
  const captured = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  f.service.snapshot = async (...args) => {
    calls++;
    const rows = await read(...args);
    if (calls === 1) {
      captured.resolve();
      await release.promise;
    }
    return rows;
  };
  await f.meta("s", { customTitle: "first" });
  const first = w.sub.flush();
  await captured.promise;
  await f.meta("s", { customTitle: "second" });
  await f.meta("s", { customTitle: "last" });
  await w.sub.flush();
  release.resolve();
  await first;
  await w.sub.flush();
  await w.sub.flush();
  expect(calls).toBe(2);
  expect(w.notices.map((n) => n.params)).toMatchObject([
    { n: 1, session: { title: "first" } },
    { n: 2, session: { title: "last" } },
  ]);
});

test("首次自动派单可以恢复团队归属，目录不泄漏成员名册，清除后不会自动重绑", async () => {
  const f = fixture();
  const lead = f.register("lead");
  const peer = f.register("worker");
  const teamId = "team.first-launch";
  expect(f.manager.saveStateOrUpdateFields(lead, {
    sessionMessagePlan: { teamId, members: ["worker", "undisclosed"] },
  })).toBe(true);
  expect(f.manager.saveStateOrUpdateFields(peer, { sessionMessageTeamId: teamId })).toBe(true);
  await f.refresh("lead");
  await f.refresh("worker");
  f.reopen();
  const directory = (await f.list()).sessions;
  expect(directory.find((s) => s.sessionId === "lead")?.team).toEqual({ id: teamId, role: "lead" });
  expect(directory.find((s) => s.sessionId === "worker")?.team).toEqual({ id: teamId, role: "member" });
  expect(JSON.stringify(directory)).not.toContain("undisclosed");
  await f.meta("worker", { team: null });
  await f.refresh("worker");
  f.hidden.add("lead");
  const visible = (await f.list()).sessions;
  expect(visible.map((s) => s.sessionId)).toEqual(["worker"]);
  expect(visible[0]!.team).toBeUndefined();
});

test("目录只发布核实后的身份和团队信息，不公开简报，换模型清除原模型来源", async () => {
  const f = fixture();
  const state = f.register("lead");
  f.manager.saveStateOrUpdateFields(state, { sessionBrief: "private instructions" });
  f.manager.setSessionProfileChoice("lead", { kind: "profile", name: "writer" });
  const patch = { team: { id: "editors", role: "lead" as const }, modelSource: "profile" as const };
  const first = await f.meta("lead", patch, "team-op");
  expect(first.session).toMatchObject({
    ...patch,
    profileChoice: { kind: "profile", name: "writer" },
  });
  expect(JSON.stringify(first.session)).not.toContain("private instructions");
  f.reopen();
  expect(await f.meta("lead", patch, "team-op")).toEqual(first);
  await expect(f.meta("lead", { modelSource: "default" }, "team-op")).rejects.toThrow();
  await f.meta("lead", { pinned: true });
  f.manager.setSessionProfileChoice("lead", { kind: "none" });
  await f.refresh("lead");
  expect((await f.list()).sessions[0]).toMatchObject({ ...patch, profileChoice: { kind: "none" } });
  await f.settings("lead", { model: "other" });
  const next = (await f.list()).sessions[0]!;
  expect(next.modelSource).toBeUndefined();
  expect(next.team).toEqual(patch.team);
  f.hidden.add("lead");
  await expect(f.meta("lead", { team: null })).rejects.toThrow();
  expect((await f.list()).sessions).toEqual([]);
});

test("Goal 状态不进入全局目录，只有单会话读取提供未回答的问题", async () => {
  const f = fixture();
  f.register("goal");
  const lifecycle = {
    version: 1 as const,
    phase: "waiting" as const,
    waitingFor: "finite_background_work" as const,
    waitKind: "user" as const,
    waitingSinceMs: 3,
    updatedAtMs: 2,
    goalId: "g",
    revision: 2,
    config: { objective: "private-goal-objective" },
    question: { text: "choose", detail: { level: "preference" } },
  };
  const state = f.manager.readSessionState("goal")!;
  const goal = { ...lifecycle.config, goalId: lifecycle.goalId, revision: lifecycle.revision };
  expect(f.manager.saveActiveGoal(state, goal)).toBe(true);
  expect(f.manager.markGoalWaiting(state, goal, "user", { question: lifecycle.question })).toBe(
    true,
  );
  const single = await f.open("goal");
  expect(single.activeGoal).toMatchObject({ goalId: "g", waitingForUser: "choose" });
  const { activeGoalStatus } = await import("./session-goal-status.js");
  expect(activeGoalStatus(lifecycle)).toMatchObject({
    objective: "private-goal-objective",
    goalId: "g",
    waitingForUser: "choose",
  });
  expect(
    activeGoalStatus({
      ...lifecycle,
      question: { text: "choose", answer: { text: "done", revision: 2 } },
    })?.waitingForUser,
  ).toBeUndefined();
  expect(activeGoalStatus(undefined)).toBeNull();
  // A wait on background work ticks, and is live, only while its process holds it.
  const { question: _question, ...rest } = lifecycle;
  const parked = { ...rest, waitKind: "background" as const, progress: { rounds: 2, activeMs: 5 } };
  expect(
    activeGoalStatus({ ...parked, driver: { pid: process.pid, atMs: Date.now() } }),
  ).toMatchObject({ progress: { rounds: 2, activeMs: 5, runningSinceMs: 3 } });
  const left = activeGoalStatus(parked);
  expect(left).toMatchObject({ interrupted: true });
  expect(left?.progress).not.toHaveProperty("runningSinceMs");
  // Every stop reaches the client: a status without its Goal leaves the old one shown.
  for (const pauseReason of ["user", "user_stop", "start_failed", "no_progress"] as const) {
    const status = activeGoalStatus({ ...lifecycle, phase: "paused", pauseReason } as never);
    expect(status).toMatchObject({ goalId: "g", paused: true });
    expect(status?.pauseReason).toBe(pauseReason === "user" ? undefined : pauseReason);
  }
  expect(JSON.stringify(await f.list())).not.toContain("private-goal-objective");
});

test("存储读线程只读已提交行，与写线程同一结果，新登记提交即可见，读不到时回到写线程", async () => {
  const f = fixture();
  f.register("one");
  const reader = new SessionV2Directory(f.path, f.sessions, undefined, Date.now, {
    readOnly: true,
  });
  cleanups.push(() => reader.close());
  const command = { kind: "rows" as const, projects: ["a"] };
  expect(reader.hostId).toEqual(f.hostId);
  expect(reader.directory.readRows(command)).toEqual(f.store.directory.run(command));
  f.register("two");
  const rows = reader.directory.readRows(command);
  expect(rows?.kind === "rows" && rows.rows.map((row) => row.candidate.sessionId)).toEqual([
    "one",
    "two",
  ]);
  expect(reader.directory.readRows({ kind: "refresh", ids: ["one"] })).toBeNull();
});

test("按会话号读已提交行：不必知道项目，只返回这几个会话和各自选的设置", async () => {
  const f = fixture();
  for (const [id, project] of [["one", "a"], ["two", "b"], ["three", "a"]] as const)
    f.register(id, project);
  await f.settings("two", { permission: "plan" });
  const reader = new SessionV2Directory(f.path, f.sessions, undefined, Date.now, {
    readOnly: true,
  });
  cleanups.push(() => reader.close());
  const command = { kind: "rows" as const, projects: [], ids: ["two", "missing", "one"] };
  const answer = reader.directory.readRows(command);
  expect(answer).toEqual(f.store.directory.run(command));
  expect(
    answer?.kind === "rows" &&
      answer.rows.map(({ candidate, settings }) => [candidate.sessionId, settings.permission]),
  ).toEqual([
    ["two", "plan"],
    ["one", undefined],
  ]);
});

test("打开时发现目录事实与文件不一致，就修投影并通知订阅，列表随后更新", async () => {
  const f = fixture();
  f.register("s");
  const stale = await f.list();
  const w = await f.watch("a");
  w.sub.listed(stale);
  // A state.json write whose commit notification was lost.
  f.manager.saveGeneratedTitle("s", "生成的标题", () => {});
  expect(await f.list()).toEqual(stale);
  const opened = await f.open("s");
  expect(opened.session).toMatchObject({ title: "生成的标题", titleSource: "generated" });
  await w.sub.flush();
  expect(w.notices).toHaveLength(1);
  expect(w.notices[0]?.params.session).toEqual(opened.session);
  const listed = await f.list();
  expect(listed.sessions).toEqual([opened.session]);
  expect(listed.directoryVersion).toBeGreaterThan(stale.directoryVersion);
});

test("项目授权撤销后，下一次列表和快照立即不再返回该项目的会话", async () => {
  const f = fixture();
  f.register("s");
  f.register("other", "b");
  expect((await f.list()).sessions).toHaveLength(1);
  expect((await f.service.snapshot(f.auth)).sessions).toHaveLength(2);
  f.projects.shift();
  await expect(f.list()).rejects.toMatchObject({ code: -32010 });
  const snapshot = await f.service.snapshot(f.auth);
  expect(snapshot.sessions.map((row) => row.sessionId)).toEqual(["other"]);
  expect(Object.keys(snapshot.versions)).toEqual(["b"]);
  // A revocation between the committed read and the reply also denies.
  f.projects.unshift("a");
  const present = f.auth.present;
  f.auth.present = async (row) => {
    f.state.scope = "revoked";
    f.projects.splice(0, f.projects.length, "b");
    return present(row);
  };
  await expect(f.list()).rejects.toMatchObject({ code: -32010 });
  const remaining = await f.service.snapshot(f.auth);
  expect(remaining.sessions.map((row) => row.sessionId)).toEqual(["other"]);
});

test("读取途中别的项目或会话变了，按最新授权重读；一直在变只回可重试的忙，不当作撤权", async () => {
  const f = fixture();
  f.register("s");
  f.start("s", "hello");
  f.project("s");
  let moves = 1;
  const move = () => {
    if (moves-- > 0) f.state.scope += "+";
  };
  const { present, authorize } = f.auth;
  f.auth.present = async (row) => (move(), present(row));
  f.auth.authorize = async (...args) => (move(), authorize(...args));
  expect((await f.list()).sessions.map((row) => row.sessionId)).toEqual(["s"]);
  expect(moves).toBeLessThan(1);
  moves = Infinity;
  await expect(f.list()).rejects.toMatchObject({ code: -32012 });
  await expect(f.service.snapshot(f.auth)).rejects.toMatchObject({ code: -32012 });
  expect((await f.open("s")).session.sessionId).toBe("s");
  expect((await f.meta("s", { pinned: true })).session.pinnedAt).toBeNumber();
});

test("按项目或其中一个文件夹列出登记的会话，文件夹未证实的也算在内", () => {
  const f = fixture();
  f.register("main");
  f.register("other", "b");
  const state = f.register("extra");
  f.manager.saveStateOrUpdateFields(state, { project: { projectId: "a", mainRootId: "second" } });
  f.store.directory.run({ kind: "refresh", ids: ["extra"] });
  expect(f.store.directory.registered("a")).toEqual(["extra", "main"]);
  expect(f.store.directory.registered("a", "r")).toEqual(["main"]);
  expect(f.store.directory.registered("a", "second")).toEqual(["extra"]);
  expect(f.store.directory.registered("missing")).toEqual([]);
  // Its files no longer prove a folder, so any folder of the project may be its own.
  f.manager.saveStateOrUpdateFields(state, { project: { projectId: "b", mainRootId: "second" } });
  f.store.directory.run({ kind: "refresh", ids: ["extra"] });
  expect(f.store.directory.registered("a", "r")).toEqual(["extra", "main"]);
});

function fence(f: ReturnType<typeof fixture>, id: string, status: "model_error" | "active") {
  // The external recorder's failure fence (failOutput), or a native run's.
  const runId = f.manager.readSessionState(id)!.runId;
  f.manager.updateSessionState(id, { status, outputRecoveryIncomplete: true }, runId);
}

test("输出日志完整的恢复未完成会话在对账或打开时自愈：清除标记、状态回到日志里的结束原因、可打开", async () => {
  const f = fixture();
  for (const id of ["healed", "opened"]) {
    f.register(id);
    f.start(id, "hello")({ type: "turn_complete", reason: "completed" });
    f.project(id);
    fence(f, id, "model_error");
  }
  const before = f.manager.readSessionState("healed")!.stateRevision!;
  // Host startup reconcile.
  f.reopen();
  await f.service.reconcile();
  const healed = f.manager.readSessionState("healed")!;
  expect(healed.outputRecoveryIncomplete).not.toBe(true);
  expect(healed.status).toBe("completed");
  expect(healed.stateRevision).toBeGreaterThan(before);
  expect((await f.list()).sessions.find((row) => row.sessionId === "healed")).toMatchObject({
    runState: "idle",
  });
  // A fence raised after startup heals on the next open's inventory.
  fence(f, "opened", "model_error");
  const opened = await f.open("opened");
  expect(opened.session).toMatchObject({ sessionId: "opened", runState: "idle" });
  expect(f.manager.readSessionState("opened")!.outputRecoveryIncomplete).not.toBe(true);
});

test("被失败通知误标为有缺失的会话，日志完整且本轮已结束时一并自愈；没有结束记录时只解除阻断", async () => {
  const f = fixture();
  for (const id of ["finished", "cut"]) {
    f.register(id);
    const append = f.start(id, "hello");
    if (id === "finished") append({ type: "turn_complete", reason: "completed" });
    f.project(id);
    new SessionOutputCoverageStore(() => f.sessions).record(id, { unpaired: true, inputIds: [] });
    fence(f, id, "model_error");
  }
  await f.open("finished");
  const finished = f.manager.readSessionState("finished")!;
  expect(finished.outputRecoveryIncomplete).not.toBe(true);
  expect(finished.status).toBe("completed");
  expect(finished.outputCoverage?.unpaired).toBe(false);
  // The run never reached its terminal: usable again, its gap stays on record.
  await f.open("cut");
  const cut = f.manager.readSessionState("cut")!;
  expect(cut.outputRecoveryIncomplete).not.toBe(true);
  expect(cut.status).toBe("aborted_streaming");
  expect(cut.outputCoverage?.unpaired).toBe(true);
});

test("磁盘写满留下的半条记录：什么都写不下时保留标记并继续重试，只是留不下证据时不再挡住会话", async () => {
  const f = fixture();
  f.register("full");
  f.start("full", "hello")({ type: "turn_complete", reason: "completed" });
  f.project("full");
  const file = join(f.sessions, "full", "output-journal.jsonl");
  appendFileSync(file, '{"version":2,"sequence":99,"cut');
  fence(f, "full", "model_error");
  const write = fs.writeSync;
  let full = true;
  const hook = spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: any[]) => {
    if (full || (Buffer.isBuffer(rest[0]) && rest[0].includes('"cut')))
      throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    return (write as any)(fd, ...rest);
  }) as typeof fs.writeSync);
  try {
    await expect(f.open("full")).rejects.toMatchObject({ code: -32603 });
    expect(f.manager.readSessionState("full")!.outputRecoveryIncomplete).toBe(true);
    // Nothing about the Session changed; only the disk did. There is room for the short
    // receipt of the repair now, but not for a copy of what it cuts.
    full = false;
    expect((await f.open("full")).session).toMatchObject({ sessionId: "full", runState: "idle" });
  } finally {
    hook.mockRestore();
  }
  const state = f.manager.readSessionState("full")!;
  expect(state.outputRecoveryIncomplete).not.toBe(true);
  expect(state.status).toBe("completed");
});

test("日志尾部损坏的恢复未完成会话保留标记、留在列表里标为失败，打开返回明确的读取失败而非忙", async () => {
  const f = fixture();
  f.register("broken");
  f.start("broken", "hello")({ type: "turn_complete", reason: "completed" });
  f.project("broken");
  appendFileSync(join(f.sessions, "broken", "output-journal.jsonl"), "invalid journal tail\n");
  fence(f, "broken", "model_error");
  await f.refresh("broken");
  expect(f.manager.readSessionState("broken")!.outputRecoveryIncomplete).toBe(true);
  const listed = await f.list();
  expect(listed.sessions).toMatchObject([{ sessionId: "broken", runState: "failed" }]);
  await expect(f.open("broken")).rejects.toMatchObject({ code: -32603 });
  // A Host restart reconciles the same fact rather than dropping the row.
  f.reopen();
  await f.service.reconcile();
  expect((await f.list()).sessions).toMatchObject([{ sessionId: "broken", runState: "failed" }]);
  expect(f.manager.readSessionState("broken")!.outputRecoveryIncomplete).toBe(true);
});

test("仍在运行的会话（status active）即使日志完整也不自愈", async () => {
  const f = fixture();
  f.register("live");
  f.start("live", "hello");
  f.project("live");
  fence(f, "live", "active");
  await f.refresh("live");
  await f.service.reconcile();
  await expect(f.open("live")).rejects.toMatchObject({ code: -32603 });
  expect(f.manager.readSessionState("live")).toMatchObject({
    status: "active",
    outputRecoveryIncomplete: true,
  });
});

test("运行它的进程已不在、状态仍写着运行中的会话：Host 确认没有在运行后，启动对账、状态提交和打开都会自愈并按日志收尾", async () => {
  const f = fixture();
  for (const [id, status, look] of [
    ["finished", "completed", f.open],
    ["cut", "aborted_streaming", f.open],
    ["committed", "aborted_streaming", f.refresh],
    ["restarted", "aborted_streaming", () => f.service.reconcile()],
  ] as const) {
    f.register(id);
    const append = f.start(id, "hello");
    if (status === "completed") append({ type: "turn_complete", reason: status });
    f.project(id);
    // The process stopped between recording the failed write and the end of its run.
    fence(f, id, "active");
    f.state.idle = (asked) => asked === id;
    await look(id);
    const state = f.manager.readSessionState(id)!;
    expect(state.outputRecoveryIncomplete).not.toBe(true);
    expect(state.status).toBe(status);
    expect((await f.list()).sessions.find((row) => row.sessionId === id)).toMatchObject({
      runState: "idle",
    });
    expect((await f.open(id)).session).toMatchObject({ sessionId: id, runState: "idle" });
  }
});

test("Host 确认期间又开始的新一轮不受影响：标记和运行中状态都保留", async () => {
  const f = fixture();
  f.register("busy");
  f.start("busy", "hello");
  f.project("busy");
  fence(f, "busy", "active");
  f.state.idle = () => {
    f.manager.startSessionRun(f.manager.readSessionState("busy")!, "next");
    return true;
  };
  await expect(f.open("busy")).rejects.toMatchObject({ code: -32603 });
  expect(f.manager.readSessionState("busy")).toMatchObject({
    status: "active",
    runId: "next",
    outputRecoveryIncomplete: true,
  });
});

test("work queues survive a writer restart, share order and fence an ambiguous handoff", async () => {
  const f = fixture();
  const sessionId = "queued-work";
  f.register(sessionId);
  const phone = { ...f.auth, principal: "mobile:paired" };
  const ask = async (action: object, auth = f.auth) =>
    sessionV3[methods.queue].result.parse(await f.service.read(methods.queue,
      { hostId: f.hostId, sessionId, action }, auth));
  const read = { kind: "read" };
  const base = await ask(read);
  const push = (id: string) => ({
    kind: "enqueue", generation: base.generation,
    item: { id, inputId: id, text: id, payload: { private: "origin" } },
  });
  const { sub, notices } = await f.watch("a");
  await ask(push("desktop"));
  const peer = await ask(push("phone"), phone);
  expect(peer.items[0]?.payload).toBeUndefined();
  expect(peer.items[1]?.payload).toEqual({ private: "origin" });
  await sub.flush();
  expect(notices.some(n => n.method === "session-v2/session/upserted")).toBe(true);
  expect(JSON.stringify(notices)).not.toContain('"private"');
  const stamp = { generation: base.generation, expected: peer.version };
  const moved = await ask({ kind: "move", id: "phone", to: 0, ...stamp });
  await expect(ask({ kind: "cancel", id: "phone", ...stamp })).rejects.toBeDefined();
  f.reopen();
  expect(await ask(read)).toEqual(moved);
  const claim = { kind: "claim", id: "phone", ...stamp, expected: moved.version, mode: "send" };
  await expect(ask(claim)).rejects.toBeDefined();
  const replies = await Promise.allSettled([ask(claim, phone), ask(claim, phone)]);
  expect(replies.filter(r => r.status === "fulfilled")).toHaveLength(1);
  f.reopen();
  const held = await ask(read, phone);
  expect(held.items[0]?.status).toBe("unconfirmed");
  expect(held.token).toBeUndefined();
  await expect(ask({ ...claim, expected: held.version }, phone)).rejects.toBeDefined();
  const after = await ask({ kind: "cancel", id: "desktop", ...stamp, expected: held.version }, phone);
  expect(after.items.map(i => i.id)).toEqual(["phone"]);
  f.reopen();
  expect(await ask(read, phone)).toEqual(after);
  await expect(ask(push("desktop"))).rejects.toBeDefined();
  f.state.allowWrite = false;
  await expect(ask(push("other"))).rejects.toBeDefined();
  f.hidden.add(sessionId);
  await expect(ask(read)).rejects.toBeDefined();
});
test("a relay claims only the sender's exact prefix and reconciles acceptance after a crash", async () => {
  const f = fixture();
  const sessionId = "relay";
  f.register(sessionId);
  const ask = async (action: object, auth = f.auth) =>
    sessionV3[methods.queue].result.parse(await f.service.read(methods.queue,
      { hostId: f.hostId, sessionId, action }, auth));
  const read = { kind: "read" };
  const { generation } = await ask(read);
  const enqueue = (id: string) => ({ kind: "enqueue", generation, item: { id, inputId: id, text: id } });
  await ask(enqueue("first"));
  await ask(enqueue("second"));
  await ask(enqueue("foreign"), { ...f.auth, principal: "mobile:other" });
  const snapshot = await ask(read);
  const claim = { kind: "claim", generation, expected: snapshot.version, id: "first", mode: "send" };
  await expect(ask({ ...claim, relay: ["second", "foreign"] })).rejects.toBeDefined();
  await expect(ask({ ...claim, relay: ["missing"] })).rejects.toBeDefined();
  f.state.pendingQuestions = 1;
  await expect(ask({ ...claim, relay: ["second"] })).rejects.toBeDefined();
  f.state.pendingQuestions = 0;
  expect(await ask(read)).toEqual(snapshot);
  const group = await ask({ ...claim, relay: ["second"] });
  expect(group.items.map(i => i.status)).toEqual(["unconfirmed", "unconfirmed", "queued"]);
  const key = { hostId: f.hostId, projectId: "a", sessionId, operationId: "first", inputId: "first" };
  const reservation = f.store.inputReservation(key, ["r"], f.auth.principal, "digest");
  if (reservation?.kind !== "reserved") throw Error("missing input reservation");
  f.reopen();
  expect((await ask(read)).items).toHaveLength(3);
  expect(f.store.rememberInput(key, reservation.token, "turn")).toBe("turn");
  f.reopen();
  const recovered = await ask(read);
  expect(recovered.items.map(i => i.id)).toEqual(["foreign"]);
  expect(await ask(read)).toEqual(recovered);
  await expect(ask({ kind: "resolve", id: "first", token: group.token, generation, outcome: "queued" }))
    .rejects.toBeDefined();
});

test("an offer stays fenced until withdrawal or explicit recovery", async () => {
  const f = fixture();
  const sessionId = "offer";
  f.register(sessionId);
  const ask = async (action: object) => sessionV3[methods.queue].result.parse(
    await f.service.read(methods.queue, { hostId: f.hostId, sessionId, action }, f.auth));
  const { generation } = await ask({ kind: "read" });
  const item = { id: "offer-id", inputId: "original", text: "later" };
  const queued = await ask({ kind: "enqueue", generation, item });
  const offer = { kind: "claim", generation, id: item.id, expected: queued.version, mode: "offer" };
  const held = await ask(offer);
  const retry = { kind: "retry", id: item.id, generation, expected: held.version };
  await expect(ask(retry)).rejects.toBeDefined();
  const settle = { kind: "resolve", generation, id: item.id, token: held.token };
  const uncertain = await ask({ ...settle, outcome: "unconfirmed" });
  expect(uncertain.items[0]?.status).toBe("unconfirmed");
  const next = await ask({ ...retry, expected: uncertain.version });
  expect(next.items[0]).toMatchObject({ ...item, status: "queued" });
  const active = await ask({ ...offer, expected: next.version });
  await expect(ask({ ...settle, outcome: "delivered" })).rejects.toBeDefined();
  const released = await ask({ ...settle, token: active.token, outcome: "queued" });
  expect(released.items[0]?.status).toBe("queued");
});
function queuedSession(sessionId: string, access?: { grant: string; principal: string }[]) {
  const f = fixture(access);
  f.register(sessionId);
  const address = { sessionId, hostId: f.hostId };
  const request = async (action: object, auth: DirectoryAuthority = f.auth) =>
    sessionV3[methods.queue].result.parse(
      await f.service.read(methods.queue, { ...address, action }, auth),
    );
  const read = (auth?: DirectoryAuthority) => request({ kind: "read" }, auth);
  const edit = async (action: object, auth?: DirectoryAuthority) => {
    const { generation, version } = await read(auth);
    return request({ generation, expected: version, ...action }, auth);
  };
  const add = async (id: string, auth?: DirectoryAuthority) =>
    request(
      {
        kind: "enqueue",
        generation: (await read(auth)).generation,
        item: { id, inputId: id, text: id },
      },
      auth,
    );
  return Object.assign(f, { address, read, edit, add, request });
}

test("a Stop holds what waits, including a message still on its way", async () => {
  const f = queuedSession("stopped");
  const hold = () => f.service.decideQueue("stopped", "hold");
  // With nothing waiting, what is sent afterwards is not held back.
  await hold();
  expect(await f.add("a")).toMatchObject({ paused: false });
  await f.edit({ kind: "cancel", id: "a" });
  const { sub, notices } = await f.watch("a");
  const { generation, version } = await f.read();
  const arriving = f.request({
    kind: "enqueue", generation, item: { id: "b", inputId: "b", text: "b" },
  });
  await Promise.all([hold(), arriving]);
  const held = await f.read();
  expect(held).toMatchObject({ paused: true, items: [{ id: "b", status: "queued" }] });
  await sub.flush();
  expect(notices.at(-1)).toMatchObject({ method: "session-v2/session/upserted" });
  // Asking again changes nothing, also from a client that has not seen the hold.
  await hold();
  expect(await f.request({ kind: "pause", generation, expected: version })).toEqual(held);
  await f.edit({ kind: "resume" });
  expect((await f.edit({ kind: "claim", mode: "send", id: "b" })).token).toBeDefined();
});

test("a message its run never read is waiting again in its place", async () => {
  const f = queuedSession("unread");
  const port = new AbortController();
  const desktop = { ...f.auth, connection: port.signal };
  for (const id of ["a", "b"]) await f.add(id, desktop);
  const offer = await f.edit({ kind: "claim", mode: "offer", id: "a" }, desktop);
  const unread = (id: string, clientMessageId: string) =>
    f.service.decideQueue("unread", { unread: [{ id, clientMessageId }] });
  await unread("a", "other");
  await unread("other", "a");
  expect(await f.read()).toEqual({ ...offer, token: undefined });
  // The window that offered it may be gone by then.
  port.abort();
  await unread("a", "a");
  const back = await f.read();
  expect(back.items).toMatchObject([
    { id: "a", inputId: "a", status: "queued" },
    { id: "b", inputId: "b", status: "queued" },
  ]);
  const { generation } = back;
  await expect(
    f.request({ kind: "resolve", id: "a", generation, token: offer.token, outcome: "unconfirmed" }),
  ).rejects.toMatchObject({ code: -32022 });
  // Submitted as a turn of its own, it is that receipt's to decide.
  await f.edit({ kind: "claim", mode: "offer", id: "a" });
  const key = { ...f.address, projectId: "a", operationId: "a", inputId: "a" };
  expect(f.store.inputReservation(key, ["r"], f.auth.principal, "digest")?.kind).toBe("reserved");
  await unread("a", "a");
  expect((await f.read()).items[0]).toMatchObject({ id: "a", status: "unconfirmed" });
});

test.each(["cleared", "rejected", "unconfirmed", "reserved"] as const)(
  "%s Goal answers preserve the other queued messages",
  async (kind) => {
    const f = queuedSession("goal-order");
    const { sessionId } = f.address;
    const state = f.manager.readSessionState(sessionId)!;
    const goal = { objective: "prepare", goalId: "goal", revision: 1 };
    expect(f.manager.saveActiveGoal(state, goal)).toBe(true);
    expect(
      f.manager.setGoalQuestion(state, goal, {
        question: { text: "Proceed?", detail: { level: "consent" } },
      }),
    ).toBe(true);
    await f.add("first");
    await f.add("second");
    const { generation } = await f.read();
    await f.request({
      kind: "enqueue",
      generation,
      priority: "goal",
      item: { id: "answer", inputId: "answer", text: "yes", payload: { goalReplyKey: "original" } },
    });
    const send = { kind: "claim", mode: "send", id: "answer" };
    if (kind === "unconfirmed" || kind === "reserved") {
      const { token } = await f.edit(send);
      if (kind === "reserved") {
        const key = { ...f.address, projectId: "a", operationId: "answer", inputId: "answer" };
        expect(f.store.inputReservation(key, ["r"], f.auth.principal, "digest")?.kind).toBe(
          "reserved",
        );
      }
      await f.request({ kind: "resolve", generation, id: "answer", token, outcome: "unconfirmed" });
      expect((await f.read()).items[0]?.id).toBe("answer");
      expect(f.manager.clearActiveGoal(sessionId)).toBe(true);
      f.reopen();
      const { items } = await f.read();
      expect(items.map((i) => i.id)).toEqual(["first", "second", "answer"]);
      expect(items[2]).toMatchObject({ status: "unconfirmed", inputId: "answer", removable: true });
      expect(items[2]?.retryable).toBeUndefined();
      expect((await f.edit({ ...send, id: "first" })).token).toBeString();
      return;
    }
    if (kind === "cleared") {
      expect(f.manager.clearActiveGoal(sessionId)).toBe(true);
      f.reopen();
      const { items } = await f.read();
      expect(items.map((i) => i.id)).toEqual(["first", "second", "answer"]);
      expect(items[2]).toMatchObject({ status: "rejected", text: "yes" });
      expect(items[2]?.retryable).toBeUndefined();
      await expect(f.edit({ kind: "retry", id: "answer" })).rejects.toBeDefined();
      expect((await f.edit({ ...send, id: "first" })).token).toBeString();
      await f.edit({ kind: "cancel", id: "answer" });
      expect((await f.read()).items.map((i) => i.id)).toEqual(["first", "second"]);
      return;
    }
    await f.edit(send);
    const key = { ...f.address, projectId: "a", operationId: "answer", inputId: "answer" };
    const lease = f.store.inputReservation(key, ["r"], f.auth.principal, "digest");
    if (lease?.kind !== "reserved") throw Error("missing reservation");
    f.store.rejectInput(key, lease.token, "rejected");
    expect((await f.read()).items.map((i) => i.id)).toEqual(["first", "second", "answer"]);
    const { items } = await f.edit({ kind: "retry", id: "answer" });
    expect(items.map((i) => i.text)).toEqual(["yes", "first", "second"]);
    expect(items[0]?.id).not.toBe("answer");
    expect((await f.edit({ ...send, id: items[0]!.id })).token).toBeString();
  },
);

test.each(["active", "waiting"] as const)(
  "ordinary queued work waits for an explicit Goal answer (%s)", async (phase) => {
    const f = queuedSession("goal-queue");
    const { sessionId } = f.address;
    const state = f.manager.readSessionState(sessionId)!;
    const goal = { objective: "prepare", goalId: "goal", revision: 1 };
    expect(f.manager.saveActiveGoal(state, goal)).toBe(true);
    await f.add("follow-up");
    const question = { text: "Proceed?", detail: { level: "consent" } };
    expect(phase === "active" ? f.manager.setGoalQuestion(state, goal, { question }) :
      f.manager.markGoalWaiting(state, goal, "user", { question })).toBe(true);
    f.reopen();
    const send = { kind: "claim", mode: "send", id: "follow-up" };
    await expect(f.edit(send)).rejects.toMatchObject({ code: -32012 });
    expect((await f.read()).items).toMatchObject([{ id: "follow-up", status: "queued" }]);
    const { generation } = await f.read();
    await f.request({ kind: "enqueue", generation, priority: "goal", item: {
      id: "answer", inputId: "answer", text: "yes",
    } });
    const claim = await f.edit({ ...send, id: "answer" });
    expect(claim.token).toBeDefined();
    await f.request({ kind: "resolve", id: "answer", generation, token: claim.token, outcome: "delivered" });
    await expect(f.edit(send)).rejects.toMatchObject({ code: -32012 });
    expect(f.manager.setGoalQuestion(state, goal, {})).toBe(true);
    expect((await f.edit(send)).token).toBeDefined();
    await expect(f.edit(send)).rejects.toBeDefined();
  },
);

test.each(["early", "late"])("an abandoned reservation does not block new work (%s receipt)", async timing => {
  const f = queuedSession("abandoned");
  await f.add("old");
  const { token, generation } = await f.edit({ kind: "claim", mode: "send", id: "old" });
  const key = { ...f.address, projectId: "a", operationId: "old", inputId: "old" };
  const reserve = () => f.store.inputReservation(key, ["r"], f.auth.principal, "digest");
  let lease = timing === "early" ? reserve() : undefined;
  await f.add("next");
  expect((await f.read()).items[0]?.id).toBe("old");
  await f.request({ kind: "resolve", id: "old", generation, token, outcome: "unconfirmed" });
  // A late reservation leaves the same stored order as the old desktop.
  if (timing === "late") lease = reserve();
  if (lease?.kind !== "reserved") throw Error("missing reservation");
  f.reopen();
  const { items } = await f.read();
  expect(items.map(i => i.id)).toEqual(["next", "old"]);
  expect(items[1]).toMatchObject({ status: "unconfirmed", removable: true });
  expect(items[1]?.retryable).toBeUndefined();
  await expect(f.edit({ kind: "retry", id: "old" })).rejects.toBeDefined();
  expect((await f.edit({ kind: "claim", mode: "send", id: "next" })).token).toBeDefined();
  f.store.rememberInput(key, lease.token, "late");
  expect((await f.read()).items.map(i => i.id)).toEqual(["next"]);
});

test("only rejected rows remain after a paused queue drains", async () => {
  const f = queuedSession("paused-failure");
  await f.add("refused");
  await f.edit({ kind: "claim", mode: "send", id: "refused" });
  await f.edit({ kind: "pause" });
  const key = { ...f.address, projectId: "a", operationId: "refused", inputId: "refused" };
  const lease = f.store.inputReservation(key, ["r"], f.auth.principal, "digest");
  if (lease?.kind !== "reserved") throw Error("missing reservation");
  f.store.rejectInput(key, lease.token, "settings changed");
  expect(await f.read()).toMatchObject({ paused: false, items: [{ status: "rejected" }] });
  await f.add("next");
  await f.edit({ kind: "pause" });
  expect((await f.edit({ kind: "cancel", id: "next" })).paused).toBe(false);
  expect((await f.add("later")).paused).toBe(false);
  await f.edit({ kind: "claim", mode: "offer", id: "later" });
  await f.edit({ kind: "pause" });
  const emit = f.start("paused-failure", "first");
  emit({ type: "steer_injected", sessionId: "paused-failure", id: "offer", clientMessageId: "later", text: "later" });
  expect(f.project("paused-failure").status).toBe("ok");
  expect(await f.read()).toMatchObject({ paused: false, items: [{ status: "rejected" }] });
});

test("a disconnected phone cannot strand the head after unpairing", async () => {
  const f = queuedSession("unpair");
  const owner = new AbortController();
  const phone = { ...f.auth, principal: "mobile:lost", connection: owner.signal };
  await f.add("a", phone);
  await f.add("b");
  const hold = await f.edit({ kind: "claim", mode: "send", id: "a" }, phone);
  await expect(f.edit({ kind: "cancel", id: "a" })).rejects.toBeDefined();
  owner.abort();
  f.reopen();
  const abandoned = await f.read();
  expect(abandoned.items[0]).toMatchObject({ status: "unconfirmed", removable: true, mine: false });
  await expect(f.edit({ kind: "retry", id: "a" })).rejects.toBeDefined();
  await f.edit({ kind: "cancel", id: "a" });
  expect((await f.edit({ kind: "claim", mode: "send", id: "b" })).token).toBeDefined();
  await expect(f.service.read(methods.queue, { ...f.address, action: {
    kind: "resolve", id: "a", token: hold.token, outcome: "queued", generation: hold.generation,
  } }, { ...phone, connection: new AbortController().signal })).rejects.toBeDefined();
});

test("a retired offer remains uncertain until manual retry or a verified injection", async () => {
  const f = queuedSession("injected");
  const emit = f.start("injected", "first");
  const owner = new AbortController();
  const desktop = { ...f.auth, connection: owner.signal };
  await f.add("append", desktop);
  await f.edit({ kind: "claim", mode: "offer", id: "append" }, desktop);
  owner.abort();
  f.reopen();
  expect((await f.read()).items[0]).toMatchObject({ status: "unconfirmed", removable: true });
  emit({ type: "steer_injected", sessionId: "injected", id: "other", clientMessageId: "other", text: "append" });
  f.project("injected");
  expect((await f.read()).items).toHaveLength(1);
  emit({ type: "steer_injected", sessionId: "injected", id: "append", clientMessageId: "append", text: "append" });
  expect(f.project("injected").status).toBe("ok");
  expect((await f.read()).items).toEqual([]);
});

test("a retired claim can retry with the same identity, late acceptance cannot submit twice", async () => {
  const f = queuedSession("retry");
  const port = new AbortController();
  await f.add("x");
  await f.edit({ kind: "claim", id: "x", mode: "send" }, { ...f.auth, connection: port.signal });
  await expect(f.edit({ kind: "retry", id: "x" })).rejects.toBeDefined();
  port.abort();
  const next = await f.edit({ kind: "retry", id: "x" });
  expect(next.items[0]).toMatchObject({ inputId: "x", status: "queued" });
  const key = { ...f.address, operationId: "x", inputId: "x", projectId: "a" };
  const lease = f.store.inputReservation(key, ["r"], f.auth.principal, "digest");
  if (lease?.kind !== "reserved") throw Error("missing reservation");
  f.store.rememberInput(key, lease.token, "done");
  await expect(f.edit({ kind: "claim", id: "x", mode: "send" })).rejects.toBeDefined();
  expect((await f.read()).items).toEqual([]);
});

for (const principal of ["desktop", "mobile:a", "hub:name"]) {
  test("rejected inputs do not block the head and retry uses new keys: " + principal, async () => {
    const f = queuedSession("reject");
    f.auth.principal = principal;
    await f.add("a");
    if (principal === "desktop") await f.add("b");
    await f.add("next");
    const relay = principal === "desktop" ? ["b"] : undefined;
    await f.edit({ kind: "claim", mode: "send", id: "a", relay });
    const key = { ...f.address, projectId: "a", operationId: "a", inputId: "a" };
    const lease = f.store.inputReservation(key, ["r"], principal, "digest");
    if (lease?.kind !== "reserved") throw Error("missing reservation");
    f.store.rejectInput(key, lease.token, "settings changed");
    f.reopen();
    const snapshot = await f.read();
    expect(snapshot.items[0]?.id).toBe("next");
    expect(snapshot.items.slice(1).map(i => i.status)).toEqual(relay ? ["rejected", "rejected"] : ["rejected"]);
    await f.edit({ kind: "claim", mode: "send", id: "next" });
    await expect(f.edit({ kind: "retry", id: "a" }, { ...f.auth, principal: "other" })).rejects.toBeDefined();
    const retry = await f.edit({ kind: "retry", id: "a" });
    expect(retry.items.filter(i => i.status === "queued").map(i => i.text)).toEqual(relay ? ["a", "b"] : ["a"]);
    for (const item of retry.items.slice(1)) expect(item.inputId).not.toBe(item.text);
    await expect(f.edit({ kind: "retry", id: "a" })).rejects.toBeDefined();
  });
  test("clearing or delivering the last item resets pause: " + principal, async () => {
    const f = queuedSession("paused");
    f.auth.principal = principal;
    await f.edit({ kind: "pause" });
    expect((await f.add("a")).paused).toBe(true);
    await f.edit({ kind: "pause" });
    await f.edit({ kind: "cancel", id: "a" });
    expect((await f.add("b")).paused).toBe(false);
    const held = await f.edit({ kind: "claim", id: "b", mode: "send" });
    const paused = await f.edit({ kind: "pause" });
    const empty = await f.service.read(methods.queue, { ...f.address, action: {
      kind: "resolve", id: "b", generation: paused.generation, token: held.token, outcome: "delivered",
    } }, f.auth);
    expect(empty).toMatchObject({ paused: false, items: [] });
  });
}

test("ordinary deletion fences new writes and clears just the deleted generation across restart", async () => {
  const f = fixture();
  const id = "delete-me";
  f.register(id);
  f.register("keep");
  await f.meta(id, { customTitle: "sensitive" });
  await f.settings(id, { model: "one" });
  const key = { hostId: f.hostId, projectId: "a", sessionId: id, inputId: "i", operationId: "send" };
  const receipt = f.store.inputReservation(key, ["r"], "tester", "digest")!;
  if (!receipt.token) throw Error("Missing reservation");
  f.store.rejectInput(key, receipt.token, "rejected");
  const { incarnation } = f.db.get<{ incarnation: string }>(
    "SELECT incarnation FROM registered_sessions WHERE sessionId=?", [id],
  )!;
  f.db.run("INSERT INTO session_turn_queue VALUES (?,?,1,0,'[]')", [id, incarnation]);
  f.db.run("INSERT INTO session_queue_keys VALUES (?,?,'queued','key')", [id, incarnation]);
  f.db.run("INSERT INTO draft_creations VALUES (?,?,'desktop',NULL,'{}')", [receipt.token, incarnation]);
  f.db.run("INSERT INTO desktop_draft_proofs VALUES (?, 'proof', 'native')", [receipt.token]);
  f.start(id, "secret");
  f.project(id);
  f.start("keep", "other");
  f.project("keep");
  await f.store.deleteSession(id, async () => {
    expect(f.store.inputReservation({ ...key, operationId: "other", inputId: "j" }, ["r"], "tester", "new")).toBeNull();
    await expect(f.store.deleteSession(id, async () => {})).rejects.toThrow("busy");
    await expect(f.meta(id, { pinned: true })).rejects.toThrow();
    rmSync(join(f.sessions, id), { recursive: true });
  });
  f.reopen();
  for (const table of f.db.all<{ name: string }>(
    // Matches the column itself, not sourceSessionId or targetSessionId.
    "SELECT name FROM sqlite_master WHERE type='table' AND sql GLOB '*[^A-Za-z]sessionId *'",
  )) {
    expect(f.db.all(`SELECT * FROM ${table.name} WHERE sessionId=?`, [id])).toEqual([]);
  }
  for (const table of ["session_input_offsets", "desktop_draft_proofs", "draft_creations"])
    expect(f.db.all(`SELECT * FROM ${table} WHERE token=?`, [receipt.token])).toEqual([]);
  const history = sqliteDriver()!(join(f.path, "history-2.sqlite"), true);
  try {
    for (const table of ["items", "removed_items", "turns", "projection_state"])
      expect(history.all(`SELECT * FROM ${table} WHERE sessionId=?`, [id])).toEqual([]);
    expect(history.all("SELECT * FROM items WHERE sessionId='keep'").length).toBeGreaterThan(0);
  } finally {
    history.close();
  }
  expect((await f.list()).sessions.map(s => s.sessionId)).toEqual(["keep"]);
  f.register(id);
  expect(f.store.inputReservation(key, ["r"], "tester", "new")?.token).not.toBe(receipt.token);
});

test("cleanup recovers after an interrupted commit, never unlinks files or sweeps unmarked sessions", async () => {
  const f = fixture();
  f.register("lost");
  f.register("other");
  f.register("survivor");
  await expect(f.store.deleteSession("survivor", async () => {
    f.store.directory.run({ kind: "refresh", ids: ["survivor"] });
    throw Error("disk");
  })).rejects.toThrow("disk");
  expect((await f.list()).sessions.map(row => row.sessionId)).toContain("survivor");
  expect(f.store.registeredProject("survivor")).toBe("a");
  await expect(f.store.deleteSession("../other", async () => {})).rejects.toThrow();
  await expect(f.store.deleteSession("qchat-private", async () => {})).rejects.toThrow();
  f.db.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON registered_sessions BEGIN SELECT RAISE(ABORT,'power'); END");
  await expect(f.store.deleteSession("lost", async () => {
    rmSync(join(f.sessions, "lost"), { recursive: true });
  })).rejects.toThrow("power");
  f.db.exec("DROP TRIGGER fail_cleanup");
  f.db.run("INSERT INTO session_deletions SELECT sessionId, incarnation FROM registered_sessions WHERE sessionId='survivor'");
  rmSync(join(f.sessions, "other"), { recursive: true });
  f.reopen();
  expect(f.store.registeredProject("lost")).toBeUndefined();
  expect(f.store.registeredProject("other")).toBe("a");
  expect(f.manager.readSessionState("survivor")?.sessionId).toBe("survivor");
  expect(f.db.all("SELECT * FROM session_deletions")).toEqual([]);
  f.db.run("INSERT INTO session_deletions VALUES ('other','previous-generation')");
  f.reopen();
  expect(f.store.registeredProject("other")).toBe("a");
});

test("failed deletion can finish in process only for the absent, inactive original generation", async () => {
  const f = fixture();
  const id = "retry-delete";
  f.register(id);
  f.db.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON registered_sessions BEGIN SELECT RAISE(ABORT,'storage failed'); END");
  const unexpected = async () => { throw Error("must not unlink twice"); };
  await expect(f.store.deleteSession(id, async () => {
    rmSync(join(f.sessions, id), { recursive: true });
    await expect(f.store.deleteSession(id, unexpected)).rejects.toThrow("busy");
  })).rejects.toThrow("storage failed");
  f.db.exec("DROP TRIGGER fail_cleanup");
  writeFileSync(join(f.sessions, id + ".jsonl"), "recreated");
  await expect(f.store.deleteSession(id, unexpected)).rejects.toThrow("busy");
  expect(readFileSync(join(f.sessions, id + ".jsonl"), "utf8")).toBe("recreated");
  rmSync(join(f.sessions, id + ".jsonl"));
  await f.store.deleteSession(id, unexpected);
  expect(f.store.registeredProject(id)).toBeUndefined();
  expect(f.db.all("SELECT * FROM session_deletions")).toEqual([]);
  f.register(id);
  f.db.run("INSERT INTO session_deletions VALUES (?, 'previous-generation')", [id]);
  rmSync(join(f.sessions, id), { recursive: true });
  await expect(f.store.deleteSession(id, unexpected)).rejects.toThrow("busy");
  expect(f.store.registeredProject(id)).toBe("a");
});

test("目录被另一写入占用时，历史已提交仍要通知调用方重试", async () => {
  const f = fixture();
  f.register("late");
  f.start("late", "last publication");
  f.db.exec("BEGIN IMMEDIATE");
  try {
    expect(f.project("late")).toEqual({ status: "busy" });
    expect(readDirectoryActivity(f.db, "late")?.firstMessage).toBeFalsy();
  } finally {
    f.db.exec("ROLLBACK");
  }
  expect(f.project("late")).toEqual({ status: "ok" });
  expect((await f.list()).sessions[0]?.title).toBe("last publication");
});

test("removed account devices never regain old work and cannot block the next sender", async () => {
  const principal = "mobile:account:alice/device:phone";
  const access = [{ principal, grant: "first" }];
  const f = queuedSession("revoked", access);
  const phone = { ...f.auth, principal, queueGrant: "first" };
  await f.add("waiting", phone);
  await f.add("next");
  access[0] = { principal, grant: "second" };
  const fresh = { ...phone, queueGrant: "second" };
  const read = async () =>
    sessionV3[methods.queue].result.parse(
      await f.service.read(
        methods.queue,
        { ...f.address, accessInfo: 1, action: { kind: "read" } },
        f.auth,
      ),
    );
  const view = await read();
  expect(view.items.map((i) => i.id)).toEqual(["next", "waiting"]);
  expect(view.items[1]).toMatchObject({
    held: "access_removed",
    copyable: true,
    status: "queued",
    mine: false,
  });
  expect((await f.read()).items[1]?.held).toBeUndefined();
  await expect(
    f.edit({ kind: "claim", mode: "offer", id: "waiting" }, fresh),
  ).rejects.toBeDefined();
  const copy = () =>
    f.service.read(
      methods.queue,
      {
        ...f.address,
        accessInfo: 1,
        action: {
          kind: "copyText",
          generation: view.generation,
          expected: view.version,
          id: "waiting",
        },
      },
      f.auth,
    );
  expect(await copy()).toMatchObject({ copiedText: "waiting" });
  f.reopen();
  expect((await read()).items[1]?.held).toBe("access_removed");
  expect((await f.edit({ kind: "claim", mode: "send", id: "next" })).token).toBeDefined();
  await expect(copy()).rejects.toBeDefined();
});

test("revocation keeps claimed work uncertain and rejects late settlement", async () => {
  const principal = "mobile:account:alice/device:phone";
  const access = [{ principal, grant: "a" }];
  const f = queuedSession("claimed", access);
  const phone = { ...f.auth, principal, queueGrant: "a" };
  await f.add("first", phone);
  await f.add("second", phone);
  const { token, generation } = await f.edit(
    { kind: "claim", id: "first", mode: "send", relay: ["second"] },
    phone,
  );
  access.length = 0;
  await f.read();
  f.reopen();
  const result = sessionV3[methods.queue].result.parse(
    await f.service.read(
      methods.queue,
      { ...f.address, accessInfo: 1, action: { kind: "read" } },
      f.auth,
    ),
  );
  for (const item of result.items) {
    expect(item.status).toBe("unconfirmed");
    expect(item.copyable).toBeUndefined();
    expect(item.retryable).toBeUndefined();
  }
  await expect(
    f.request({ kind: "resolve", id: "first", generation, token, outcome: "queued" }, phone),
  ).rejects.toBeDefined();
});

test("a queued input key requires the claimed permission in the reservation transaction", async () => {
  const principal = "mobile:account:alice/device:one";
  const access = [{ principal, grant: "one" }];
  const f = queuedSession("grant-reserve", access);
  const phone = { ...f.auth, principal, queueGrant: "one" };
  await f.add("key", phone);
  const key = { ...f.address, inputId: "key", operationId: "key", projectId: "a" };
  const reserve = (grant: string) =>
    f.store.inputReservation(
      key,
      ["r"],
      principal,
      "digest",
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      grant,
    );
  expect(reserve("one")?.kind).toBe("conflict");
  await f.edit({ kind: "claim", id: "key", mode: "send" }, phone);
  expect(reserve("replacement")?.kind).toBe("conflict");
  expect(reserve("one")?.kind).toBe("reserved");
  expect(reserve("replacement")?.kind).toBe("existing");
});

test("retains staged attachments once their message has entered the durable queue", async () => {
  const f = fixture();
  const sessionId = "queued-image";
  f.register(sessionId);
  const retained: unknown[] = [];
  const auth: DirectoryAuthority = {
    ...f.auth,
    async retainQueuedAttachments(cwd, session, attachments) {
      retained.push({ cwd, session, attachments });
    },
  };
  const ask = async (action: object) =>
    sessionV3[methods.queue].result.parse(
      await f.service.read(methods.queue, { hostId: f.hostId, sessionId, action }, auth),
    );
  const { generation } = await ask({ kind: "read" });
  const attachments = [{ id: "photo", sessionId }];
  const item = { id: "first", inputId: "first", text: "picture", payload: { attachments } };
  await expect(ask({ kind: "enqueue", generation: "stale", item })).rejects.toBeDefined();
  expect(retained).toEqual([]);
  const queued = await ask({ kind: "enqueue", generation, item });
  await ask({ kind: "pause", generation, expected: queued.version });
  f.reopen();
  expect((await ask({ kind: "read" })).items[0]?.payload).toEqual({ attachments });
  expect(retained).toEqual([{ cwd: join(f.path, ".."), session: sessionId, attachments }]);
});

test.each([true, false])("group projection is scoped to the lead and never revives a removed member as a draft (lead only %s)", async (leadOnly) => {
  const f = fixture();
  const lead = f.register("owner", "a", false);
  const teamId = "team.example";
  const roster = [
    { profileName: "manager", label: "经理" },
    { profileName: "writer", label: "作者" },
    { profileName: "qa", label: "审阅者" },
  ];
  const group = { name: "发布", roster, ...(leadOnly && { leadOnly: true as const }) };
  const plan = { teamId, members: ["member-one", "member-two"], group };
  f.manager.saveStateOrUpdateFields(lead, {
    sessionBrief: "secret-guide", workspaceProfile: "manager", sessionMessagePlan: plan,
  });
  expect(f.store.register({
    sessionId: "owner", projectId: "a", createdAt: lead.startedAt,
    source: { origin: "desktop", runtime: "native" },
  })).toBe(true);
  await f.refresh("owner");
  const read = async (projectId = "a") => sessionV3[methods.bots].result.parse(
    await f.service.read(methods.bots, { kind: "group", hostId: f.hostId, projectId, sessionId: "owner" }, f.auth),
  );
  const relay = (sessionId = "member-one", binding = teamId) =>
    f.service.read(methods.bots, {kind:"group", hostId:f.hostId, projectId:"a", sessionId:"owner",
      relayFor:{sessionId, teamId:binding}}, f.auth);
  await expect(relay()).rejects.toThrow();
  const visible = await read();
  expect(visible).toEqual({ hostId: f.hostId, projectId: "a", kind: "group", sessionId: "owner", teamId, group, unavailable: [] });
  expect(JSON.stringify(visible)).not.toMatch(/secret-guide|member-one|member-two/);
  expect(JSON.stringify(await f.list())).not.toMatch(/secret-guide|member-one|member-two/);
  expect(f.store.directory.issuedBotMember("a", "r", "member-one")).toMatchObject({ profile: "writer", teamId });
  expect(f.store.directory.issuedBotMember("b", "r", "member-one")).toBeUndefined();
  await expect(read("b")).rejects.toThrow();
  const peer = f.register("member-one");
  f.manager.saveStateOrUpdateFields(peer, { workspaceProfile: "writer", sessionMessageTeamId: teamId });
  await f.refresh("member-one");
  f.reopen();
  expect((await read())).toMatchObject({ unavailable: [] });
  if (leadOnly) expect(await relay()).toEqual(visible);
  else await expect(relay()).rejects.toThrow();
  await expect(relay("member-one","another")).rejects.toThrow();
  await expect(relay("owner")).rejects.toThrow();
  await expect(relay("member-two")).rejects.toThrow();
  f.hidden.add("member-one");
  await expect(relay()).rejects.toThrow();
  expect(await read()).toMatchObject({ unavailable: ["writer"] });
  f.hidden.clear();
  await f.meta("member-one", { archived: true });
  await expect(relay()).rejects.toThrow();
  expect(await read()).toMatchObject({ unavailable: ["writer"] });
  await f.meta("member-one", { archived: false });
  await f.store.deleteSession("member-one", async () => {
    rmSync(join(f.sessions, "member-one"), { recursive: true, force: true });
  });
  f.reopen();
  expect(await read()).toMatchObject({ unavailable: ["writer"] });
  expect(f.store.directory.issuedBotMember("a", "r", "member-one")).toBeUndefined();
  f.hidden.add("owner");
  await expect(read()).rejects.toThrow();
  f.hidden.clear();
  await f.meta("owner", { team: null });
  await expect(read()).rejects.toThrow();
});

test("a private-first member counts in its team for authorized readers", async () => {
  const f = fixture();
  const teamId = "team.private-first";
  const peer = f.register("writer");
  f.manager.saveStateOrUpdateFields(peer, { workspaceProfile: "writer" });
  await f.refresh("writer");
  await f.meta("writer", { team: { id: teamId, role: "member" } });
  const lead = f.register("owner", "a", false);
  f.manager.saveStateOrUpdateFields(lead, {
    workspaceProfile: "manager",
    sessionMessagePlan: {
      teamId,
      members: ["writer"],
      group: {
        name: "Review", leadOnly: true,
        roster: [
          { profileName: "manager", label: "Manager" },
          { profileName: "writer", label: "Writer" },
        ],
      },
    },
  });
  expect(f.store.register({
    sessionId: "owner", projectId: "a", createdAt: lead.startedAt,
    source: { origin: "desktop", runtime: "native" },
  })).toBe(true);
  await f.refresh("owner");
  const base = { hostId: f.hostId, projectId: "a", sessionId: "owner" };
  const read = () => f.service.read(methods.bots, { ...base, kind: "run" }, f.auth);
  expect(await read()).toMatchObject({ run: { members: [{ state: "idle" }] } });
  const group = (fields = {}) =>
    f.service.read(methods.bots, { ...base, kind: "group", ...fields }, f.auth);
  expect(sessionV3[methods.bots].result.parse(await group())).toMatchObject({ unavailable: [] });
  // Its waiting requests may be asked for. Each one is then proven by its own run.
  const relayFor = { sessionId: "writer", teamId };
  expect(await group({ relayFor })).toMatchObject({ unavailable: [] });
  await expect(group({ relayFor: { ...relayFor, requestId: "r" } })).rejects.toThrow();
  f.hidden.add("writer");
  expect(await read()).toMatchObject({ run: { members: [{ state: "unavailable" }] } });
  expect(await group()).toMatchObject({ unavailable: ["writer"] });
  f.hidden.clear();
  await f.meta("writer", { team: null });
  expect(await read()).toMatchObject({ run: { members: [{ state: "unavailable" }] } });
  expect(await group()).toMatchObject({ unavailable: ["writer"] });
});

test("a refresh alone cannot issue new Bot addresses from a file", async () => {
  const f = fixture();
  const lead = f.register("previously-ordinary");
  f.manager.saveStateOrUpdateFields(lead, {
    workspaceProfile: "manager",
    sessionMessagePlan: {
      teamId: "team.late",
      members: ["not-issued"],
      group: {
        name: "Late",
        roster: [
          { profileName: "manager", label: "Manager" },
          { profileName: "writer", label: "Writer" },
        ],
      },
    },
  });
  await f.refresh("previously-ordinary");
  f.reopen();
  expect(f.store.directory.issuedBotMember("a", "r", "not-issued")).toBeUndefined();
});

test.each(["mobile:phone", "mobile:web", "desktop", "hub:browser"])(
  "%s can guide a running desktop Session without stopping its successor",
  async (principal) => {
    const f = queuedSession("cross-guide");
    const { sessionId } = f.address;
    f.start(sessionId, "started on desktop");
    const calls: string[][] = [];
    const sender = {
      ...f.auth,
      principal,
      interrupt: async (id: string, turn: string) => {
        calls.push([id, turn]);
        return true;
      },
    };
    await f.add("later");
    const input = {
      kind: "enqueue",
      guideRunId: "run",
      item: { id: "now", inputId: "now", text: "now", payload: { text: "now" } },
    };
    await expect(f.edit({ ...input, guideRunId: "old" }, sender)).rejects.toMatchObject({ code: -32012 });
    expect(calls).toEqual([]);
    const guided = await f.edit(input, sender);
    expect(guided.items.map(i => [i.id, i.mine])).toEqual([["now", true], ["later", false]]);
    expect((await f.read()).items[0]?.payload).toBeUndefined();
    await expect(f.edit(input, sender)).rejects.toBeDefined();
    await expect(f.edit({ kind: "claim", mode: "offer", id: "now" }, sender)).rejects.toBeDefined();
    await expect(f.edit({ kind: "claim", mode: "send", id: "now" }, sender)).rejects.toBeDefined();
    expect(calls).toEqual([[sessionId, "run"]]);
  },
);

test("concurrent guides of the same revision interrupt once and preserve ordered input", async () => {
  const f = queuedSession("queue-guide");
  const { sessionId } = f.address;
  f.start(sessionId, "desktop");
  let interrupts = 0;
  const phone = {
    ...f.auth, principal: "mobile:phone",
    interrupt: async () => { interrupts++; return true; },
  };
  for (const id of ["a", "b"]) await f.edit({
    kind: "enqueue", item: { id, inputId: id, text: id, payload: { text: id, permissionMode: "plan" } },
  }, phone);
  const { generation, version: expected } = await f.read(phone);
  const action = { kind: "guide", expectedRunId: "run", generation, expected };
  await expect(f.request(action, { ...phone, principal: "mobile:web" })).rejects.toBeDefined();
  const results = await Promise.allSettled(Array.from({ length: 32 }, () => f.request(action, phone)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(interrupts).toBe(1);
  f.reopen();
  await f.add("later", phone);
  expect((await f.read(phone)).items).toMatchObject([
    { id: "a", text: "a\n\nb", payload: { text: "a\n\nb", permissionMode: "plan" } },
    { id: "later", text: "later" },
  ]);
});

test("an input combined into another by a guide follows that input's receipt", async () => {
  const f = queuedSession("merged-receipt");
  f.start(f.address.sessionId, "desktop");
  f.auth.interrupt = async () => true;
  const receipt = (id: string, principal = f.auth.principal) => {
    const key = { ...f.address, projectId: "a", inputId: id, operationId: id };
    return f.store.inputReservation(key, ["r"], principal);
  };
  for (const id of ["a", "b"]) await f.add(id);
  expect(receipt("b")?.kind).toBe("missing");
  await f.edit({ kind: "guide", expectedRunId: "run" });
  expect((await f.read()).items.map((i) => i.id)).toEqual(["a"]);
  // B will run as part of A. "missing" would invite its sender to send it again.
  expect(receipt("b")).toMatchObject({ kind: "existing", turnId: null, rejection: null });
  expect(receipt("b", "someone-else")?.kind).toBe("conflict");
  // The target itself is still answered from the queue, as before.
  expect(receipt("a")?.kind).toBe("missing");
  // A second guide can fold the survivor again.
  await f.edit({ kind: "enqueue", guideRunId: "run", item: { id: "c", inputId: "c", text: "c" } })
    .catch(() => undefined);
  f.reopen();
  expect(receipt("b")).toMatchObject({ kind: "existing", turnId: null, rejection: null });
  const key = { ...f.address, projectId: "a", inputId: "a", operationId: "a" };
  const claim = f.db.get<{ entries: string }>(
    "SELECT entries FROM session_turn_queue WHERE sessionId=?", [f.address.sessionId],
  );
  expect(JSON.parse(claim!.entries)).toHaveLength(1);
  f.db.run(
    "INSERT INTO session_inputs SELECT sessionId, 'a', 'a', ?, 'd', 'token-a', incarnation, 'turn-a', NULL FROM registered_sessions WHERE sessionId=?",
    [f.auth.principal, key.sessionId],
  );
  expect((await f.read()).items).toEqual([]);
  expect(receipt("b")).toMatchObject({ kind: "existing", turnId: "turn-a" });
});

test("a combined input is missing again once its queued message was removed", async () => {
  const f = queuedSession("merged-removed");
  f.start(f.address.sessionId, "desktop");
  f.auth.interrupt = async () => true;
  for (const id of ["a", "b"]) await f.add(id);
  await f.edit({ kind: "guide", expectedRunId: "run" });
  await f.edit({ kind: "cancel", id: "a" });
  const key = { ...f.address, projectId: "a", inputId: "b", operationId: "b" };
  expect(f.store.inputReservation(key, ["r"], f.auth.principal)?.kind).toBe("missing");
});

test("a combined input follows a rejected message that was sent again under a new key", async () => {
  const f = queuedSession("merged-retry");
  f.start(f.address.sessionId, "desktop");
  f.auth.interrupt = async () => true;
  for (const id of ["a", "b"]) await f.add(id);
  await f.edit({ kind: "guide", expectedRunId: "run" });
  f.db.run(
    "INSERT INTO session_inputs SELECT sessionId, 'a', 'a', ?, 'd', 'token-a', incarnation, NULL, 'refused' FROM registered_sessions WHERE sessionId=?",
    [f.auth.principal, f.address.sessionId],
  );
  const key = { ...f.address, projectId: "a", inputId: "b", operationId: "b" };
  const receipt = () => f.store.inputReservation(key, ["r"], f.auth.principal);
  expect((await f.read()).items).toMatchObject([{ id: "a", status: "rejected" }]);
  expect(receipt()).toMatchObject({ kind: "existing", rejection: "refused" });
  await f.edit({ kind: "retry", id: "a" });
  expect(receipt()).toMatchObject({ kind: "existing", turnId: null, rejection: null });
});

test("guide waits for unread evidence before merging an offered desktop message", async () => {
  const f = queuedSession("offer-guide");
  const { sessionId } = f.address;
  f.start(sessionId, "web");
  f.auth.interrupt = async () => true;
  await f.add("a");
  await f.add("b");
  await f.edit({ kind: "claim", id: "a", mode: "offer" });
  await f.edit({ kind: "guide", expectedRunId: "run" });
  expect((await f.read()).items).toHaveLength(2);
  await f.service.decideQueue(sessionId, { unread: [{ id: "a", clientMessageId: "a" }] });
  expect((await f.read()).items).toMatchObject([{ text: "a\n\nb", status: "queued" }]);
});

test("guide never combines a consent, another sender, paused work or an unknown delivery", async () => {
  const f = queuedSession("blocked-guide");
  f.start(f.address.sessionId, "desktop");
  let interrupts = 0;
  f.auth.interrupt = async () => { interrupts++; return true; };
  const guide = { kind: "guide", expectedRunId: "run" };
  await f.add("a");
  await f.edit({ kind: "pause" });
  await expect(f.edit(guide)).rejects.toBeDefined();
  await f.edit({ kind: "resume" });
  await f.add("b", { ...f.auth, principal: "mobile:web" });
  await expect(f.edit(guide)).rejects.toBeDefined();
  await f.edit({ kind: "cancel", id: "b" });
  const { generation, token } = await f.edit({ kind: "claim", id: "a", mode: "offer" });
  await f.request({ generation, token, kind: "resolve", id: "a", outcome: "unconfirmed" });
  await expect(f.edit(guide)).rejects.toBeDefined();
  await f.edit({ kind: "cancel", id: "a" });
  f.state.pendingQuestions = 1;
  await f.add("c");
  await expect(f.edit(guide)).rejects.toBeDefined();
  expect(interrupts).toBe(0);
});

test("a guide never reassigns a phone upload or changes a queued permission", async () => {
  const f = queuedSession("phone-upload-guide");
  f.start(f.address.sessionId, "desktop");
  let interrupts = 0;
  const device = { ...f.auth, principal: "mobile:device",
    interrupt: async () => { interrupts++; return true; } };
  const add = (id: string, payload: object) => f.edit({
    kind: "enqueue", item: { id, inputId: id, text: id, payload: { text: id, ...payload } },
  }, device);
  const guide = { kind: "guide", expectedRunId: "run" };
  await add("a", { permissionMode: "plan" });
  await add("b", { permissionMode: "default" });
  await expect(f.edit(guide, device)).rejects.toMatchObject({ code: -32602 });
  await f.edit({ kind: "cancel", id: "b" }, device);
  const before = await add("file", {
    permissionMode: "plan", attachments: [{ transport: "upload", uploadId: "one" }],
  });
  await expect(f.edit(guide, device)).rejects.toMatchObject({ code: -32602 });
  expect(await f.read(device)).toEqual(before);
  expect(interrupts).toBe(0);
});

test("guide keeps the same Bot team on every input or leaves the queue untouched", async () => {
  const f = queuedSession("bot-guide");
  f.start(f.address.sessionId, "desktop");
  let interrupts = 0;
  const sender = { ...f.auth, principal: "mobile:web",
    interrupt: async () => { interrupts++; return true; } };
  const add = (id: string, teamId?: string) => f.edit({
    kind: "enqueue", item: {
      id, inputId: id, text: id, payload: { text: id, ...(teamId && { bot: { kind: "reply", teamId } }) },
    },
  }, sender);
  const guide = { kind: "guide", expectedRunId: "run" };
  await add("a", "team.one");
  for (const [id, team] of [["b", "team.two"], ["c", undefined]] as const) {
    const before = await add(id, team);
    await expect(f.edit(guide, sender)).rejects.toMatchObject({ code: -32602 });
    expect(await f.read(sender)).toEqual(before);
    await f.edit({ kind: "cancel", id }, sender);
  }
  expect(interrupts).toBe(0);
  await add("d", "team.one");
  const { items } = await f.edit(guide, sender);
  expect(items).toMatchObject([{
    inputId: "a", text: "a\n\nd", payload: { text: "a\n\nd", bot: { kind: "reply", teamId: "team.one" } },
  }]);
  expect(interrupts).toBe(1);
});

test("Hub combines task, displayed text and upload order while keeping the original receipt key", async () => {
  const f = queuedSession("hub-guide");
  f.start(f.address.sessionId, "browser");
  const hub = { ...f.auth, principal: "hub:me", interrupt: async () => true };
  for (const id of ["a", "b"]) await f.edit({
    kind: "enqueue", item: {
      id, inputId: id, text: id, payload: { task: id, displayText: id, uploadIds: [id] },
    },
  }, hub);
  const { items } = await f.edit({ kind: "guide", expectedRunId: "run" }, hub);
  expect(items).toMatchObject([{
    inputId: "a", text: "a\n\nb", payload: { task: "a\n\nb", displayText: "a\n\nb", uploadIds: ["a", "b"] },
  }]);
});

test("a lost interrupt reply leaves one recoverable input and cannot trigger a second stop", async () => {
  const f = queuedSession("guide-lost");
  f.start(f.address.sessionId, "desktop");
  let interrupts = 0;
  f.auth.interrupt = async () => { interrupts++; throw Error("lost reply"); };
  const action = { kind: "enqueue", item: { id: "next", inputId: "next", text: "next" }, guideRunId: "run" };
  await expect(f.edit(action)).rejects.toThrow("lost reply");
  f.reopen();
  await expect(f.edit(action)).rejects.toBeDefined();
  expect((await f.read()).items).toMatchObject([{ id: "next", status: "queued" }]);
  expect(interrupts).toBe(1);
});

/** A desktop Session whose dispatcher can hand messages to the turn that is running. */
function runningQueue(append: NonNullable<QueueDispatchPort["append"]>) {
  const f = queuedSession("running");
  const host = new AbortController();
  const sender = {
    ...f.auth,
    dispatchId: "desktop",
    hostClaim: true as const,
    connection: host.signal,
  };
  const owner = { ...f.auth, dispatchId: "desktop" };
  const state = { runId: "run" as string | undefined, sent: [] as string[] };
  const dispatcher = () =>
    new SessionQueueDispatcher({
      heads: () => f.service.dispatchHeads(),
      authorize: async () => ({
        queue: async (action) =>
          sessionV3[methods.queue].result.parse(
            await f.service.read(methods.queue, { ...f.address, action, waitInfo: 1 }, sender),
          ),
        running: () => state.runId,
        append,
        async submit(item) {
          state.sent.push(item.inputId);
          return "accepted";
        },
      }),
    });
  const add = async (id: string, extra: object = { deliver: "current" }) =>
    f.request(
      {
        kind: "enqueue",
        generation: (await f.read()).generation,
        item: { id, inputId: id, text: id },
        ...extra,
      },
      owner,
    );
  const shown = async () =>
    sessionV3[methods.queue].result.parse(
      await f.service.read(
        methods.queue,
        { ...f.address, action: { kind: "read" }, waitInfo: 1 },
        owner,
      ),
    );
  const pass = async (service: SessionQueueDispatcher) => {
    for (const head of await f.service.dispatchHeads()) await service.dispatch(head).catch(() => {});
  };
  return { f, host, state, dispatcher, add, shown, pass };
}

test("the running turn gets each message once, in order, and one for a later turn holds the rest", async () => {
  const offered: [string, boolean][] = [];
  const q = runningQueue(async ({ id }, _run, queueOnly) => {
    offered.push([id, queueOnly]);
    return queueOnly ? "queued" : "pending";
  });
  await q.add("a");
  await q.add("b");
  await q.add("later", {});
  await q.add("c");
  const service = q.dispatcher();
  await q.pass(service);
  await q.pass(service);
  expect(offered).toEqual([
    ["a", false],
    ["b", false],
    ["later", true],
    ["c", true],
  ]);
  expect((await q.shown()).items.map(({ id, status, wait }) => [id, status, wait])).toEqual([
    ["a", "unconfirmed", "insert"],
    ["b", "unconfirmed", "insert"],
    ["later", "queued", undefined],
    ["c", "queued", undefined],
  ]);
  // Without asking, an older client is told nothing it does not know.
  expect(JSON.stringify(await q.f.read())).not.toMatch(/"wait"|"deliver"/);
  // The turn ends without reading "b": it goes first as a turn of its own.
  await q.f.service.decideQueue("running", { unread: [{ id: "b", clientMessageId: "b" }] });
  q.state.runId = undefined;
  await q.pass(service);
  expect(q.state.sent).toEqual([]);
  await q.f.edit({ kind: "cancel", id: "a" }).catch(() => {});
  service.close();
});

test.each(["unknown", "stale", "unsupported", "inserted"] as const)(
  "a turn that answers %s neither loses nor repeats the message",
  async (answer) => {
    let offers = 0;
    const q = runningQueue(async () => {
      offers++;
      return answer;
    });
    await q.add("a");
    const service = q.dispatcher();
    await q.pass(service);
    await q.pass(service);
    expect(offers).toBe(1);
    const left = (await q.shown()).items.map((item) => item.status);
    expect(left).toEqual(answer === "inserted" ? [] : [answer === "unknown" ? "unconfirmed" : "queued"]);
    q.state.runId = undefined;
    await q.pass(service);
    expect(q.state.sent).toEqual(answer === "stale" || answer === "unsupported" ? ["a"] : []);
    service.close();
  },
);

test("a Host that stops between the claim and the answer never delivers the message again", async () => {
  let lost!: () => void;
  const q = runningQueue(() => new Promise((_, reject) => (lost = () => reject(Error("gone")))));
  await q.add("a");
  const service = q.dispatcher();
  const passing = q.pass(service);
  while (!lost) await new Promise((resolve) => setTimeout(resolve, 1));
  q.host.abort();
  q.f.reopen();
  expect((await q.shown()).items[0]).toMatchObject({ status: "unconfirmed", removable: true });
  const next = q.dispatcher();
  await q.pass(next);
  q.state.runId = undefined;
  await q.pass(next);
  expect(q.state.sent).toEqual([]);
  lost();
  await passing;
  next.close();
  service.close();
});

test("a message taken back from the running turn leaves the queue, and only that one", async () => {
  const q = runningQueue(async () => "pending");
  await q.add("a");
  await q.add("b");
  const service = q.dispatcher();
  await q.pass(service);
  await q.f.service.decideQueue("running", { withdrawn: "other" });
  await q.f.service.decideQueue("running", { withdrawn: "a" });
  expect((await q.shown()).items.map((item) => item.id)).toEqual(["b"]);
  // A turn that broke off says nothing about what it held. After a while the person decides.
  q.state.runId = undefined;
  for (let n = 0; n < 5; n++) await service.scan();
  expect((await q.shown()).items[0]).toMatchObject({ status: "unconfirmed", removable: true });
  service.close();
});

test("a message stored before the Host sent them is adopted by its own sender's next read", async () => {
  const f = queuedSession("adopted");
  await f.add("old");
  expect(await f.service.dispatchHeads()).toEqual([]);
  await f.read({ ...f.auth, principal: "mobile:other", dispatchId: "mobile:other" });
  expect(await f.service.dispatchHeads()).toEqual([]);
  await f.read({ ...f.auth, dispatchId: "desktop" });
  expect(await f.service.dispatchHeads()).toMatchObject([{ dispatchId: "desktop" }]);
});

function offlineQueue(principal: string) {
  const f = queuedSession("offline-queue");
  const device = new AbortController();
  const owner = { ...f.auth, principal, dispatchId: "original", connection: device.signal };
  const sender = { ...f.auth, principal, dispatchId: "original", hostClaim: true as const };
  const calls: string[] = [];
  const dispatcher = (send?: (id: string, token: string) => Promise<"accepted" | "unknown">) =>
    new SessionQueueDispatcher({
      heads: () => f.service.dispatchHeads(),
      async authorize() {
        return {
          queue: action => f.request(action, sender),
          async submit(item, _, token) {
            calls.push(item.inputId);
            if (send) return send(item.inputId, token);
            const key = { ...f.address, projectId: "a", operationId: item.inputId, inputId: item.inputId };
            const held = f.store.inputReservation(key, ["r"], principal, "digest", true,
              undefined, undefined, undefined, undefined, undefined, token);
            if (held?.kind !== "reserved") throw Error("no reservation");
            f.store.rememberInput(key, held.token, "offline-" + item.inputId);
            return "accepted";
          },
        };
      },
    });
  return { f, owner, sender, device, dispatcher, calls };
}

test.each(["mobile:phone", "mobile:browser", "desktop", "hub:alice"])(
  "the Host takes over %s after disconnect and storage reopen, once across 32 competing claims",
  async principal => {
    const { f, owner, device, dispatcher, calls } = offlineQueue(principal);
    await f.add("offline", owner);
    await f.add("second", owner);
    const view = await f.service.read(methods.queue, {
      ...f.address, action: { kind: "read" }, dispatchInfo: 1,
    }, f.auth);
    expect(view).toMatchObject({ dispatchInfo: 1, hostDispatch: true });
    expect(JSON.stringify(view)).not.toContain("original");
    await expect(f.edit({ kind: "claim", mode: "send", id: "offline" }, owner)).rejects.toBeDefined();
    const key = { ...f.address, inputId: "offline", operationId: "offline", projectId: "a" };
    expect(f.store.inputReservation(key, ["r"], principal, "digest")).toMatchObject({ kind: "conflict" });
    device.abort();
    f.reopen();
    const [head] = await f.service.dispatchHeads();
    expect(head).toMatchObject({ dispatchId: "original", principal });
    expect(JSON.stringify(head)).not.toContain("payload");
    const attempts = await Promise.allSettled(
      Array.from({ length: 32 }, () => dispatcher().dispatch(head!)),
    );
    expect(attempts.some(r => r.status === "fulfilled")).toBe(true);
    expect(calls).toEqual(["offline"]);
    await dispatcher().dispatch(head!);
    expect(calls).toEqual(["offline"]);
    const [next] = await f.service.dispatchHeads();
    await dispatcher().dispatch(next!);
    expect(calls).toEqual(["offline", "second"]);
    expect((await f.read()).items).toEqual([]);
    expect(await f.service.dispatchHeads()).toEqual([]);
  },
);

test("an offline queue honors pause, questions, revocation and the original grant", async () => {
  const { f, owner, sender, device, dispatcher, calls } = offlineQueue("mobile:phone");
  await f.add("saved", owner);
  device.abort();
  await f.edit({ kind: "pause" });
  expect(await f.service.dispatchHeads()).toEqual([]);
  await f.edit({ kind: "resume" });
  const [head] = await f.service.dispatchHeads();
  f.state.pendingQuestions = 1;
  await expect(dispatcher().dispatch(head!)).rejects.toBeDefined();
  f.state.pendingQuestions = 0;
  f.state.allowWrite = false;
  await expect(dispatcher().dispatch(head!)).rejects.toBeDefined();
  f.state.allowWrite = true;
  sender.dispatchId = "replacement";
  await expect(dispatcher().dispatch(head!)).rejects.toBeDefined();
  expect(calls).toEqual([]);
  expect((await f.read()).items).toMatchObject([{ id: "saved", status: "queued" }]);
  sender.dispatchId = "original";
  await dispatcher().dispatch(head!);
  expect(calls).toEqual(["saved"]);
});

test("a lost offline handoff waits for a late receipt without automatic replay", async () => {
  const { f, owner, device, dispatcher, calls } = offlineQueue("mobile:web");
  await f.add("lost", owner);
  device.abort();
  const [head] = await f.service.dispatchHeads();
  const key = { ...f.address, projectId: "a", inputId: "lost", operationId: "lost" };
  let token = "";
  await expect(dispatcher(async (_, claim) => {
    const held = f.store.inputReservation(key, ["r"], owner.principal, "digest", true,
      undefined, undefined, undefined, undefined, undefined, claim);
    if (held?.kind !== "reserved") throw Error("no reservation");
    token = held.token;
    throw Error("lost reply");
  }).dispatch(head!)).rejects.toThrow("lost reply");
  f.reopen();
  expect(await f.service.dispatchHeads()).toEqual([]);
  expect((await f.read()).items[0]?.status).toBe("unconfirmed");
  f.store.rememberInput(key, token, "late");
  const [late] = await f.service.dispatchHeads();
  await dispatcher().dispatch(late!);
  expect((await f.read()).items).toEqual([]);
  expect(calls).toEqual(["lost"]);
});
