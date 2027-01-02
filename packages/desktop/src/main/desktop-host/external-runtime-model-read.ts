import type { BusinessMethods } from "../../host/composition/business-calls.js";
import {
  runtimeWorkspaceIdentity,
  type ExternalRuntimeDirectory,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { DesktopBusinessReads } from "../../shared/desktop-business-contracts.js";
import type { ListSessions } from "../../shared/disk-session-query.js";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration.js";
import { isSessionModelKey } from "@cjhyy/code-shell-core/browser/session";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";
import {
  requireRendererProjectPath,
  requireRendererProjectPrimary,
} from "../renderer-project-path.js";
import {
  getSessionWorkspaceAuthorityForUi,
  requireUsableSessionRootAuthority,
} from "../session-workspace-service.js";
import { getPersistedTrustSync } from "@cjhyy/code-shell-host/project-trust";
import { businessArguments, readCurrentWorkspace, scopedBusinessRead } from "./business-read.js";
import { parseConfigurationTarget } from "./scoped-configuration-reads.js";
import { InvalidParams } from "./server.js";
import { hostSessionVisible } from "../../shared/disk-session-query.js";
import { HostRevokedError } from "./authority.js";
import type { RuntimeBindings } from "./session-runtime.js";

export function runtimeBindings(
  hostId: RuntimeBindings["hostId"],
  list: ListSessions,
  directory: Pick<ExternalRuntimeDirectory, "sessionDescriptor">,
  enabled: () => boolean,
  view: RuntimeBindings["view"],
  append: RuntimeBindings["append"],
  visibility: NonNullable<RuntimeBindings["visibility"]>,
  withdrawn?: RuntimeBindings["withdrawn"],
): RuntimeBindings {
  return {
    hostId, view, append,
    visibility, withdrawn,
    descriptor: (key, cwd) => enabled() ? directory.sessionDescriptor(key, cwd) : undefined,
    workspace(target, ctx, read) {
      return readCurrentWorkspace(async () => {
        if (ctx.historical && "sessionId" in target && !(await hostSessionVisible(list, target.sessionId)))
          throw new HostRevokedError();
        return resolveWorkspace(target);
      }, ctx, workspace => read(workspace.cwd));
    },
  };
}

function parse(input: unknown): DesktopBusinessReads["external/models"]["params"] {
  if (input === undefined) return {};
  const { refresh, modelKey, target, presentationOnly } = businessArguments(input, [
    "refresh", "modelKey", "target", "presentationOnly",
  ]);
  if (refresh !== undefined && typeof refresh !== "boolean")
    throw new InvalidParams("Expected a boolean model refresh flag");
  if (modelKey !== undefined && !isSessionModelKey(modelKey))
    throw new InvalidParams("Expected a bounded model key");
  if (presentationOnly !== undefined &&
      (presentationOnly !== true || target === undefined || refresh === true || modelKey !== undefined))
    throw new InvalidParams("Expected a workspace presentation read");
  return {
    refresh,
    modelKey,
    presentationOnly,
    target: target === undefined ? undefined : parseConfigurationTarget(target),
  };
}

export async function resolveWorkspace(target: RendererConfigurationTarget) {
  if ("sessionId" in target) {
    const authority = await getSessionWorkspaceAuthorityForUi(target.sessionId);
    requireUsableSessionRootAuthority(authority);
    const mainRoot = await requireRendererProjectPath(authority.mainRoot);
    return {
      ...runtimeWorkspaceIdentity(authority.workspace.root),
      mainRoot: runtimeWorkspaceIdentity(mainRoot),
      projectId: authority.projectId,
      rootId: authority.mainRootId,
      trusted: getPersistedTrustSync(mainRoot) === "trusted",
    };
  }
  if ("projectId" in target) {
    const { path, rootId, project } = await requireRendererProjectPrimary(target.projectId);
    return {
      ...runtimeWorkspaceIdentity(path),
      rootId,
      revision: project.revision,
      trusted: getPersistedTrustSync(path) === "trusted",
    };
  }
  const cwd = resolveNoRepoCwd();
  return { ...runtimeWorkspaceIdentity(cwd), trusted: getPersistedTrustSync(cwd) === "trusted" };
}

/** Only the workbench route resolves an opaque workspace target. Private and
 * legacy global reads use the catalog without borrowing workspace evidence. */
export function externalRuntimeModelRead(
  list: ListSessions,
  models: (
    input: Parameters<BusinessMethods["external-runtime/models"]>[0],
  ) => ReturnType<BusinessMethods["external-runtime/models"]>,
  resolve = resolveWorkspace,
) {
  return scopedBusinessRead(
    "external/models",
    list,
    parse,
    ({ target }) => (target && "sessionId" in target ? target.sessionId : undefined),
    async ({ target, refresh, modelKey, presentationOnly }, ctx) => {
      const input = { searchPath: process.env.PATH ?? "", refresh, modelKey, includeLocal: true };
      if (!target) return models(input);
      return readCurrentWorkspace(
        () => resolve(target),
        ctx,
        async ({ cwd, trusted }) =>
          models({
            ...input, workspaceCwd: cwd, discoverInWorkspace: trusted, presentationOnly,
          }),
      );
    },
  );
}
