import {
  discoverGitPanelApps,
  uninstallPanelApp,
  type GitPanelAppDiscovery,
  type GitPanelAppSourceInput,
} from "@cjhyy/code-shell-core";
import { panelAppUpdateService } from "./panel-app-update-service.js";

export async function discoverGitPanelAppsForUi(
  input: GitPanelAppSourceInput,
): Promise<{ ok: true; discovery: GitPanelAppDiscovery } | { ok: false; error: string }> {
  try {
    return { ok: true, discovery: await discoverGitPanelApps(input) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function uninstallPanelAppForUi(id: string): Promise<void> {
  await uninstallPanelApp(id);
  panelAppUpdateService.invalidate(id);
}
