import { explicitPetModelKey, isPetChatModelKey } from "./pet-settings.js";

/**
 * `settings.pet.focus.organize` (the Pet settings schema holds the same
 * bounds): Mimi's daily Focus organize and the model every Focus organize
 * asks. Read the same way in main (the system rule, the organizer's model)
 * and in the settings page, so both see one value.
 */
export interface FocusOrganizeSettings {
  /** The daily organize runs; off until the owner switches it on. */
  enabled: boolean;
  /** Owner-local "HH:MM". */
  time: string;
  /**
   * The model every Focus organize (manual and scheduled) and week report
   * asks. An absent key follows Mimi. An empty key signals a malformed selection.
   */
  modelKey?: string;
}

/**
 * Main's read of those settings. When they cannot be read the defaults stand
 * in, flagged `unreadable`: that is not the owner switching it off.
 */
export type FocusOrganizeRead = FocusOrganizeSettings & { unreadable?: true };

export const DEFAULT_FOCUS_ORGANIZE_TIME = "22:30";

/** 24-hour local clock time, "00:00" to "23:59". */
const HH_MM = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

export function isFocusOrganizeTime(value: unknown): value is string {
  return typeof value === "string" && HH_MM.test(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Each field falls back on its own: off, 22:30, following Mimi. */
export function focusOrganizeFromSettings(settings: unknown): FocusOrganizeSettings {
  const organize = record(record(record(record(settings)?.pet)?.focus)?.organize);
  const modelKey = explicitPetModelKey(organize?.modelKey);
  return {
    enabled: organize?.enabled === true,
    time: isFocusOrganizeTime(organize?.time) ? organize.time : DEFAULT_FOCUS_ORGANIZE_TIME,
    ...(modelKey === null ? {} : { modelKey }),
  };
}

export interface FocusOrganizeChange {
  enabled?: boolean;
  time?: string;
  /** null goes back to following Mimi. */
  modelKey?: string | null;
}

/**
 * The user-settings patch for one change: only the fields given, so a write
 * from the rule list and one from the settings page never undo each other.
 * Throws on a value the schema would drop, rather than writing it.
 */
export function focusOrganizeSettingsPatch(change: FocusOrganizeChange): Record<string, unknown> {
  const organize: Record<string, unknown> = {};
  if (change.enabled !== undefined) {
    if (typeof change.enabled !== "boolean") throw new Error("invalid Focus organize switch");
    organize.enabled = change.enabled;
  }
  if (change.time !== undefined) {
    if (!isFocusOrganizeTime(change.time)) throw new Error("invalid Focus organize time");
    organize.time = change.time;
  }
  if (change.modelKey !== undefined) {
    if (change.modelKey !== null && !isPetChatModelKey(change.modelKey))
      throw new Error("invalid Focus organize model");
    organize.modelKey = change.modelKey;
  }
  return { pet: { focus: { organize } } };
}
