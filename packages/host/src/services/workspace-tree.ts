import { constants, promises as fs, type BigIntStats, type Stats } from "node:fs";
import { join } from "node:path";

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
}

export interface WorkspaceTreeOptions {
  maxEntries: number;
  allowEntry?: (entry: WorkspaceTreeEntry) => boolean;
  signal?: AbortSignal;
}

interface Directory {
  name: string;
  path: string;
  relativePath: string;
  parent?: Directory;
  identity?: BigIntStats;
}

const MAX_DIRECTORY_HANDLES = 12;
const VERIFY_BATCH_SIZE = 16;

function sameDirectory(before: BigIntStats, after: BigIntStats): boolean {
  return (
    after.isDirectory() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.ctimeNs === after.ctimeNs &&
    before.mtimeNs === after.mtimeNs
  );
}

/** Walk one located directory, then verify its staged results before exposing names. */
export async function scanWorkspaceTree(
  rootPath: string,
  expectedRoot: Pick<Stats, "dev" | "ino">,
  { maxEntries, allowEntry, signal }: WorkspaceTreeOptions,
): Promise<WorkspaceTreeEntry[]> {
  const entries: WorkspaceTreeEntry[] = [];
  const directories: Directory[] = [];
  const handles = new Map<Directory, fs.FileHandle>();
  const root: Directory = { name: "", path: rootPath, relativePath: "" };

  function rememberDirectory(directory: Directory, info: BigIntStats) {
    if (
      !info.isDirectory() ||
      (directory === root &&
        (Number(info.dev) !== expectedRoot.dev || Number(info.ino) !== expectedRoot.ino)) ||
      (directory.identity && !sameDirectory(directory.identity, info))
    )
      throw new Error("Workspace directory changed during scan");
    directory.identity = info;
  }

  async function linuxDirectory(directory: Directory): Promise<fs.FileHandle> {
    // Keep a bounded set of ancestors. To reopen an evicted branch, descend
    // from its nearest retained ancestor and check every reopened identity.
    const missing: Directory[] = [];
    let ancestor: Directory | undefined = directory;
    while (ancestor && !handles.has(ancestor)) {
      missing.push(ancestor);
      ancestor = ancestor.parent;
    }
    let parent = ancestor && handles.get(ancestor);
    for (const node of missing.reverse()) {
      signal?.throwIfAborted();
      const path = parent ? `/proc/self/fd/${parent.fd}/${node.name}` : node.path;
      const handle = await fs.open(
        path,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        rememberDirectory(node, await handle.stat({ bigint: true }));
      } catch (error) {
        await handle.close();
        throw error;
      }
      handles.set(node, handle);
      if (handles.size > MAX_DIRECTORY_HANDLES) {
        const oldest = handles.keys().next().value!;
        const evicted = handles.get(oldest)!;
        handles.delete(oldest);
        await evicted.close();
      }
      parent = handle;
    }
    return parent!;
  }

  async function readDirectory(directory: Directory) {
    try {
      let readPath = directory.path;
      if (process.platform === "linux") {
        const handle = await linuxDirectory(directory);
        readPath = `/proc/self/fd/${handle.fd}`;
      } else {
        const identity = await fs.lstat(readPath, { bigint: true });
        if (!identity.isDirectory()) return [];
        rememberDirectory(directory, identity);
      }
      directories.push(directory);
      return await fs.readdir(readPath, { withFileTypes: true });
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code) return [];
      throw error;
    }
  }

  async function walk(directory: Directory): Promise<void> {
    signal?.throwIfAborted();
    try {
      const children = await readDirectory(directory);
      signal?.throwIfAborted();
      for (const child of children) {
        if (!child.isFile() && !child.isDirectory()) continue;
        const path = directory.relativePath
          ? `${directory.relativePath}/${child.name}`
          : child.name;
        const kind = child.isDirectory() ? "directory" : "file";
        const entry: WorkspaceTreeEntry = { name: child.name, path, kind };
        if (allowEntry && !allowEntry(entry)) continue;
        entries.push(entry);
        if (entries.length >= maxEntries) return;
        if (kind === "directory")
          await walk({
            name: child.name,
            path: join(directory.path, child.name),
            relativePath: path,
            parent: directory,
          });
        if (entries.length >= maxEntries) return;
      }
    } finally {
      const handle = handles.get(directory);
      if (handle) {
        handles.delete(directory);
        await handle.close();
      }
    }
  }

  try {
    if (maxEntries > 0) await walk(root);
    // Keep the namespace witnesses until the whole scan finishes. Comparing
    // directory change times also catches a rename followed by restoration
    // during pathname-based enumeration.
    // Start with the leaves and finish at the scan root.
    directories.reverse();
    for (let offset = 0; offset < directories.length; offset += VERIFY_BATCH_SIZE) {
      signal?.throwIfAborted();
      const batch = await Promise.allSettled(
        directories.slice(offset, offset + VERIFY_BATCH_SIZE).map(async ({ path, identity }) => {
          if (!sameDirectory(identity!, await fs.lstat(path, { bigint: true })))
            throw new Error("Workspace directory changed during scan");
        }),
      );
      for (const result of batch) if (result.status === "rejected") throw result.reason;
    }
    signal?.throwIfAborted();
    return entries;
  } finally {
    await Promise.allSettled([...handles.values()].map((handle) => handle.close()));
  }
}
