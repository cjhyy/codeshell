import { touchesExternalSessionVisibility } from "./pet/external-session-visibility.js";
import type { SettingsScope } from "./settings-service.js";
import { isPetChatModelKey } from "@cjhyy/code-shell-pet/browser";
import type { SettingsChange } from "../shared/settings-change.js";

/** Static guidance safe to return across the workbench's document-bound Host port. */
export function panelBindingPatchError(patch: object): string | undefined {
  if (["panelAppBindings", "panelAppPins", "panelAppOverrides"].some((key) => key in patch))
    return "Panel project bindings must use the reviewed project binding API";
}

export function mimiModelPatchError(patch: Record<string, unknown>): string | undefined {
  const pet = patch.pet as { chatModelKey?: unknown; focus?: { organize?: { modelKey?: unknown } } } | undefined;
  const mimi = pet?.chatModelKey;
  const focus = pet?.focus?.organize?.modelKey;
  if (mimi != null && !isPetChatModelKey(mimi)) return "Choose a model supported by Mimi.";
  if (focus != null && !isPetChatModelKey(focus)) return "Choose a model supported by Focus.";
}

export function validateRendererSettingsPatch(
  patch: unknown,
): asserts patch is Record<string, unknown> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw new Error("patch must be object");
  const editError = panelBindingPatchError(patch) ?? mimiModelPatchError(patch as Record<string, unknown>);
  if (editError) throw new Error(editError);
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(patch));
  } catch (error) {
    throw new Error("settings patch must be JSON-serializable", { cause: error });
  }
  if (bytes > 2 * 1024 * 1024) throw new Error("settings patch is too large");
}

export function settingsChange(
  scope: SettingsScope,
  patch: Record<string, unknown>,
): SettingsChange {
  const lists=(patch.$edit as {lists?: Record<string,unknown>} | undefined)?.lists ?? {};
  return {
    panelApps: "disabledPanelApps" in lists ||
      "disabledPanelApps" in patch || "panelAppBindings" in patch || "panelAppOverrides" in patch,
    git: "git" in patch || !!(patch.$edit as { detectedGitPath?: unknown } | undefined)?.detectedGitPath,
    pet: scope === "user" && "pet" in patch,
    externalVisibility: touchesExternalSessionVisibility(scope, patch),
    pluginCommands: "disabledPlugins" in lists || "disabledPlugins" in patch || "capabilityOverrides" in patch,
  };
}
