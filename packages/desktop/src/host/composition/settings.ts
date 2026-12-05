import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { ShellBusinessOperations } from "../../shared/shell-business-contracts.js";
import type { BusinessMethods } from "./business-calls.js";
import type { SettingsChange } from "../../shared/settings-change.js";

export type SettingsPatch = ShellBusinessOperations["settings/patch"]["input"];

/** The storage owner resolves project authority and claims the permit under the file lock. */
export async function commitSettingsPatch(
  storage: Promise<StateStorage>,
  input: SettingsPatch,
  permit: Int32Array,
  assertCurrent: () => void,
): Promise<SettingsChange> {
  const db = await storage;
  assertCurrent();
  const effects = await db.request<SettingsChange>("settings/patch", { input, permit });
  if (!effects) throw new Error("Settings storage unavailable");
  return effects;
}

export function settingsOperations(
  storage: Promise<StateStorage>,
  changed: (requestId: string, effects: SettingsChange) => void,
) {
  return {
    async "settings/patch"(input, grant) {
      const effects = await commitSettingsPatch(storage, input, grant.permit, grant.assertCurrent);
      // A commit that beat document withdrawal must still refresh native consumers.
      changed(grant.requestId, effects);
    },
  } satisfies Pick<BusinessMethods, "settings/patch">;
}
