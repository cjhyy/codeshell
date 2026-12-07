import type { AccountPreferencesView, PreferencePatch } from "@cjhyy/code-shell-web/account";

/** Memory-only presentation state for trusted workbench documents. The binding is local to this Main. */
export type DesktopPreferenceView = AccountPreferencesView & { sequence: number; binding?: string };
export type DesktopPreferenceAction =
  | { op: "snapshot" }
  | { op: "refresh"; binding: string }
  | { op: "keep"; binding: string; revision: string }
  | { op: "save"; binding: string; revision: string; patch: PreferencePatch };
export interface DesktopDisplayPreferences {
  sequence: number;
  themeMode?: "system" | "dark" | "light";
  uiLanguage?: "zh" | "en";
}
export interface DesktopPreferenceApi {
  display(): Promise<DesktopDisplayPreferences>;
  onDisplayChanged(listener: (display: DesktopDisplayPreferences) => void): () => void;
  request(action: DesktopPreferenceAction): Promise<DesktopPreferenceView>;
  onChanged(listener: (view: DesktopPreferenceView) => void): () => void;
}
