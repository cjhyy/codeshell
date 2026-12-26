import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { dirname } from "node:path";

const MAX_LOCK_FILE_BYTES = 64 * 1024;
const MAX_LOCK_OWNER_CHARS = 256;
/** Writing a lock takes far less than this. */
const UNFINISHED_LOCK_MS = 60_000;
/** Clocks get adjusted; a smaller gap proves nothing. */
const CLOCK_SLACK_MS = 5_000;
// Taken once, early: process.uptime() does not advance while a Mac sleeps.
const OWN_START = Date.now() - process.uptime() * 1_000;

interface GatewayLockRecord {
  version: 1;
  pid: number;
  owner: string;
  token: string;
  /** When the lock was taken. */
  startedAt: number;
  start?: string;
}

/** The process that wrote a lock, and when. `start` is opaque to this package. */
export interface GatewayLockProcess {
  pid: number;
  at: number;
  start?: string;
}

/**
 * Tells the living owner of a lock from a process that merely got its pid.
 * A host that can read process start values passes its own implementation;
 * the default knows only this process and the time of the last boot.
 */
export interface GatewayProcessInspector {
  current(): GatewayLockProcess;
  status(owner: GatewayLockProcess): "alive" | "dead" | "unknown";
}

const defaultInspector: GatewayProcessInspector = {
  current: () => ({ pid: process.pid, at: Date.now() }),
  status({ pid, at }) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return "dead";
    }
    const own = pid === process.pid;
    const since = own ? OWN_START : Date.now() - uptime() * 1_000;
    if (at < since - CLOCK_SLACK_MS) return "dead";
    return own ? "alive" : "unknown";
  },
};

export interface GatewayInstanceLease {
  readonly path: string;
  readonly owner: string;
  release(): void;
}

export class GatewayAlreadyRunningError extends Error {
  constructor(
    readonly path: string,
    readonly current?: Readonly<Pick<GatewayLockRecord, "pid" | "owner" | "startedAt">>,
    confirmed = true,
  ) {
    super(
      !current
        ? `Chat Gateway 已在运行（锁文件：${path}）`
        : confirmed
          ? `Chat Gateway 已由 ${current.owner} 运行（PID ${current.pid}）`
          : `无法确认 Chat Gateway 是否仍由 ${current.owner} 运行（PID ${current.pid} 仍在使用中）；` +
            "请结束该进程或重启电脑后再试",
    );
    this.name = "GatewayAlreadyRunningError";
  }
}

/**
 * Cross-process single-owner lease for Desktop and embedded gateway consumers.
 * A lock whose owner died, even while writing it, is reclaimed. A live or
 * unreadable lock fails closed so two processes can never consume the same
 * platform updates.
 */
export function acquireGatewayInstanceLock(
  path: string,
  owner: string,
  processes: GatewayProcessInspector = defaultInspector,
): GatewayInstanceLease {
  if (!path || !owner) throw new Error("gateway lock path and owner are required");
  if (owner.length > MAX_LOCK_OWNER_CHARS || /[\0\r\n]/u.test(owner)) {
    throw new Error("gateway lock owner is invalid");
  }
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentInfo = lstatSync(parent);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw new Error("gateway lock parent must be a real directory");
  }

  const { pid, at, start } = processes.current();
  const record: GatewayLockRecord = {
    version: 1,
    pid,
    owner,
    token: randomUUID(),
    startedAt: at,
    ...(start ? { start } : {}),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number | undefined;
    let created = false;
    try {
      fd = openSync(path, "wx", 0o600);
      created = true;
      writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf-8");
      closeSync(fd);
      fd = undefined;
      if (process.platform !== "win32") chmodSync(path, 0o600);
      let released = false;
      return {
        path,
        owner,
        release: () => {
          if (released) return;
          released = true;
          removeOwnedLock(path, record.token);
        },
      };
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      if (created) rmSync(path, { force: true });
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readLock(path);
      if (!existing) {
        if (!isUnfinishedGatewayLock(path)) throw new GatewayAlreadyRunningError(path);
        rmSync(path, { force: true });
        continue;
      }
      const status = processes.status({
        pid: existing.pid,
        at: existing.startedAt,
        ...(existing.start ? { start: existing.start } : {}),
      });
      if (status !== "dead") {
        throw new GatewayAlreadyRunningError(
          path,
          { pid: existing.pid, owner: existing.owner, startedAt: existing.startedAt },
          status === "alive",
        );
      }
      // Only reclaim a well-formed lock whose process is demonstrably gone.
      removeOwnedLock(path, existing.token);
    }
  }
  throw new GatewayAlreadyRunningError(path);
}

function readLock(path: string): GatewayLockRecord | undefined {
  let fd: number | undefined;
  try {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink() || !entry.isFile() || entry.size > MAX_LOCK_FILE_BYTES) {
      return undefined;
    }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_LOCK_FILE_BYTES) return undefined;
    const value = JSON.parse(readFileSync(fd, "utf-8")) as Partial<GatewayLockRecord>;
    if (
      value.version !== 1 ||
      !Number.isSafeInteger(value.pid) ||
      (value.pid ?? 0) <= 0 ||
      typeof value.owner !== "string" ||
      value.owner.length === 0 ||
      value.owner.length > MAX_LOCK_OWNER_CHARS ||
      /[\0\r\n]/u.test(value.owner) ||
      typeof value.token !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        value.token,
      ) ||
      typeof value.startedAt !== "number" ||
      (value.start !== undefined && typeof value.start !== "string")
    ) {
      return undefined;
    }
    return value as GatewayLockRecord;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A lock file whose owner was killed before it wrote its record. Nobody holds it. */
export function isUnfinishedGatewayLock(path: string): boolean {
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.size > MAX_LOCK_FILE_BYTES) return false;
    if (Date.now() - entry.mtimeMs < UNFINISHED_LOCK_MS) return false;
    JSON.parse(readFileSync(path, "utf-8"));
    return false;
  } catch (error) {
    return error instanceof SyntaxError;
  }
}

function removeOwnedLock(path: string, token: string): void {
  const current = readLock(path);
  if (current?.token === token) rmSync(path, { force: true });
}
