// Host-only selection and approval checks for the foreground terminal. Import
// the same implementations as Desktop without loading the agent or providers.
export {
  desktopConsoleSelection,
  panelStartupApproval,
  panelWorkspaceIdentity,
  quotePanelConsolePath,
  readPanelStartup,
  readPanelStartupState,
  writePanelStartup,
  type PanelStartupSelection,
} from "./panel-apps/console-startup.js";
export { assertSafePanelAppId } from "./panel-apps/paths.js";
export { inspectProjectPanelApps } from "./panel-apps/project-packages.js";
export {
  isPanelAppBound,
  resolvePanelAppBindingPolicy,
  resolvePanelAppBindingProjectPath,
} from "./panel-apps/bindings.js";
export { resolvePanelAppPackage } from "./panel-apps/installer.js";
export { SettingsManager } from "./settings/manager.js";
// The user's decisions about projects apply to a resident panel too, so the
// Host's trust store reads through this entry.
export {
  isProjectTrusted,
  repositoryCheckout,
  setProjectTrustResolver,
} from "./settings/project-trust.js";
export { DamagedFileError, keepDamagedFile } from "./utils/damaged-file.js";
export { acquireFileLock, readBoundedJsonFile } from "./utils/file-mutex.js";
export { codeShellHome } from "./utils/paths.js";
