import {
  normalizeExternalSessionCwd,
  type ExternalSessionDiscoveryScope,
} from "@cjhyy/code-shell-capability-coding/orchestration";

export type ExternalCli = "codex" | "claude";

export type ExternalSessionVisibilityKey =
  | "showExternalCodexSessions"
  | "showExternalClaudeSessions";

export type SettingsRecord = Record<string, unknown> | null | undefined;
type OverrideState = "inherit" | "on" | "off";

const VISIBILITY_KEYS: Record<ExternalCli, ExternalSessionVisibilityKey> = {
  codex: "showExternalCodexSessions",
  claude: "showExternalClaudeSessions",
};

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function projectOverride(
  settings: SettingsRecord,
  key: ExternalSessionVisibilityKey,
): OverrideState | undefined {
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
  const key = VISIBILITY_KEYS[cli];
  const baseline = objectOf(userSettings?.pet)[key] === true;
  const override = projectOverride(projectSettings, key);
  if (override === "on") return true;
  if (override === "off") return false;
  return baseline;
}

/** Only visibility writes need to rescan/stop the live external-session sources. */
export function touchesExternalSessionVisibility(
  scope: "user" | "project",
  patch: SettingsRecord,
): boolean {
  if (scope === "user") {
    const pet = objectOf(patch?.pet);
    return Object.values(VISIBILITY_KEYS).some((key) => key in pet);
  }
  const overrides = objectOf(patch?.capabilityOverrides);
  const pet = objectOf(overrides.pet);
  return Object.values(VISIBILITY_KEYS).some((key) => key in pet);
}

/**
 * Discovery scope per CLI. The global baseline covers unregistered directories;
 * each registered project resolves its own override. A source whose baseline and
 * every project are off is null and is never read.
 */
export function resolveExternalDiscoveryScopes(
  userSettings: SettingsRecord,
  projectSettings: ReadonlyMap<string, SettingsRecord>,
): Record<ExternalCli, ExternalSessionDiscoveryScope | null> {
  const roots = new Map<string, SettingsRecord>();
  for (const [cwd, settings] of projectSettings)
    roots.set(normalizeExternalSessionCwd(cwd), settings);
  const scopeFor = (cli: ExternalCli): ExternalSessionDiscoveryScope | null => {
    const scope: ExternalSessionDiscoveryScope = {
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

/**
 * Report the registered projects to the external-session readers. A project
 * list that could not be read is not an empty one: sending [] would drop every
 * project's own switch and fall back to the global one, so nothing is sent and
 * the readers keep the last list they had.
 */
export async function sendExternalSessionProjects(
  projectList: () => Promise<readonly { path: string }[]>,
  send: (projectCwds: string[]) => Promise<unknown>,
): Promise<void> {
  let projects: readonly { path: string }[];
  try {
    projects = await projectList();
  } catch {
    return;
  }
  await send(projects.map((project) => project.path));
}
