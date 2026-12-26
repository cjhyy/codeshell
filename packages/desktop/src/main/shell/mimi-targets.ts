import { SettingsManager, type SessionManager } from "@cjhyy/code-shell-core";
import {
  configuredTextModelSnapshot,
  readConfiguredTextModelSource,
  resolveConfiguredTextModel,
  listWorkspaceProfiles,
  resolveActiveWorkspaceProfileSelection,
} from "@cjhyy/code-shell-core/internal";
import { defaultSessionModelKeyFromSettings } from "@cjhyy/code-shell-core/browser/session";
import { resolvePetDelegatedPermissionMode } from "@cjhyy/code-shell-pet/browser";
import { resolveExternalRuntimeStartWorkspace } from "../external-runtime-start-workspace.js";
import { PetExecutionDirectory } from "@cjhyy/code-shell-pet/host";
import { getTrustCachedSync } from "@cjhyy/code-shell-host/project-trust";
import { readSettings } from "../settings-service.js";
import { mimiProfileRules } from "./mimi-external-adapters.js";
import type { NativeMimiHost } from "./mimi-shell-types.js";

export async function mimiDelegatedPermission(cwd: string) {
  const user = await readSettings("user");
  const project = getTrustCachedSync(cwd) === "trusted" ? await readSettings("project", cwd) : null;
  return resolvePetDelegatedPermissionMode({ user, project });
}

/** Main owns all directory lookups. Only public ids and availability cross to Mimi. */
export function mimiExecutionDirectory(
  host: Pick<NativeMimiHost, "callBusiness">,
  sessions: SessionManager,
  projects: () => Promise<readonly { path: string }[]>,
  noWorkspaceCwd: string,
) {
  return new PetExecutionDirectory({
    profileRules: mimiProfileRules,
    projects,
    noWorkspaceCwd,
    state: (id) => sessions.readSessionState(id),
    workspace: (id, project) => resolveExternalRuntimeStartWorkspace(id, project, { sessions }),
    async catalog(mainRoot, cwd) {
      const [external, mode] = await Promise.all([
        host.callBusiness("external-runtime/models", {
          searchPath: process.env.PATH ?? "",
          workspaceCwd: cwd,
          includeLocal: true,
          presentationOnly: true,
        }),
        mimiDelegatedPermission(cwd),
      ]);
      const settings = new SettingsManager(mainRoot, "full");
      const source = readConfiguredTextModelSource(mainRoot, { kind: "none" });
      const native = (source.settings.modelConnections ?? []).flatMap((connection) => {
        if (connection.tag !== "text") return [];
        try {
          configuredTextModelSnapshot(connection.id, source);
          return [connection.id];
        } catch {
          return [];
        }
      });
      const profiles = listWorkspaceProfiles().map(({ name, runtime, permissionCeiling }) => ({
        name,
        runtime,
        permissionCeiling,
      }));
      return {
        external,
        mode,
        native,
        profiles,
        inherited: resolveActiveWorkspaceProfileSelection({ cwd: mainRoot, settings }).name,
        fallback: defaultSessionModelKeyFromSettings(source.settings),
      };
    },
    native(cwd, key, choice) {
      const { llm, fingerprint } = resolveConfiguredTextModel(cwd, key, choice);
      return {
        model: llm.model,
        provider: llm.provider,
        supportsVision: llm.supportsVision,
        fingerprint,
      };
    },
  });
}
