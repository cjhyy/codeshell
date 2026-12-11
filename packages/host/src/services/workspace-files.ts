import { constants, promises as fs, type Stats } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

type EntryKind = "file" | "directory";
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

  async function openLocation(snapshots: Snapshots, kind: EntryKind) {
    const held: fs.FileHandle[] = [];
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
        closing = idle.then(async () => {
          await Promise.all(held.map((handle) => handle.close().catch(() => undefined)));
        });
      }
      return closing;
    }
    try {
      for (const [index, { path, info: before }] of snapshots.entries()) {
        const parent = held.at(-1);
        // Linux can open each child relative to its retained parent. Other
        // Node hosts retain the same descriptors and recheck the visible paths.
        const openPath =
          process.platform === "linux" && parent
            ? `/proc/self/fd/${parent.fd}/${basename(path)}`
            : path;
        const ancestor = index < snapshots.length - 1;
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
        if (index === 0) {
          if (rootIdentity && !sameIdentity(info, rootIdentity))
            throw new WorkspaceFileError("root-changed");
        }
        if (!sameIdentity(info, before)) throw new WorkspaceFileError("entry-changed");
        if (index === 0) rootIdentity ??= info;
      }
      const handle = held.at(-1)!;
      await verifySnapshots(snapshots);
      const readPath =
        process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : snapshots.at(-1)!.path;
      return {
        close,
        verify: () => use(() => verifySnapshots(snapshots)),
        /**
         * Borrow the file handle until the callback settles. Await any stream
         * use within the callback and leave handle cleanup to the scope.
         */
        withFile<T>(read: (file: fs.FileHandle) => Promise<T>): Promise<T> {
          return use(async () => {
            if (kind !== "file") throw new WorkspaceFileError("not-file");
            return read(handle);
          });
        },
        /**
         * The iterator owns the directory handle and its lease from the first
         * next() until exhaustion or return(). Always finish or return it before
         * awaiting close(). A for-await loop does this even on break or throw.
         */
        async *entries(bufferSize = 32) {
          const release = retain();
          try {
            if (kind !== "directory") throw new WorkspaceFileError("not-directory");
            yield* await fs.opendir(readPath, { bufferSize });
          } finally {
            release();
          }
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
    return {
      path: entry.path,
      relativePath: parts.join("/"),
      parts: parts as readonly string[],
      open: (kind: EntryKind) => openLocation(snapshots, kind),
      async isFile() {
        if (rootIdentity && !sameIdentity(snapshots[0]!.info, rootIdentity))
          throw new WorkspaceFileError("root-changed");
        await verifySnapshots(snapshots);
        return entry.info.isFile();
      },
    };
  }

  return { realRoot, locate };
}
