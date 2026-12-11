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
  | "entry-changed";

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

/** A read-only filesystem scope owned by one workspace instance. */
export function createWorkspaceFileScope(cwd: string) {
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
    let closing: Promise<void> | undefined;
    function close() {
      return (closing ??= Promise.all(
        held.map((handle) => handle.close().catch(() => undefined)),
      ).then(() => undefined));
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
        const directory = index < snapshots.length - 1 || kind === "directory";
        if (!directory && !before.isFile()) throw new WorkspaceFileError("not-file");
        const handle = await fs.open(
          openPath,
          constants.O_RDONLY |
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
      const verify = () => verifySnapshots(snapshots);
      await verify();
      const readPath =
        process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : snapshots.at(-1)!.path;
      return {
        handle,
        close,
        verify,
        openDirectory: (bufferSize = 32) => fs.opendir(readPath, { bufferSize }),
        lstatChild(name: string) {
          if (!name || name === "." || name === ".." || name !== basename(name))
            throw new WorkspaceFileError("outside-root");
          return fs.lstat(join(readPath, name));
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
