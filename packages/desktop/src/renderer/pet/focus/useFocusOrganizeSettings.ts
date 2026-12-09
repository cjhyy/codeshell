import { useEffect, useState } from "react";
import {
  focusOrganizeFromSettings,
  type FocusOrganizeSettings,
} from "../../../shared/focus-settings";
import {
  focusOrganizeSettingsApi,
  type FocusOrganizeSettingsApi,
} from "../settings/focusOrganizeSettingsApi";

/**
 * `pet.focus.organize` for the Focus tab's auto-organize line: read while the
 * tab shows, and again whenever the settings change elsewhere (Mimi settings,
 * the rule list, the phone). Null until read, and while it cannot be read.
 */
export function useFocusOrganizeSettings(
  active: boolean,
  api?: FocusOrganizeSettingsApi,
): FocusOrganizeSettings | null {
  const [source] = useState(() => api ?? focusOrganizeSettingsApi());
  const [settings, setSettings] = useState<FocusOrganizeSettings | null>(null);
  useEffect(() => {
    if (!active || !source) return;
    let alive = true;
    let latest = 0;
    const read = () => {
      const id = ++latest;
      source.read().then(
        (value) => {
          if (alive && id === latest) setSettings(focusOrganizeFromSettings(value));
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
