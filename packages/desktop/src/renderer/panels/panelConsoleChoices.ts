import type { PanelEntry } from "./PanelRegistry";

export interface ConsoleChoice {
  appId: string;
  title: string;
  version: string;
  packageDigest: string;
}

export interface ConsoleMenuChoice extends ConsoleChoice {
  icon: PanelEntry["icon"];
}

/** Both dock entry points use the enabled variants for this project.
 * Search filters the visible launcher, never the saved preference's choices. */
export function panelConsoleChoices(entries: readonly PanelEntry[]): ConsoleMenuChoice[] {
  return entries.flatMap(({ owner, startup, internalOnly, title, icon }) => {
    if (
      internalOnly ||
      owner.kind !== "panel-app" ||
      !startup?.hasConsole ||
      !startup.packageDigest
    )
      return [];
    return [
      {
        appId: owner.appId,
        title: title.kind === "literal" ? title.value : owner.appId,
        version: startup.version,
        packageDigest: startup.packageDigest,
        icon,
      },
    ];
  });
}
