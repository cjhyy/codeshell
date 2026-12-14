import { constants, promises as fs, type Stats } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { scanWorkspaceTree, type WorkspaceTreeOptions } from "./workspace-tree.js";

type EntryKind = "file" | "directory";
interface WorkspaceDirectoryEntry {
  name: string;
  path: string;
  kind: EntryKind;
}

interface WorkspaceDirectoryListOptions {
  /** Bound the number examined, including entries rejected by policy. */
  maxExamined?: number;
  /** Bound the number returned when callers budget by visible entries. */
  maxEntries?: number;
  allowEntry?: (entry: WorkspaceDirectoryEntry, parts: readonly string[]) => boolean;
  /** Use readdir's snapshot order for consumers whose traversal depends on it. */
  snapshot?: boolean;
}

type Identity = Pick<Stats, "dev" | "ino">;
type WorkspaceFileFailure =
  | "outside-root"
  | "invalid-root"
  | "symbolic-link"
  | "not-directory-segment"
  | "not-file"
  | "not-directory"
  | "root-changed"
  | "entry-changed"
  | "closed";

export class WorkspaceFileError extends Error {
  constructor(readonly reason: WorkspaceFileFailure) {
    super(reason);
  }
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function outsideRoot(path: string): boolean {
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

async function checkSegments(root: string, parts: readonly string[]) {
  const rootInfo = await fs.lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())
    throw new WorkspaceFileError("invalid-root");
  const snapshots = [{ path: root, info: rootInfo }];
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const info = await fs.lstat(path);
    if (info.isSymbolicLink()) throw new WorkspaceFileError("symbolic-link");
    if (index < parts.length - 1 && !info.isDirectory())
      throw new WorkspaceFileError("not-directory-segment");
    snapshots.push({ path, info });
  }
  return snapshots;
}

type Snapshots = Awaited<ReturnType<typeof checkSegments>>;

async function verifySnapshots(snapshots: Snapshots) {
  for (const { path, info } of snapshots) {
    const current = await fs.lstat(path);
    if (current.isSymbolicLink() || !sameIdentity(current, info))
      throw new WorkspaceFileError("entry-changed");
  }
}

// Node does not expose these platform open flags in fs.constants. They let us
// retain an ancestor descriptor without asking to enumerate its entries.
const searchAccess: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 0x40000000, // O_EXEC with O_DIRECTORY is O_SEARCH (sys/fcntl.h).
  linux: 0x200000, // O_PATH (asm-generic/fcntl.h).
};

/** A read-only filesystem scope owned by one workspace instance. */
export function createWorkspaceFileScope(
  cwd: string,
  options: { searchOnlyAncestors?: boolean } = {},
) {
  const ancestorAccess = options.searchOnlyAncestors
    ? (searchAccess[process.platform] ?? constants.O_RDONLY)
    : constants.O_RDONLY;
  // Windows O_RDONLY on a directory requests enumeration rights. Desktop can
  // traverse known names using path metadata, and only opens the target file
  // or enumerates the target directory, as in its original filesystem reads.
  const windowsPathAccess = options.searchOnlyAncestors && process.platform === "win32";
  const lexicalRoot = resolve(cwd);
  let canonicalRoot: Promise<string> | undefined;
  let rootIdentity: Identity | undefined;

  function realRoot(): Promise<string> {
    // Share the first resolution across concurrent callers, but allow a retry
    // if the configured path was temporarily unavailable.
    return (canonicalRoot ??= fs.realpath(lexicalRoot).catch((error) => {
      canonicalRoot = undefined;
      throw error;
    }));
  }

  function checkRootIdentity(info: Identity) {
    if (rootIdentity && !sameIdentity(info, rootIdentity))
      throw new WorkspaceFileError("root-changed");
  }

  async function openLocation(snapshots: Snapshots, kind: EntryKind) {
    const held: fs.FileHandle[] = [];
    const listings = new Set<() => Promise<unknown>>();
    let active = 0;
    let drained: (() => void) | undefined;
    let closing: Promise<void> | undefined;

    function retain(): () => void {
      if (closing) throw new WorkspaceFileError("closed");
      ++active;
      return () => {
        if (--active === 0) drained?.();
      };
    }

    async function use<T>(operation: () => Promise<T>): Promise<T> {
      const release = retain();
      try {
        return await operation();
      } finally {
        release();
      }
    }

    function close(): Promise<void> {
      if (!closing) {
        const idle = active
          ? new Promise<void>((resolve) => {
              drained = resolve;
            })
          : Promise.resolve();
        closing = Promise.resolve().then(async () => {
          try {
            // Generator return() queues behind any next() already doing I/O.
            await Promise.all([...listings].map((end) => end()));
          } finally {
            await idle;
            await Promise.all(held.map((handle) => handle.close().catch(() => undefined)));
          }
        });
      }
      return closing;
    }
    try {
      const root = snapshots[0]!;
      const target = snapshots.at(-1)!;
      if (windowsPathAccess) {
        checkRootIdentity(root.info);
        if (kind === "directory" && !target.info.isDirectory())
          throw new WorkspaceFileError("not-directory");
      }
      const toOpen = windowsPathAccess ? (kind === "file" ? [target] : []) : snapshots;
      for (const snapshot of toOpen) {
        const { path, info: before } = snapshot;
        const parent = held.at(-1);
        // Linux opens each child relative to its retained parent. The path
        // checks below revalidate identities even when using visible paths.
        const openPath =
          process.platform === "linux" && parent
            ? `/proc/self/fd/${parent.fd}/${basename(path)}`
            : path;
        const ancestor = snapshot !== target;
        const directory = ancestor || kind === "directory";
        if (!directory && !before.isFile()) throw new WorkspaceFileError("not-file");
        const handle = await fs.open(
          openPath,
          (ancestor ? ancestorAccess : constants.O_RDONLY) |
            (constants.O_NOFOLLOW ?? 0) |
            (constants.O_NONBLOCK ?? 0) |
            (directory ? (constants.O_DIRECTORY ?? 0) : 0),
        );
        held.push(handle);
        const info = await handle.stat();
        if (directory ? !info.isDirectory() : !info.isFile())
          throw new WorkspaceFileError(directory ? "not-directory" : "not-file");
        if (snapshot === root) checkRootIdentity(info);
        if (!sameIdentity(info, before)) throw new WorkspaceFileError("entry-changed");
        if (snapshot === root) rootIdentity ??= info;
      }
      const handle = held.at(-1);
      await verifySnapshots(snapshots);
      checkRootIdentity(root.info);
      rootIdentity ??= root.info;
      const readPath =
        process.platform === "linux" && handle ? `/proc/self/fd/${handle.fd}` : target.path;
      return {
        close,
        verify: () => use(() => verifySnapshots(snapshots)),
        /**
         * Borrow the file handle until the callback settles. Await any stream
         * use within the callback and leave handle cleanup to the scope.
         */
        withFile<T>(read: (file: fs.FileHandle) => Promise<T>): Promise<T> {
          return use(async () => {
            if (kind !== "file" || !handle) throw new WorkspaceFileError("not-file");
            return read(handle);
          });
        },
        /**
         * The iterator starts on next() and is released on exhaustion, early
         * exit, or close(). The opened entry retains custody while it is idle.
         */
        entries(bufferSize = 32, snapshot = false) {
          const listing = (async function* () {
            const release = retain();
            const end = () => listing.return(undefined);
            listings.add(end);
            try {
              if (kind !== "directory") throw new WorkspaceFileError("not-directory");
              if (windowsPathAccess || snapshot) {
                const entries = await fs.readdir(readPath, { withFileTypes: true });
                await verifySnapshots(snapshots);
                for (const entry of entries) {
                  if (closing) return;
                  yield entry;
                }
                return;
              }
              const directory = await fs.opendir(readPath, { bufferSize });
              try {
                while (!closing) {
                  const entry = await directory.read();
                  if (entry === null) break;
                  yield entry;
                }
              } finally {
                await directory.close();
              }
            } finally {
              listings.delete(end);
              release();
            }
          })();
          return listing;
        },
        lstatChild(name: string) {
          return use(async () => {
            if (kind !== "directory") throw new WorkspaceFileError("not-directory");
            if (!name || name === "." || name === ".." || name !== basename(name))
              throw new WorkspaceFileError("outside-root");
            return fs.lstat(join(readPath, name));
          });
        },
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function locate(input: string, checkPath?: (parts: readonly string[]) => void) {
    const root = await realRoot();
    const target = resolve(isAbsolute(input) ? input : join(root, input || "."));
    let rel = relative(root, target);
    // Absolute paths may use the configured spelling of a canonical root.
    if (isAbsolute(input) && outsideRoot(rel)) rel = relative(lexicalRoot, target);
    if (outsideRoot(rel)) throw new WorkspaceFileError("outside-root");
    const parts = rel.split(sep).filter(Boolean);
    checkPath?.(parts);
    const snapshots = await checkSegments(root, parts);
    const entry = snapshots.at(-1)!;
    const relativePath = parts.join("/");
    async function verify() {
      checkRootIdentity(snapshots[0]!.info);
      await verifySnapshots(snapshots);
    }
    return {
      path: entry.path,
      relativePath,
      parts: parts as readonly string[],
      open: (kind: EntryKind) => openLocation(snapshots, kind),
      verify,
      async scanTree(options: WorkspaceTreeOptions) {
        checkRootIdentity(snapshots[0]!.info);
        const entries = await scanWorkspaceTree(entry.path, entry.info, options);
        await verify();
        checkRootIdentity(snapshots[0]!.info);
        rootIdentity ??= snapshots[0]!.info;
        options.signal?.throwIfAborted();
        return entries;
      },
      async isFile() {
        await verify();
        return entry.info.isFile();
      },
      async listDirectory({
        maxExamined = Infinity,
        maxEntries = Infinity,
        allowEntry,
        snapshot,
      }: WorkspaceDirectoryListOptions) {
        const opened = await openLocation(snapshots, "directory");
        const entries: WorkspaceDirectoryEntry[] = [];
        let examined = 0;
        let truncated = false;
        try {
          for await (const child of opened.entries(32, snapshot)) {
            if (examined >= maxExamined || entries.length >= maxEntries) {
              truncated = true;
              break;
            }
            ++examined;
            if (!child.isFile() && !child.isDirectory()) continue;
            const childParts = [...parts, child.name];
            const candidate: WorkspaceDirectoryEntry = {
              name: child.name,
              path: childParts.join("/"),
              kind: child.isDirectory() ? "directory" : "file",
            };
            if (!allowEntry || allowEntry(candidate, childParts)) entries.push(candidate);
          }
          await opened.verify();
          return { entries, examined, truncated };
        } finally {
          await opened.close();
        }
      },
    };
  }

  return { realRoot, locate };
}
