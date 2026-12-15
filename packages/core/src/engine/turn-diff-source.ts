import { isAbsolute, relative, sep } from "node:path";
import type { SessionWorkspaceCapability } from "../capabilities/index.js";
import type { SessionManager } from "../session/session-manager.js";
import type { TurnDiffSource } from "../session/turn-diff-types.js";
import type { ToolContext } from "../tool-system/context.js";
import type { SessionState } from "../types.js";
import {
  canonicalKey,
  canonicalPath,
  legacySingleRootWorkspace,
  rebaseWorkspacePrimaryRoot,
} from "../workspace/workspace-context.js";
import type { EngineConfig } from "./types.js";

export interface TurnDiffObservation {
  readSource?: SessionWorkspaceCapability["readTurnDiffSource"];
  authority?: {
    toolCtx: Pick<
      ToolContext,
      "cwd" | "sessionId" | "workspace" | "workspaceBridge" | "isSourceProfileCurrent"
    >;
    sessions: SessionManager;
    config: Pick<EngineConfig, "projectTrusted">;
    session: { state: SessionState };
  };
}

const unavailable = { kind: "unavailable", reason: "unverified" } as const;
const denied = { kind: "unavailable", reason: "unauthorized" } as const;

function contains(folder: string, path: string) {
  const local = relative(folder, path);
  return !!local && local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

/** Capture only the live execution's primary workspace. No path from a prior source is ever used. */
export function turnSourceReader(options: TurnDiffObservation, cwd: string) {
  const { readSource, authority } = options;
  if (!readSource || !authority) return;
  const { toolCtx, sessions, config, session } = authority;
  const { workspace, workspaceBridge: bridge } = toolCtx;
  const { sessionId, startedAt, cwd: main, project } = session.state;
  const root = canonicalKey(cwd);
  const resolved = canonicalPath(cwd);
  const read = readSource;
  function current() {
    if (
      !workspace ||
      config.projectTrusted === false ||
      (!bridge && config.projectTrusted !== true) ||
      toolCtx.sessionId !== sessionId ||
      toolCtx.isSourceProfileCurrent?.() === false ||
      canonicalKey(toolCtx.cwd) !== root ||
      canonicalKey(cwd) !== root
    )
      return false;
    const live = sessions.readSessionState(sessionId);
    return (
      live?.sessionId === sessionId &&
      live.startedAt === startedAt &&
      live.cwd === main &&
      canonicalKey(live.workspace?.root ?? live.cwd) === root &&
      live.project?.projectId === project?.projectId &&
      live.project?.mainRootId === project?.mainRootId &&
      (!project ||
        (project.projectId === workspace.projectId &&
          project.mainRootId === workspace.sessionMainRootId))
    );
  }
  async function authorized() {
    if (!current() || !workspace) return false;
    if (!bridge) return true;
    const grant = await bridge.resolve?.().catch(() => undefined);
    if (!grant?.projectTrusted || canonicalKey(grant.cwd) !== canonicalKey(main)) return false;
    // resolveRunWorkspace synthesizes legacy ids from the active execution
    // root. The grant above names the persisted main root, even when linked.
    const live = grant.workspaceContext
      ? rebaseWorkspacePrimaryRoot(grant.workspaceContext, cwd)
      : legacySingleRootWorkspace(cwd);
    return (
      current() &&
      live.projectId === workspace.projectId &&
      live.projectRevision === workspace.projectRevision &&
      live.sessionMainRootId === workspace.sessionMainRootId &&
      live.rootsDigest === workspace.rootsDigest
    );
  }
  return async (paths: readonly string[], final: boolean): Promise<TurnDiffSource> => {
    const signal = AbortSignal.timeout(1500);
    async function sample() {
      if (!paths.length) return unavailable;
      if (!(await authorized())) return denied;
      signal.throwIfAborted();
      if (
        paths.some(
          (path) =>
            !isAbsolute(path) ||
            (!contains(cwd, path) && !contains(resolved, path)) ||
            !contains(root, canonicalKey(path)),
        )
      )
        return { kind: "unavailable", reason: "outside" } as const;
      const source = await read(cwd, paths, signal);
      signal.throwIfAborted();
      if (!current() || (final && !(await authorized()))) return denied;
      return source;
    }
    try {
      return await Promise.race([
        sample(),
        new Promise<TurnDiffSource>((resolve) =>
          signal.addEventListener("abort", () => resolve(unavailable), { once: true }),
        ),
      ]);
    } catch {
      return unavailable;
    }
  };
}

/** A cumulative patch cannot inherit a later identity across a missing or conflicting observation. */
export function consistentSource(
  prior: TurnDiffSource | undefined,
  before: TurnDiffSource | undefined,
  after: TurnDiffSource,
): TurnDiffSource {
  if (after.kind === "unavailable") return after;
  for (const sample of [prior, before]) {
    if (!sample) return unavailable;
    if (sample.kind === "unavailable") return sample;
    if (sample.kind !== "git" || sample.scope !== after.scope) return unavailable;
    if (
      sample.worktree !== after.worktree ||
      sample.repository !== after.repository ||
      sample.branch !== after.branch ||
      sample.commit !== after.commit
    )
      return { kind: "unavailable", reason: "changed" };
  }
  return after;
}
