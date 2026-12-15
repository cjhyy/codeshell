import {
  normalizeExternalSessionCwd,
  type ExternalSessionDiscoveryScope,
} from "@cjhyy/code-shell-capability-coding/orchestration";

import {
  externalSessionSources,
  externalSessionVisibility,
  externalSessionVisibilityKey,
  externalSessionVisibilityPrefix,
  settingsRecord as objectOf,
  type ExternalSessionSource,
} from "../../shared/external-session-visibility.js";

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

/** Only visibility writes need to rescan/stop the live external-session sources. */
export function touchesExternalSessionVisibility(
  scope: "user" | "project",
  patch: SettingsRecord,
): boolean {
  if (scope === "user") {
    return Object.hasOwn(objectOf(patch?.pet), "externalSessions");
  }
  const overrides = objectOf(patch?.capabilityOverrides);
  const pet = objectOf(overrides.pet);
  return Object.keys(pet).some((key) => key.startsWith(externalSessionVisibilityPrefix));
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

type ExternalProject = { path: string; roots?: readonly { path: string }[] };

/**
 * Project edits may commit in the Host storage worker or locally. Subscribe to
 * both owners for the lifetime of Mimi, including after a failed first list.
 */
export function watchExternalSessionProjects(
  subscribe: (listener: () => void) => () => void,
  hosted: {
    add(listener: () => Promise<void>): unknown;
    delete(listener: () => Promise<void>): unknown;
  },
  reconcile: () => Promise<void>,
  report: (error: unknown) => void,
) {
  const changed = () => reconcile().catch(report);
  const unsubscribe = subscribe(changed);
  hosted.add(changed);
  return () => {
    unsubscribe();
    hosted.delete(changed);
  };
}

/**
 * Report the registered projects to the external-session readers. A project
 * list that could not be read is not an empty one: sending [] would drop every
 * project's own switch and fall back to the global one, so nothing is sent and
 * the readers keep the last list they had.
 */
export async function sendExternalSessionProjects(
  projectList: () => Promise<readonly ExternalProject[]>,
  send: (projectCwds: string[]) => Promise<unknown>,
): Promise<void> {
  let projects: readonly ExternalProject[];
  try {
    projects = await projectList();
  } catch {
    return;
  }
  await send(
    projects.flatMap(({ path, roots }) =>
      roots?.length ? roots.map((root) => root.path) : [path],
    ),
  );
}
