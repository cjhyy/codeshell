import type { SourceDefinition, WorkspaceSourceBinding } from "@cjhyy/code-shell-core";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { CatalogEdits, StoredCatalogEdit } from "../../shared/catalog-edits.js";
import { hostSessionVisible, type ListSessions } from "../../shared/disk-session-query.js";
import { HostRevokedError, type HostRequestContext } from "../../main/desktop-host/authority.js";
import { businessArguments, textArgument } from "../../main/desktop-host/business-read.js";
import { parseConfigurationTarget } from "../../main/desktop-host/scoped-configuration-reads.js";
import {
  InvalidParams,
  WorkerCommandError,
  type DesktopHostMethod,
} from "../../main/desktop-host/server.js";
import { commitCatalogEdit } from "./catalog-edits.js";

type Input<K extends StoredCatalogEdit> = CatalogEdits[K]["input"];
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new InvalidParams("Expected an object");
  return value as Record<string, unknown>;
}

function modelSnapshot(value: unknown) {
  const { entry, origin } = businessArguments(value, ["entry", "origin"]);
  return { entry: record(entry), origin: textArgument(origin) };
}

function capabilityEnabled(params: unknown): Input<"capabilities/setEnabled"> {
  const { scope, target, id, on } = businessArguments(params, ["scope", "target", "id", "on"]);
  if (typeof on !== "boolean") throw new InvalidParams("Expected a capability switch");
  const name = textArgument(id);
  if (scope === "user" && target === null) return { scope, target, id: name, on };
  if (scope === "project") return { scope, target: parseConfigurationTarget(target), id: name, on };
  throw new InvalidParams("Invalid capability scope or target");
}
function capabilityOverride(params: unknown): Input<"capabilities/setOverride"> {
  const { target, id, state } = businessArguments(params, ["target", "id", "state"]);
  if (state !== "on" && state !== "off" && state !== "inherit")
    throw new InvalidParams("Invalid capability override");
  return { target: parseConfigurationTarget(target), id: textArgument(id), state };
}
function sessionTarget(
  input: Input<"capabilities/setEnabled"> | Input<"capabilities/setOverride">,
) {
  return input.target && "sessionId" in input.target ? input.target.sessionId : undefined;
}

export function workbenchCatalogEdits(
  storage: Promise<StateStorage>,
  list: ListSessions,
  reserve: (context: HostRequestContext) => { permit: Int32Array; release(): void },
): [StoredCatalogEdit, DesktopHostMethod][] {
  function route<K extends StoredCatalogEdit>(
    name: K,
    parse: (params: unknown) => Input<K>,
    sessionOf?: (input: Input<K>) => string | undefined,
  ): [K, DesktopHostMethod] {
    return [
      name,
      {
        ...(sessionOf && {
          historyRead: "operation" as const,
          optionalSessionId: (params) => sessionOf(parse(params)),
        }),
        async run(context, params) {
          const input = parse(params);
          const id = sessionOf?.(input);
          if (context.historical && id && !(await hostSessionVisible(list, id)))
            throw new HostRevokedError();
          context.assertCurrent();
          const lease = reserve(context);
          try {
            return await commitCatalogEdit(storage, name, input, {
              permit: lease.permit,
              assertCurrent: context.assertCurrent,
            });
          } catch (error) {
            context.assertCurrent();
            throw new WorkerCommandError({
              code: -32603,
              message: error instanceof Error ? error.message : "Catalog edit failed",
            });
          } finally {
            lease.release();
          }
        },
      },
    ];
  }
  const byId = (params: unknown) => ({ id: textArgument(businessArguments(params, ["id"]).id) });
  return [
    route("capabilities/setEnabled", capabilityEnabled, sessionTarget),
    route("capabilities/setOverride", capabilityOverride, sessionTarget),
    route("models/saveEntry", (params) => {
      const { entry, expected } = businessArguments(params, ["entry", "expected"]);
      return { entry, expected: expected === null ? null : modelSnapshot(expected) };
    }),
    route("models/deleteEntry", (params) => {
      const { id, expected } = businessArguments(params, ["id", "expected"]);
      return { id: textArgument(id), expected: modelSnapshot(expected) };
    }),
    route("sources/save", (params) => ({
      definition: record(
        businessArguments(params, ["definition"]).definition,
      ) as unknown as SourceDefinition,
    })),
    route("sources/delete", byId),
    route("sources/bind", (params) => {
      const { projectId, binding } = businessArguments(params, ["projectId", "binding"]);
      return {
        projectId: textArgument(projectId),
        binding: record(binding) as unknown as WorkspaceSourceBinding,
      };
    }),
    route("sources/unbind", (params) => {
      const { projectId, sourceId } = businessArguments(params, ["projectId", "sourceId"]);
      return { projectId: textArgument(projectId), sourceId: textArgument(sourceId) };
    }),
    route("sources/deleteUpload", (params) => {
      const { projectId, name } = businessArguments(params, ["projectId", "name"]);
      return { projectId: textArgument(projectId), name: textArgument(name) };
    }),
  ];
}
