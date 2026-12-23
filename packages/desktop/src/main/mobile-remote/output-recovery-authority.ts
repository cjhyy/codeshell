import { sessionArchiveTime } from "../session-archive-authority.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, sessionsRoot, codeShellHome } from "@cjhyy/code-shell-core";
import { isQuickChatSessionId } from "@cjhyy/code-shell-core/internal";
import { getProjectStore } from "../project-store.js";
import { assertDesktopSessionId } from "../session-validation.js";
import { getSessionWorkspaceAuthorityForUi } from "../session-workspace-service.js";

/** The Session is the caller's; only its record cannot be extended. Not a revocation. */
export class SessionOutputIncompleteError extends Error {
  constructor() {
    super("会话输出记录不完整，暂时无法继续");
  }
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
    rootId,
    stamp,
    assertCurrent: () => {
      if (snapshot() !== stamp) throw new Error("New Session project authority changed");
    },
  };
}

/**
 * Re-resolve mounted project authority for every page; no worker or runtime is
 * started. `readsIncomplete` is for the directory's own reads: it answers a
 * damaged record with a read failure, so the Session stays listed.
 */
export async function mobileSessionCommandAuthority(
  sessionId: string,
  requireUnarchived = false,
  directoryRead = false,
  readsIncomplete = false,
) {
  return sessionAuthority(sessionId, false, requireUnarchived, directoryRead, readsIncomplete);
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
  readsIncomplete = false,
) {
  const assertRecorded = (state: { outputRecoveryIncomplete?: boolean }) => {
    if (state.outputRecoveryIncomplete && !readsIncomplete)
      throw new SessionOutputIncompleteError();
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
          !local(now) ||
          stamp !==
            JSON.stringify([
              dir.dev,
              dir.ino,
              now.startedAt,
              mounted.dev,
              mounted.ino,
              now.workspace,
            ])
        )
          throw Error("Directory workspace changed");
      },
    };
  }
  const authority = await getSessionWorkspaceAuthorityForUi(sessionId, { directoryRead });
  if (authority.rootStatus !== "ok") throw new Error("Session project unavailable");
  // Bind the state resolved after asynchronous project probes, while rejecting
  // Session replacement across the await.
  if (requireUnarchived && (await sessionArchiveTime(sessionId, state.archivedAt)) !== undefined)
    throw new Error("Session recovery unavailable");
  const boundState = manager.readSessionState(sessionId);
  const boundDirectory = lstatSync(join(sessionsRoot(), sessionId));
  const workspace = manager.getSessionWorkspace(sessionId);
  if (
    !boundState ||
    boundState.startedAt !== state.startedAt ||
    JSON.stringify([boundState.cwd, boundState.project, boundState.workspace]) !==
      JSON.stringify([state.cwd, state.project, state.workspace]) ||
    boundState.parentSessionId ||
    refused(boundState) ||
    !boundDirectory.isDirectory() ||
    boundDirectory.isSymbolicLink() ||
    boundDirectory.dev !== directory.dev ||
    boundDirectory.ino !== directory.ino ||
    JSON.stringify(workspace) !== JSON.stringify(authority.workspace) ||
    (workspace?.kind === "worktree" && workspace.worktree?.path !== workspace.root)
  )
    throw new Error("Session command authority changed");
  assertRecorded(boundState);
  const noRepo = getProjectStore().isNoRepoCwd(authority.mainRoot);
  const registered = noRepo
    ? undefined
    : getProjectStore().resolveExactRootSync(authority.mainRoot);
  if (!noRepo && !registered) throw new Error("Session root is not mounted");
  if (
    registered &&
    authority.projectId &&
    (registered.project.id !== authority.projectId ||
      registered.mainRoot.id !== authority.mainRootId)
  )
    throw new Error("Session command authority changed");
  const root = lstatSync(authority.mainRoot);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("invalid project root");
  const executionRoot = lstatSync(authority.workspace.root);
  if (!executionRoot.isDirectory() || executionRoot.isSymbolicLink())
    throw new Error("invalid workspace root");
  // Main roots may retain /tmp versus /private/tmp spelling on macOS.
  if (
    workspace?.kind === "main" &&
    (executionRoot.dev !== root.dev || executionRoot.ino !== root.ino)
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
    executionRoot.dev,
    executionRoot.ino,
    registered?.project.id,
    registered?.mainRoot.id,
  ]);
  const sessionAuthority = JSON.stringify([
    boundState.startedAt,
    boundState.cwd,
    boundState.project,
    boundState.workspace,
    workspace,
  ]);
  const assertCurrent = () => {
    const now = manager.readSessionState(sessionId);
    const session = lstatSync(join(sessionsRoot(), sessionId));
    const currentRoot = lstatSync(authority.mainRoot);
    const currentExecutionRoot = lstatSync(authority.workspace.root);
    const currentNoRepo = getProjectStore().isNoRepoCwd(authority.mainRoot);
    const mounted = currentNoRepo
      ? undefined
      : getProjectStore().resolveExactRootSync(authority.mainRoot);
    if (
      !now ||
      now.parentSessionId ||
      refused(now) ||
      !session.isDirectory() ||
      session.isSymbolicLink() ||
      session.dev !== directory.dev ||
      session.ino !== directory.ino ||
      !currentRoot.isDirectory() ||
      currentRoot.isSymbolicLink() ||
      currentRoot.dev !== root.dev ||
      currentRoot.ino !== root.ino ||
      !currentExecutionRoot.isDirectory() ||
      currentExecutionRoot.isSymbolicLink() ||
      currentExecutionRoot.dev !== executionRoot.dev ||
      currentExecutionRoot.ino !== executionRoot.ino ||
      JSON.stringify([
        now.startedAt,
        now.cwd,
        now.project,
        now.workspace,
        manager.getSessionWorkspace(sessionId),
      ]) !== sessionAuthority ||
      currentNoRepo !== noRepo ||
      (!noRepo &&
        (!mounted ||
          mounted.project.id !== registered?.project.id ||
          mounted.mainRoot.id !== registered?.mainRoot.id))
    )
      throw new Error("Session command authority changed");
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
