import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { lstatSync } from "node:fs";
import { validateMountedProjectRoot } from "../mounted-project-root.js";
import { getProjectStore, type LocalProjectRoot } from "../project-store.js";
import { readProjectTrustSnapshot } from "../trust-store.js";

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
  const trust = await readProjectTrustSnapshot();
  const projects = await getProjectStore().list();
  const authorized = projects.flatMap(({ id, name, revision, roots }) => {
    if (projectId !== undefined && projectId !== id) return [];
    const granted: NonNullable<ReturnType<typeof mountedRoot>>[] = [];
    for (const root of roots) {
      if (trust(root.canonicalIdentity ?? root.path) !== "trusted") continue;
      const mount = mountedRoot(root);
      if (!mount || trustChanging(mount.path) || trust(mount.path) !== "trusted") continue;
      granted.push(mount);
      if (projectId === undefined) break; // Project discovery only needs one authorized mount.
    }
    return granted.length ? [{ id, name, revision, roots: granted }] : [];
  });
  if (unassignedPath && (projectId === undefined || projectId === unassignedSessionProject)) {
    const root = mountedRoot({ id: unassignedSessionProject, path: unassignedPath, canonicalIdentity: unassignedPath, name: "Unassigned", addedAt: 0 });
    if (root) authorized.push({
      id: unassignedSessionProject, name: "Unassigned", revision: 0, roots: [root],
    });
  }
  return authorized;
}
