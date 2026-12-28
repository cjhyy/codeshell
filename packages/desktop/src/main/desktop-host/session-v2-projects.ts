import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { lstatSync, realpathSync } from "node:fs";
import { validateMountedProjectRoot } from "../mounted-project-root.js";
import { getProjectStore, type LocalProjectRoot } from "../project-store.js";
import { readProjectTrustSnapshot } from "@cjhyy/code-shell-host/project-trust";

function mountedRoot(root: LocalProjectRoot) {
  const mount = validateMountedProjectRoot(root);
  if (mount.status !== "ok") return undefined;
  try {
    const stat = lstatSync(mount.path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
    const { dev, ino, birthtimeNs } = stat;
    return { id: root.id, path: mount.path, identity: `${dev}:${ino}:${birthtimeNs}` };
  } catch {
    return undefined;
  }
}

/** Derive authority from the same current trust decisions and project registry
 * used by Desktop, including the Session's own root in multi-root projects. */
export async function sessionV2Projects(
  projectId: string | undefined,
  trustChanging: (path: string) => boolean,
  unassignedPath?: string,
) {
  // The Host-owned root has no registry entry or project trust grant. Resolve
  // its mount afresh on each check, without reading unrelated projects.
  const own = () => {
    if (!unassignedPath) return [];
    try {
      const stat = lstatSync(unassignedPath, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
      const path = realpathSync.native(unassignedPath);
      const { dev, ino, birthtimeNs } = stat;
      const id = unassignedSessionProject;
      return [
        {
          id,
          name: "Unassigned",
          revision: 0,
          roots: [{ id, path, primary: true, identity: `${dev}:${ino}:${birthtimeNs}` }],
        },
      ];
    } catch {
      return [];
    }
  };
  if (projectId === unassignedSessionProject) return own();
  const trust = await readProjectTrustSnapshot();
  const projects = await getProjectStore().list();
  const authorized = projects.flatMap(({ id, name, revision, roots, primaryRootId }) => {
    if (projectId !== undefined && projectId !== id) return [];
    const granted: NonNullable<ReturnType<typeof mountedRoot>>[] = [];
    for (const root of roots) {
      if (trust(root.canonicalIdentity ?? root.path) !== "trusted") continue;
      const mount = mountedRoot(root);
      if (!mount || trustChanging(mount.path) || trust(mount.path) !== "trusted") continue;
      granted.push(mount);
      if (projectId === undefined) break; // Project discovery only needs one authorized mount.
    }
    return granted.length
      ? [{ id, name, revision, roots: granted.map((root) => ({ ...root, primary: root.id === primaryRootId })) }]
      : [];
  });
  if (projectId === undefined) authorized.push(...own());
  return authorized;
}
