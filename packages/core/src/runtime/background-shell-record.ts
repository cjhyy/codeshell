/**
 * What a background shell leaves on disk, readable by a process that never
 * owned it: `<shellId>.json` exists exactly while its process group may be
 * alive, `<shellId>.log` keeps the retained output afterwards.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { codeShellHome } from "../utils/paths.js";
import { cleanOutput } from "./output-clean.js";
import { groupAlive } from "./spawn-common.js";

const ID = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
/** Enough to show the latest output without loading an 8 MB log. */
const TAIL_BYTES = 32 * 1024;

export function bgShellsRoot(): string {
  return join(codeShellHome(), "bg-shells");
}

function recordPath(sessionId: string, shellId: string, kind: "json" | "log"): string | undefined {
  if (!ID.test(sessionId) || !ID.test(shellId)) return undefined;
  return join(bgShellsRoot(), sessionId, `${shellId}.${kind}`);
}

/** Process counters restart with the app, so an id may only be used once per Session. */
export function shellIdTaken(sessionId: string, shellId: string): boolean {
  return (["json", "log"] as const).some((kind) => {
    const path = recordPath(sessionId, shellId, kind);
    return path !== undefined && existsSync(path);
  });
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
