import type { ChildProcess, SpawnOptions } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import {
  assertRoomProcessAvailable,
  assertRoomProcessClaim,
  attachRoomProcessClaim,
  roomProcessCwd,
  roomProcessLauncher,
} from "./room-process-owner.js";

/** One managed Codex process. All entry points use the same Host directory. */
export interface CodexThreadWriter {
  launch(command: string, argv: string[], options: SpawnOptions, threadId?: string): ChildProcess;
  bind(threadId: string): void;
  assertCurrent(threadId: string): void;
  /** Read-only, using the launcher's actual storage identity. */
  assertAvailable?(threadId: string, options: SpawnOptions): void;
}

function physicalDirectory(path: string): string {
  const physical = realpathSync.native(path);
  if (!statSync(physical).isDirectory()) throw Error("Codex storage path is not a directory");
  return physical;
}

function codexStorage(options: SpawnOptions): string {
  const env = options.env ?? process.env;
  const cwd = physicalDirectory(roomProcessCwd(options.cwd));
  const windows = process.platform === "win32";
  const home = (windows ? env.USERPROFILE : env.HOME) || homedir();
  const storage = env.CODEX_HOME || home + sep + ".codex";
  const { root } = parse(storage);
  if (root && !isAbsolute(storage)) throw Error("Codex storage path has an ambiguous drive");

  // Follow links before interpreting parent segments, just as the child does.
  // Resolve only the root against cwd here (a Windows root may omit the drive).
  let current = root ? physicalDirectory(resolve(cwd, root)) : cwd;
  let missing = false;
  const segments = storage.slice(root.length).split(windows ? /[\\/]/ : "/");
  for (const segment of [...segments, "sessions"]) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (missing) throw Error("Codex storage path crosses a missing directory");
      current = dirname(current);
      continue;
    }
    const next = join(current, segment);
    // A dangling link still has a directory entry. Canonicalizing it must fail
    // instead of treating its name as a directory that Codex could create.
    if (!missing && lstatSync(next, { throwIfNoEntry: false })) {
      current = physicalDirectory(next);
    } else {
      current = next;
      missing = true;
    }
  }
  return current;
}

export function createCodexThreadWriter(
  directory: string,
  room?: { directory: string; identities: string[] },
): CodexThreadWriter {
  let child: ChildProcess | undefined;
  let storage: string;
  let bound: string | undefined;
  const identity = (threadId: string, scope = storage) => {
    if (!threadId || threadId.length > 256) throw Error("Invalid Codex thread identity");
    return JSON.stringify(["codex", scope, threadId]);
  };
  return {
    assertAvailable(threadId, options) {
      assertRoomProcessAvailable(directory, [identity(threadId, codexStorage(options))]);
    },
    launch(command, argv, options, threadId) {
      if (child) throw Error("Codex thread writer already launched");
      storage = codexStorage(options);
      child = roomProcessLauncher(
        directory,
        threadId ? [identity(threadId)] : [],
        room,
        true,
      )(command, argv, options);
      bound = threadId;
      return child;
    },
    bind(threadId) {
      if (!child || (bound && bound !== threadId)) throw Error("Codex thread identity changed");
      if (!bound) attachRoomProcessClaim(child, directory, identity(threadId));
      bound = threadId;
    },
    assertCurrent(threadId) {
      if (!child || bound !== threadId) throw Error("Codex thread writer is not bound");
      assertRoomProcessClaim(child, directory, identity(threadId));
    },
  };
}
