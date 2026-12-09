import { onRemoteSettingsChange, writeSettings } from "../../settingsBus";

/** Where a window reads and writes `pet.focus.organize` (injected in tests). */
export interface FocusOrganizeSettingsApi {
  /** The user settings layer. */
  read(): Promise<unknown>;
  /** A user-settings patch; main then re-syncs the daily rule. */
  write(patch: Record<string, unknown>): Promise<void>;
  /** The settings changed elsewhere (the rule list, another window): read again. */
  onChanged?(listener: () => void): () => void;
}

/** The window's own settings channels; undefined outside the app. */
export function focusOrganizeSettingsApi(): FocusOrganizeSettingsApi | undefined {
  try {
    const codeshell = window.codeshell;
    if (!codeshell?.getSettings) return undefined;
    return {
      read: () => codeshell.getSettings("user"),
      write: (patch) => writeSettings("user", patch),
      onChanged: (listener) => {
        const offRemote = onRemoteSettingsChange(listener);
        // A switch in the rule list (or on the phone) writes the same setting.
        const offNotices = codeshell.pet?.onNoticesChanged?.(listener);
        return () => {
          offRemote();
          offNotices?.();
        };
      },
    };
  } catch {
    return undefined;
  }
}
