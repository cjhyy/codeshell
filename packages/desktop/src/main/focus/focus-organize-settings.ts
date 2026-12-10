import {
  focusOrganizeFromSettings,
  type FocusOrganizeRead,
  type FocusOrganizeSettings,
} from "../../shared/focus-settings.js";

/** As long as the notice settings are kept: enough for the reads one change fans out to. */
const FOCUS_SETTINGS_TTL_MS = 5_000;

export interface FocusOrganizeSettingsSource {
  /** `pet.focus.organize`; the defaults, flagged, when the settings cannot be read. */
  read(): FocusOrganizeRead;
  /** The settings changed or were just written: the next read goes to them. */
  changed(): void;
}

/**
 * Main's reads of `pet.focus.organize`. Each read builds the whole settings
 * stack on the main thread, and one switch fans out to several (the rule
 * sync, every window's rule list), so a good read is kept for a few seconds,
 * as the notice settings are. Every settings change main hears of, and every
 * write main makes, drops it at once: only a change nobody announced (a hand
 * edit) can show late, and by seconds. A failed read is never kept.
 */
export function createFocusOrganizeSettings(options: {
  readSettings(): unknown;
  now(): number;
  log(event: string, data: Record<string, unknown>): void;
}): FocusOrganizeSettingsSource {
  let cached: { at: number; value: FocusOrganizeSettings } | undefined;
  return {
    read() {
      const at = options.now();
      if (!cached || at - cached.at >= FOCUS_SETTINGS_TTL_MS) {
        try {
          cached = { at, value: focusOrganizeFromSettings(options.readSettings()) };
        } catch (error) {
          cached = undefined;
          options.log("pet.focus.settings_read_failed", { error: String(error) });
          return { ...focusOrganizeFromSettings(undefined), unreadable: true };
        }
      }
      return { ...cached.value };
    },
    changed() {
      cached = undefined;
    },
  };
}
