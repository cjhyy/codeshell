import { updateScopedSettings } from "./settingsAuthority";

/**
 * Settings change broadcast.
 *
 * The worker (agent-server-stdio) keeps its own SettingsManager
 * instance; without an explicit reload it ignores edits the user
 * makes through the settings page. The "codeshell:settings-changed"
 * event is App.tsx's signal to dispatch configure({reloadModels:
 * true}) at the worker. Every successful settings write must fire
 * the event — historically callers forgot, which is exactly the
 * "project-level settings 不生效" bug from TODO-week.md #3.
 *
 * This helper centralises the dispatch so call sites just go through
 * `writeSettings(...)` and don't have to remember.
 */

/** The paired client already reloaded the worker. Refresh open forms from disk. */
export function onRemoteSettingsChange(refresh: () => void): () => void {
  const listener = (event: Event) => {
    if (event instanceof CustomEvent && event.detail?.workerReloaded) refresh();
  };
  window.addEventListener("codeshell:settings-changed", listener);
  return () => window.removeEventListener("codeshell:settings-changed", listener);
}

export function notifySettingsChanged(): void {
  window.dispatchEvent(new Event("codeshell:settings-changed"));
}

export async function writeSettings(
  scope: "user" | "project",
  patch: Record<string, unknown>,
  projectPath?: string,
): Promise<void> {
  await updateScopedSettings(scope, patch, projectPath);
  notifySettingsChanged();
}
