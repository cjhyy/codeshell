import { realpathSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import {
  directoryModels,
  sessionSettingDefaults,
  type DirectoryAuthority,
  type DirectoryView,
  type SessionDirectoryService,
} from "@cjhyy/code-shell-host/session-v2";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
import { releaseSessionWorkspaceForUi } from "../session-workspace-service.js";
import { HostRevokedError, type HostRequestContext } from "./authority.js";
import { settingsFileLayer } from "./session-run-admission.js";
import type { SessionReadAuthority } from "./session-v2-methods.js";

export interface DesktopDirectory {
  service: SessionDirectoryService;
  decisions?: import("@cjhyy/code-shell-host/session-v2").SessionLiveDecisions;
  releaseLiveWorkspace?(id: string): Promise<void>;
  reserve(ctx: HostRequestContext): { permit: Int32Array; release(): void };
  visibility(): number;
  live(
    id: string,
  ): Pick<DirectoryView, "pendingQuestions" | "pendingApprovals" | "link" | "running">;
  external(cwd: string): Promise<string[]>;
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
  return {
    principal: ctx.principal,
    permit: ctx.permit,
    assertCurrent: () => ctx.assertCurrent(),
    async projects(id) {
      defaultsByRoot.clear();
      externalByRoot.clear();
      unavailable.clear();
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
      const root = grants.find((p) => p.id === projectId)?.roots.find((r) => r.id === rootId);
      if (!root || !ctx.visible(sessionId) || !ctx.capture) return;
      if (ctx.historyVisible && !(await ctx.historyVisible(sessionId))) return;
      let bound: Awaited<ReturnType<NonNullable<typeof ctx.capture>>>;
      try {
        bound = await ctx.capture({ sessionId, projectId });
        if (
          !bound.mainRoot ||
          realpathSync(mainRoot) !== realpathSync(root.path) ||
          realpathSync(bound.mainRoot) !== realpathSync(root.path) ||
          realpathSync(bound.cwd) !== realpathSync(cwd) ||
          (bound.rootId ?? unassignedSessionProject) !== rootId
        )
          return;
      } catch {
        return;
      }
      const defaults =
        defaultsByRoot.get(mainRoot) ??
        sessionSettingDefaults(candidate, {
          user: () => settingsFileLayer(join(codeShellHome(), "settings.json")),
          project: (path) => settingsFileLayer(join(path, ".code-shell", "settings.json")),
        });
      defaultsByRoot.set(mainRoot, defaults);
      const keys = [model, candidate.model, defaults.user?.model, defaults.project?.model];
      if (
        keys.some((key) => key && parseExternalRuntimeModelKey(key)) &&
        !externalByRoot.has(cwd)
      ) {
        externalByRoot.set(cwd, await directory.external(cwd));
      }
      const cacheKey = JSON.stringify([mainRoot, cwd, keys]);
      const unavailableModels =
        unavailable.get(cacheKey) ??
        directoryModels(mainRoot, keys, (key) => externalByRoot.get(cwd)?.includes(key) === true);
      unavailable.set(cacheKey, unavailableModels);
      const assertCurrent = () => {
        ctx.assertCurrent();
        if (!ctx.visible(sessionId) || (write && ctx.writable && !ctx.writable(sessionId)))
          throw new HostRevokedError();
        bound.assertCurrent();
      };
      return {
        view: { ...candidate, ...directory.live(sessionId), defaults, unavailableModels },
        assertCurrent,
      };
    },
    async release(view) {
      ctx.assertCurrent();
      if (directory.live(view.sessionId).running) throw Error("Session is running");
      await releaseDirectoryWorkspace(view.sessionId, directory.releaseLiveWorkspace);
    },
  };
}
