import { spawn as spawnProcess } from "node:child_process";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  constants,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  RUNTIME_VERSION,
  type AcpHostExecution,
  type AcpHostInvocation,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";

/**
 * Host-only ACP process boundary for macOS.
 *
 * Every ACP agent process and every version probe runs as
 * `/usr/bin/sandbox-exec -p <profile> <approved executable> ...args`. The
 * profile is deny-by-default and grants only:
 *   - executing the one approved executable (no other exec, no fork, so the
 *     agent tree is a single process in its own process group);
 *   - reading that executable and the system dyld/library locations;
 *   - metadata of the canonical workspace and executable ancestors;
 *   - listing the entry names of the root directory `/` itself (literal, not
 *     a subpath): macOS 15 dyld opens `/` while locating the shared cache and
 *     aborts the process if that is denied. No subdirectory or file content;
 *   - /dev/null and the random devices.
 * There is no network (loopback included), no workspace file data, no writes,
 * no Mach service lookup and therefore no keychain, account or credential
 * service. The agent talks to the Host only over the inherited stdio pipes.
 *
 * Only self-contained Mach-O executables that link solely against system
 * libraries can satisfy this, so interpreters, scripts, setuid files and
 * binaries with non-system dylibs are rejected before any process starts.
 * Before the first launch the Host runs a fixed self-check with /bin/cat under
 * the same profile builder; if Seatbelt does not demonstrably allow the
 * positive control and deny the negative one, every launch stays closed.
 */

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const SELF_CHECK_EXECUTABLE = "/bin/cat";
const SELF_CHECK_ALLOWED = "/dev/null";
const SELF_CHECK_DENIED = "/etc/hosts";
const SELF_CHECK_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_OUTPUT_BYTES = 4_096;
const HEADER_BYTES = 256 * 1024;

export type AcpIsolationState =
  | "unsupported-platform"
  | "sandbox-unavailable"
  | "self-check-failed"
  | "unverified"
  | "verified";

export interface AcpIsolationBlock {
  readonly code:
    | "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE"
    | "EXTERNAL_RUNTIME_ACP_LAUNCH_UNSUPPORTED";
  readonly message: string;
}

/** Desktop Host extension of the Coding contract. Descriptions cannot reach it. */
export interface HostAcpExecution extends AcpHostExecution {
  readonly probeVersion: NonNullable<AcpHostExecution["probeVersion"]>;
  state(): AcpIsolationState;
  /** A closed boundary blocks probing and launch for every ACP description. */
  unavailable(): AcpIsolationBlock | undefined;
  /** Static, side-effect-free launch-type check of the resolved executable. */
  assertLaunchable(command: string): void;
  /** Run (once) the fixed Host self-check. Never runs a described program. */
  verify(): Promise<void>;
}

export interface SandboxChild {
  readonly pid?: number;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export interface SeatbeltDependencies {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly sandboxExecutable?: string;
  readonly spawn?: (
    file: string,
    args: readonly string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      detached: true;
      shell: false;
      windowsHide: true;
      stdio: ["pipe", "pipe", "ignore"];
    },
  ) => SandboxChild;
  /** Signals a process group; injectable so tests never signal real processes. */
  readonly killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  readonly selfCheckDirectory?: string;
}

function blocked(code: AcpIsolationBlock["code"], message: string) {
  return Object.assign(new Error(message), { code });
}

const SYSTEM_READ_ROOTS = Object.freeze([
  "/usr/lib",
  "/System/Library",
  "/System/Volumes/Preboot/Cryptexes",
  "/System/Cryptexes",
  "/private/var/db/dyld",
]);

function sbplString(path: string) {
  if (!isAbsolute(path) || /["\\\u0000-\u001f\u007f]/.test(path))
    throw blocked(
      "EXTERNAL_RUNTIME_ACP_LAUNCH_UNSUPPORTED",
      "ACP paths must be plain absolute paths",
    );
  return `"${path}"`;
}

function ancestors(path: string) {
  const result: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    result.push(current);
    if (dirname(current) === current) return result;
  }
}

/** Deterministic profile for one approved executable and canonical workspace. */
export function acpSeatbeltProfile(executable: string, cwd: string): string {
  const exe = sbplString(executable);
  const metadata = [...new Set([...ancestors(dirname(executable)), ...ancestors(cwd)])]
    .sort()
    .map((path) => `  (literal ${sbplString(path)})`)
    .join("\n");
  return `(version 1)
(deny default)
(deny network*)
(deny process-fork)
(deny file-write*)
(deny mach-lookup)
(allow process-exec (literal ${exe}))
(allow file-read* (literal ${exe}))
(allow file-read*
${SYSTEM_READ_ROOTS.map((root) => `  (subpath ${sbplString(root)})`).join("\n")}
  (literal "/dev/null")
  (literal "/dev/random")
  (literal "/dev/urandom"))
(allow file-read-metadata
${metadata})
(allow file-read-data (literal "/"))
(allow file-write-data (literal "/dev/null"))
(allow sysctl-read)
(allow process-info* (target self))
(allow signal (target self))
`;
}

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const MH_EXECUTE = 2;
const CPU_TYPES: Record<string, number> = { arm64: 0x0100000c, x64: 0x01000007 };
const DYLIB_COMMANDS = new Set([0xc, 0x80000018, 0x8000001f, 0x20, 0x80000023]);
const LC_LOAD_DYLINKER = 0xe;

function unsupported(message: string): never {
  throw blocked("EXTERNAL_RUNTIME_ACP_LAUNCH_UNSUPPORTED", message);
}

function readAt(fd: number, offset: number, length: number) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, offset + read);
    if (!count) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

function cString(buffer: Buffer, start: number, end: number) {
  const zero = buffer.indexOf(0, start);
  return buffer.toString("utf8", start, zero === -1 || zero > end ? end : zero);
}

/** Accept a 64-bit Mach-O executable for this CPU that links only system libraries. */
export function assertSelfContainedMachO(command: string, arch: string): void {
  if (!isAbsolute(command) || realpathSync(command) !== command)
    unsupported("ACP executable must be a canonical absolute path");
  const info = lstatSync(command);
  if (!info.isFile()) unsupported("ACP executable must be a regular file");
  if (info.mode & 0o6000) unsupported("ACP executable cannot be setuid or setgid");
  if (info.mode & 0o022) unsupported("ACP executable cannot be group or world writable");
  const cpu = CPU_TYPES[arch];
  if (cpu === undefined) unsupported("ACP isolation does not support this CPU");
  const fd = openSync(
    command,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev)
      unsupported("ACP executable changed while it was checked");
    const head = readAt(fd, 0, 8);
    if (head.length < 8) unsupported("ACP executable is not a Mach-O program");
    if (head[0] === 0x23 && head[1] === 0x21)
      unsupported("Scripts and interpreters cannot run inside the ACP boundary");
    let slice = 0;
    const big = head.readUInt32BE(0);
    if (big === FAT_MAGIC || big === FAT_MAGIC_64) {
      const count = head.readUInt32BE(4);
      if (count < 1 || count > 16) unsupported("Invalid universal Mach-O header");
      const entry = big === FAT_MAGIC ? 20 : 32;
      const table = readAt(fd, 8, count * entry);
      if (table.length !== count * entry) unsupported("Invalid universal Mach-O header");
      const index = Array.from({ length: count }, (_, i) => i).find(
        (i) => table.readUInt32BE(i * entry) === cpu,
      );
      if (index === undefined) unsupported("ACP executable has no slice for this CPU");
      slice =
        big === FAT_MAGIC
          ? table.readUInt32BE(index * entry + 8)
          : Number(table.readBigUInt64BE(index * entry + 8));
    }
    const header = readAt(fd, slice, 32);
    if (header.length !== 32 || header.readUInt32LE(0) !== MH_MAGIC_64)
      unsupported("ACP executable is not a 64-bit Mach-O program");
    if (header.readUInt32LE(4) !== cpu) unsupported("ACP executable does not match this CPU");
    if (header.readUInt32LE(12) !== MH_EXECUTE) unsupported("ACP executable is not a program");
    const ncmds = header.readUInt32LE(16);
    const size = header.readUInt32LE(20);
    if (ncmds > 4_096 || size > HEADER_BYTES) unsupported("ACP executable header is too large");
    const commands = readAt(fd, slice + 32, size);
    if (commands.length !== size) unsupported("Truncated Mach-O load commands");
    let dylinker = false;
    for (let index = 0, offset = 0; index < ncmds; index++) {
      if (offset + 8 > size) unsupported("Truncated Mach-O load commands");
      const cmd = commands.readUInt32LE(offset);
      const length = commands.readUInt32LE(offset + 4);
      if (length < 8 || offset + length > size) unsupported("Invalid Mach-O load command");
      if (DYLIB_COMMANDS.has(cmd) || cmd === LC_LOAD_DYLINKER) {
        const nameOffset = commands.readUInt32LE(offset + 8);
        if (nameOffset >= length) unsupported("Invalid Mach-O library name");
        const name = cString(commands, offset + nameOffset, offset + length);
        if (cmd === LC_LOAD_DYLINKER) {
          if (name !== "/usr/lib/dyld") unsupported("ACP executable uses an unknown loader");
          dylinker = true;
        } else if (!name.startsWith("/usr/lib/") && !name.startsWith("/System/Library/")) {
          unsupported("ACP executable links libraries outside the system locations");
        }
      }
      offset += length;
    }
    if (!dylinker) unsupported("ACP executable has no system loader");
  } finally {
    closeSync(fd);
  }
}

function trustedSandbox(path: string, platform: NodeJS.Platform): AcpIsolationState {
  if (platform !== "darwin") return "unsupported-platform";
  try {
    const info = lstatSync(path);
    if (
      !info.isFile() ||
      realpathSync(path) !== path ||
      info.uid !== 0 ||
      info.mode & 0o022 ||
      info.mode & 0o6000
    )
      return "sandbox-unavailable";
    return "unverified";
  } catch {
    return "sandbox-unavailable";
  }
}

const REASONS: Record<Exclude<AcpIsolationState, "unverified" | "verified">, string> = {
  "unsupported-platform": "ACP isolation is only implemented for macOS Seatbelt",
  "sandbox-unavailable": "The system Seatbelt launcher is missing or not trusted",
  "self-check-failed": "The Host could not prove that Seatbelt confines ACP processes",
};

interface Started {
  stdin: Writable;
  stdout: Readable;
  /** Resolves with the exit code, or null after a signal or failed start. */
  exited: Promise<number | null>;
  stop(): Promise<void>;
}

type RunOutcome =
  | { status: "exited"; code: number | null; output: string; overflow: boolean }
  | { status: "stopped" };

export function createSeatbeltAcpExecution(
  dependencies: SeatbeltDependencies = {},
): HostAcpExecution {
  const platform = dependencies.platform ?? process.platform;
  const arch = dependencies.arch ?? process.arch;
  const sandbox = dependencies.sandboxExecutable ?? SANDBOX_EXEC;
  const spawn =
    dependencies.spawn ?? ((file, args, options) => spawnProcess(file, [...args], options));
  const killGroup =
    dependencies.killGroup ??
    ((pid: number, signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        // The group already exited.
      }
    });
  let state = trustedSandbox(sandbox, platform);
  let verification: Promise<void> | undefined;

  function closedError() {
    return blocked(
      "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE",
      state === "verified" || state === "unverified"
        ? REASONS["self-check-failed"]
        : REASONS[state],
    );
  }

  function start(
    command: string,
    args: readonly string[],
    cwd: string,
    env: Readonly<NodeJS.ProcessEnv>,
  ): Started {
    const profile = acpSeatbeltProfile(command, cwd);
    const child = spawn(sandbox, ["-p", profile, command, ...args], {
      cwd,
      env: { ...env },
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const { stdin, stdout } = child;
    if (!stdin || !stdout) {
      if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
      stdin?.destroy();
      stdout?.destroy();
      throw blocked(
        "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE",
        "ACP isolation pipes are unavailable",
      );
    }
    // Pipes can fail before a client attaches, or while an unused transport is closing.
    stdin.on("error", () => {});
    stdout.on("error", () => {});
    let done = false;
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => {
        done = true;
        resolve(code);
      });
      child.once("error", () => {
        if (child.pid === undefined) {
          done = true;
          resolve(null);
          stdout.destroy(new Error("Could not start the ACP isolation boundary"));
        }
      });
    });
    let stopping: Promise<void> | undefined;
    const stop = () =>
      (stopping ??= (async () => {
        try {
          stdin.end();
          if (done || (await within(exited, 250))) return;
          // The profile denies fork, so the group holds only this process; the
          // group signal still covers anything Seatbelt failed to prevent.
          if (child.pid !== undefined) killGroup(child.pid, "SIGTERM");
          if (await within(exited, 250)) return;
          if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
          if (!(await within(exited, 1_000))) throw new Error("ACP agent did not exit");
        } finally {
          stdin.destroy();
          stdout.destroy();
        }
      })());
    return { stdin, stdout, exited, stop };
  }

  async function run(
    command: string,
    args: readonly string[],
    cwd: string,
    env: Readonly<NodeJS.ProcessEnv>,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<RunOutcome> {
    const started = start(command, args, cwd, env);
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    started.stdin.end();
    started.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > PROBE_OUTPUT_BYTES) {
        overflow = true;
        void started.stop().catch(() => {});
      } else chunks.push(Buffer.from(chunk));
    });
    // A process can exit before its last output is read; drain briefly after exit.
    const drained = new Promise<void>((resolve) => {
      started.stdout.once("end", resolve);
      started.stdout.once("close", resolve);
    });
    const finished = started.exited.then(async (code) => {
      await within(drained, 250);
      return code;
    });
    const stopped = Promise.withResolvers<"stopped">();
    const abort = () => stopped.resolve("stopped");
    const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    limit.addEventListener("abort", abort, { once: true });
    if (limit.aborted) abort();
    try {
      const outcome = await Promise.race([finished, stopped.promise]);
      if (outcome === "stopped") return { status: "stopped" };
      return {
        status: "exited",
        code: outcome,
        output: Buffer.concat(chunks).toString("utf8"),
        overflow,
      };
    } finally {
      limit.removeEventListener("abort", abort);
      await started.stop().catch(() => {});
    }
  }

  async function selfCheck(): Promise<boolean> {
    const cwd = dependencies.selfCheckDirectory ?? "/";
    const signal = new AbortController().signal;
    const environment = Object.freeze({ PATH: "/usr/bin:/bin" });
    assertSelfContainedMachO(SELF_CHECK_EXECUTABLE, arch);
    const allowed = await run(
      SELF_CHECK_EXECUTABLE,
      [SELF_CHECK_ALLOWED],
      cwd,
      environment,
      signal,
      SELF_CHECK_TIMEOUT_MS,
    );
    if (allowed.status !== "exited" || allowed.code !== 0 || allowed.output !== "") return false;
    const denied = await run(
      SELF_CHECK_EXECUTABLE,
      [SELF_CHECK_DENIED],
      cwd,
      environment,
      signal,
      SELF_CHECK_TIMEOUT_MS,
    );
    // A readable denied file proves Seatbelt is not enforcing this profile.
    return (
      denied.status === "exited" &&
      typeof denied.code === "number" &&
      denied.code !== 0 &&
      !denied.overflow &&
      denied.output === ""
    );
  }

  function verify(): Promise<void> {
    if (state !== "unverified" && state !== "verified") return Promise.reject(closedError());
    return (verification ??= selfCheck().then(
      (ok) => {
        state = ok ? "verified" : "self-check-failed";
        if (!ok) throw closedError();
      },
      () => {
        state = "self-check-failed";
        throw closedError();
      },
    ));
  }

  function checkInvocation({ command, cwd }: AcpHostInvocation) {
    if (!isAbsolute(cwd) || realpathSync(cwd) !== cwd || !lstatSync(cwd).isDirectory())
      throw blocked(
        "EXTERNAL_RUNTIME_ACP_LAUNCH_UNSUPPORTED",
        "ACP requires the canonical authorized workspace",
      );
    assertSelfContainedMachO(command, arch);
  }

  async function prepared(invocation: AcpHostInvocation) {
    invocation.signal.throwIfAborted();
    checkInvocation(invocation);
    await verify();
    invocation.signal.throwIfAborted();
    // The self-check may have awaited; recheck the launch target afterwards.
    checkInvocation(invocation);
  }

  const execution: HostAcpExecution = Object.freeze({
    // The profile denies all network, loopback included: stdio is the only channel.
    connectivity: "stdio-only" as const,
    state: () => state,
    unavailable() {
      if (state === "unverified" || state === "verified") return undefined;
      const error = closedError();
      return Object.freeze({ code: error.code, message: error.message });
    },
    assertLaunchable(command: string) {
      assertSelfContainedMachO(command, arch);
    },
    verify,
    async open(invocation: AcpHostInvocation) {
      await prepared(invocation);
      const started = start(
        invocation.command,
        invocation.args,
        invocation.cwd,
        invocation.environment,
      );
      // Revocation or approval change ends the process without waiting for the session.
      const revoke = () => void started.stop().catch(() => {});
      invocation.signal.addEventListener("abort", revoke, { once: true });
      void started.exited.then(() => invocation.signal.removeEventListener("abort", revoke));
      if (invocation.signal.aborted) revoke();
      return {
        readable: started.stdout,
        writable: started.stdin,
        close: async () => {
          invocation.signal.removeEventListener("abort", revoke);
          await started.stop();
        },
      };
    },
    async probeVersion(invocation: AcpHostInvocation) {
      await prepared(invocation);
      const result = await run(
        invocation.command,
        invocation.args,
        invocation.cwd,
        invocation.environment,
        invocation.signal,
        PROBE_TIMEOUT_MS,
      );
      if (result.status !== "exited" || result.code !== 0 || result.overflow) return undefined;
      return result.output
        .trim()
        .split(/\s+/)
        .find((part) => RUNTIME_VERSION.test(part));
    },
  });
  return execution;
}

async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
