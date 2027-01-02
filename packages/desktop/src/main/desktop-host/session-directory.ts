import { retainQueuedAttachments } from "@cjhyy/code-shell-server/storage";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";
import { isProjectTrusted } from "@cjhyy/code-shell-core/internal";
import {
  sessionDirectoryChanged,
  unassignedSessionProject,
} from "@cjhyy/code-shell-core/session-v2";
import {
  DirectoryError,
  directoryModels,
  sessionSettingDefaults,
  type DirectoryAuthority,
  type DirectoryCandidate,
  type DirectoryAnswer,
  type DirectoryCommand,
  type DirectoryView,
  SessionDirectoryService,
  type SessionLiveDecisions,
} from "@cjhyy/code-shell-host/session-v2";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { releaseSessionWorkspaceForUi } from "../session-workspace-service.js";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
import { projectSettingsLayer, settingsFileLayer } from "./session-run-admission.js";
import type { SessionReadAuthority } from "./session-v2-methods.js";

// The mounted root is validated separately and rechecked after storage. A
// worktree folder that is gone is still the one its Session names, and no other.
function samePath(left: string, right: string) {
  if (left === right) return true;
  try {
    return realpathSync.native(left) === realpathSync.native(right);
  } catch {
    return false;
  }
}

export interface DesktopDirectory {
  service: SessionDirectoryService;
  dispatchQueue?: boolean;
  interrupt?: DirectoryAuthority["interrupt"];
  writers?: import("@cjhyy/code-shell-host/session-v2").SessionWriters;
  decisions?: import("@cjhyy/code-shell-host/session-v2").SessionLiveDecisions;
  /** Appends one Host-written event to a Session's history. */
  publish?(sessionId: string, event: Record<string, unknown>): boolean;
  releaseLiveWorkspace?(id: string): Promise<void>;
  reserve(ctx: HostRequestContext): { permit: Int32Array; release(): void };
  visibility(): number;
  live(
    id: string,
  ): Pick<DirectoryView, "pendingQuestions" | "pendingApprovals" | "link" | "running">;
  external(cwd: string): Promise<string[]>;
  /** Whether a window could start this Session's external runtime. */
  window?(id: string): boolean;
}

/**
 * Whether nothing in this Host runs the Session. The Host knows its automations and external
 * runtimes; a worker answers for itself, and without its yes the Session counts as running.
 */
export async function sessionIdle(
  id: string,
  host: {
    runs: { isRunning(id: string): boolean };
    runtimes?: { view(id: string): { live: boolean } | undefined };
    worker?: { releaseIdleSession(id: string): Promise<boolean> };
  },
) {
  if (host.runs.isRunning(id) || host.runtimes?.view(id)?.live) return false;
  return !host.worker || host.worker.releaseIdleSession(id);
}

/** Match the runtime and its epoch after the Host commits the queue edit.
 * An expired external binding must never fall through to the native worker. */
export async function interruptDirectoryTurn(
  id: string,
  expectedRunId: string,
  connection: Pick<
    ReturnType<typeof import("../../host/composition/external-runtime-control-port.js").serveExternalRuntimeControl>,
    "view" | "interrupt"
  > | undefined,
  worker?: { interruptWork(id: string, run: string): Promise<boolean> },
) {
  const view = connection?.view(id);
  if (connection && view?.live) {
    if (!view.runActive || view.runId !== expectedRunId || view.runtimeEpoch === undefined)
      return false;
    await connection.interrupt(
      id,
      undefined,
      { runtimeEpoch: view.runtimeEpoch, runId: expectedRunId },
      { keepGoal: true },
    );
    return true;
  }
  return worker?.interruptWork(id, expectedRunId) ?? false;
}

export async function releaseDirectoryWorkspace(
  id: string,
  releaseLiveWorkspace?: DesktopDirectory["releaseLiveWorkspace"],
) {
  const result = await releaseSessionWorkspaceForUi(id, { releaseLiveWorkspace });
  if (!result.ok || result.status !== "released") throw Error("Workspace release failed");
}

export function desktopDirectoryAuthority(
  directory: DesktopDirectory,
  ctx: SessionReadAuthority,
): DirectoryAuthority {
  let grants: Awaited<ReturnType<typeof ctx.projects>> = [];
  // One settings and catalog view per mounted root for each inventory pass.
  const defaultsByRoot = new Map<string, ReturnType<typeof sessionSettingDefaults>>();
  const externalByRoot = new Map<string, string[]>();
  const unavailable = new Map<string, string[]>();
  const canonicalPaths = new Map<string, string | undefined>();
  function canonical(path: string) {
    if (!canonicalPaths.has(path)) {
      let actual: string | undefined;
      try {
        actual = realpathSync.native(path);
      } catch {
        actual = undefined;
      }
      canonicalPaths.set(path, actual);
    }
    return canonicalPaths.get(path);
  }
  async function presentation(candidate: DirectoryCandidate, model?: string) {
    const { sessionId, mainRoot, cwd } = candidate;
    const defaults =
      defaultsByRoot.get(mainRoot) ??
      sessionSettingDefaults(candidate, {
        user: () => settingsFileLayer(join(codeShellHome(), "settings.json")),
        // As a turn is admitted: an untrusted project's file supplies no defaults.
        project: (path) => (isProjectTrusted(path) ? projectSettingsLayer(path) : {}),
      });
    defaultsByRoot.set(mainRoot, defaults);
    const keys = [model, candidate.model, defaults.user?.model, defaults.project?.model];
    if (keys.some((key) => key && parseExternalRuntimeModelKey(key)) && !externalByRoot.has(cwd)) {
      // One worktree folder that is gone must not fail the whole list.
      const folder = canonical(cwd) === undefined ? mainRoot : cwd;
      externalByRoot.set(cwd, await directory.external(folder));
    }
    const cacheKey = JSON.stringify([mainRoot, cwd, keys]);
    const unavailableModels =
      unavailable.get(cacheKey) ??
      directoryModels(mainRoot, keys, (key) => externalByRoot.get(cwd)?.includes(key) === true);
    unavailable.set(cacheKey, unavailableModels);
    const live = directory.live(sessionId);
    if (directory.writers?.occupied(candidate)) live.link = "occupied";
    const chosen = keys.find((key) => key);
    const needsWindow =
      !!chosen && !!parseExternalRuntimeModelKey(chosen) && directory.window?.(sessionId) === false;
    return { ...candidate, ...live, defaults, unavailableModels, ...(needsWindow && { needsWindow }) };
  }
  return {
    principal: ctx.principal,
    ...((ctx.principal === "desktop" || ctx.writable) && { interrupt: directory.interrupt }),
    ...(ctx.principal === "desktop" && { retainQueuedAttachments }),
    dispatchId: directory.dispatchQueue
      ? ctx.principal === "desktop" ? "desktop" : ctx.dispatchId
      : undefined,
    hostClaim: ctx.hostClaim,
    queueGrant: ctx.queueGrant,
    connection: ctx.connection,
    permit: ctx.permit,
    assertCurrent: () => ctx.assertCurrent(),
    async projects(id) {
      defaultsByRoot.clear();
      externalByRoot.clear();
      unavailable.clear();
      canonicalPaths.clear();
      const projects = await ctx.projects(id);
      // Discovery only needs one root and v2 Desktop discovery omits no-repo.
      if (id === undefined) {
        const ids = new Set(projects.map((p) => p.id));
        ids.add(unassignedSessionProject);
        grants = (
          await Promise.all(
            [...ids].map(async (project) =>
              (await ctx.projects(project)).filter((p) => p.id === project),
            ),
          )
        ).flat();
      } else grants = projects;
      const ids = grants.map((p) => p.id);
      return {
        ids,
        scope: JSON.stringify([ctx.key, ctx.principal, directory.visibility(), grants]),
      };
    },
    async authorize(candidate, write, model) {
      const { sessionId, projectId, rootId, mainRoot, cwd } = candidate;
      const granted = () =>
        grants.find((p) => p.id === projectId)?.roots.find((r) => r.id === rootId);
      const root = granted();
      if (!root || !ctx.visible(sessionId) || !ctx.capture) return;
      if (ctx.historyVisible && !(await ctx.historyVisible(sessionId))) return;
      let bound: Awaited<ReturnType<NonNullable<typeof ctx.capture>>>;
      try {
        bound = await ctx.capture({ sessionId, projectId });
        if (!bound.mainRoot) return;
        // The row and the workspace were read apart: the Session moved between.
        if (
          !samePath(mainRoot, root.path) ||
          !samePath(bound.mainRoot, root.path) ||
          !samePath(bound.cwd, cwd) ||
          (bound.rootId ?? unassignedSessionProject) !== rootId
        )
          throw new DirectoryError(sessionDirectoryChanged, "目录已变化，请重新读取");
      } catch (error) {
        if (error instanceof DirectoryError) throw error;
        return;
      }
      const assertCurrent = () => {
        ctx.assertCurrent();
        const now = granted();
        if (
          now?.path !== root.path ||
          now.identity !== root.identity ||
          !ctx.visible(sessionId) ||
          (write && ctx.writable && !ctx.writable(sessionId))
        )
          throw new HostRevokedError();
        bound.assertCurrent();
      };
      return { view: await presentation(candidate, model), assertCurrent };
    },
    async present(candidate) {
      const { sessionId, projectId, rootId, mainRoot } = candidate;
      const root = grants.find((p) => p.id === projectId)?.roots.find((r) => r.id === rootId);
      if (!root || !ctx.visible(sessionId) || !ctx.capture) return;
      if (ctx.historyVisible && !(await ctx.historyVisible(sessionId))) return;
      // Committed facts name the mounted root; the grant decides access.
      if (canonical(mainRoot) === undefined || canonical(mainRoot) !== canonical(root.path)) return;
      return presentation(candidate);
    },
    async release(view) {
      ctx.assertCurrent();
      if (directory.live(view.sessionId).running) throw Error("Session is running");
      await releaseDirectoryWorkspace(view.sessionId, directory.releaseLiveWorkspace);
    },
  };
}

// Lists read committed rows on the WAL reader, never waiting behind business
// writes to state.sqlite. Opens, writes and file proofs go to the writer.
export function directoryStorage(
  storage: Promise<StateStorage>,
  sessionReadHostId: () => Promise<string>,
) {
  return {
    hostId: async () =>
      (await (await storage).query<string>("session-v2/directoryRows", null)) ??
      sessionReadHostId(),
    async project(id: string) {
      const answer = await (
        await storage
      ).request<{ projectId: string | null }>("session-v2/registeredProject", id);
      return answer?.projectId ?? null;
    },
    async request(command: DirectoryCommand) {
      const db = await storage;
      if (command.kind === "rows") {
        const rows = await db.query<DirectoryAnswer>("session-v2/directoryRows", command);
        if (rows) return rows;
      }
      return db.request<DirectoryAnswer>("session-v2/directory", command);
    },
  };
}

/** The Host's directory. `decisions` is required here, though the service can do
 * without it: a member's request reaches its lead's chat only through the run
 * that the live request names, so a Host without that link refuses every one. */
export function desktopDirectoryService({
  storage,
  hostId,
  decisions,
  ...ports
}: {
  storage: Promise<StateStorage>;
  hostId: () => Promise<string>;
  decisions: Pick<SessionLiveDecisions, "find">;
} & Omit<
  ConstructorParameters<typeof SessionDirectoryService>[0],
  keyof ReturnType<typeof directoryStorage> | "waitingRun"
>) {
  return new SessionDirectoryService({
    ...directoryStorage(storage, hostId),
    ...ports,
    waitingRun: (sessionId, requestId) => decisions.find(sessionId, requestId)?.runId,
  });
}
