import {
  inspectProjectPanelApps,
  migrateProjectPanelAppPackagePins,
  panelAppInstallDir,
  panelAppPackageDir,
  panelAppsRegistryPath,
  projectPanelAppPackagePins,
} from "@cjhyy/code-shell-core";
import {
  PanelAuthorityUnreadableError,
  panelReadFailed,
  readPanelBindingSettings,
} from "@cjhyy/code-shell-server/panels";
import type { PanelAppDescriptor } from "../shared/panel-apps.js";
import { PanelAppInspectionCache } from "./panel-app-inspection-cache.js";

/** The page shows this, so it names no path on this computer. */
export function unreadableSettings(): PanelAuthorityUnreadableError {
  return new PanelAuthorityUnreadableError(
    "CodeShell cannot read the settings that say whether this panel may run here. Fix the project's .code-shell/settings.json or your own settings file, then try again.",
  );
}

/** Settings that cannot be read select no package, and deselect none either. */
function assertSettingsReadable(projectPath: string): void {
  try {
    readPanelBindingSettings("project", projectPath);
  } catch {
    throw unreadableSettings();
  }
}

/** The caller has already resolved and authorized the main binding project. */
export function projectPanelAppInspectionCache(projectPath: string): PanelAppInspectionCache {
  const pin = (id: string) => projectPanelAppPackagePins(projectPath, id)[id];
  return new PanelAppInspectionCache({
    prepare: (id) => migrateProjectPanelAppPackagePins(projectPath, id),
    installPath(id) {
      const selected = pin(id);
      return selected ? panelAppPackageDir(id, selected.packageDigest) : panelAppInstallDir(id);
    },
    // The selected package, not when it was pinned, decides cache identity.
    selectionKey(id) {
      const selected = pin(id);
      return JSON.stringify(
        selected ? { version: selected.version, packageDigest: selected.packageDigest } : null,
      );
    },
    registryPath: panelAppsRegistryPath,
    listInstalled: async () => (await inspectProjectPanelApps(projectPath)).apps,
    assertAnswer(error) {
      assertSettingsReadable(projectPath);
      if (panelReadFailed(error))
        throw new PanelAuthorityUnreadableError(
          "CodeShell cannot read the installed panel right now. Try again.",
        );
    },
  });
}

/** Reject old guests immediately when the project changes its package selection. */
export function isPanelAppDescriptorSelected(
  descriptor: PanelAppDescriptor,
  projectPath: string,
): boolean {
  try {
    const pin = projectPanelAppPackagePins(projectPath, descriptor.appId)[descriptor.appId];
    return pin
      ? descriptor.packagePinned === true &&
          descriptor.packageDigest === pin.packageDigest &&
          descriptor.version === pin.version
      : descriptor.packagePinned !== true;
  } catch {
    assertSettingsReadable(projectPath);
    return false; // A selection that is not valid matches no package.
  }
}
