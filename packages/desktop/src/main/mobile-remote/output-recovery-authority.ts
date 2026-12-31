import { sessionArchiveTime } from "../session-archive-authority.js";
import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { SessionManager, sessionsRoot, codeShellHome } from "@cjhyy/code-shell-core";
import { isQuickChatSessionId } from "@cjhyy/code-shell-core/internal";
import { sessionDirectoryChanged } from "@cjhyy/code-shell-core/session-v2";
import { getProjectStore } from "../project-store.js";
import { assertDesktopSessionId } from "../session-validation.js";
import {
  getSessionWorkspaceAuthorityForUi,
  WorkspaceGitError,
} from "../session-workspace-service.js";

/** The Session is the caller's; only its record cannot be extended. */
export class SessionOutputIncompleteError extends Error {
  constructor() {
    super("会话输出记录不完整，暂时无法继续");
  }
}

/** The Session is the caller's; only the folder it would run in is gone. */
export class SessionFolderMissingError extends Error {
  constructor() {
    super("会话的工作目录不存在，暂时无法继续");
  }
}

/** The Session is the caller's; it has to leave the archive before it can run. */
export class SessionArchivedError extends Error {
  constructor() {
    super("会话已归档，请恢复后再发送");
  }
}

/** The Session is still there but moved to another folder meanwhile. Ask again. */
export class SessionMovedError extends Error {
  constructor() {
    super("会话的工作目录已变化，请重试");
  }
}

/**
 * The answer when the Session is still the caller's. Any other failure is a loss
 * of access: clients drop a revoked Session from every list.
 */
export function sessionUnavailable(error: unknown) {
  if (error instanceof SessionMovedError)
    return { code: sessionDirectoryChanged, message: error.message };
  if (
    error instanceof SessionOutputIncompleteError ||
    error instanceof SessionFolderMissingError ||
    error instanceof SessionArchivedError
  )
    return { code: -32603, message: error.message };
  if (error instanceof WorkspaceGitError)
    return { code: -32603, message: "无法读取会话目录的 Git 状态，请稍后重试" };
}

/** Authority for a Host-minted Session before its first canonical record exists. */
export function mobileNewSessionAuthority(cwd: string, projectId?: string | null, rootId?: string) {
  const snapshot = () => {
    const store = getProjectStore();
    const noRepo = store.isNoRepoCwd(cwd);
    const root = noRepo ? undefined : store.resolveExactRootSync(cwd);
    if (!noRepo && !root) throw new Error("New Session project is not mounted");
    if (
      (projectId === null && !noRepo) ||
      (projectId && root?.project.id !== projectId) ||
      (rootId && root?.mainRoot.id !== rootId)
    )
      throw new Error("New Session project authority changed");
    const directory = lstatSync(cwd);
    if (!directory.isDirectory() || directory.isSymbolicLink())
      throw new Error("invalid project root");
    return JSON.stringify([
      noRepo,
      root?.project.id,
      root?.mainRoot.id,
      directory.dev,
      directory.ino,
    ]);
  };
  const stamp = snapshot();
  return {
    cwd,
    mainRoot: cwd,
    projectId,
    // Match the persisted workspace's explicit null for the Host-owned root.
    // Launching an external runtime can create that record before the first input.
    rootId: projectId === null ? null : rootId,
    stamp,
    assertCurrent: () => {
      if (snapshot() !== stamp) throw new Error("New Session project authority changed");
    },
  };
}

/**
 * Re-resolve mounted project authority for every page; no worker or runtime is
 * started. `recordOnly` is for callers that never run anything: they may read a
 * damaged record, or a Session whose worktree folder is gone.
 */
export async function mobileSessionCommandAuthority(
  sessionId: string,
  requireUnarchived = false,
  directoryRead = false,
  recordOnly = false,
) {
  return sessionAuthority(sessionId, false, requireUnarchived, directoryRead, recordOnly);
}

/**
 * Read-only variant for the phone's paged history and live output of a
 * selected Session. It also admits Mimi's own Session, which the phone shows
 * but never writes to: commands keep using mobileSessionCommandAuthority.
 */
export async function mobileSessionReadAuthority(sessionId: string) {
  return sessionAuthority(sessionId, true);
}

// Every read below goes to the files; only the constructor's directory setup
// and fork-staging sweep are skipped after the first use of a root.
let reader: { root: string; manager: SessionManager } | undefined;
function sessionReader() {
  const root = sessionsRoot();
  if (reader?.root !== root) reader = { root, manager: new SessionManager(root) };
  return reader.manager;
}

async function sessionAuthority(
  sessionId: string,
  readsMimi: boolean,
  requireUnarchived = false,
  directoryRead = false,
  recordOnly = false,
) {
  const assertRecorded = (state: { outputRecoveryIncomplete?: boolean }) => {
    if (state.outputRecoveryIncomplete && !recordOnly) throw new SessionOutputIncompleteError();
  };
  const executionFolder = (path: string) => {
    let folder: Stats;
    try {
      folder = lstatSync(path);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      if (recordOnly) return undefined;
      throw new SessionFolderMissingError();
    }
    if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error("invalid workspace root");
    return folder;
  };
  // Commands and Desktop v3 reads admit a Quick Chat, the one ephemeral Session
  // the directory holds; the phone's read-only variant still refuses it.
  const refused = (state: { kind?: string; ephemeral?: boolean } | undefined) =>
    (state?.kind === "pet" && !readsMimi) ||
    (state?.ephemeral === true && (readsMimi || !isQuickChatSessionId(sessionId)));
  assertDesktopSessionId(sessionId);
  const directory = lstatSync(join(sessionsRoot(), sessionId));
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("invalid Session");
  const manager = sessionReader();
  const state = manager.readSessionState(sessionId);
  if (!state || state.parentSessionId || refused(state))
    throw new Error("Session recovery unavailable");
  assertRecorded(state);
  // The Host-owned main workspace has no project or worktree to look up.
  // Recheck its live identity and binding across the storage read. Never use
  // this for commands, linked roots, or a user-selected workspace.
  const ownedRoot = join(codeShellHome(), "no-repo");
  const local = (row: typeof state) =>
    row &&
    row.sessionId === sessionId &&
    row.kind === "work" &&
    !row.ephemeral &&
    !row.parentSessionId &&
    !row.outputRecoveryIncomplete &&
    !row.project &&
    row.cwd === ownedRoot &&
    (!row.workspace ||
      (row.workspace.kind === "main" &&
        row.workspace.root === ownedRoot &&
        !row.workspace.worktree));
  if (directoryRead && !requireUnarchived && local(state)) {
    const root = lstatSync(ownedRoot);
    if (!root.isDirectory() || root.isSymbolicLink()) throw Error("Invalid owned root");
    const stamp = JSON.stringify([
      directory.dev,
      directory.ino,
      state.startedAt,
      root.dev,
      root.ino,
      state.workspace,
    ]);
    return {
      cwd: ownedRoot,
      mainRoot: ownedRoot,
      rootId: null,
      projectId: null,
      stamp,
      assertCurrent() {
        const now = manager.readSessionState(sessionId);
        const dir = lstatSync(join(sessionsRoot(), sessionId));
        const mounted = lstatSync(ownedRoot);
        if (
          !dir.isDirectory() ||
          dir.isSymbolicLink() ||
          !mounted.isDirectory() ||
          mounted.isSymbolicLink() ||
          !now ||
          refused(now) ||
          dir.dev !== directory.dev ||
          dir.ino !== directory.ino ||
          now.startedAt !== state.startedAt ||
          mounted.dev !== root.dev ||
          mounted.ino !== root.ino
        )
          throw Error("Directory workspace changed");
        if (!local(now) || JSON.stringify(now.workspace) !== JSON.stringify(state.workspace))
          throw new SessionMovedError();
      },
    };
  }
  const authority = await getSessionWorkspaceAuthorityForUi(sessionId, { directoryRead });
  if (authority.rootStatus !== "ok") throw new Error("Session project unavailable");
  // Bind the state resolved after asynchronous project probes, while rejecting
  // Session replacement across the await.
  if (requireUnarchived && (await sessionArchiveTime(sessionId, state.archivedAt)) !== undefined)
    throw new SessionArchivedError();
  const boundState = manager.readSessionState(sessionId);
  const boundDirectory = lstatSync(join(sessionsRoot(), sessionId));
  const workspace = manager.getSessionWorkspace(sessionId);
  if (
    !boundState ||
    boundState.startedAt !== state.startedAt ||
    boundState.parentSessionId ||
    refused(boundState) ||
    !boundDirectory.isDirectory() ||
    boundDirectory.isSymbolicLink() ||
    boundDirectory.dev !== directory.dev ||
    boundDirectory.ino !== directory.ino
  )
    throw new Error("Session command authority changed");
  if (
    JSON.stringify([boundState.cwd, boundState.project, boundState.workspace]) !==
      JSON.stringify([state.cwd, state.project, state.workspace]) ||
    JSON.stringify(workspace) !== JSON.stringify(authority.workspace)
  )
    throw new SessionMovedError();
  if (workspace?.kind === "worktree" && workspace.worktree?.path !== workspace.root)
    throw new Error("Session command authority changed");
  assertRecorded(boundState);
  const noRepo = getProjectStore().isNoRepoCwd(authority.mainRoot);
  const registered = noRepo ? undefined : getProjectStore().registeredRootSync(authority.mainRoot);
  if (!noRepo && !registered) throw new Error("Session root is not mounted");
  if (
    registered &&
    authority.projectId &&
    (registered.projectId !== authority.projectId || registered.rootId !== authority.mainRootId)
  )
    throw new Error("Session command authority changed");
  const root = lstatSync(authority.mainRoot);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("invalid project root");
  const executionRoot = executionFolder(authority.workspace.root);
  // Main roots may retain /tmp versus /private/tmp spelling on macOS.
  if (
    workspace?.kind === "main" &&
    (executionRoot?.dev !== root.dev || executionRoot.ino !== root.ino)
  )
    throw new Error("Session command authority changed");
  const stamp = JSON.stringify([
    directory.dev,
    directory.ino,
    state.startedAt,
    authority.projectId,
    authority.mainRootId,
    authority.mainRoot,
    root.dev,
    root.ino,
    authority.workspace,
    executionRoot?.dev,
    executionRoot?.ino,
    registered?.projectId,
    registered?.rootId,
  ]);
  const binding = JSON.stringify([
    boundState.cwd,
    boundState.project,
    boundState.workspace,
    workspace,
  ]);
  const assertCurrent = () => {
    const now = manager.readSessionState(sessionId);
    const session = lstatSync(join(sessionsRoot(), sessionId));
    if (
      !now ||
      now.startedAt !== boundState.startedAt ||
      now.parentSessionId ||
      refused(now) ||
      !session.isDirectory() ||
      session.isSymbolicLink() ||
      session.dev !== directory.dev ||
      session.ino !== directory.ino
    )
      throw new Error("Session command authority changed");
    // Whether its new folder is allowed is for the next call to decide.
    if (
      JSON.stringify([
        now.cwd,
        now.project,
        now.workspace,
        manager.getSessionWorkspace(sessionId),
      ]) !== binding
    )
      throw new SessionMovedError();
    const currentRoot = lstatSync(authority.mainRoot);
    const currentNoRepo = getProjectStore().isNoRepoCwd(authority.mainRoot);
    const mounted = currentNoRepo
      ? undefined
      : getProjectStore().registeredRootSync(authority.mainRoot);
    if (
      !currentRoot.isDirectory() ||
      currentRoot.isSymbolicLink() ||
      currentRoot.dev !== root.dev ||
      currentRoot.ino !== root.ino ||
      currentNoRepo !== noRepo ||
      (!noRepo &&
        (!mounted ||
          mounted.projectId !== registered?.projectId ||
          mounted.rootId !== registered?.rootId))
    )
      throw new Error("Session command authority changed");
    const folder = executionFolder(authority.workspace.root);
    if (folder?.dev !== executionRoot?.dev || folder?.ino !== executionRoot?.ino)
      throw new SessionMovedError();
    assertRecorded(now);
  };
  assertCurrent();
  return {
    assertCurrent,
    stamp,
    cwd: authority.workspace.root,
    mainRoot: authority.mainRoot,
    projectId: authority.projectId,
    rootId: authority.mainRootId,
  };
}
