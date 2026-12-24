import {
  externalSessionVisibilityPrefix,
  settingsRecord as objectOf,
} from "@cjhyy/code-shell-pet/browser";
import type { SettingsRecord } from "./external-session-scopes.js";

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
