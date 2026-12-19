/**
 * 原生子会话的单独关联：受信任的运行生命周期登记，Host 读取时逐条核实后才对外给出
 * `childSessionId`。全部使用临时目录中的合成会话：真实的会话管理器、日志写入器、
 * 目录 SQLite、存储线程读命令和订阅连接，不访问真实会话或模型。
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_TOOLS, SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { readPublishedOutputStream, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { createSessionHistoryWorker } from "./session-history-worker.js";
import { entry, nothingPending } from "./session-history-pages.fixture.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import { SessionHistoryPages } from "./session-history-pages.js";
import { readSessionHistoryItems } from "./session-history-read.js";
import { readLiveChanges } from "./session-live-read.js";
import { SessionLiveConnection, SessionLiveSource } from "./session-live-subscriptions.js";
import { SessionV2Directory } from "./session-v2-directory.js";

const parentId = "parent-session";
const projectId = "project-a";
const rootId = "root-a";
const access = "device:one";
const turnId = "run-0";
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
type Method = "sessions/open" | "sessions/changes" | "turns/list" | "items/list" | "items/read";
type Row = { type: string; itemId: string; childSessionId?: string; [key: string]: unknown };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(
  options: { agentId?: string; delivered?: string; frames?: Record<string, unknown>[] } = {},
) {
  const agentId = options.agentId ?? (options.frames?.[0]?.agentId as string) ?? "worker";
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-child-links-")));
  const sessions = join(dir, "sessions");
  const cwd = join(dir, "workspace");
  const v2 = join(dir, "v2");
  mkdirSync(sessions);
  mkdirSync(cwd);
  let directory = new SessionV2Directory(v2, sessions);
  let worker = createSessionHistoryWorker(v2, sessions);
  cleanups.push(() => {
    worker.close();
    directory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hostId = directory.hostId;
  const manager = new SessionManager(sessions);

  function write(id: string, runId: string, events: Record<string, unknown>[]) {
    manager.startSessionRun(manager.readSessionState(id)!, runId);
    const journal = new SessionOutputJournal(sessions, id, runId);
    for (const event of [{ type: "session_started", sessionId: id, promptTokens: 0 }, ...events])
      journal.append({ ...event, runId } as unknown as StreamEvent);
  }

  // 父会话：一轮里跑了一个原生子代理，内部过程只在父日志里。
  const created = manager.create(cwd, "fixture-model", "fixture", parentId);
  manager.saveStateOrUpdateFields(created.state, { project: { projectId, mainRootId: rootId } });
  write(parentId, turnId, [
    { type: "session_user_message", clientMessageId: "user-0", text: "parent request" },
    ...(options.frames ?? [
      { type: "agent_start", agentId, description: "sample" },
      { type: "text_delta", agentId, text: "nested only" },
      {
        type: "agent_end",
        agentId,
        text: "short",
        ...(options.delivered && {
          delivery: { id: "delivery", childSessionId: options.delivered },
        }),
      },
    ]),
    { type: "turn_complete", reason: "completed" },
  ]);
  if (!directory.register({ sessionId: parentId, projectId, createdAt: created.state.startedAt }))
    throw new Error("parent registration");

  /** 一个子会话：默认归属父会话、来源为子代理、同一工作区，带自己已发布的日志。 */
  function child(
    id: string,
    over: {
      owner?: string | null;
      origin?: string;
      project?: { projectId: string; mainRootId: string } | null;
      cwd?: string;
      worktree?: { root: string; repositoryRoot: string; parentWorkspaceRoot?: string };
      publish?: boolean;
    } = {},
  ) {
    const at = over.cwd ?? over.worktree?.root ?? cwd;
    mkdirSync(at, { recursive: true });
    const owner = over.owner === undefined ? parentId : over.owner;
    const continuation = over.worktree && {
      version: 1 as const,
      parentSessionId: owner!,
      agentType: null,
      description: "sample",
      maxTurns: 1,
      readOnlySession: false,
      worktree: { ...over.worktree, branch: "agent/child", baseRef: "a".repeat(40) },
    };
    const { state } = manager.create(
      at,
      "fixture-model",
      "fixture",
      id,
      owner,
      (over.origin ?? "subagent") as never,
      "work",
      false,
      continuation,
    );
    if (over.project !== null)
      manager.saveStateOrUpdateFields(state, {
        project: over.project ?? { projectId, mainRootId: rootId },
      });
    if (over.publish !== false)
      write(id, "nested", [
        { type: "session_user_message", clientMessageId: "child-0", text: "child-log-only" },
        { type: "text_delta", text: "child-log-data" },
        { type: "turn_complete", reason: "completed" },
      ]);
    return state;
  }

  const coverage = (id: string) => {
    const read = readPublishedOutputStream(sessions, id, {}, () => {});
    if (read.status !== "ok") throw new Error(`source ${read.status}`);
    return read.coverageIdentity;
  };
  const identity = () =>
    directory.historyIdentity({ hostId, projectId, sessionId: parentId }, [rootId], cwd);
  const link = (childSessionId: string, over: Record<string, unknown> = {}) =>
    directory.linkChildSession(
      {
        hostId,
        projectId,
        sessionId: parentId,
        turnId,
        itemId: agentId,
        childSessionId,
        ...over,
      } as never,
      { rootIds: [rootId], cwd, ...(over.access as object) },
    );
  const verify = (childSessionId: string, over: Record<string, unknown> = {}) =>
    directory.childHistoryIdentity(
      {
        hostId,
        projectId,
        sessionId: parentId,
        turnId,
        itemId: agentId,
        childSessionId,
        ...over,
      } as never,
      [rootId],
      cwd,
    );

  const trust = () => ({
    hostId,
    sessionId: parentId,
    access,
    expectedCoverageIdentity: identity(),
  });
  const at = { hostId, sessionId: parentId };
  function ok(read: Method, params: unknown) {
    const reply = worker.read({
      read,
      params,
      context: {
        ...trust(),
        ...(read === "sessions/open" && {
          session: { ...entry(parentId), hostId, projectId },
          pending: nothingPending,
        }),
      },
    } as never) as { status: string; result: any; bytes: number };
    if (reply.status !== "ok") throw new Error(`${read}: ${JSON.stringify(reply)}`);
    sessionV3[`session-v2/${read}`].result.parse(reply.result);
    expect(reply.bytes).toBe(size(reply.result));
    return reply.result;
  }

  /** 首屏全量、整轮、条目列表、详情、增量和三种订阅里的这条子代理条目。 */
  async function views() {
    const opened = ok("sessions/open", { ...at, initialTurnsPage: { itemsView: "full" } });
    const since = { ...at, incarnation: opened.incarnation, since: 0 };
    const rows: Record<string, Row[]> = {
      open: opened.turns.find((t: { turnId: string }) => t.turnId === turnId).items,
      turns: ok("turns/list", { ...at, itemsView: "full" }).data.find(
        (t: { turnId: string }) => t.turnId === turnId,
      ).items,
      list: ok("items/list", { ...at, turnId }).data,
      detail: ok("items/read", { ...at, turnId, itemIds: [agentId] }).data,
      changes: ok("sessions/changes", since).items,
    };
    for (const view of ["full", "summary", "expanded"]) {
      const sent: { method: string; params: any }[] = [];
      const connection = new SessionLiveConnection({
        source: new SessionLiveSource(),
        hostId,
        read: (params) =>
          readLiveChanges(params, {
            context: trust() as never,
            read: async (command) => worker.read(command),
            assertCurrent() {},
          }),
        send(message) {
          sent.push(message as never);
          return true;
        },
      });
      try {
        const options =
          view === "full"
            ? {}
            : view === "summary"
              ? { view: "summary" }
              : { view: "summary", fullTurnIds: [turnId] };
        const reply = await connection.request("session-v2/sessions/subscribe", {
          ...since,
          ...options,
        });
        if ("error" in reply) throw new Error(JSON.stringify(reply.error));
        reply.delivered();
        rows[view] = sent
          .filter((n) => n.method === "session-v2/item/completed")
          .map((n) => n.params.item);
      } finally {
        connection.close();
      }
    }
    const nested = ok("items/list", { ...at, turnId, parentItemId: agentId }).data;
    expect(nested).toMatchObject([
      { type: "agentMessage", parentItemId: agentId, text: { text: "nested only" } },
    ]);
    const found: Record<string, string | undefined> = {};
    for (const [name, list] of Object.entries(rows)) {
      const items = list.filter((row) => row.type === "subAgent" && row.itemId === agentId);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ status: "completed", turnId });
      found[name] = items[0]!.childSessionId;
    }
    // 子会话自己的内容不并进父会话。
    expect(JSON.stringify(rows)).not.toContain("child-log");
    return found;
  }
  const FULL = ["open", "turns", "list", "detail", "changes", "full", "expanded"];
  const exposedAs = (id: string) => ({
    ...Object.fromEntries(FULL.map((name) => [name, id])),
    summary: undefined,
  });
  const hidden = Object.fromEntries([...FULL, "summary"].map((name) => [name, undefined]));

  return {
    dir,
    cwd,
    sessions,
    v2,
    hostId,
    agentId,
    manager,
    get directory() {
      return directory;
    },
    child,
    coverage,
    identity,
    link,
    verify,
    views,
    exposedAs,
    hidden,
    write,
    reopen() {
      worker.close();
      directory.close();
      directory = new SessionV2Directory(v2, sessions);
      worker = createSessionHistoryWorker(v2, sessions);
    },
    raw<T>(run: (db: ReturnType<NonNullable<ReturnType<typeof sqliteDriver>>>) => T): T {
      const db = sqliteDriver()!(join(v2, "directory.sqlite"));
      try {
        return run(db);
      } finally {
        db.close();
      }
    },
  };
}

test("a trusted link exposes the verified child on every full read path but no summary", async () => {
  // 续用的子会话：子会话编号不等于这次的代理编号，父日志也没有交付记录。
  const f = fixture({ agentId: "worker" });
  f.child("resumed-child");
  expect(await f.views()).toEqual(f.hidden);
  expect(f.link("resumed-child")).toBe("linked");
  expect(await f.views()).toEqual(f.exposedAs("resumed-child"));
  expect(f.verify("resumed-child")).toBe(f.coverage("resumed-child"));
  // 关联只核实这一个子代理条目，查询参数里换任何一项都不认。
  expect(f.verify("other")).toBeNull();
  expect(f.verify("resumed-child", { itemId: "elsewhere" })).toBeNull();
  expect(f.verify("resumed-child", { turnId: "elsewhere" })).toBeNull();
  expect(f.verify("resumed-child", { projectId: "project-b" })).toBeNull();
  expect(f.verify("resumed-child", { hostId: "another-host" })).toBeNull();
  expect(f.directory.childHistoryIdentity({} as never, [rootId])).toBeNull();
  expect(
    f.directory.childHistoryIdentity(
      {
        hostId: f.hostId,
        projectId,
        sessionId: parentId,
        turnId,
        itemId: f.agentId,
        childSessionId: "resumed-child",
      },
      ["root-b"],
    ),
  ).toBeNull();
});

/** 由真实的 Agent 工具配合本地执行替身产生父日志里的子代理帧。 */
async function agentFrames(delivers: boolean) {
  const frames: Record<string, unknown>[] = [];
  const agent = BUILTIN_TOOLS.find((tool) => tool.definition.name === "Agent")!;
  await agent.execute({ description: "sample", prompt: "fixture task" }, {
    sessionId: parentId,
    subAgentSpawner: {
      parentStream: (event: Record<string, unknown>) => frames.push(event),
      describe: () => ({ cwd: tmpdir(), permissionMode: "acceptEdits" }),
      spawn: async (request: { agentId: string }) => ({
        sessionId: request.agentId,
        text: "short",
        ...(delivers && { deliveryId: "fixture-delivery" }),
      }),
    },
  } as never);
  const start = frames.find((event) => event.type === "agent_start")!;
  const end = frames.find((event) => event.type === "agent_end")!;
  const child = start.agentId as string;
  expect(end.agentId).toBe(child);
  expect(end.delivery).toEqual(
    delivers ? { id: "fixture-delivery", childSessionId: child } : undefined,
  );
  return {
    child,
    frames: [start, { type: "text_delta", agentId: child, text: "nested only" }, end],
  };
}

for (const delivers of [true, false]) {
  test(`frames from the real Agent tool ${delivers ? "with" : "without"} a delivery expose only a linked child`, async () => {
    const { child, frames } = await agentFrames(delivers);
    const f = fixture({ frames });
    f.child(child);
    expect(await f.views()).toEqual(f.hidden);
    expect(f.link(child)).toBe("linked");
    expect(await f.views()).toEqual(f.exposedAs(child));
    expect(f.verify(child)).toBe(f.coverage(child));
  });
}

test("Core's delivery copy is never trusted, only the verified link", async () => {
  const f = fixture({ agentId: "worker", delivered: "forged-child" });
  f.child("forged-child");
  f.child("real-child");
  // 交付编号指向真实存在、归属正确的子会话也不行：没有受信任的登记。
  expect(await f.views()).toEqual(f.hidden);
  expect(f.verify("forged-child")).toBeNull();
  expect(f.link("real-child")).toBe("linked");
  expect(await f.views()).toEqual(f.exposedAs("real-child"));
  expect(f.verify("forged-child")).toBeNull();
});

test("a worktree child links only when its own recorded worktree belongs to the parent's workspace", async () => {
  const f = fixture();
  const tree = join(f.dir, "worktrees", "child");
  f.child("tree-child", {
    worktree: { root: tree, repositoryRoot: f.cwd, parentWorkspaceRoot: f.cwd },
  });
  const outside = join(f.dir, "worktrees", "outside");
  const other = join(f.dir, "other");
  mkdirSync(other);
  f.child("outside-child", {
    worktree: { root: outside, repositoryRoot: other, parentWorkspaceRoot: other },
  });
  expect(f.link("outside-child")).toBe("refused");
  expect(f.link("tree-child")).toBe("linked");
  expect(await f.views()).toEqual(f.exposedAs("tree-child"));
});

const tree = (dir: string, name: string) => join(dir, "trees", name);

test("a worktree child links from a repository root, subdirectory or other worktree by its recorded origin", async () => {
  for (const layout of ["root", "subdir", "linked"] as const) {
    const f = fixture();
    // 父会话目录固定；仓库主根是它本身、它的上级或旁边另一棵树。Host 不按路径前缀推断。
    const repositoryRoot =
      layout === "root" ? f.cwd : layout === "subdir" ? f.dir : join(f.dir, "main");
    mkdirSync(repositoryRoot, { recursive: true });
    const root = tree(f.dir, layout);
    const state = f.child("tree-child", {
      worktree: { root, repositoryRoot, parentWorkspaceRoot: f.cwd },
    });
    // 真实状态语义：cwd 是仓库主根，执行根是子工作树。
    expect(state.cwd).toBe(repositoryRoot);
    expect(state.workspace).toMatchObject({ kind: "worktree", root });
    expect(f.link("tree-child")).toBe("linked");
    expect(f.verify("tree-child")).toBe(f.coverage("tree-child"));
    expect(await f.views()).toEqual(f.exposedAs("tree-child"));
  }
});

test("a worktree child is refused unless its origin, repository and execution root agree", async () => {
  const cases: Record<string, (f: ReturnType<typeof fixture>, main: string) => void> = {
    // 没有记录发起工作区：仓库主根恰好等于父目录也不算。
    unrecorded: (f) =>
      f.child("c", { worktree: { root: tree(f.dir, "c"), repositoryRoot: f.cwd } }),
    // 发起工作区是父目录的上级或下级：不靠前缀认定。
    above: (f, main) =>
      f.child("c", {
        worktree: { root: tree(f.dir, "c"), repositoryRoot: main, parentWorkspaceRoot: f.dir },
      }),
    below: (f, main) => {
      mkdirSync(join(f.cwd, "nested"));
      f.child("c", {
        worktree: {
          root: tree(f.dir, "c"),
          repositoryRoot: main,
          parentWorkspaceRoot: join(f.cwd, "nested"),
        },
      });
    },
    // 执行根是仓库主根或父目录本身。
    "tree-is-repository": (f, main) =>
      f.child("c", { worktree: { root: main, repositoryRoot: main, parentWorkspaceRoot: f.cwd } }),
    "tree-is-parent": (f, main) =>
      f.child("c", { worktree: { root: f.cwd, repositoryRoot: main, parentWorkspaceRoot: f.cwd } }),
    // 没有项目绑定，或主根标识不同。
    unbound: (f, main) =>
      f.child("c", {
        project: null,
        worktree: { root: tree(f.dir, "c"), repositoryRoot: main, parentWorkspaceRoot: f.cwd },
      }),
    "other-root": (f, main) =>
      f.child("c", {
        project: { projectId, mainRootId: "root-b" },
        worktree: { root: tree(f.dir, "c"), repositoryRoot: main, parentWorkspaceRoot: f.cwd },
      }),
  };
  for (const [name, make] of Object.entries(cases)) {
    const f = fixture();
    const main = join(f.dir, "main");
    mkdirSync(main);
    make(f, main);
    expect([name, f.link("c")]).toEqual([name, "refused"]);
    expect([name, f.verify("c")]).toEqual([name, null]);
    expect(await f.views()).toEqual(f.hidden);
  }
});

test("a worktree child's state must keep the repository as cwd and the worktree as execution root", async () => {
  const edits: Record<string, (state: any, f: ReturnType<typeof fixture>) => unknown> = {
    // 旧规则下 cwd 等于父目录就放行；工作树子的 cwd 必须是它记录的仓库主根。
    "cwd-is-parent": (state, f) => ({ ...state, cwd: f.cwd }),
    "workspace-elsewhere": (state, f) => ({
      ...state,
      workspace: { ...state.workspace, root: tree(f.dir, "other") },
    }),
    "workspace-main": (state) => ({ ...state, workspace: { root: state.cwd, kind: "main" } }),
  };
  for (const [name, edit] of Object.entries(edits)) {
    const f = fixture();
    const main = join(f.dir, "main");
    mkdirSync(main);
    mkdirSync(tree(f.dir, "other"), { recursive: true });
    f.child("c", {
      worktree: { root: tree(f.dir, "c"), repositoryRoot: main, parentWorkspaceRoot: f.cwd },
    });
    const file = join(f.sessions, "c", "state.json");
    writeFileSync(file, JSON.stringify(edit(f.manager.readSessionState("c"), f)));
    expect([name, f.link("c")]).toEqual([name, "refused"]);
    expect(await f.views()).toEqual(f.hidden);
  }
});

test("a linked worktree child loses its entry once its record, its identity or the grant changes", async () => {
  const changes = ["origin", "workspace", "replaced", "grant"] as const;
  for (const change of changes) {
    const f = fixture();
    const main = join(f.dir, "main");
    mkdirSync(main);
    const record = { root: tree(f.dir, "c"), repositoryRoot: main, parentWorkspaceRoot: f.cwd };
    const first = f.child("c", { worktree: record });
    // 父会话有多个根：按父端授权范围登记，子会话仍只记主根。
    expect(f.link("c", { access: { rootIds: [rootId, "docs"] } })).toBe("linked");
    expect(f.verify("c")).toBe(f.coverage("c"));
    expect(await f.views()).toEqual(f.exposedAs("c"));
    const file = join(f.sessions, "c", "state.json");
    const state = f.manager.readSessionState("c")!;
    const worktree = (over: object) => ({
      ...state,
      subAgentContinuation: {
        ...state.subAgentContinuation,
        worktree: { ...state.subAgentContinuation!.worktree, ...over },
      },
    });
    const other = tree(f.dir, "other");
    mkdirSync(other, { recursive: true });
    if (change === "origin")
      writeFileSync(file, JSON.stringify(worktree({ parentWorkspaceRoot: main })));
    if (change === "workspace")
      writeFileSync(
        file,
        JSON.stringify({
          ...worktree({ root: other }),
          workspace: { ...state.workspace, root: other },
        }),
      );
    if (change === "replaced") {
      rmSync(join(f.sessions, "c"), { recursive: true });
      await Bun.sleep(2);
      expect(f.child("c", { worktree: record }).startedAt).not.toBe(first.startedAt);
      expect(f.link("c")).toBe("conflict");
    }
    if (change === "grant") {
      // 失去父会话的根授权：独立入口复核不通过，父会话里的条目原样可读。
      const ref = { hostId: f.hostId, projectId, sessionId: parentId, turnId, itemId: f.agentId };
      expect(
        f.directory.childHistoryIdentity({ ...ref, childSessionId: "c" }, ["docs"], f.cwd),
      ).toBeNull();
      expect(
        f.directory.childHistoryIdentity({ ...ref, childSessionId: "c" }, [rootId, "docs"], f.cwd),
      ).toBe(f.coverage("c"));
      continue;
    }
    expect([change, f.verify("c")]).toEqual([change, null]);
    expect(await f.views()).toEqual(f.hidden);
  }
});

test("an ordinary child must run in the parent's own directory", async () => {
  const f = fixture();
  const elsewhere = join(f.dir, "elsewhere");
  f.child("in-place");
  f.child("moved", { cwd: elsewhere });
  // 普通子不带工作树记录，自称工作树也不改变判断。
  f.child("claims-tree", { cwd: elsewhere });
  const file = join(f.sessions, "claims-tree", "state.json");
  const state = f.manager.readSessionState("claims-tree")!;
  writeFileSync(
    file,
    JSON.stringify({ ...state, workspace: { root: elsewhere, kind: "worktree" } }),
  );
  expect(f.link("moved")).toBe("refused");
  expect(f.link("claims-tree")).toBe("refused");
  expect(f.link("in-place")).toBe("linked");
  expect(await f.views()).toEqual(f.exposedAs("in-place"));
});

test("linking is idempotent, conflicts are refused, and the link survives reopening", async () => {
  const f = fixture();
  f.child("child-a");
  f.child("child-b");
  expect(f.link("child-a")).toBe("linked");
  expect(f.link("child-a")).toBe("duplicate");
  expect(f.link("child-b")).toBe("conflict");
  expect(f.verify("child-b")).toBeNull();
  // 同一个子会话可以由另一轮的子代理条目续用，各自登记。
  f.write(parentId, "run-1", [
    { type: "session_user_message", clientMessageId: "user-1", text: "again" },
    { type: "agent_start", agentId: "again", description: "resume" },
    { type: "agent_end", agentId: "again", text: "done" },
    { type: "turn_complete", reason: "completed" },
  ]);
  expect(f.link("child-a", { turnId: "run-1", itemId: "again" })).toBe("linked");
  f.reopen();
  expect(f.link("child-a")).toBe("duplicate");
  expect(f.verify("child-a")).toBe(f.coverage("child-a"));
  expect(f.verify("child-a", { turnId: "run-1", itemId: "again" })).toBe(f.coverage("child-a"));
  expect(await f.views()).toEqual(f.exposedAs("child-a"));
});

test("the linked child gains no ordinary directory, draft or input ability", () => {
  const f = fixture();
  f.child("child-a");
  expect(f.link("child-a")).toBe("linked");
  const { directory, hostId } = f;
  const scope = { hostId, projectId, sessionId: "child-a" };
  expect(directory.historyIdentity(scope, [rootId], f.cwd)).toBeNull();
  expect(directory.canRead(scope, [rootId], f.cwd)).toBe(false);
  expect(directory.registeredProject("child-a")).toBeUndefined();
  expect(directory.ownsSession("child-a")).toBe(false);
  expect(directory.sessionRecord(scope, [rootId], f.cwd)).toBeNull();
  const state = f.manager.readSessionState("child-a")!;
  expect(directory.register({ sessionId: "child-a", projectId, createdAt: state.startedAt })).toBe(
    false,
  );
  const key = { ...scope, operationId: "op", inputId: "in" };
  expect(directory.inputReservation(key, [rootId], "desktop:a", "digest", true)).toBeNull();
  expect(directory.list({ hostId, projectId })?.sessions.map((s) => s.sessionId)).toEqual([
    parentId,
  ]);
});

const refusals: [string, (f: ReturnType<typeof fixture>) => Record<string, unknown> | void][] = [
  ["an absent child", () => {}],
  ["a child without a published journal", (f) => void f.child("c", { publish: false })],
  ["a child of another parent", (f) => void f.child("c", { owner: "another-parent" })],
  ["a top-level Session", (f) => void f.child("c", { owner: null, origin: "desktop" })],
  ["a non-subagent origin", (f) => void f.child("c", { origin: "desktop" })],
  [
    // Core never persists an ephemeral Session; a forged state must still be refused.
    "an ephemeral child",
    (f) => {
      const state = f.child("c");
      writeFileSync(
        join(f.sessions, "c", "state.json"),
        JSON.stringify({ ...f.manager.readSessionState("c"), ephemeral: true }),
      );
      expect(state.ephemeral).toBeUndefined();
    },
  ],
  [
    "another project",
    (f) => void f.child("c", { project: { projectId: "project-b", mainRootId: rootId } }),
  ],
  ["another root", (f) => void f.child("c", { project: { projectId, mainRootId: "root-b" } })],
  ["no project binding", (f) => void f.child("c", { project: null })],
  ["another workspace", (f) => void f.child("c", { cwd: join(f.dir, "elsewhere") })],
  [
    "an ordinary registered Session",
    (f) => {
      const state = f.child("c", { owner: null, origin: "desktop" });
      expect(f.directory.register({ sessionId: "c", projectId, createdAt: state.startedAt })).toBe(
        true,
      );
    },
  ],
  [
    "a mobile draft",
    (f) => {
      f.child("c");
      f.raw((db) =>
        db.run("INSERT INTO mobile_session_drafts VALUES (?,?,?,?,?,?)", [
          "c",
          projectId,
          "mobile:a",
          rootId,
          "mount",
          "x".repeat(64),
        ]),
      );
    },
  ],
  [
    "a child whose journal is damaged",
    (f) => {
      f.child("c");
      writeFileSync(join(f.sessions, "c", "output-journal.jsonl"), "damaged\n");
    },
  ],
  [
    "a child whose state cannot be read",
    (f) => {
      f.child("c");
      writeFileSync(join(f.sessions, "c", "state.json"), "{");
    },
  ],
  ["the parent itself", () => ({ childSessionId: parentId })],
  ["another host", (f) => (f.child("c"), { hostId: "another-host" })],
  ["another project for the parent", (f) => (f.child("c"), { projectId: "project-b" })],
  ["an unauthorized root", (f) => (f.child("c"), { access: { rootIds: ["root-b"] } })],
  ["no authorized root", (f) => (f.child("c"), { access: { rootIds: [] } })],
  [
    "another workspace for the parent",
    (f) => (f.child("c"), { access: { cwd: join(f.dir, "sessions") } }),
  ],
  ["an unregistered parent", (f) => (f.child("c"), { sessionId: "nobody" })],
  ["an empty item", (f) => (f.child("c"), { itemId: "" })],
  ["an oversized turn", (f) => (f.child("c"), { turnId: "t".repeat(513) })],
  ["an invalid child id", () => ({ childSessionId: "../c" })],
];
for (const [name, arrange] of refusals) {
  test(`linking refuses ${name}`, async () => {
    const f = fixture({ delivered: "c" });
    const over = arrange(f) ?? {};
    expect(f.link((over.childSessionId as string) ?? "c", over)).toBe("refused");
    expect(f.verify((over.childSessionId as string) ?? "c")).toBeNull();
    expect(await f.views()).toEqual(f.hidden);
  });
}

test("a stale, replaced or unreadable link leaves the parent and its nested items intact", async () => {
  const f = fixture();
  const first = f.child("child-a");
  expect(f.link("child-a")).toBe("linked");
  expect(await f.views()).toEqual(f.exposedAs("child-a"));

  // 同名替换：删掉原子会话，再以同名建一个新的、同样归属父会话的子会话。
  rmSync(join(f.sessions, "child-a"), { recursive: true });
  await Bun.sleep(2);
  const second = f.child("child-a");
  expect(second.startedAt).not.toBe(first.startedAt);
  expect(f.verify("child-a")).toBeNull();
  expect(await f.views()).toEqual(f.hidden);
  // 登记不会被同名的新会话改写。
  expect(f.link("child-a")).toBe("conflict");

  // 子会话被改成别的父会话所有。
  const g = fixture();
  g.child("child-b");
  expect(g.link("child-b")).toBe("linked");
  const state = g.manager.readSessionState("child-b")!;
  writeFileSync(
    join(g.sessions, "child-b", "state.json"),
    JSON.stringify({ ...state, parentSessionId: "another-parent" }),
  );
  expect(g.verify("child-b")).toBeNull();
  expect(await g.views()).toEqual(g.hidden);

  // 子会话的日志损坏。
  const h = fixture();
  h.child("child-c");
  expect(h.link("child-c")).toBe("linked");
  writeFileSync(join(h.sessions, "child-c", "output-journal.jsonl"), "damaged\n");
  expect(h.verify("child-c")).toBeNull();
  expect(await h.views()).toEqual(h.hidden);

  // 关联表读不出来：父会话照常读。
  const k = fixture();
  k.child("child-d");
  expect(k.link("child-d")).toBe("linked");
  k.raw((db) => db.exec("DROP TABLE session_child_links"));
  expect(await k.views()).toEqual(k.hidden);
});

test("pages and items/read without a trusted resolver never return a child id", () => {
  const f = fixture({ delivered: "child-a" });
  f.child("child-a");
  expect(f.link("child-a")).toBe("linked");
  const index = new SessionHistoryIndex(f.v2, f.sessions);
  cleanups.push(() => index.close());
  const pages = new SessionHistoryPages(index);
  const context = { hostId: f.hostId, access, expectedCoverageIdentity: f.identity()! };
  const at = { hostId: f.hostId, sessionId: parentId, turnId };
  const list = pages.items(at, context);
  const read = readSessionHistoryItems(index, f.sessions, { ...at, itemIds: [f.agentId] }, context);
  if (list.status !== "ok" || read.status !== "ok") throw new Error("read failed");
  for (const item of [...list.result.data, ...read.result.data])
    expect("childSessionId" in item).toBe(false);
});
