// The local CLI only needs the fixed entry and executable lookup. It does
// not create the workbench process service or an agent task host.
export { panelConsoleEntry } from "./panels/console-entry.js";
export { panelProcessEnvironment, resolvePanelExecutable } from "./panels/process-environment.js";
