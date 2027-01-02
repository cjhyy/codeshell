import { afterEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { historyAttachmentInput } from "@cjhyy/code-shell-core/internal";
import { openStateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { stageFileBytes } from "@cjhyy/code-shell-server/storage";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { mobileSessionCommandAuthority } from "../mobile-remote/output-recovery-authority.js";
import { getProjectStore } from "../project-store.js";
import { HostPortAuthority, HostRevokedError, HostSessionAuthority } from "./authority.js";
import { sessionV2Methods, type SessionV2Storage } from "./session-v2-methods.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function fixture(register = true) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "registered-history-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "main");
  const other = join(base, "other");
  const worktree = join(base, "worktree");
  for (const path of [main, other, worktree]) mkdirSync(path);
  const store = getProjectStore();
  const { id: projectId, primaryRootId: rootId } = await store.createFromPath(main);
  cleanup.push(() => store.remove(projectId));
  const { project } = await store.addRoot(projectId, other);
  const grant = {
    id: projectId,
    revision: project.revision,
    name: project.name,
    roots: project.roots.map(({ id, path }) => ({ id, path, identity: "mount-" + id })),
  };
  const manager = new SessionManager();
  const { state } = manager.create(main, "fixture", "fixture");
  const { sessionId, startedAt: createdAt } = state;
  const sessions = manager.getStorageDir();
  cleanup.push(() => rmSync(join(sessions, sessionId), { recursive: true, force: true }));
  manager.saveStateOrUpdateFields(state, {
    project: { projectId, mainRootId: rootId },
    sessionV2CreatedAt: createdAt,
  });
  const directory = new SessionV2Directory(join(base, "directory"), sessions);
  cleanup.push(() => directory.close());
  const registration = { sessionId, projectId, createdAt };
  if (register) expect(directory.register(registration)).toBe(true);
  const input = { hostId: directory.hostId, sessionId };
  const scope = { ...input, projectId };
  const identity = () => directory.historyIdentity(scope, [rootId], main);
  const identities: Parameters<SessionV2Directory["historyIdentity"]>[] = [];
  let legacyCalls = 0;
  const forbidden = async (): Promise<never> => {
    legacyCalls++;
    throw new Error("不应进入旧读、恢复或输入");
  };
  const storage: SessionV2Storage = {
    hostId: async () => directory.hostId,
    registeredProject: async (id) => directory.registeredProject(id) ?? null,
    historyIdentity: async (...args) => {
      identities.push(args);
      return directory.historyIdentity(...args);
    },
    list: forbidden,
    item: forbidden,
    output: forbidden,
    attachment: forbidden,
    recoverMobileProject: forbidden,
    inputReservation: forbidden,
    inputEvidence: forbidden,
  };
  const fence = new OutputHistoryFence();
  const sessionsAuthority = new HostSessionAuthority();
  const port = new HostPortAuthority(
    { webContentsId: 1, frameToken: "frame", frameGeneration: 1, windowKind: "workbench" },
    sessionsAuthority,
  );
  const access = { visible: true, live: true, trusted: true, watchers: 0, opened: 0 };
  const projects = async () => [structuredClone(grant)];
  const capture = async (
    target: { sessionId: string; projectId: string },
    requireUnarchived = false,
  ) => {
    const captured = await mobileSessionCommandAuthority(target.sessionId, requireUnarchived);
    if (target.projectId !== captured.projectId) throw new HostRevokedError();
    return {
      ...captured,
      assertCurrent() {
        try {
          captured.assertCurrent();
        } catch {
          throw new HostRevokedError();
        }
      },
    };
  };
  const methods = sessionV2Methods(
    storage,
    projects,
    (_ctx, id) => access.visible && sessionsAuthority.allowsSessionV2Read(id),
    fence,
    () => sessionsAuthority.sessionV2VisibilityRevision(),
    () => {
      access.opened++;
      access.watchers++;
      return {
        assertCurrent() {
          if (!access.trusted) throw new HostRevokedError();
        },
        release() {
          access.watchers--;
        },
      };
    },
    capture,
    forbidden,
  );
  const desktop = () => {
    const ctx = port.captureHistoryRead(sessionId, "session-v2");
    cleanup.push(() => ctx.release?.());
    return methods.desktopHistoryAuthority(ctx);
  };
  const mobile = (device = "a") => ({
    key: "mobile:" + device,
    principal: "mobile:" + device,
    projects,
    capture,
    visible: () => access.visible,
    assertCurrent() {
      if (!access.live) throw new HostRevokedError();
    },
  });
  function switchTo(cwd: string) {
    manager.setSessionWorkspace(
      sessionId,
      cwd === main
        ? { root: main, kind: "main" }
        : {
            root: cwd,
            kind: "worktree",
            worktree: { path: cwd, branch: "fixture", baseRef: "main", createdBy: "codeshell" },
          },
    );
  }
  cleanup.push(() => {
    expect(legacyCalls).toBe(0);
    expect(access.watchers).toBe(0);
  });
  return {
    base,
    main,
    other,
    worktree,
    rootId,
    grant,
    manager,
    sessions,
    directory,
    registration,
    input,
    scope,
    identity,
    identities,
    storage,
    access,
    methods,
    desktop,
    mobile,
    switchTo,
    fence,
    sessionsAuthority,
    port,
  };
}

test("私有存储线程按单个主根返回登记身份，工作树执行路径不能代替主根", async () => {
  const f = await fixture();
  const taskInboxDirectory = join(f.base, "task-inbox");
  mkdirSync(taskInboxDirectory);
  const db = await openStateStorage(f.sessions, {
    workerUrl: new URL("../task-inbox/task-storage-worker.ts", import.meta.url),
    readerUrl: new URL("./storage-reader.ts", import.meta.url),
    workerConfig: { taskInboxDirectory, historyDirectory: join(f.base, "history") },
  });
  try {
    const hostId = await db.request<string>("session-v2/hostId");
    const scope = { ...f.scope, hostId };
    expect(await db.request<boolean>("session-v2/register", f.registration)).toBe(true);
    f.switchTo(f.worktree);
    const read = (path: string) =>
      db.request<string>("session-v2/historyIdentity", [scope, [f.rootId], path]);
    expect(await read(f.main)).toBe(f.identity());
    expect(await read(f.worktree)).toBeNull();
  } finally {
    await db.close();
  }
});

test("私有存储线程的设置与元数据写入核验登记和主根，按操作号重放", async () => {
  const f = await fixture();
  const taskInboxDirectory = join(f.base, "task-inbox");
  mkdirSync(taskInboxDirectory);
  const db = await openStateStorage(f.sessions, {
    workerUrl: new URL("../task-inbox/task-storage-worker.ts", import.meta.url),
    readerUrl: new URL("./storage-reader.ts", import.meta.url),
    workerConfig: { taskInboxDirectory, historyDirectory: join(f.base, "history") },
  });
  try {
    const hostId = await db.request<string>("session-v2/hostId");
    const { sessionId, projectId } = f.scope;
    const key = (operationId: string) => ({ hostId, sessionId, operationId });
    const access = { principal: "desktop:fixture", rootIds: [f.rootId], cwd: f.main };
    const record = (rootIds = [f.rootId]) =>
      db.request<{ directoryVersion: number; revision: string }>("session-v2/sessionRecord", [
        { hostId, sessionId },
        rootIds,
        f.main,
      ]);
    // Not registered in the worker's own directory yet: nothing to read or write.
    expect(await record()).toBeNull();
    expect(
      await db.request("session-v2/updateSettings", [key("early"), { model: "m" }, access]),
    ).toBeNull();
    expect(
      await db.request<boolean>("session-v2/register", {
        ...f.registration,
        source: { runtime: "native", origin: "desktop" },
      }),
    ).toBe(true);
    const before = await record();

    const patch = { permission: "plan", model: "model-1", effort: "high" };
    const written = {
      kind: "committed",
      directoryVersion: before!.directoryVersion + 1,
      value: patch,
    };
    expect(await db.request("session-v2/updateSettings", [key("op"), patch, access])).toEqual({
      ...written,
      changed: true,
      replayed: false,
    });
    expect(await db.request("session-v2/updateSettings", [key("op"), patch, access])).toEqual({
      ...written,
      changed: false,
      replayed: true,
    });
    // Another device changed the row while the computer was confirming.
    expect(await db.request("session-v2/updateSettings", [
      key("late-confirm"), { permission: "bypassPermissions" }, access, before!.revision,
    ])).toEqual({ kind: "changed" });
    expect(
      await db.request("session-v2/updateSettings", [key("op"), { model: null }, access]),
    ).toEqual({ kind: "conflict" });
    expect(
      await db.request("session-v2/updateMeta", [
        key("op"),
        { customTitle: "Named", pinned: true },
        access,
      ]),
    ).toMatchObject({ kind: "committed", changed: true, value: { customTitle: "Named" } });
    expect(await record()).toMatchObject({
      projectId,
      directoryVersion: before!.directoryVersion + 2,
      settings: patch,
      meta: { customTitle: "Named", pinnedAt: expect.any(Number) },
      source: { runtime: "native", origin: "desktop" },
    });
    // A writer without the Session's main root, or under a worktree path, is refused.
    for (const denied of [
      { ...access, rootIds: [] },
      { ...access, rootIds: ["another-root"] },
      { ...access, cwd: f.worktree },
    ])
      expect(
        await db.request("session-v2/updateMeta", [key("denied"), { archived: true }, denied]),
      ).toBeNull();
    expect(await record(["another-root"])).toBeNull();
  } finally {
    await db.close();
  }
});

test("桌面与手机按主根验证同一登记，范围稳定且隔离设备与工作区，归档后仍可读取", async () => {
  const f = await fixture();
  const identity = f.identity()!;
  expect(identity).toBeTruthy();
  f.manager.setSessionArchived(f.input.sessionId, 1234);
  const read = (authority = f.desktop(), cwd = f.main) =>
    f.methods.withRegisteredHistory(f.input, authority, async (context, local) => {
      expect(context).toEqual({
        ...f.input,
        access: expect.any(String),
        expectedCoverageIdentity: identity,
      });
      expect(local.cwd).toBe(cwd);
      // Only the folder this Session belongs to, not every folder of its project.
      expect(f.access.watchers).toBe(1);
      await local.assertCurrent();
      return context.access;
    });
  const main = await read();
  expect(main).toMatch(/^[0-9a-f]{64}$/);
  expect(await read()).toBe(main);
  const phone = await read(f.mobile());
  expect(await read(f.mobile())).toBe(phone);
  f.switchTo(f.worktree);
  expect(f.manager.readSessionState(f.input.sessionId)?.cwd).toBe(f.main);
  expect(f.directory.historyIdentity(f.scope, [f.rootId], f.worktree)).toBeNull();
  const scopes = [
    main,
    phone,
    await read(f.desktop(), f.worktree),
    await read(f.mobile(), f.worktree),
    await read(f.mobile("b"), f.worktree),
  ];
  expect(new Set(scopes).size).toBe(scopes.length);
  for (const args of f.identities) expect(args).toEqual([f.scope, [f.rootId], f.main]);
  expect(f.methods.reads.has("session-v2/historyIdentity")).toBe(false);
  expect(f.methods.reads.has("withRegisteredHistory")).toBe(false);
  expect(f.methods.reads.has("mobileAttachmentV3")).toBe(false);
});

async function attachment() {
  const f = await fixture();
  f.switchTo(f.worktree);
  const bytes = Buffer.from("合成附件内容\0");
  const { sessionId } = f.input;
  const staged = await stageFileBytes({
    sessionId,
    cwd: f.worktree,
    bytes,
    origin: "picker",
    name: "样本.txt",
    mime: "text/plain",
  });
  const file = historyAttachmentInput([staged], sessionId, "")!.files[0]!;
  const address = { ...f.input, turnId: "turn", itemId: "item", attachmentId: staged.id };
  const controller = new AbortController();
  const read = (
    locate: Parameters<typeof f.methods.mobileAttachmentV3>[3],
    input: unknown = address,
  ) => f.methods.mobileAttachmentV3(input, f.mobile(), controller.signal, locate);
  return { ...f, bytes, staged, file, address, controller, read };
}

test("附件定位只收到可信投影上下文与严格地址，文件只从当前工作树读取", async () => {
  const f = await attachment();
  const locate: Parameters<typeof f.methods.mobileAttachmentV3>[3] = async (context, address) => {
    expect(context).toEqual({
      ...f.input,
      access: expect.any(String),
      expectedCoverageIdentity: f.identity()!,
    });
    expect(address).toEqual(f.address);
    return { status: "ok", file: f.file };
  };
  expect(await f.read(locate)).toEqual({
    status: "ok",
    name: "样本.txt",
    mime: "text/plain",
    bytes: f.bytes,
  });
  f.switchTo(f.main);
  expect(await f.read(locate)).toEqual({ status: "unavailable" });
});

test("可恢复的会话和首条输入草稿都不能读，连工作区也不尝试捕获", async () => {
  const f = await fixture(false);
  const root = { rootId: f.rootId, identity: "draft-root" };
  const draft = { ...f.scope, sessionId: "draft" };
  expect(
    f.directory.inputReservation(
      { ...draft, operationId: "op", inputId: "input" },
      [f.rootId],
      "mobile:a",
      "digest",
      true,
      root,
      [root],
    )?.kind,
  ).toBe("reserved");
  let calls = 0;
  const fail = async (): Promise<never> => {
    calls++;
    throw new Error("越过登记检查");
  };
  for (const sessionId of [f.input.sessionId, draft.sessionId, "missing"]) {
    await rejects(
      f.methods.withRegisteredHistory(
        { ...f.input, sessionId },
        { ...f.mobile(), capture: fail },
        fail,
      ),
      HostRevokedError,
    );
    expect(f.directory.registeredProject(sessionId)).toBeUndefined();
  }
  expect(calls).toBe(0);
});

test("拒绝错误 Host、越权项目、空根、错误安装路径、缺少工作区信息或缺少登记校验", async () => {
  const f = await fixture();
  const { methods, input, storage, grant } = f;
  const authority = f.mobile();
  type Authority = Parameters<typeof methods.withRegisteredHistory>[1];
  let calls = 0;
  const refuse = async (auth: Authority, address = input) => {
    await rejects(
      methods.withRegisteredHistory(address, auth, async () => ++calls),
      HostRevokedError,
    );
  };
  await refuse(authority, { ...input, hostId: "other" });
  await refuse({ ...authority, projects: async () => [] });
  await refuse({ ...authority, projects: async () => [{ ...grant, id: "another" }] });
  await refuse({ ...authority, projects: async () => [{ ...grant, roots: [] }] });
  await refuse({ ...authority, projects: async () => [{ ...grant, roots: grant.roots.slice(1) }] });
  await refuse({
    ...authority,
    projects: async () => [
      { ...grant, roots: grant.roots.map((root) => ({ ...root, path: f.other })) },
    ],
  });
  await refuse({ ...authority, capture: undefined });
  await refuse({ ...authority, capture: async () => ({ cwd: f.main, assertCurrent() {} }) });
  expect(f.identities).toHaveLength(0);
  const capture = await authority.capture(f.scope);
  await refuse({
    ...authority,
    capture: async () => ({ ...capture, rootId: grant.roots[1]!.id, mainRoot: f.other }),
  });
  expect(f.identities[0]).toEqual([f.scope, [grant.roots[1]!.id], f.other]);
  storage.historyIdentity = async () => null;
  await refuse(authority);
  storage.historyIdentity = async () => "";
  await refuse(authority);
  delete storage.historyIdentity;
  await refuse(authority);
  expect(calls).toBe(0);
});

test("安装路径允许祖先别名，可信范围忽略输入伪造的字段，项目改名不改变范围，文件夹被替换才改变", async () => {
  const f = await fixture();
  const alias = join(f.base, "alias");
  symlinkSync(f.base, alias, "dir");
  f.grant.roots[0]!.path = join(alias, "main");
  const read = (input = f.input) =>
    f.methods.withRegisteredHistory(input, f.mobile(), async (context) => context);
  const original = await read();
  const extra = {
    ...f.input,
    projectId: "other",
    access: "client",
    expectedCoverageIdentity: "client",
    cwd: alias,
  };
  expect(await read(extra)).toEqual(original);
  expect(f.identity()).toBe(original.expectedCoverageIdentity);
  expect(original.access).not.toBe("client");
  Object.assign(f.grant, { revision: f.grant.revision + 1, name: "Renamed" });
  f.grant.roots[1]!.identity = "replaced";
  expect(await read()).toEqual(original);
  f.grant.roots[0]!.identity = "replaced";
  expect((await read()).access).not.toBe(original.access);
});

test("两端在投影前及交付时都复查可见性，包括登记查询和项目复核期间的变化", async () => {
  const f = await fixture();
  const { methods, input, access, storage } = f;
  let calls = 0;
  const read = (authority: Parameters<typeof methods.withRegisteredHistory>[1]) =>
    methods.withRegisteredHistory(input, authority, async () => ++calls);
  const identity = storage.historyIdentity!;
  for (const auth of [f.desktop(), f.mobile()]) {
    access.visible = false;
    await rejects(read(auth), HostRevokedError);
    access.visible = true;
    storage.historyIdentity = async (...args) => {
      const result = await identity(...args);
      access.visible = false;
      return result;
    };
    await rejects(read(auth), HostRevokedError);
    expect(access.watchers).toBe(0);
    access.visible = true;
  }
  expect(calls).toBe(0);
  storage.historyIdentity = identity;
  const mobile = f.mobile();
  await rejects(
    read({
      ...mobile,
      projects: async () => {
        if (calls) access.visible = false;
        return mobile.projects();
      },
    }),
    HostRevokedError,
  );
  expect(calls).toBe(1);
});

test("所属文件夹、会话、调用端或登记变更都丢弃已完成的回调，原始回调异常仍向上传递", async () => {
  const f = await fixture();
  const { input, methods, access, storage, grant } = f;
  const read = (change: () => void) =>
    methods.withRegisteredHistory(input, f.mobile(), async () => {
      change();
      return "正文";
    });
  const identity = storage.historyIdentity!;
  for (const change of [
    () => {
      grant.roots[0]!.identity += "-replaced";
    },
    () => {
      access.trusted = false;
    },
    () => {
      access.live = false;
    },
    () => {
      access.visible = false;
    },
    () => {
      storage.historyIdentity = async () => "b".repeat(64);
    },
    () => {
      storage.historyIdentity = async () => null;
    },
    () => f.switchTo(f.worktree),
  ]) {
    const before = access.opened;
    await rejects(read(change), HostRevokedError);
    expect(access.opened).toBeGreaterThan(before);
    expect(access.watchers).toBe(0);
    Object.assign(access, { trusted: true, live: true, visible: true });
    storage.historyIdentity = identity;
  }
  // The project was renamed or another of its folders replaced: the read stands.
  const kept = () => {
    grant.revision++;
    grant.roots[1]!.identity += "-replaced";
  };
  expect(await read(kept)).toBe("正文");
  const error = new Error("回调失败");
  await rejects(
    read(() => {
      throw error;
    }),
    (caught) => caught === error,
  );
  expect(access.watchers).toBe(0);
  const desktop = f.desktop();
  await rejects(
    methods.withRegisteredHistory(input, desktop, async () => {
      f.port.revoke();
      return "失效窗口";
    }),
    HostRevokedError,
  );
  expect(access.watchers).toBe(0);
  access.trusted = false;
  await rejects(
    read(() => {
      throw error;
    }),
    HostRevokedError,
  );
});

test("围栏在读期间变更后即使释放也不能交付，检查函数在回调内就能发现", async () => {
  const f = await fixture();
  let after = false;
  await rejects(
    f.methods.withRegisteredHistory(f.input, f.mobile(), async (_context, local) => {
      f.fence.hold(f.input.sessionId, "recovery");
      f.fence.release(f.input.sessionId, "recovery");
      await local.assertCurrent();
      after = true;
    }),
  );
  expect(after).toBe(false);
});

test("非法地址、撤权、登记失效、预先取消都不调用定位器", async () => {
  const f = await attachment();
  let calls = 0;
  const locate = async () => {
    calls++;
    return { status: "ok" as const, file: f.file };
  };
  for (const extra of [
    { projectId: f.scope.projectId },
    { after: "v2" },
    { access: "client" },
    { cwd: f.main },
    { expectedCoverageIdentity: "fake" },
    { turnId: "" },
    { attachmentId: "bad" },
    { hostId: "other" },
  ]) {
    expect(await f.read(locate, { ...f.address, ...extra })).toEqual({ status: "denied" });
  }
  f.access.visible = false;
  expect(await f.read(locate)).toEqual({ status: "denied" });
  f.access.visible = true;
  const identity = f.storage.historyIdentity;
  f.storage.historyIdentity = async () => null;
  expect(await f.read(locate)).toEqual({ status: "denied" });
  f.storage.historyIdentity = identity;
  f.controller.abort();
  expect(await f.read(locate)).toEqual({ status: "unavailable" });
  expect(calls).toBe(0);
});

test("定位失败不透传内部字段或原始错误，文件失效不返回正文", async () => {
  const f = await attachment();
  for (const status of [
    "invalid",
    "missing",
    "damaged",
    "denied",
    "expired",
    "unavailable",
  ] as const) {
    const result = await f.read(async () => ({ status, file: f.file, error: f.main }));
    expect(result).toEqual({
      status:
        status === "missing"
          ? status
          : status === "invalid" || status === "denied"
            ? "denied"
            : "unavailable",
    });
  }
  expect(
    await f.read(async () => {
      throw new Error(f.staged.absPath);
    }),
  ).toEqual({ status: "unavailable" });
  const locate = async () => ({ status: "ok" as const, file: f.file });
  writeFileSync(f.staged.absPath, Buffer.alloc(f.bytes.length));
  expect(await f.read(locate)).toEqual({ status: "unavailable" });
  rmSync(f.staged.absPath);
  expect(await f.read(locate)).toEqual({ status: "unavailable" });
});

test("定位完成时工作区切换、撤权、取消或登记改变，放弃晚到结果", async () => {
  const f = await attachment();
  const original = f.storage.historyIdentity;
  for (const change of [
    () => {
      f.access.visible = false;
    },
    () => {
      f.access.trusted = false;
    },
    () => {
      f.storage.historyIdentity = async () => "c".repeat(64);
    },
    () => f.switchTo(f.main),
    () => f.controller.abort(),
  ]) {
    let located = false;
    const result = await f.read(async () => {
      located = true;
      change();
      return { status: "ok", file: f.file };
    });
    expect(located).toBe(true);
    expect(result).toEqual({ status: f.controller.signal.aborted ? "unavailable" : "denied" });
    expect(f.access.watchers).toBe(0);
    f.access.visible = f.access.trusted = true;
    f.storage.historyIdentity = original;
    f.switchTo(f.worktree);
  }
});

test("同名会话目录被替换后，读前和读后都拒绝", async () => {
  const f = await fixture();
  const { sessionId } = f.input;
  const read = (run: () => Promise<string>) =>
    f.methods.withRegisteredHistory(f.input, f.mobile(), run);
  const parked = join(f.base, "parked");
  const live = join(f.sessions, sessionId);
  await rejects(
    read(async () => {
      renameSync(live, parked);
      const replacement = f.manager.create(f.main, "fixture", "fixture", sessionId);
      f.manager.saveStateOrUpdateFields(replacement.state, {
        project: { projectId: f.scope.projectId, mainRootId: f.rootId },
      });
      return "旧正文";
    }),
    HostRevokedError,
  );
  expect(f.identity()).toBeNull();
  await rejects(
    read(async () => {
      throw new Error("不应读替换会话");
    }),
    HostRevokedError,
  );
});

test("手机的可见性查询在定位前和回包前都能拒绝已隐藏的会话", async () => {
  const f = await attachment();
  let visible = false;
  let calls = 0;
  const read = () =>
    f.methods.mobileAttachmentV3(
      f.address,
      { ...f.mobile(), historyVisible: async (id) => visible && id === f.input.sessionId },
      f.controller.signal,
      async () => {
        calls++;
        visible = false;
        return { status: "ok", file: f.file };
      },
    );
  expect(await read()).toEqual({ status: "denied" });
  expect(calls).toBe(0);
  visible = true;
  expect(await read()).toEqual({ status: "denied" });
  expect(calls).toBe(1);
});

test("附件读完后的登记复核仍能撤权或取消，不交付已经读取的字节", async () => {
  const f = await attachment();
  const identity = f.storage.historyIdentity!;
  for (const revoke of [true, false]) {
    let checked = false;
    const result = await f.read(async () => ({
      status: "ok",
      file: {
        ...f.file,
        // 文件校验读取摘要后，在下一次登记复核时撤销授权。
        get sha256() {
          f.storage.historyIdentity = async (...args) => {
            checked = true;
            if (revoke) f.access.live = false;
            else f.controller.abort();
            return identity(...args);
          };
          return f.file.sha256;
        },
      },
    }));
    expect(checked).toBe(true);
    expect(result).toEqual({ status: revoke ? "denied" : "unavailable" });
    f.access.live = true;
    f.storage.historyIdentity = identity;
  }
});

test("附件不会从工作树回找主根，也不能把另一附件的定位结果当作当前文件", async () => {
  const f = await attachment();
  const meta = await stageFileBytes({
    sessionId: f.input.sessionId,
    cwd: f.main,
    origin: "picker",
    bytes: f.bytes,
    name: "样本.txt",
    mime: "text/plain",
  });
  expect(
    await f.read(async () => ({ status: "ok", file: { ...f.file, attachmentId: meta.id } })),
  ).toEqual({ status: "denied" });
  rmSync(f.staged.absPath);
  expect(await f.read(async () => ({ status: "ok", file: f.file }))).toEqual({
    status: "unavailable",
  });
});

test("切回主根可读主根附件，私有暂存文件名和完整摘要不得作为下载名", async () => {
  const f = await attachment();
  f.switchTo(f.main);
  const bytes = Buffer.from("主根中的另一份附件");
  const meta = await stageFileBytes({
    sessionId: f.input.sessionId,
    cwd: f.main,
    origin: "picker",
    bytes,
    mime: "text/plain",
  });
  const file = historyAttachmentInput([meta], f.input.sessionId, "")!.files[0]!;
  for (const name of [file.leaf, file.sha256]) {
    const result = await f.read(async () => ({ status: "ok", file: { ...file, name } }), {
      ...f.address,
      attachmentId: meta.id,
    });
    expect(result).toEqual({ status: "ok", name: "attachment", mime: "text/plain", bytes });
  }
  const privatePath = await f.read(
    async () => ({ status: "ok", file: { ...file, name: meta.absPath } }),
    { ...f.address, attachmentId: meta.id },
  );
  expect(privatePath).toEqual({ status: "denied" });
});
