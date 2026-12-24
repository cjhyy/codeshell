import { SessionManager, SettingsManager } from "@cjhyy/code-shell-core/extension";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/extension/host";
import { effectiveMimiModelKey, isPetChatModelKey, petMemoryAutoExtractFromSettings } from "../browser/pet-settings.js";
import {
  isPersistedExternalRuntime,
  parseExternalRuntimeModelKey,
} from "@cjhyy/code-shell-core/browser/session";

/** Neither an external default nor an actual external turn authorizes native aux spend. */
export function allowNativePetAuxiliary(
  settings: unknown,
  actualManager?: { provider?: string; model?: string },
): boolean {
  const configured = effectiveMimiModelKey(settings);
  return (configured === null || isPetChatModelKey(configured)) &&
    !parseExternalRuntimeModelKey(configured) &&
    !isPersistedExternalRuntime(actualManager);
}

export function allowNativePetExtraction(
  settings: unknown,
  actualManager?: { provider?: string; model?: string },
): boolean {
  return (
    allowNativePetAuxiliary(settings, actualManager) && petMemoryAutoExtractFromSettings(settings)
  );
}

export function nativeExtractionAllowed(sessionId: string) {
  try {
    return allowNativePetExtraction(
      new SettingsManager(resolveNoRepoCwd(), "full").getForScope("user"),
      new SessionManager().readSessionState(sessionId),
    );
  } catch {
    return false;
  }
}
