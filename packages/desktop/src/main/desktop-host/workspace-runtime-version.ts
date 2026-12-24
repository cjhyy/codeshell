import { isDeepStrictEqual } from "node:util";
import type { ExternalRuntimeDirectory } from "../../host/composition/external-runtime-directory.js";
import type { RuntimeWorkspaceIdentity } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { ListSessions } from "../../shared/disk-session-query.js";
import type { WorkspaceVersionRequest, WorkspaceVersionTarget } from "../../shared/workspace-runtime-version.js";
import { HostRevokedError } from "./authority.js";
import { businessArguments, scopedBusinessRead } from "./business-read.js";
import { resolveWorkspace } from "./external-runtime-model-read.js";
import { parseConfigurationTarget } from "./scoped-configuration-reads.js";
import { InvalidParams } from "./server.js";

function requestId(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value))
    throw new InvalidParams("Expected a workspace version request ID");
  return value;
}

function parse(input: unknown): WorkspaceVersionRequest {
  const { action, target, token, requestId: id } = businessArguments(input, ["action", "target", "token", "requestId"]);
  if (action === "cancel" && target === undefined && token === undefined)
    return { action, requestId: requestId(id) };
  const workspace = parseConfigurationTarget(target);
  if ("noRepo" in workspace) throw new InvalidParams("Expected a project or session target");
  if (action === "list" && token === undefined && id === undefined) return { action, target: workspace };
  if (action === "check" && typeof token === "string" && /^[a-f0-9]{64}$/.test(token))
    return { action, target: workspace, token, requestId: requestId(id) };
  throw new InvalidParams("Invalid workspace version request");
}

async function resolveVersionWorkspace(target: WorkspaceVersionTarget) {
  const workspace = await resolveWorkspace(target);
  if ("sessionId" in target && !("projectId" in workspace && workspace.projectId))
    throw new HostRevokedError();
  return workspace;
}

/** Only the private workbench port can ask about a registered, trusted workspace. */
export function workspaceRuntimeVersionMethod(
  list: ListSessions,
  directory: Pick<ExternalRuntimeDirectory, "workspaceVersionChoices" | "checkWorkspaceVersion">,
  isEnabled: () => boolean,
  ready: Promise<void>,
  lookup: (target: WorkspaceVersionTarget) => Promise<RuntimeWorkspaceIdentity & { trusted: boolean }> = resolveVersionWorkspace,
) {
  const pending = new WeakMap<AbortSignal, { id: string; controller: AbortController }>();
  const cancelled = new WeakMap<AbortSignal, Set<string>>();
  return scopedBusinessRead(
    "external/workspaceVersion",
    list,
    parse,
    (request) => "target" in request && "sessionId" in request.target ? request.target.sessionId : undefined,
    async (request, ctx, assertScope) => {
      if (ctx.identity.windowKind !== "workbench") throw new HostRevokedError();
      const owner = ctx.documentSignal;
      const current = pending.get(owner);
      if (request.action === "cancel") {
        if (current?.id === request.requestId) current.controller.abort();
        else {
          // A session visibility check can still be outstanding when cancel arrives.
          const earlier = cancelled.get(owner) ?? new Set<string>();
          earlier.add(request.requestId);
          if (earlier.size > 128) earlier.delete(earlier.values().next().value!);
          cancelled.set(owner, earlier);
        }
        return null;
      }
      if (request.action === "list") {
        await ready;
        if (!isEnabled()) return [];
        const workspace = await lookup(request.target);
        await assertScope();
        return workspace.trusted ? directory.workspaceVersionChoices(JSON.stringify([request.target, workspace])) : [];
      }
      if (cancelled.get(owner)?.delete(request.requestId)) throw new HostRevokedError();
      if (current) throw new Error("A workspace version check is already pending");
      const controller = new AbortController();
      pending.set(owner, { id: request.requestId, controller });
      const signal = AbortSignal.any([owner, controller.signal]);
      try {
        await ready;
        const workspace = await lookup(request.target);
        const assertWorkspace = async () => {
          if (!isEnabled() || !workspace.trusted || !isDeepStrictEqual(workspace, await lookup(request.target)))
            throw new HostRevokedError();
          await assertScope();
          signal.throwIfAborted();
        };
        return await directory.checkWorkspaceVersion(
          JSON.stringify([request.target, workspace]), request.token, workspace.cwd, signal, assertWorkspace,
        );
      } catch {
        // The renderer only receives a bounded result or a generic stale-grant error.
        throw new HostRevokedError();
      } finally {
        pending.delete(owner);
      }
    },
  );
}
