import {
  externalSessionSources,
  externalSessionVisibility,
  externalSessionVisibilityKey,
  settingsRecord as objectOf,
  type ExternalSessionSource,
} from "@cjhyy/code-shell-pet/browser";
import type {
  ExternalSessionReaders,
  ExternalSessionScope,
} from "../../host/composition/mimi-external-readers.js";

export type ExternalCli = ExternalSessionSource;
export type SettingsRecord = Record<string, unknown> | null | undefined;
type OverrideState = "inherit" | "on" | "off";

function projectOverride(settings: SettingsRecord, key: string): OverrideState | undefined {
  const capabilityOverrides = objectOf(settings?.capabilityOverrides);
  const pet = objectOf(capabilityOverrides.pet);
  const value = pet[key];
  return value === "on" || value === "off" || value === "inherit" ? value : undefined;
}

/** Fold one project's tri-state Pet override over the user/global baseline. */
export function resolveExternalSessionVisibility(
  cli: ExternalCli,
  userSettings: SettingsRecord,
  projectSettings?: SettingsRecord,
): boolean {
  const { runtimeId } = externalSessionSources[cli];
  const key = externalSessionVisibilityKey(runtimeId);
  const baseline = externalSessionVisibility(userSettings)[runtimeId] === true;
  const override = projectOverride(projectSettings, key);
  if (override === "on") return true;
  if (override === "off") return false;
  return baseline;
}

/**
 * Discovery scope per CLI. The global baseline covers unregistered directories;
 * each registered project resolves its own override. A source whose baseline and
 * every project are off is null and is never read.
 */
export function resolveExternalDiscoveryScopes(
  readers: Pick<ExternalSessionReaders, "normalizeExternalSessionCwd">,
  userSettings: SettingsRecord,
  projectSettings: ReadonlyMap<string, SettingsRecord>,
): Record<ExternalCli, ExternalSessionScope | null> {
  const roots = new Map<string, SettingsRecord>();
  for (const [cwd, settings] of projectSettings)
    roots.set(readers.normalizeExternalSessionCwd(cwd), settings);
  const scopeFor = (cli: ExternalCli): ExternalSessionScope | null => {
    const scope: ExternalSessionScope = {
      includeUnregistered: resolveExternalSessionVisibility(cli, userSettings),
      projectRoots: [...roots].map(([cwd, settings]) => ({
        cwd,
        enabled: resolveExternalSessionVisibility(cli, userSettings, settings),
      })),
    };
    return scope.includeUnregistered || scope.projectRoots.some((root) => root.enabled)
      ? scope
      : null;
  };
  return { codex: scopeFor("codex"), claude: scopeFor("claude") };
}
