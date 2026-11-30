/** How Computer Use looks and yields (design §9). Desktop main is the only
 * writer; the file is read field by field so one bad value falls back alone. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  COMPANION_MOTION_LEVELS,
  DEFAULT_COMPUTER_USE_PREFERENCES,
  type ComputerUsePreferences,
} from "../../shared/computer-use.js";

export const COMPUTER_USE_PREFERENCES_FILE = "computer-use-preferences.json";

export function parseComputerUsePreferences(raw: unknown): ComputerUsePreferences {
  const preferences = { ...DEFAULT_COMPUTER_USE_PREFERENCES };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return preferences;
  const value = raw as Record<string, unknown>;
  if (typeof value.highlights === "boolean") preferences.highlights = value.highlights;
  if (typeof value.yieldToUser === "boolean") preferences.yieldToUser = value.yieldToUser;
  if ((COMPANION_MOTION_LEVELS as readonly unknown[]).includes(value.motion))
    preferences.motion = value.motion as ComputerUsePreferences["motion"];
  return preferences;
}

/** Strict check for a settings-page patch: unknown keys or values are refused. */
export function parsePreferencesPatch(raw: unknown): Partial<ComputerUsePreferences> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const patch: Partial<ComputerUsePreferences> = {};
  for (const [key, item] of Object.entries(value)) {
    if ((key === "highlights" || key === "yieldToUser") && typeof item === "boolean")
      patch[key] = item;
    else if (key === "motion" && (COMPANION_MOTION_LEVELS as readonly unknown[]).includes(item))
      patch.motion = item as ComputerUsePreferences["motion"];
    else return undefined;
  }
  return patch;
}

export function createComputerUsePreferences(path: string) {
  let current: ComputerUsePreferences;
  try {
    current = parseComputerUsePreferences(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    current = { ...DEFAULT_COMPUTER_USE_PREFERENCES };
  }
  const listeners = new Set<(preferences: ComputerUsePreferences) => void>();
  return {
    get(): ComputerUsePreferences {
      return { ...current };
    },
    update(patch: Partial<ComputerUsePreferences>): ComputerUsePreferences {
      current = parseComputerUsePreferences({ ...current, ...patch });
      mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, path);
      for (const listener of [...listeners]) {
        try {
          listener({ ...current });
        } catch {
          /* One listener must not keep the others from the change. */
        }
      }
      return { ...current };
    },
    subscribe(listener: (preferences: ComputerUsePreferences) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type ComputerUsePreferencesStore = ReturnType<typeof createComputerUsePreferences>;
