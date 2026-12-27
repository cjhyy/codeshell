/**
 * Who wrote this lock, lease or "still running" record, and is that process
 * still here?
 *
 * A pid alone cannot answer that. After a crash, a reboot or a container
 * restart the same number belongs to an unrelated program, or to the very
 * process that is asking. A mark therefore also records the start value the
 * kernel gave its writer. All threads of one process share that value, so a
 * mark written by another worker thread is recognized as a live owner.
 */
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { uptime } from "node:os";

export interface ProcessMark {
  pid: number;
  /**
   * Wall clock when the mark was written, or when its process was last known to run.
   * `processMarkStatus` needs it only when a start value is missing.
   */
  at: number;
  /** Kernel start value, compared for equality only. Absent where the OS does not report one. */
  start?: string;
}

/** "unknown" means the pid is in use and nothing proves whose it is. Never treat it as dead. */
export type ProcessMarkStatus = "alive" | "dead" | "unknown";

interface RunningProcess {
  start?: string;
  startedAt?: number;
  /** Exited, but not yet collected by its parent. */
  ended?: boolean;
}

/** Start times are rounded and clocks get adjusted; a smaller gap proves nothing. */
const CLOCK_SLACK_MS = 5_000;
// Taken once, early: process.uptime() does not advance while a Mac sleeps.
const OWN_START = Date.now() - process.uptime() * 1_000;
let own: RunningProcess | undefined;

export function parseLinuxProcessStat(
  stat: string,
): { pid: number; group: number; state: string; start: string } | null {
  const fields = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/);
  const pid = Number(stat.slice(0, stat.indexOf(" "))),
    group = Number(fields[2]);
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !Number.isSafeInteger(group) ||
    group < 0 ||
    !/^\d+$/.test(fields[19] ?? "") ||
    !/^[A-Zt]$/.test(fields[0] ?? "")
  )
    return null;
  return { pid, group, state: fields[0]!, start: `linux-ticks:${fields[19]}` };
}

function linuxProcess(stat: ReturnType<typeof parseLinuxProcessStat>): RunningProcess {
  if (!stat) return {};
  if (["Z", "X"].includes(stat.state)) return { ended: true };
  // In 1/100 s since boot. A container may report its own, shorter uptime
  // instead of the host's; the start would then seem to lie in the future.
  const ticks = Number(stat.start.split(":")[1]);
  const runningMs = (uptime() - ticks / 100) * 1_000;
  const startedAt = runningMs > -CLOCK_SLACK_MS ? Date.now() - runningMs : undefined;
  let boot: string;
  try {
    boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return { startedAt };
  }
  return { start: `linux:${boot}:${ticks}`, startedAt };
}

const psArguments = (pid: number) => ["-o", "stat=,lstart=", "-p", String(pid)];
const psOptions = {
  encoding: "utf8" as const,
  timeout: 2_000,
  killSignal: "SIGKILL" as const,
  env: { LC_ALL: "C", TZ: "UTC" },
};

/** `ps` prints e.g. `Ss   Fri Dec 25 19:21:09 2026`; the time does not change on exec. */
function darwinProcess(line: string): RunningProcess {
  const [state = "", , month, day, time, year] = line.trim().split(/\s+/);
  if (state.startsWith("Z")) return { ended: true };
  const startedAt = Date.parse(`${day} ${month} ${year} ${time} GMT`);
  return Number.isNaN(startedAt) ? {} : { start: `darwin:${startedAt / 1_000}`, startedAt };
}

function inspect(pid: number): RunningProcess {
  try {
    if (process.platform === "linux")
      return linuxProcess(parseLinuxProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8")));
    if (process.platform === "darwin")
      return darwinProcess(
        execFileSync("/bin/ps", psArguments(pid), {
          ...psOptions,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      );
  } catch {
    /* A process that cannot be inspected proves nothing. */
  }
  return {};
}

/** Empty when `ps` fails or finds nothing. */
function ps(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile("/bin/ps", args, psOptions, (error, output) => resolve(error ? "" : output));
  });
}

async function inspectAsync(pid: number): Promise<RunningProcess> {
  if (process.platform !== "darwin") return inspect(pid);
  return darwinProcess(await ps(psArguments(pid)));
}

function inspectOwn(): RunningProcess {
  if (!own?.start) own = inspect(process.pid);
  return own;
}

function mark(pid: number, { start }: RunningProcess): ProcessMark {
  return { pid, at: Date.now(), ...(start ? { start } : {}) };
}

/** The mark to store for this process. The first call on macOS runs `ps` once. */
export function currentProcessMark(): ProcessMark {
  return mark(process.pid, inspectOwn());
}

/** The same without blocking the thread, for this process or a child it started. */
export async function readProcessMark(pid = process.pid): Promise<ProcessMark> {
  if (pid !== process.pid) return mark(pid, await inspectAsync(pid));
  if (!own?.start) own = await inspectAsync(pid);
  return mark(pid, own);
}

/** Reads a stored mark. `writtenAt` dates marks from before `at` existed, e.g. by file mtime. */
export function parseProcessMark(value: unknown, writtenAt?: number): ProcessMark | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { pid, at = writtenAt, start } = value as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
  if (start !== undefined && typeof start !== "string") return undefined;
  return { pid, at, ...(start ? { start } : {}) };
}

/**
 * Whether the writer of `mark` is still running.
 *
 * With a start value on both sides the answer is exact. Marks from older
 * versions, and platforms without a start value (Windows), fall back to time:
 * a process that started after the mark was written cannot have written it,
 * and nothing survives a reboot. What remains unproven is "unknown".
 */
export function processMarkStatus({ pid, at, start }: ProcessMark): ProcessMarkStatus {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "dead";
    // Any other refusal, such as another user's process, still means it exists.
  }
  const current = pid === process.pid ? inspectOwn() : inspect(pid);
  if (current.ended) return "dead";
  if (start && current.start) return start === current.start ? "alive" : "dead";
  const startedAt = current.startedAt ?? (pid === process.pid ? OWN_START : undefined);
  if (startedAt !== undefined) return startedAt > at + CLOCK_SLACK_MS ? "dead" : "alive";
  return at < Date.now() - uptime() * 1_000 - CLOCK_SLACK_MS ? "dead" : "unknown";
}

/**
 * What still runs in a process group, also after the process that gave the group its
 * number has ended. An empty answer proves nothing: not every OS can tell.
 */
export async function processGroupMembers(
  group: number,
): Promise<Array<{ pid: number; startedAt?: number }>> {
  const running = (pid: number, { ended, startedAt }: RunningProcess) =>
    ended ? [] : [{ pid, startedAt }];
  try {
    if (process.platform === "linux")
      return readdirSync("/proc").flatMap((name) => {
        if (!/^\d+$/.test(name)) return [];
        try {
          const stat = parseLinuxProcessStat(readFileSync(`/proc/${name}/stat`, "utf8"));
          return stat?.group === group ? running(stat.pid, linuxProcess(stat)) : [];
        } catch {
          return []; // It ended meanwhile.
        }
      });
    if (process.platform === "darwin") {
      const lines = await ps(["-o", "pid=,pgid=,stat=,lstart=", "-g", String(group)]);
      return lines.split("\n").flatMap((line) => {
        const [, pid, pgid, rest] = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line) ?? [];
        return Number(pgid) === group ? running(Number(pid), darwinProcess(rest!)) : [];
      });
    }
  } catch {
    /* Processes that cannot be listed prove nothing. */
  }
  return [];
}
