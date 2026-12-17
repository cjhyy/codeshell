import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { codeShellHome } from "@cjhyy/code-shell-core";

export interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

function defaultFile(): string {
  return path.join(codeShellHome(), "desktop", "window.json");
}

let file = defaultFile();
let writeQueue: Promise<void> = Promise.resolve();
let closed = false;

/** Test-only isolation hook. */
export function __setWindowStateFileForTest(next: string | null): void {
  file = next ?? defaultFile();
  writeQueue = Promise.resolve();
  closed = false;
}
const DEFAULT: WindowState = { width: 1180, height: 800 };

const MIN_DIM = 200;
const MAX_DIM = 20_000;

/** A finite number within [min, max]; otherwise undefined. */
function validDim(v: unknown, min: number, max: number): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : undefined;
}

/**
 * Coerce a parsed (possibly corrupt) window state into a safe one. The stored
 * file is user-writable and could hold NaN / negative / out-of-range / wrong-
 * typed values that would break BrowserWindow (review-2026-05-30).
 */
export function sanitizeWindowState(parsed: unknown): WindowState {
  const p = (parsed ?? {}) as Record<string, unknown>;
  const out: WindowState = {
    width: validDim(p.width, MIN_DIM, MAX_DIM) ?? DEFAULT.width,
    height: validDim(p.height, MIN_DIM, MAX_DIM) ?? DEFAULT.height,
  };
  const x = validDim(p.x, -MAX_DIM, MAX_DIM);
  const y = validDim(p.y, -MAX_DIM, MAX_DIM);
  if (x !== undefined) out.x = x;
  if (y !== undefined) out.y = y;
  if (typeof p.maximized === "boolean") out.maximized = p.maximized;
  return out;
}

export async function loadWindowState(): Promise<WindowState> {
  await writeQueue.catch(() => undefined);
  try {
    const raw = await fs.readFile(file, "utf8");
    return sanitizeWindowState(JSON.parse(raw));
  } catch {
    return DEFAULT;
  }
}

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

// lstat on the leaf alone would still traverse a linked home or intermediate directory.
async function windowDirectory(directory: string): Promise<BigIntStats | undefined> {
  const { root } = path.parse(directory);
  let current = root;
  let info: BigIntStats | undefined;
  for (const part of directory.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    info = await fs.lstat(current, { bigint: true });
    if (!info.isDirectory()) return;
  }
  return info;
}

function isPrivateWrite(info: BigIntStats): boolean {
  // Without an effective uid and POSIX mode bits we cannot establish private ownership.
  return (
    info.isFile() &&
    info.nlink === 1n &&
    (info.mode & 0o7777n) === 0o600n &&
    Number(info.uid) === process.geteuid?.()
  );
}

function writerExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// The suffix is exactly the decimal pid and lowercase randomUUID() emitted below.
const WRITE_SUFFIX =
  /^([1-9][0-9]{0,9})\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

/** Only the desktop instance owner runs this scan, once at startup. */
export async function cleanupOrphanedWindowWrites(): Promise<void> {
  const directory = path.resolve(path.dirname(file));
  const prefix = path.basename(file) + ".";
  let parent: BigIntStats | undefined;
  let entries: string[];
  try {
    parent = await windowDirectory(directory);
    if (!parent) return;
    entries = await fs.readdir(directory);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const match = WRITE_SUFFIX.exec(name.slice(prefix.length));
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid > 2_147_483_647 || pid === process.pid) continue;
    const temporary = path.join(directory, name);
    try {
      const owned = await fs.lstat(temporary, { bigint: true });
      if (!isPrivateWrite(owned) || !writerExited(pid)) continue;
      await discardWindowWrite(temporary, owned, { pid, parent });
    } catch {
      // Leave an uncertain entry intact and continue with the rest of the directory.
    }
  }
}

/** Recheck the original identity on every attempt, including retries after a busy unlink. */
async function discardWindowWrite(
  temporary: string,
  owned: BigIntStats,
  orphan?: { pid: number; parent: BigIntStats },
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      if (orphan) {
        const parent = await windowDirectory(path.dirname(temporary));
        if (!parent || !sameEntry(parent, orphan.parent) || !writerExited(orphan.pid)) return;
      }
      const current = await fs.lstat(temporary, { bigint: true });
      if (!current.isFile() || !sameEntry(current, owned)) return;
      if (orphan && (!isPrivateWrite(current) || current.ctimeNs !== owned.ctimeNs)) return;
      await fs.rm(temporary);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (attempt >= 2 || !["EBUSY", "EPERM", "EINTR"].includes(code ?? "")) throw error;
      await delay(10 * (attempt + 1));
    }
  }
}

export function saveWindowState(s: WindowState): Promise<void> {
  if (closed) return writeQueue;
  const target = file;
  const operation = writeQueue.then(async () => {
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const handle = await fs.open(temporary, "wx", 0o600);
    let owned: BigIntStats | undefined;
    try {
      try {
        owned = await handle.stat({ bigint: true });
        await handle.writeFile(`${JSON.stringify(sanitizeWindowState(s), null, 2)}\n`, "utf8");
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, target);
    } catch (error) {
      if (owned) await discardWindowWrite(temporary, owned);
      throw error;
    }
  });
  // Window persistence stays best-effort, but its queue must recover so one
  // transient failure does not suppress every later move/resize snapshot.
  writeQueue = operation.catch(() => undefined);
  return writeQueue;
}

/** Seal synchronously so Electron's final close events cannot append to the tail we await. */
export function finishWindowStateWrites(last?: WindowState): Promise<void> {
  const pending = last ? saveWindowState(last) : writeQueue;
  closed = true;
  return pending;
}
