import { isSessionModelKey } from "@cjhyy/code-shell-core/browser/session";
import { hostRuntimePath } from "../runtime-path.js";
import { isFeatureEnabled } from "@cjhyy/code-shell-core/extension";
import { readUserFeatureFlags } from "../../main/capability-modules-env.js";
import type { ExternalRuntimeDirectory } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";
import type { BusinessMethods } from "./business-calls.js";

/** One discovery cache for Desktop, Quick Chat and mobile. The host resolves and
 * launches the local CLI using the trusted path from Desktop startup. */
export const externalRuntimeEnabled = () =>
  isFeatureEnabled(readUserFeatureFlags(resolveNoRepoCwd()), "external_agent_runtime");

const WARM_DELAY_MS = 3_000;

/**
 * Ask the installed CLIs for their models once startup has settled, so the first
 * model menu does not wait for a CLI launch and its network refresh.
 */
export function warmExternalRuntimeCatalog(
  directory: { models: Pick<ExternalRuntimeDirectory["models"], "list"> },
  isEnabled = externalRuntimeEnabled,
  delayMs = WARM_DELAY_MS,
): void {
  hostRuntimePath.whenReady(() => {
    setTimeout(() => {
      if (!isEnabled()) return;
      const searchPath = hostRuntimePath.searchPath(process.env.PATH ?? "");
      void directory.models.list(searchPath).catch(() => undefined);
    }, delayMs).unref?.();
  });
}

export function externalRuntimeCatalogOperations(
  directory: ExternalRuntimeDirectory,
  isEnabled = externalRuntimeEnabled,
) {
  return {
    async "external-runtime/available"({ searchPath }) {
      await hostRuntimePath.ready;
      if (!isEnabled()) return [];
      return directory
        .probeBuiltins(hostRuntimePath.searchPath(searchPath))
        .filter(({ path }) => path !== null)
        .map(({ kind }) => kind);
    },
    async "external-runtime/models"({
      searchPath, refresh, includeLocal, modelKey, workspaceCwd, discoverInWorkspace, presentationOnly,
    }) {
      await hostRuntimePath.ready;
      if (!isEnabled()) {
        directory.invalidateModels();
        return [];
      }
      if (modelKey !== undefined) {
        if (!isSessionModelKey(modelKey)) throw new Error("Expected a bounded model key");
        return directory.modelPresentation(
          modelKey,
          hostRuntimePath.searchPath(searchPath) ?? "",
          includeLocal === true,
          workspaceCwd,
        );
      }
      if (refresh && !presentationOnly) directory.invalidateModels();
      const entries = await directory.modelEntries(
        hostRuntimePath.searchPath(searchPath) ?? "",
        includeLocal === true,
        workspaceCwd,
        discoverInWorkspace,
        presentationOnly,
      );
      if (isEnabled()) return entries;
      directory.invalidateModels();
      return [];
    },
  } satisfies Pick<BusinessMethods, "external-runtime/available" | "external-runtime/models">;
}
