import { useEffect, useState } from "react";
import { normalizeExternalRuntimeModelKey } from "../../../shared/external-runtime-models";
import {
  focusOrganizeFromSettings,
  type FocusOrganizeSettings,
} from "../../../shared/focus-settings";
import { petChatModelKeyFromSettings } from "../../../shared/pet-settings";
import { defaultSessionModelKeyFromSettings } from "../../../shared/session-model-default";
import {
  focusOrganizeSettingsApi,
  type FocusOrganizeSettingsApi,
} from "../settings/focusOrganizeSettingsApi";

export type FocusAutoSettings = FocusOrganizeSettings & {
  /** The model Mimi asks with: her own choice, else the default session model. */
  mimiModelKey?: string;
};

function fromSettings(value: unknown): FocusAutoSettings {
  const mimi = petChatModelKeyFromSettings(value) ?? defaultSessionModelKeyFromSettings(value);
  return {
    ...focusOrganizeFromSettings(value),
    ...(mimi ? { mimiModelKey: normalizeExternalRuntimeModelKey(mimi) } : {}),
  };
}

/**
 * `pet.focus.organize` and Mimi's model for the Focus tab's auto-organize
 * line: read while the tab shows, and again whenever the settings change
 * elsewhere (Mimi settings, the rule list, the phone). Null until read, and
 * while it cannot be read.
 */
export function useFocusOrganizeSettings(
  active: boolean,
  api?: FocusOrganizeSettingsApi,
): FocusAutoSettings | null {
  const [source] = useState(() => api ?? focusOrganizeSettingsApi());
  const [settings, setSettings] = useState<FocusAutoSettings | null>(null);
  useEffect(() => {
    if (!active || !source) return;
    let alive = true;
    let latest = 0;
    const read = () => {
      const id = ++latest;
      source.read().then(
        (value) => {
          if (alive && id === latest) setSettings(fromSettings(value));
        },
        () => {
          if (alive && id === latest) setSettings(null);
        },
      );
    };
    read();
    const off = source.onChanged?.(read);
    return () => {
      alive = false;
      off?.();
    };
  }, [active, source]);
  return settings;
}
