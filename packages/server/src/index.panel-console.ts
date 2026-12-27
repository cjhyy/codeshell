// Shared by a local CLI and the Desktop terminal. Package inspection and
// executable lookup do not require starting a webview or an agent task host.
export { panelConsoleEntry } from "./panels/console-entry.js";
export { panelProcessEnvironment, resolvePanelExecutable } from "./panels/process-environment.js";
export {
  inspectPanelConsoleProject,
  panelConsoleDirectory,
  PanelConsoleUsageError,
  preparePanelConsole,
} from "./panels/console-project.js";
