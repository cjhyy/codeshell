import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { claimBusinessCommit } from "../host/composition/business-calls.js";
import type {
  ProjectRegistryCommand,
  ProjectRegistryOperations,
} from "../shared/project-registry-operations.js";
import { getProjectStore, type ProjectStore } from "./project-store.js";
import { requireRendererProjectRoot } from "./renderer-project-path.js";
import { getTrust } from "@cjhyy/code-shell-host/project-trust";

type ProjectEdits = {
  [K in ProjectRegistryCommand]: (
    input: ProjectRegistryOperations[K]["input"],
    commit?: () => void,
  ) => Promise<ProjectRegistryOperations[K]["result"]>;
};

export function projectRegistryEdits(
  store: ProjectStore,
  trust = getTrust,
  db?: StorageDatabase | null,
): ProjectEdits {
  return {
    "projects/restoreHistoricalCwd": ({ cwd }, commit) => {
      const candidates = db?.all<{ id: string }>(
        "SELECT id FROM sessions WHERE cwd = ? ORDER BY dir_mtime DESC, id LIMIT 8",
        [cwd],
      );
      return store.restoreHistoricalCwd(
        cwd,
        commit,
        candidates?.map((row) => row.id),
      );
    },
    "projects/remove": ({ projectId }, commit) => store.remove(projectId, commit),
    "projects/removeRoot": ({ projectId, rootId, path, observedIds }, commit) =>
      store.removeRoot(projectId, rootId, commit, { path, ids: observedIds }),
    "projects/createPicked": ({ pickedPath }, commit) => store.createFromPath(pickedPath, commit),
    "projects/addPickedRoot": ({ projectId, pickedPath }, commit) =>
      store.addRoot(projectId, pickedPath, commit),
    async "projects/setPrimary"({ projectId, rootId }, commit) {
      const root = await requireRendererProjectRoot(projectId, rootId);
      if ((await trust(root.path)) !== "trusted")
        throw new Error("project root must be trusted before it can become primary");
      return store.setPrimary(projectId, rootId, commit);
    },
    "projects/rename": ({ projectId, name }, commit) => store.rename(projectId, name, commit),
    "projects/setPinned": ({ projectId, pinned }, commit) =>
      store.setPinned(projectId, pinned, commit),
  };
}

/** The Sessions registered in a project, or in one of its folders. */
export type RegisteredSessions = (projectId: string, rootId?: string) => string[];

export async function writeHostedProjectRegistry<K extends ProjectRegistryCommand>(
  command: K,
  payload: { input: ProjectRegistryOperations[K]["input"]; permit: Int32Array },
  db: StorageDatabase | null,
  sessions: RegisteredSessions,
) {
  const store = getProjectStore();
  // Before the commit: a removal that cannot name them must not happen.
  let revoked: string[] = [];
  if (command === "projects/remove" || command === "projects/removeRoot") {
    const { projectId, rootId } = payload.input as { projectId: string; rootId?: string };
    revoked = sessions(projectId, rootId);
  }
  const result = await projectRegistryEdits(store, getTrust, db)[command](payload.input, () =>
    claimBusinessCommit(payload.permit),
  );
  return { result, projects: await store.list(), revoked };
}
