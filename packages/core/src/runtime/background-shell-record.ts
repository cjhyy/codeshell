/**
 * What a background shell leaves on disk, readable by a process that never
 * owned it: `<shellId>.json` exists exactly while its process group may be
 * alive, `<shellId>.log` keeps the retained output afterwards.
 *
 * The record also names its owner: the process that started the command, or that
 * took it over, and that ends it on its own exit. While the owner runs, no other
 * process touches the command unless the user asks for its end.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { acquireLockOnPath, writeFileAtomic } from "../utils/file-mutex.js";
import { codeShellHome } from "../utils/paths.js";
import {
  currentProcessMark,
  parseProcessMark,
  processMarkStatus,
  type ProcessMark,
} from "../utils/process-identity.js";
import { cleanOutput } from "./output-clean.js";
import { groupAlive } from "./spawn-common.js";

const ID = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
/** Enough to show the latest output without loading an 8 MB log. */
const TAIL_BYTES = 32 * 1024;
/** Another process holds a record only while it claims it, and waiting blocks the thread. */
const CLAIM_WAIT_MS = 2_000;

export interface ShellRecord {
  shellId: string;
  sessionId: string;
  originClientMessageId?: string;
  pgid: number;
  command: string;
  port?: number;
  startedAt: number;
  /** Absent in records of earlier versions. */
  owner?: ProcessMark;
}

/** A record as found on disk. */
export interface StoredShell extends ShellRecord {
  path: string;
  writtenAt: number;
}

export function bgShellsRoot(): string {
  return join(codeShellHome(), "bg-shells");
}

function recordPath(sessionId: string, shellId: string, kind: "json" | "log"): string | undefined {
  if (!ID.test(sessionId) || !ID.test(shellId)) return undefined;
  return join(bgShellsRoot(), sessionId, `${shellId}.${kind}`);
}

/** An id names the files of a command, so it may only be used once per Session. */
export function shellIdTaken(sessionId: string, shellId: string): boolean {
  return (["json", "log"] as const).some((kind) => {
    const path = recordPath(sessionId, shellId, kind);
    return path !== undefined && existsSync(path);
  });
}

/** Whoever writes the record is the command's owner from then on. */
export function writeShellRecord(path: string, record: ShellRecord): void {
  const { shellId, sessionId, pgid, command, port, startedAt, originClientMessageId } = record;
  const owner = currentProcessMark();
  writeFileAtomic(
    path,
    JSON.stringify({
      shellId,
      sessionId,
      pgid,
      command,
      port,
      startedAt,
      owner,
      originClientMessageId,
    }),
  );
}

function readShellRecord(sessionId: string, shellId: string): StoredShell {
  const path = join(bgShellsRoot(), sessionId, `${shellId}.json`);
  const record = JSON.parse(readFileSync(path, "utf8")) as ShellRecord;
  const owner = parseProcessMark(record.owner);
  const writtenAt = owner?.at ?? statSync(path).mtimeMs;
  return { ...record, sessionId, shellId, owner, path, writtenAt };
}

function dropRecord(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    /* It is looked at again next time. */
  }
}

function namesIn(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

/** The recorded commands of one Session, or of all. Removes the records of ended ones. */
export function storedShells(sessionId?: string): StoredShell[] {
  const root = bgShellsRoot();
  const shells: StoredShell[] = [];
  for (const id of sessionId === undefined ? namesIn(root) : [sessionId]) {
    if (!ID.test(id)) continue;
    for (const name of namesIn(join(root, id))) {
      if (!name.endsWith(".json")) continue;
      try {
        const shell = readShellRecord(id, name.slice(0, -".json".length));
        if (groupAlive(shell.pgid)) {
          shells.push(shell);
          continue;
        }
      } catch (error) {
        // Removed by now, or not readable at the moment. Anything else is no record.
        if ((error as NodeJS.ErrnoException).code) continue;
      }
      dropRecord(join(root, id, name));
    }
  }
  return shells;
}

/**
 * Whether the process group that had this number at `time` still runs. A number
 * is free for others only once its whole group is gone, so a process that has it
 * now but started later proves the end.
 */
export function groupAliveSince(pgid: number, time: number): boolean {
  return (
    groupAlive(pgid) &&
    (processMarkStatus({ pid: pgid, at: time }) !== "dead" ||
      // Only the group's first process is gone.
      processMarkStatus({ pid: pgid, at: Date.now() }) === "dead")
  );
}

/**
 * Ask for a command that another process left behind. "mine": its owner is
 * proved gone, and of all the processes that ask only this one gets it.
 * "unknown": its owner cannot be told, so nobody may end it on their own account.
 * "none": a running process has it, or the command has ended.
 */
export function claimShell(shell: StoredShell): "mine" | "unknown" | "none" {
  const { sessionId, shellId, path } = shell;
  const status = shell.owner ? processMarkStatus(shell.owner) : "unknown";
  if (status === "alive") return "none";
  if (!groupAliveSince(shell.pgid, shell.writtenAt)) {
    dropRecord(path);
    return "none";
  }
  if (status === "unknown") return "unknown";
  try {
    const release = acquireLockOnPath(path, CLAIM_WAIT_MS);
    try {
      // Another process may have been faster.
      const current = readShellRecord(sessionId, shellId);
      if (!current.owner || processMarkStatus(current.owner) !== "dead") return "none";
      writeShellRecord(path, current);
      return "mine";
    } finally {
      release();
    }
  } catch {
    // Not written down, so another process may still take it.
    return existsSync(path) ? "unknown" : "none";
  }
}

/**
 * The last sign of life of a shell that started before `bornBefore` and is
 * gone, or undefined when that is not certain. Its owner removes the pidfile
 * at exit, so a missing or dead one proves the exit; a missing log proves
 * nothing, because the disk may have refused both files.
 */
export function endedShell(
  sessionId: string,
  shellId: string,
  bornBefore: number,
): { lastOutputAt: number } | undefined {
  const log = recordPath(sessionId, shellId, "log");
  const pidfile = recordPath(sessionId, shellId, "json");
  if (!log || !pidfile) return undefined;
  try {
    const stat = statSync(log);
    if (Math.min(stat.birthtimeMs || Infinity, stat.mtimeMs) >= bornBefore) return undefined;
    try {
      const { pgid } = JSON.parse(readFileSync(pidfile, "utf8")) as { pgid?: unknown };
      if (typeof pgid !== "number" || groupAlive(pgid)) return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    return { lastOutputAt: Math.trunc(stat.mtimeMs) };
  } catch {
    return undefined;
  }
}

/** The latest output of a shell, running or finished. Undefined when none was kept. */
export async function readShellTail(
  sessionId: string,
  shellId: string,
): Promise<{ text: string; truncated: boolean } | undefined> {
  const path = recordPath(sessionId, shellId, "log");
  if (!path) return undefined;
  let file: FileHandle;
  try {
    file = await open(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    let bytes = buffer.subarray(0, bytesRead);
    // Start at a line, never inside a character or an escape sequence.
    const line = start > 0 ? bytes.indexOf(0x0a) : -1;
    if (line >= 0 && line + 1 < bytes.length) bytes = bytes.subarray(line + 1);
    return { text: cleanOutput(bytes.toString("utf8")), truncated: start > 0 };
  } finally {
    await file.close();
  }
}
