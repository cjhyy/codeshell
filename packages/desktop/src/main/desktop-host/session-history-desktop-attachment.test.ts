import { EventEmitter } from "node:events";
import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { historyAttachmentInput } from "@cjhyy/code-shell-core/internal";
import {
  sessionHistoryReadMethods,
  sessionHostInitialize,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { stageFileBytes } from "@cjhyy/code-shell-server/storage";
import {
  desktopSessionAttachmentBytes,
  desktopSessionAttachmentMethod,
} from "../../shared/session-transport.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { mobileSessionCommandAuthority } from "../mobile-remote/output-recovery-authority.js";
import { getProjectStore } from "../project-store.js";
import {
  HostPortAuthority,
  HostRevokedError,
  HostSessionAuthority,
  type HostRequestContext,
} from "./authority.js";
import { desktopSessionAttachment } from "./session-history-desktop-attachment.js";
import {
  desktopAttachmentSaves,
  safeAttachmentFilename,
} from "./session-history-desktop-attachment-save.js";
import { DesktopHostServer } from "./server.js";
import { sessionAttachmentSaves } from "../session-attachment-save.js";
import { sessionV2Methods, type SessionV2Storage } from "./session-v2-methods.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});
type Locate = (
  context: { expectedCoverageIdentity: string },
  address: Record<string, unknown>,
) => Promise<unknown>;
type File = NonNullable<ReturnType<typeof historyAttachmentInput>>["files"][number];
const forbidden = async (): Promise<never> => {
  throw new Error("不应进入旧读、恢复或输入");
};

// 真实登记、项目授权和工作树，桌面端口身份由 HostPortAuthority 签发。
async function registered() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desktop-attachment-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "main");
  const worktree = join(base, "worktree");
  const elsewhere = join(base, "elsewhere");
  for (const path of [main, worktree, elsewhere]) mkdirSync(path);
  const store = getProjectStore();
  const { id: projectId, primaryRootId: rootId } = await store.createFromPath(main);
  cleanup.push(() => store.remove(projectId));
  const { id: otherId } = await store.createFromPath(elsewhere);
  cleanup.push(() => store.remove(otherId));
  const grants = new Map<
    string,
    {
      id: string;
      revision: number;
      name: string;
      roots: { id: string; path: string; identity: string }[];
    }
  >();
  for (const id of [projectId, otherId]) {
    const project = (await store.list()).find((p) => p.id === id)!;
    grants.set(id, {
      id,
      revision: project.revision,
      name: project.name,
      roots: project.roots.map(({ id: root, path }) => ({ id: root, path, identity: "m-" + root })),
    });
  }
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
  expect(directory.register({ sessionId, projectId, createdAt })).toBe(true);
  const storage: SessionV2Storage = {
    hostId: async () => directory.hostId,
    registeredProject: async (id) => directory.registeredProject(id) ?? null,
    historyIdentity: async (...args) => directory.historyIdentity(...args),
    list: forbidden,
    item: forbidden,
    output: forbidden,
    attachment: forbidden,
    recoverMobileProject: forbidden,
    inputReservation: forbidden,
    inputEvidence: forbidden,
  };
  const authority = new HostSessionAuthority();
  const port = new HostPortAuthority(
    { webContentsId: 1, frameToken: "frame", frameGeneration: 1, windowKind: "workbench" },
    authority,
  );
  const grant = { project: projectId };
  let watchers = 0;
  const methods = sessionV2Methods(
    storage,
    async (ctx) => {
      // 只有 v3 端口才看得到这个项目授权。
      if (ctx.sessionProtocol !== 3) return [];
      return [structuredClone(grants.get(grant.project)!)];
    },
    (_ctx, id) => authority.allowsSessionV2Read(id),
    new OutputHistoryFence(),
    () => authority.sessionV2VisibilityRevision(),
    () => {
      watchers++;
      return { assertCurrent() {}, release: () => void watchers-- };
    },
    async (target, requireUnarchived = false) => {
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
    },
    forbidden,
  );
  cleanup.push(() => expect(watchers).toBe(0));
  const context = (protocol: 2 | 3 | null = 3): HostRequestContext => {
    const ctx = port.captureHistoryRead(sessionId, "session-v2");
    cleanup.push(() => ctx.release?.());
    if (protocol) Object.defineProperty(ctx, "sessionProtocol", { value: protocol });
    return ctx;
  };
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
  async function stage(cwd: string, bytes: Buffer, name: string, mime: string) {
    const staged = await stageFileBytes({ sessionId, cwd, bytes, origin: "picker", name, mime });
    return historyAttachmentInput([staged], sessionId, "")!.files[0]!;
  }
  const address = (file: File) => ({
    hostId: directory.hostId,
    sessionId,
    turnId: "turn",
    itemId: "item",
    attachmentId: file.attachmentId,
  });
  return {
    main,
    worktree,
    otherId,
    grant,
    port,
    authority,
    methods,
    context,
    switchTo,
    stage,
    address,
    identity: () =>
      directory.historyIdentity({ hostId: directory.hostId, sessionId, projectId }, [rootId], main),
  };
}

function method(f: Awaited<ReturnType<typeof registered>>, locate: Locate) {
  // The Host index reply for this Item; the method resolves it like the phone route.
  const [name, handler] = desktopSessionAttachment(
    f.methods,
    async (command) => (await locate(command.context, command.params)) as never,
  );
  expect(name).toBe(desktopSessionAttachmentMethod);
  return handler;
}

test("桌面按五元组读取当前工作树的已登记附件，只交付校验后的展示字段", async () => {
  const f = await registered();
  f.switchTo(f.worktree);
  const bytes = Buffer.from("合成原件\0一");
  const file = await f.stage(f.worktree, bytes, "同名.png", "image/png");
  const seen: unknown[] = [];
  const handler = method(f, async (context, address) => {
    seen.push([context.expectedCoverageIdentity, address]);
    return { status: "ok", file };
  });
  const params = f.address(file);
  expect(handler.historyRead).toBe("session-v2");
  expect(handler.sessionId?.(params)).toBe(params.sessionId);
  const result = await handler.run(f.context(), params);
  expect(result).toEqual({ status: "ok", name: "同名.png", mime: "image/png", bytes });
  expect(Object.keys(result as object).sort()).toEqual(["bytes", "mime", "name", "status"]);
  expect(JSON.stringify(result)).not.toContain(file.leaf);
  expect(JSON.stringify(result)).not.toContain(file.sha256);
  expect(seen).toEqual([[f.identity(), params]]);
});

test("非 v3 端口、未知或多余字段、未登记会话都不定位也不交付", async () => {
  const f = await registered();
  const file = await f.stage(f.main, Buffer.from("x"), "a.txt", "text/plain");
  let calls = 0;
  const handler = method(f, async () => {
    calls++;
    return { status: "ok", file };
  });
  const params = f.address(file);
  for (const bad of [
    { ...params, cwd: f.main },
    { ...params, leaf: file.leaf },
    { ...params, attachmentId: "../" + file.leaf },
    { hostId: params.hostId, sessionId: params.sessionId, attachmentId: params.attachmentId },
  ])
    expect(() => handler.sessionId?.(bad)).toThrow();
  expect(await handler.run(f.context(2), params)).toEqual({ status: "denied" });
  expect(await handler.run(f.context(null), params)).toEqual({ status: "denied" });
  expect(await handler.run(f.context(), { ...params, hostId: "other" })).toEqual({
    status: "denied",
  });
  expect(await handler.run(f.context(), { ...params, extra: 1 })).toEqual({ status: "denied" });
  expect(await handler.run(f.context(), { ...params, sessionId: "s-unregistered" })).toEqual({
    status: "denied",
  });
  expect(calls).toBe(0);
});

test("正确登记但会话已切到另一工作树时，主根里的同名原件不可读", async () => {
  const f = await registered();
  const file = await f.stage(f.main, Buffer.from("主根原件"), "同名.png", "image/png");
  f.switchTo(f.worktree);
  const handler = method(f, async () => ({ status: "ok", file }));
  expect(await handler.run(f.context(), f.address(file))).toEqual({ status: "unavailable" });
});

test("读取途中切换工作树、删除会话或端口失效时不交付原件", async () => {
  for (const mode of ["worktree", "deleting", "port"] as const) {
    const f = await registered();
    f.switchTo(f.worktree);
    const file = await f.stage(f.worktree, Buffer.from("在途原件"), "b.png", "image/png");
    const ctx = f.context();
    const handler = method(f, async () => {
      if (mode === "worktree") f.switchTo(f.main);
      if (mode === "deleting") f.authority.setDeleting(f.address(file).sessionId, true);
      if (mode === "port") f.port.revoke();
      return { status: "ok", file };
    });
    const result = await handler.run(ctx, f.address(file)).catch((error: unknown) => error);
    expect(result).not.toHaveProperty("bytes");
    if (!(result instanceof HostRevokedError)) expect(result).toEqual({ status: "denied" });
  }
});

test("另一项目的授权不能读取本项目登记的附件", async () => {
  const f = await registered();
  const file = await f.stage(f.main, Buffer.from("项目原件"), "c.png", "image/png");
  f.grant.project = f.otherId;
  let calls = 0;
  const handler = method(f, async () => {
    calls++;
    return { status: "ok", file };
  });
  expect(await handler.run(f.context(), f.address(file))).toEqual({ status: "denied" });
  expect(calls).toBe(0);
});

test("定位结果的缺失、拒绝、损坏和超出单帧上限各自归一，不回退旧读口", async () => {
  const f = await registered();
  const file = await f.stage(f.main, Buffer.from("d"), "d.png", "image/png");
  const run = (locate: Locate) => method(f, locate).run(f.context(), f.address(file));
  expect(await run(async () => ({ status: "missing" }))).toEqual({ status: "missing" });
  expect(await run(async () => ({ status: "invalid", reason: "x" }) as never)).toEqual({
    status: "denied",
  });
  expect(await run(async () => ({ status: "sourceFailed", cause: "damaged" }) as never)).toEqual({
    status: "unavailable",
  });
  expect(await run(async () => ({ status: "ok", file: { ...file, size: file.size + 1 } }))).toEqual(
    { status: "unavailable" },
  );
  expect(desktopSessionAttachmentBytes).toBe(20 * 1024 * 1024);
});

class TestPort extends EventEmitter {
  messages: any[] = [];
  start() {}
  close() {
    this.emit("close");
  }
  postMessage(message: unknown) {
    this.messages.push(message);
  }
  request(id: number, method: string, params?: Record<string, unknown>) {
    this.emit("message", { data: { jsonrpc: "2.0", id, method, params }, ports: [] });
  }
  response(id: number) {
    return this.messages.find((m) => m.id === id);
  }
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("Desktop Host 只在本端口最近一次 v3 握手公布条目读取时分派，撤掉后晚到的原件被拒", async () => {
  const seen: unknown[] = [];
  let release!: () => void;
  const paused = new Promise<void>((resolve) => (release = resolve));
  let pause = false;
  let offered = [...sessionHistoryReadMethods];
  const server = new DesktopHostServer(
    "test",
    new Map([
      [
        desktopSessionAttachmentMethod,
        {
          historyRead: "session-v2" as const,
          sessionId: (params) => (params as { sessionId: string }).sessionId,
          async run(ctx) {
            seen.push(ctx.sessionProtocol);
            if (pause) await paused;
            return { status: "ok", name: "a.png", mime: "image/png", bytes: new Uint8Array([1]) };
          },
        },
      ],
    ]),
    undefined,
    {
      initialize: {
        run: (_ctx, params) =>
          (params as { sessionVersions: number[] }).sessionVersions.includes(3)
            ? sessionHostInitialize(3, "host", {}, offered)
            : sessionHostInitialize(2, "host", {}),
      },
      reads: new Map(),
    },
  );
  const port = new TestPort();
  server.bind(
    { webContentsId: 1, frameToken: "t", frameGeneration: 1, windowKind: "workbench" },
    port,
  );
  port.request(0, "initialize", { protocolVersions: ["2.0"] });
  const params = { hostId: "host", sessionId: "s" };
  port.request(1, desktopSessionAttachmentMethod, params);
  await tick();
  expect(port.response(1).error.code).toBe(-32601);
  port.request(2, "initialize", { sessionVersions: [2] });
  await tick();
  port.request(3, desktopSessionAttachmentMethod, params);
  await tick();
  expect(port.response(3).error.code).toBe(-32601);
  offered = offered.filter((m) => m !== "session-v2/items/read");
  port.request(4, "initialize", { sessionVersions: [3] });
  await tick();
  port.request(5, desktopSessionAttachmentMethod, params);
  await tick();
  expect(port.response(5).error.code).toBe(-32601);
  offered = [...sessionHistoryReadMethods];
  port.request(6, "initialize", { sessionVersions: [3] });
  await tick();
  port.request(7, desktopSessionAttachmentMethod, params);
  await tick();
  expect(port.response(7).result).toEqual({
    status: "ok",
    name: "a.png",
    mime: "image/png",
    bytes: new Uint8Array([1]),
  });
  pause = true;
  port.request(8, desktopSessionAttachmentMethod, params);
  await tick();
  // 同一 Host 仍公布条目读取时授权连续；撤掉后在途的原件不得交付。
  offered = offered.filter((m) => m !== "session-v2/items/read");
  port.request(9, "initialize", { sessionVersions: [3] });
  await tick();
  release();
  await tick();
  expect(port.response(8).result).toBeUndefined();
  expect(port.response(8).error.code).toBe(-32010);
  expect(seen).toEqual([3, 3]);
});

// 保存走真实 Desktop Host：调用文档自己的 v3 端口、窗口租约与登记读取；
// Main 选的路径只在 Host 复核通过后才写入，测试目录为隔离临时目录。
async function saveHost() {
  const f = await registered();
  const files = new Map<string, File>();
  let hold: Promise<void> | undefined;
  let during: (() => void) | undefined;
  const handler = method(f, async (_context, address) => {
    const file = files.get(address.attachmentId as string);
    during?.();
    during = undefined;
    await hold;
    return file ? { status: "ok", file } : { status: "missing" };
  });
  let offered = [...sessionHistoryReadMethods];
  const server = new DesktopHostServer(
    "test",
    new Map([[desktopSessionAttachmentMethod, handler]]),
    undefined,
    {
      initialize: { run: () => sessionHostInitialize(3, "host", {}, offered) },
      reads: new Map(),
    },
  );
  let generation = 0;
  let id = 0;
  const connect = async () => {
    const identity = {
      webContentsId: 1,
      frameToken: "frame-" + ++generation,
      frameGeneration: generation,
      windowKind: "workbench" as const,
    };
    const port = new TestPort();
    server.bind(identity, port);
    port.request(++id, "initialize", { protocolVersions: ["2.0"] });
    port.request(++id, "initialize", { sessionVersions: [3] });
    await tick();
    return {
      identity,
      port,
      rehello: async (items: boolean) => {
        offered = items
          ? [...sessionHistoryReadMethods]
          : sessionHistoryReadMethods.filter((m) => m !== "session-v2/items/read");
        port.request(++id, "initialize", { sessionVersions: [3] });
        await tick();
      },
    };
  };
  let clock = 1_000;
  const saves = desktopAttachmentSaves(
    () => server,
    () => clock,
  );
  const grant = () => ({
    requestId: "r",
    permit: new Int32Array(new SharedArrayBuffer(4)),
    signal: new AbortController().signal,
    assertCurrent() {},
  });
  const out = realpathSync(mkdtempSync(join(tmpdir(), "attachment-save-")));
  cleanup.push(() => rmSync(out, { recursive: true, force: true }));
  const add = async (bytes: Buffer, name: string, mime = "application/octet-stream") => {
    const file = await f.stage(f.main, bytes, name, mime);
    files.set(file.attachmentId, file);
    return file;
  };
  return {
    f,
    server,
    saves,
    grant,
    out,
    add,
    connect,
    advance: (ms: number) => void (clock += ms),
    pause(run?: () => void) {
      let release!: () => void;
      hold = new Promise<void>((resolve) => (release = resolve));
      during = run;
      return () => {
        hold = undefined;
        release();
      };
    },
  };
}

test("另存为把已登记原件的校验字节写到 Main 选的路径，建议名为安全展示名，大小到 20 MiB", async () => {
  const h = await saveHost();
  const { identity } = await h.connect();
  const M = 1024 * 1024;
  const cases = [
    [Buffer.from("小文件\0"), "sample.txt", "sample.txt"],
    [Buffer.from("无扩展名"), "README", "README"],
    [Buffer.from("长扩展"), "data.averyveryverylongextension", "data.averyveryverylongextension"],
    [Buffer.from("同名甲"), "同名.txt", "同名.txt"],
    [Buffer.from("同名乙"), "同名.txt", "同名.txt"],
    [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>'), "图.svg", "图.svg"],
    [Buffer.from("不可信"), " ..\u0007a:b?\u202Egnp.exe. ", "_a_b__gnp.exe"],
    [Buffer.alloc(10 * M, 1), "limit.bin", "limit.bin"],
    [Buffer.alloc(10 * M + 1, 2), "over.bin", "over.bin"],
    [Buffer.alloc(20 * M, 3), "max.bin", "max.bin"],
  ] as const;
  for (const [index, [bytes, name, suggested]] of cases.entries()) {
    const file = await h.add(bytes, name, name.endsWith(".svg") ? "image/svg+xml" : undefined);
    const prepared = await h.saves["sessionAttachments/prepare"](
      { caller: identity, address: h.f.address(file) },
      h.grant(),
    );
    expect(prepared).toEqual({ status: "ok", ticket: expect.any(String), name: suggested });
    expect(JSON.stringify(prepared)).not.toContain(file.leaf);
    if (prepared.status !== "ok") continue;
    const filePath = join(h.out, `${index}-${suggested}`);
    // 准备阶段只核验，不落盘。
    expect(existsSync(filePath)).toBe(false);
    const written = await h.saves["sessionAttachments/write"](
      { caller: identity, ticket: prepared.ticket, filePath },
      h.grant(),
    );
    expect(written).toEqual({ status: "saved" });
    expect(readFileSync(filePath).equals(bytes)).toBe(true);
    // 回执一次性：同一票据不能再写。
    const again = join(h.out, `${index}-again`);
    expect(
      await h.saves["sessionAttachments/write"](
        { caller: identity, ticket: prepared.ticket, filePath: again },
        h.grant(),
      ),
    ).toEqual({ status: "denied" });
    expect(existsSync(again)).toBe(false);
  }
  expect(safeAttachmentFilename("CON.txt")).toBe("_CON.txt");
  expect(safeAttachmentFilename("...")).toBe("attachment");
  const long = safeAttachmentFilename("名".repeat(200) + ".pdf");
  expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255);
  expect(long.endsWith(".pdf")).toBe(true);
});

test("超过 20 MiB 的原件拒绝另存且不落盘", async () => {
  const h = await saveHost();
  const { identity } = await h.connect();
  const file = await h.add(Buffer.alloc(20 * 1024 * 1024, 4), "max.bin");
  const { sessionId } = h.f.address(file);
  appendFileSync(join(h.f.main, ".code-shell/attachments", sessionId, file.leaf), "x");
  expect(
    await h.saves["sessionAttachments/prepare"](
      { caller: identity, address: h.f.address(file) },
      h.grant(),
    ),
  ).toEqual({ status: "unavailable" });
});

test("回执只归发起文档：别的文档不能写也不能撤销，撤销后不再写", async () => {
  const h = await saveHost();
  const { identity } = await h.connect();
  const file = await h.add(Buffer.from("归属"), "a.txt");
  const prepare = async () => {
    const r = await h.saves["sessionAttachments/prepare"](
      { caller: identity, address: h.f.address(file) },
      h.grant(),
    );
    if (r.status !== "ok") throw new Error(r.status);
    return r.ticket;
  };
  const ticket = await prepare();
  const other = { ...identity, frameToken: "other" };
  const stray = join(h.out, "stray");
  expect(
    await h.saves["sessionAttachments/write"](
      { caller: other, ticket, filePath: stray },
      h.grant(),
    ),
  ).toEqual({ status: "denied" });
  h.saves["sessionAttachments/release"]({ caller: other, ticket }, h.grant());
  expect(existsSync(stray)).toBe(false);
  const mine = join(h.out, "mine");
  expect(
    await h.saves["sessionAttachments/write"](
      { caller: identity, ticket, filePath: mine },
      h.grant(),
    ),
  ).toEqual({ status: "saved" });
  expect(readFileSync(mine, "utf8")).toBe("归属");
  const released = await prepare();
  h.saves["sessionAttachments/release"]({ caller: identity, ticket: released }, h.grant());
  const late = join(h.out, "late");
  expect(
    await h.saves["sessionAttachments/write"](
      { caller: identity, ticket: released, filePath: late },
      h.grant(),
    ),
  ).toEqual({ status: "denied" });
  expect(existsSync(late)).toBe(false);
  // 每个文档最多两张未用票据，不做无限缓存。
  await prepare();
  await prepare();
  expect(
    await h.saves["sessionAttachments/prepare"](
      { caller: identity, address: h.f.address(file) },
      h.grant(),
    ),
  ).toEqual({ status: "unavailable" });
});

test("选完路径后重连、撤掉条目读取、删除会话、切工作树、过期或写许可被收回时 Host 不写", async () => {
  const modes = [
    "reconnect",
    "rehello",
    "deleting",
    "worktree",
    "expired",
    "permit",
    "inflight-deleting",
    "inflight-close",
  ] as const;
  for (const mode of modes) {
    const h = await saveHost();
    const first = await h.connect();
    const file = await h.add(Buffer.from("原件-" + mode), "a.txt");
    const prepared = await h.saves["sessionAttachments/prepare"](
      { caller: first.identity, address: h.f.address(file) },
      h.grant(),
    );
    if (prepared.status !== "ok") throw new Error(prepared.status);
    const filePath = join(h.out, mode);
    const caller = first.identity;
    const grant = h.grant();
    let resume: (() => void) | undefined;
    const { sessionId } = h.f.address(file);
    if (mode === "reconnect") {
      // 新端口、新文档代次；旧票据既不属于新文档，也不能沿用旧连接。
      const next = await h.connect();
      for (const who of [first.identity, next.identity]) {
        expect(
          await h.saves["sessionAttachments/write"](
            { caller: who, ticket: prepared.ticket, filePath },
            h.grant(),
          ),
        ).toEqual({ status: "denied" });
      }
      expect(existsSync(filePath)).toBe(false);
      continue;
    }
    if (mode === "rehello") await first.rehello(false);
    if (mode === "deleting") h.server.setDeleting(sessionId, true);
    if (mode === "worktree") h.f.switchTo(h.f.worktree);
    if (mode === "expired") h.advance(10 * 60_000);
    if (mode === "permit") Atomics.store(grant.permit, 0, -1);
    if (mode === "inflight-deleting") resume = h.pause(() => h.server.setDeleting(sessionId, true));
    if (mode === "inflight-close") resume = h.pause(() => first.port.close());
    const pending = h.saves["sessionAttachments/write"](
      { caller, ticket: prepared.ticket, filePath },
      grant,
    ).catch((error: unknown) => error);
    await tick();
    resume?.();
    const result = await pending;
    if (mode === "permit") expect(result).toBeInstanceOf(Error);
    else if (mode === "worktree") expect(result).toEqual({ status: "unavailable" });
    else expect(result).toEqual({ status: "denied" });
    expect(existsSync(filePath)).toBe(false);
  }
});

test("Main 模拟对话框到 Host 写入的整条链：路径只在可信端，写入字节与原件一致", async () => {
  const h = await saveHost();
  const { identity } = await h.connect();
  const bytes = Buffer.alloc(20 * 1024 * 1024, 7);
  const file = await h.add(bytes, "整条链.bin");
  const filePath = join(h.out, "chosen.bin");
  const offered: string[] = [];
  const document = new AbortController();
  const main = sessionAttachmentSaves({
    host: {
      callBusiness: ((method: keyof typeof h.saves, input: never) =>
        h.saves[method](input, h.grant())) as never,
      documentSignal: () => document.signal,
      workbenchIdentity: () => identity,
    },
    async showSaveDialog(_sender, defaultPath) {
      offered.push(defaultPath);
      // 对话框打开期间 Host 只发了票据，尚未写盘。
      expect(existsSync(filePath)).toBe(false);
      return { canceled: false, filePath };
    },
  });
  const event = { sender: {}, senderFrame: {} } as never;
  const picked = await main.pick(event, h.f.address(file));
  expect(offered).toEqual(["整条链.bin"]);
  if (picked.status !== "picked") throw new Error(picked.status);
  expect(JSON.stringify(picked)).not.toContain(h.out);
  expect(existsSync(filePath)).toBe(false);
  expect(await main.commit(event, picked.ticket)).toEqual({ status: "saved" });
  expect(readFileSync(filePath).equals(bytes)).toBe(true);
});
