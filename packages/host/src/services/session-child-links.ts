/**
 * 原生子会话的单独关联（`directory.sqlite` 的 `session_child_links`）。
 *
 * 子会话不进 `registered_sessions`：不列出、不做草稿、不能写入或提交输入。
 * 只有受信任的运行生命周期经 `SessionV2Directory.linkChildSession` 写入一条
 * 「父会话登记身份 + 发起轮 + 子代理条目 → 子会话及其日志身份」的关联，读取从不写入。
 * Host 对外给出 `childSessionId` 前逐条核实这条关联和磁盘上的子会话，Core 折进条目的
 * 交付编号一律不用。
 */
import { realpathSync } from "node:fs";
import type { SessionState } from "@cjhyy/code-shell-core";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { unassignedSessionProject, type SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { publishedHead } from "./session-directory-activity.js";
import { readSessionListStateSync } from "./session-files.js";

/** 同 `session-v2-directory.ts`。 */
const SESSION_ID = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
/** 条目和轮的公开标识上限（`v3Id`）。 */
const ITEM_ID_LENGTH = 512;
const STATE_BYTES = 1024 * 1024;

/** 本次读取中这个父会话已核实的关联：子代理条目 → 子会话编号。 */
export type ChildLinks = (turnId: string, itemId: string) => string | undefined;

/** 运行生命周期要登记的一条关联。 */
export interface ChildLinkRequest {
  /** 父会话。 */
  sessionId: string;
  /** 发起子代理的那一轮。 */
  turnId: string;
  /** 父日志里这个子代理的 `subAgent` 条目。 */
  itemId: string;
  childSessionId: string;
}

/** 目录已按当前授权核实的父会话。 */
export interface ChildLinkParent {
  incarnation: string;
  projectId: string;
  state: SessionState;
}

export type ChildLinkResult = "linked" | "duplicate" | "conflict" | "refused";

type LinkRow = {
  sessionId: string;
  incarnation: string;
  turnId: string;
  itemId: string;
  childSessionId: string;
  childIncarnation: string;
  childCreatedAt: number;
  projectId: string;
  rootId: string;
  cwd: string;
};
/** `cwd` is the child's execution root; `launch` the parent root it must have started from. */
type Child = { state: SessionState; incarnation: string; cwd: string; launch: string };

const AT = "sessionId=? AND incarnation=? AND turnId=? AND itemId=?";
const id = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && value.length <= ITEM_ID_LENGTH;
const rootOf = (state: SessionState) => state.project?.mainRootId ?? unassignedSessionProject;
const projectOf = (state: SessionState) => state.project?.projectId ?? unassignedSessionProject;

function realpath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** 普通登记或手机草稿已经占用这个编号。 */
function ordinary(db: StorageDatabase, sessionId: string) {
  return !!db.get(
    `SELECT 1 FROM registered_sessions WHERE sessionId=?
      UNION ALL SELECT 1 FROM mobile_session_drafts WHERE sessionId=?`,
    [sessionId, sessionId],
  );
}

/**
 * 磁盘上的子会话此刻能证明的事实：真正归属这个父会话的非临时子代理会话，
 * 带一份自己已发布、可验证的日志。只读有界的 state 和日志头，不重放日志。
 */
function childOf(root: string, childSessionId: string, parentSessionId: string): Child | undefined {
  if (!SESSION_ID.test(childSessionId) || childSessionId === parentSessionId) return;
  let state: SessionState;
  try {
    state = JSON.parse(readSessionListStateSync(root, childSessionId, STATE_BYTES)) as SessionState;
  } catch {
    return;
  }
  const continuation = state?.subAgentContinuation;
  if (
    state?.sessionId !== childSessionId ||
    state.kind !== "work" ||
    state.origin !== "subagent" ||
    state.parentSessionId !== parentSessionId ||
    (continuation !== undefined && continuation?.parentSessionId !== parentSessionId) ||
    state.ephemeral ||
    state.outputRecoveryIncomplete ||
    state.project?.projectId === unassignedSessionProject ||
    (state.project && typeof state.project.mainRootId !== "string") ||
    typeof state.cwd !== "string" ||
    !Number.isSafeInteger(state.startedAt)
  )
    return;
  let head: ReturnType<typeof publishedHead>;
  try {
    head = publishedHead(root, childSessionId);
  } catch {
    return;
  }
  if ("status" in head || !head.incarnation) return;
  const roots = workspaceOf(state);
  return roots && { state, incarnation: head.coverage, ...roots };
}

/**
 * 普通子在父会话目录里执行。工作树子的状态里 cwd 是仓库主根、执行根是子工作树，
 * 发起工作区取 Core 在创建时经 Git 核实并记下的父目录：不执行 Git，也不按路径前缀推断。
 * 没有记下发起工作区的工作树子不能证明归属。
 */
function workspaceOf(state: SessionState): Pick<Child, "cwd" | "launch"> | undefined {
  const cwd = realpath(state.cwd);
  const tree = state.subAgentContinuation?.worktree;
  if (!cwd || !tree) return cwd ? { cwd, launch: cwd } : undefined;
  if (
    typeof tree.root !== "string" ||
    typeof tree.repositoryRoot !== "string" ||
    typeof tree.parentWorkspaceRoot !== "string" ||
    state.workspace?.kind !== "worktree" ||
    typeof state.workspace.root !== "string"
  )
    return;
  const root = realpath(tree.root);
  const launch = realpath(tree.parentWorkspaceRoot);
  if (
    !root ||
    !launch ||
    realpath(tree.repositoryRoot) !== cwd ||
    realpath(state.workspace.root) !== root ||
    root === cwd ||
    root === launch
  )
    return;
  return { cwd: root, launch };
}

/** 父会话当前的主根目录，只读有界的 state。 */
function parentCwdOf(root: string, parentSessionId: string) {
  try {
    const state = JSON.parse(
      readSessionListStateSync(root, parentSessionId, STATE_BYTES),
    ) as SessionState;
    return state?.sessionId === parentSessionId && typeof state.cwd === "string"
      ? realpath(state.cwd)
      : undefined;
  } catch {
    return;
  }
}

/** 在调用方的目录事务里登记。重复登记同一关联幂等，同一条目换子会话或子会话换了身份都拒绝。 */
export function recordChildLink(
  db: StorageDatabase,
  root: string,
  request: ChildLinkRequest,
  parent: ChildLinkParent,
): ChildLinkResult {
  const { sessionId, turnId, itemId, childSessionId } = request;
  if (!id(turnId) || !id(itemId) || !SESSION_ID.test(childSessionId)) return "refused";
  if (ordinary(db, childSessionId)) return "refused";
  const child = childOf(root, childSessionId, sessionId);
  const parentCwd = realpath(parent.state.cwd);
  if (
    !child ||
    !parentCwd ||
    projectOf(child.state) !== parent.projectId ||
    rootOf(child.state) !== rootOf(parent.state) ||
    child.launch !== parentCwd
  )
    return "refused";
  const row: LinkRow = {
    sessionId,
    incarnation: parent.incarnation,
    turnId,
    itemId,
    childSessionId,
    childIncarnation: child.incarnation,
    childCreatedAt: child.state.startedAt,
    projectId: parent.projectId,
    rootId: rootOf(parent.state),
    cwd: child.cwd,
  };
  const prior = db.get<LinkRow>(`SELECT * FROM session_child_links WHERE ${AT}`, [
    sessionId,
    parent.incarnation,
    turnId,
    itemId,
  ]);
  if (prior)
    return (Object.keys(row) as (keyof LinkRow)[]).every((key) => prior[key] === row[key])
      ? "duplicate"
      : "conflict";
  db.run("INSERT INTO session_child_links VALUES (?,?,?,?,?,?,?,?,?,?)", Object.values(row));
  return "linked";
}

/**
 * 父会话当前登记身份下这一条子代理条目的关联，且磁盘上的子会话仍是登记时那一个。
 * 失效、被替换、读不出或从未登记都没有结果，绝不影响父会话本身的读取。
 */
export function verifiedChildLink(
  db: StorageDatabase,
  root: string,
  parentSessionId: string,
  parentIncarnation: string,
  turnId: string,
  itemId: string,
): { childSessionId: string; incarnation: string; rootId: string } | undefined {
  try {
    if (!id(turnId) || !id(itemId)) return;
    const row = db.get<LinkRow>(
      `SELECT l.* FROM session_child_links l JOIN registered_sessions r
        ON r.sessionId=l.sessionId AND r.incarnation=l.incarnation AND r.projectId=l.projectId
        WHERE l.sessionId=? AND l.incarnation=? AND l.turnId=? AND l.itemId=?`,
      [parentSessionId, parentIncarnation, turnId, itemId],
    );
    if (!row || ordinary(db, row.childSessionId)) return;
    const child = childOf(root, row.childSessionId, parentSessionId);
    if (
      !child ||
      child.incarnation !== row.childIncarnation ||
      child.state.startedAt !== row.childCreatedAt ||
      child.cwd !== row.cwd ||
      child.launch !== parentCwdOf(root, parentSessionId) ||
      projectOf(child.state) !== row.projectId ||
      rootOf(child.state) !== row.rootId
    )
      return;
    return {
      childSessionId: row.childSessionId,
      incarnation: row.childIncarnation,
      rootId: row.rootId,
    };
  } catch {
    return;
  }
}

/** 一次读取内按条目缓存的核实结果。 */
export function childLinkResolver(
  db: StorageDatabase,
  root: string,
  parentSessionId: string,
  parentIncarnation: string,
): ChildLinks {
  const seen = new Map<string, string | undefined>();
  return (turnId, itemId) => {
    const key = JSON.stringify([turnId, itemId]);
    if (!seen.has(key))
      seen.set(
        key,
        verifiedChildLink(db, root, parentSessionId, parentIncarnation, turnId, itemId)
          ?.childSessionId,
      );
    return seen.get(key);
  };
}

/** 存储线程里的读取：用该线程已有的目录连接，连接打不开时没有任何关联。 */
export function directoryChildLinks(
  open: () => StorageDatabase | undefined,
  root: string,
  parentSessionId: string,
  parentIncarnation: string,
): ChildLinks {
  let resolve: ChildLinks | undefined;
  return (turnId, itemId) => {
    try {
      const db = open();
      if (!db) return;
      resolve ??= childLinkResolver(db, root, parentSessionId, parentIncarnation);
      return resolve(turnId, itemId);
    } catch {
      return;
    }
  };
}

/** 公开条目里的子会话编号只来自已核实的关联。须在计量字节之前调用。 */
export function withChildLink(item: SessionItem, links?: ChildLinks): SessionItem {
  if (item.type !== "subAgent" || item.agentKind !== "native" || !links) return item;
  const childSessionId = links(item.turnId, item.itemId);
  return childSessionId ? { ...item, childSessionId } : item;
}
