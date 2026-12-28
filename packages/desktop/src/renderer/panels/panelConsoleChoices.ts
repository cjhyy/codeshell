import type { PanelEntry } from "./PanelRegistry";

/** Display only. Show controls in the same JSON notation as :status so two
 * distinct projects cannot look identical just by reversing part of a name. */
export function panelDirectoryLabel(directory: string) {
  if (!/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(directory)) return directory;
  return JSON.stringify(directory).replace(
    /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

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
