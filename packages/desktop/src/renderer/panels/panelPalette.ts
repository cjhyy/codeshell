import { getEnabledPanelEntries, getPanelEntry } from "./PanelRegistry";
import { panelConsoleChoices } from "./panelConsoleChoices";

export function projectStartupSettings(projectPath: string, open: () => void) {
  const context = { projectPath, cwd: projectPath, engineSessionId: null };
  const available = () =>
    getEnabledPanelEntries(context).some(
      (entry) => entry.owner.kind === "panel-app" && !entry.internalOnly && entry.startup,
    );
  return available()
    ? () => {
        if (available()) open();
      }
    : undefined;
}

/** Recheck availability when the command runs. A stale palette should not
 * open an ordinary shell when the last panel was disabled. */
export function projectPanelPicker(projectPath: string, open: () => void) {
  const context = { projectPath, cwd: projectPath, engineSessionId: null };
  const available = () => panelConsoleChoices(getEnabledPanelEntries(context)).length > 0;
  return available()
    ? () => {
        if (available()) open();
      }
    : undefined;
}

/** Commands for the already selected local conversation. Opening the palette
 * itself must not mount guests or prepare a conversation. */
export function projectPanelChoices(projectPath: string, open: (key: string) => void) {
  const context = { projectPath, cwd: projectPath, engineSessionId: null };
  return getEnabledPanelEntries(context).flatMap((entry) => {
    if (entry.owner.kind !== "panel-app" || entry.internalOnly || entry.title.kind !== "literal")
      return [];
    const appId = entry.owner.appId;
    return [
      {
        appId,
        title: entry.title.value,
        run: () => {
          // Catalog updates can race a keyboard selection. Never reinterpret a
          // command as a different project version or a newly registered tool.
          const current = getPanelEntry(entry.key, context);
          if (
            current?.owner.kind === "panel-app" &&
            current.owner.appId === appId &&
            current.enabled(context) &&
            !current.internalOnly &&
            current.startup?.revision === entry.startup?.revision
          )
            open(current.key);
        },
      },
    ];
  });
}
