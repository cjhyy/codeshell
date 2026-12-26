/**
 * Owns the launch bridge for CodeShell Computer Use.app. The bridge uses
 * LaunchServices to give the helper its own macOS permission identity; the
 * helper then supervises the embedded Cua daemon. Workers connect only through
 * the bundled driver's stdio MCP proxy and this host's private socket.
 */
import { APPLICATION_GRANT_TOOLS, REQUIRE_APPLICATION_GRANTS } from "./input-gate-policy.js";
import { CUA_DRIVER_ENV } from "./driver-env.js";
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export const CUA_HOST_MCP_SERVER_NAME = "host:cua-driver";

export type CuaDriverHostState =
  | "idle"
  | "starting"
  | "running"
  | "restarting"
  | "failed"
  | "stopped";

export interface CuaDriverHostStatus {
  readonly state: CuaDriverHostState;
  readonly driverPath?: string;
  readonly helperPath?: string;
  readonly socketPath: string;
  readonly generation: number;
  readonly lastError?: string;
}

export interface CuaHostMcpDeclaration {
  readonly hostApprovalTools?: readonly string[];
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly inlineImages: true;
}

type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface CuaDriverHostOptions {
  readonly driverPath: string;
  readonly helperPath: string;
  readonly socketPath?: string;
  readonly parentEnv?: NodeJS.ProcessEnv;
  readonly spawn?: SpawnFn;
  readonly socketReady?: (path: string) => boolean | Promise<boolean>;
  readonly log?: (event: string, data?: Record<string, unknown>) => void;
  readonly readyTimeoutMs?: number;
  readonly maxRestarts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly mcpProxy?: {
    readonly appGrants?: boolean;
    readonly command: string;
    readonly entryPath: string;
    readonly socketPath: string;
    readonly token: string;
    /** Directory of bundled app profiles the proxy reads. */
    readonly appProfilesDir?: string;
  };
}

/** Only these parent variables reach the daemon; API keys and tokens never do. */
const PARENT_ENV_ALLOWLIST = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"];

const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESTARTS = 3;
const STOP_GRACE_MS = 3_000;
const KILL_GRACE_MS = 1_000;

/**
 * macOS limits AF_UNIX paths to 104 bytes, which `~/Library/Application
 * Support/...` can exceed. Each host gets its own private directory so a dev
 * instance cannot unlink or connect to another instance's daemon socket.
 */
export function defaultCuaSocketPath(): string {
  const name = `cs-cua-${process.pid}-${randomBytes(6).toString("hex")}`;
  const path = join(tmpdir(), name, "driver.sock");
  return Buffer.byteLength(path) < 104 ? path : join("/tmp", name, "driver.sock");
}

function socketStat(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A bound socket is not ready until its listener accepts connections. */
async function socketAcceptsConnections(path: string): Promise<boolean> {
  if (!socketStat(path)?.isSocket()) return false;
  return new Promise((resolve) => {
    const socket = createConnection(path);
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ready);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(100, () => finish(false));
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export const COMPUTER_USE_APP_NAME = "CodeShell Computer Use.app";
export const COMPUTER_USE_BUNDLE_ID = "com.cjhyy.codeshell.computer-use";

/**
 * Acceptance seam, unset by default: an UNPACKAGED build takes its helper
 * bundle from this absolute path instead of `out/native`, so an Electron
 * acceptance run can exercise the proxy, gate and app wiring against a
 * stand-in that never touches the desktop or asks macOS for a permission.
 * A packaged app ignores it. When set, the real helper is never a fallback.
 * The separately opted-in real-driver acceptance points it at an installed,
 * already-authorised helper instead (`e2e-external-computer-use-real-driver.mjs`).
 */
export const COMPUTER_USE_BUNDLE_OVERRIDE_ENV = "CODESHELL_E2E_COMPUTER_USE_BUNDLE";

export interface ComputerUseBundleOptions {
  readonly isPackaged: boolean;
  readonly resourcesPath?: string;
  readonly appPath?: string;
  readonly isExecutable?: (path: string) => boolean;
  /** Read for {@link COMPUTER_USE_BUNDLE_OVERRIDE_ENV}; defaults to the process's. */
  readonly env?: NodeJS.ProcessEnv;
}

/** Resolve only this installation's helper; never fall back to a global driver. */
export function computerUseBundlePaths(
  options: ComputerUseBundleOptions,
): { helperPath: string; driverPath: string } | undefined {
  const standIn = options.isPackaged
    ? undefined
    : (options.env ?? process.env)[COMPUTER_USE_BUNDLE_OVERRIDE_ENV];
  if (standIn && !isAbsolute(standIn)) return undefined;
  const bundle =
    standIn ||
    (options.isPackaged
      ? options.resourcesPath && join(options.resourcesPath, "..", "Library", COMPUTER_USE_APP_NAME)
      : options.appPath && join(options.appPath, "out", "native", COMPUTER_USE_APP_NAME));
  if (!bundle) return undefined;
  return {
    helperPath: join(bundle, "Contents", "MacOS", "codeshell-computer-use"),
    driverPath: join(bundle, "Contents", "Resources", "cua-driver"),
  };
}

export function resolveComputerUseBundle(
  options: ComputerUseBundleOptions,
): { helperPath: string; driverPath: string } | undefined {
  const paths = computerUseBundlePaths(options);
  const check = options.isExecutable ?? isExecutable;
  return paths && check(paths.helperPath) && check(paths.driverPath) ? paths : undefined;
}

export class CuaDriverHost {
  private readonly socketPath: string;
  private readonly socketDirectory: string | undefined;
  private socketDirectoryCreated = false;
  private socketClaimed = false;
  private readonly spawnFn: SpawnFn;
  private readonly socketReady: (path: string) => boolean | Promise<boolean>;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private child: ChildProcess | undefined;
  private state: CuaDriverHostState = "idle";
  private generation = 0;
  private restarts = 0;
  private lastError: string | undefined;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private termination: { child: ChildProcess; promise: Promise<boolean> } | undefined;

  constructor(private readonly options: CuaDriverHostOptions) {
    this.socketPath = options.socketPath ?? defaultCuaSocketPath();
    this.socketDirectory = options.socketPath ? undefined : dirname(this.socketPath);
    this.spawnFn = options.spawn ?? (nodeSpawn as SpawnFn);
    this.socketReady = options.socketReady ?? socketAcceptsConnections;
    this.log = options.log ?? (() => {});
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  status(): CuaDriverHostStatus {
    return {
      state: this.state,
      driverPath: this.options.driverPath,
      helperPath: this.options.helperPath,
      socketPath: this.socketPath,
      generation: this.generation,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * The stdio proxy the worker spawns as `host:cua-driver`. Stable across
   * daemon restarts (same socket path), so the worker env never goes stale.
   */
  mcpDeclaration(): CuaHostMcpDeclaration {
    const proxy = this.options.mcpProxy;
    if (proxy) {
      return {
        ...(proxy.appGrants ? { hostApprovalTools: APPLICATION_GRANT_TOOLS } : {}),
        command: proxy.command,
        args: [proxy.entryPath, "--driver", this.options.driverPath, "--socket", this.socketPath],
        env: {
          ...CUA_DRIVER_ENV,
          ELECTRON_RUN_AS_NODE: "1",
          ...(proxy.appGrants ? { [REQUIRE_APPLICATION_GRANTS]: "1" } : {}),
          CODE_SHELL_CUA_ACTIVITY_SOCKET: proxy.socketPath,
          CODE_SHELL_CUA_ACTIVITY_TOKEN: proxy.token,
          ...(proxy.appProfilesDir ? { CODE_SHELL_CUA_APP_PROFILES: proxy.appProfilesDir } : {}),
        },
        inlineImages: true,
      };
    }
    return {
      command: this.options.driverPath,
      args: ["mcp", "--embedded", "--socket", this.socketPath],
      env: { ...CUA_DRIVER_ENV },
      inlineImages: true,
    };
  }

  /** Concurrent calls coalesce into one daemon generation. */
  start(): Promise<void> {
    if (this.state === "stopped") return Promise.reject(new Error("cua-driver host is stopped"));
    if (this.startPromise) return this.startPromise;
    if (this.state === "running") return Promise.resolve();
    if (this.child) return Promise.reject(new Error("previous cua-driver daemon is still running"));
    return this.beginStart();
  }

  stop(): Promise<void> {
    this.state = "stopped";
    this.stopPromise ??= this.shutdown();
    return this.stopPromise;
  }

  /** Ends a daemon that goes on with an action it was told to end, and starts
   * the next one. No crash, so it uses up none of the restarts kept for those. */
  restart(): void {
    const child = this.child;
    if (this.state !== "running" || !child) return;
    this.log("cua_driver_replaced", { generation: this.generation });
    this.relaunch(async () => {
      if (!(await this.terminateChild(child))) throw new Error("daemon did not exit after SIGKILL");
      this.child = undefined;
      this.cleanSocket();
    });
  }

  private relaunch(prepare: () => Promise<void>): void {
    this.state = "restarting";
    void this.beginStart(prepare).catch((error) => {
      if (this.state === "stopped") return;
      this.log("cua_driver_restart_failed", { error: String(error) });
      this.scheduleRestart(errorMessage(error));
    });
  }

  private beginStart(prepare?: () => Promise<void>): Promise<void> {
    const startup = prepare ? prepare().then(() => this.launch()) : this.launch();
    const pending = startup.finally(() => {
      if (this.startPromise === pending) this.startPromise = undefined;
    });
    this.startPromise = pending;
    return pending;
  }

  private async shutdown(): Promise<void> {
    const child = this.child;
    const terminated = !child || (await this.terminateChild(child));
    if (terminated) {
      if (this.child === child) this.child = undefined;
      this.cleanSocket();
    } else {
      this.lastError = "daemon did not exit after SIGKILL";
      this.log("cua_driver_stop_failed", { generation: this.generation, error: this.lastError });
    }
    this.log("cua_driver_stopped", { generation: this.generation });
  }

  private terminateChild(child: ChildProcess): Promise<boolean> {
    if (this.termination?.child === child) return this.termination.promise;
    const pending = this.waitForChildExit(child).finally(() => {
      if (this.termination?.promise === pending) this.termination = undefined;
    });
    this.termination = { child, promise: pending };
    return pending;
  }

  private async waitForChildExit(child: ChildProcess): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined)
      return true;
    let onExit: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      onExit = resolve;
      child.once("exit", onExit);
    });
    try {
      child.kill("SIGTERM");
      const timedOut = await Promise.race([
        exited.then(() => false),
        this.sleep(STOP_GRACE_MS).then(() => true),
      ]);
      if (!timedOut) return true;
      child.kill("SIGKILL");
      return await Promise.race([
        exited.then(() => true),
        this.sleep(KILL_GRACE_MS).then(() => false),
      ]);
    } catch (error) {
      this.log("cua_driver_terminate_failed", { error: errorMessage(error) });
      return false;
    } finally {
      child.removeListener("exit", onExit);
    }
  }

  private daemonEnv(): Record<string, string> {
    const parent = this.options.parentEnv ?? process.env;
    const env: Record<string, string> = {};
    for (const key of PARENT_ENV_ALLOWLIST) {
      const value = parent[key];
      if (typeof value === "string") env[key] = value;
    }
    // Native helper fixes the driver identity and permission mode itself.
    // Do not let inherited driver switches change the app's launch contract.
    return env;
  }

  private prepareSocket(): void {
    if (Buffer.byteLength(this.socketPath) >= 104) {
      throw new Error("cua-driver socket path exceeds the macOS 103-byte limit");
    }
    if (this.socketDirectory && !this.socketDirectoryCreated) {
      mkdirSync(this.socketDirectory, { mode: 0o700 });
      this.socketDirectoryCreated = true;
    }
    const stat = socketStat(this.socketPath);
    if (stat) {
      if (!this.socketClaimed || !stat.isSocket()) {
        throw new Error("cua-driver socket path is already in use");
      }
      unlinkSync(this.socketPath);
    }
    this.socketClaimed = true;
  }

  private cleanSocket(): void {
    const claimed = this.socketClaimed;
    // Cleanup ends this generation's authority even if unlink fails. A later
    // listener at an explicit path must never inherit our cleanup permission.
    this.socketClaimed = false;
    try {
      if (claimed && socketStat(this.socketPath)?.isSocket()) unlinkSync(this.socketPath);
      if (this.socketDirectoryCreated) {
        rmdirSync(this.socketDirectory!);
        this.socketDirectoryCreated = false;
      }
    } catch {
      // Never recursively remove a directory or unlink an unrelated file.
    }
  }

  private throwIfStopped(): void {
    if (this.state === "stopped") throw new Error("cua-driver host is stopped");
  }

  private async launch(): Promise<void> {
    this.throwIfStopped();
    this.state = this.generation === 0 ? "starting" : "restarting";
    const generation = ++this.generation;
    let child: ChildProcess | undefined;
    try {
      this.prepareSocket();
      try {
        child = this.spawnFn(
          this.options.helperPath,
          ["launch", "serve", "--socket", this.socketPath],
          {
            env: this.daemonEnv(),
            // Supervise the bridge; it launches and owns the independent app instance.
            stdio: ["ignore", "pipe", "pipe"],
            detached: false,
          },
        );
      } catch (error) {
        throw new Error(`spawn failed: ${errorMessage(error)}`, { cause: error });
      }
      this.child = child;
      child.stdout?.on("data", (chunk: Buffer) =>
        this.log("cua_driver_stdout", { generation, text: chunk.toString("utf8").slice(0, 800) }),
      );
      child.stderr?.on("data", (chunk: Buffer) =>
        this.log("cua_driver_stderr", { generation, text: chunk.toString("utf8").slice(0, 800) }),
      );
      let spawnError: Error | undefined;
      child.on("error", (error) => {
        spawnError = error;
      });
      child.once("exit", (code, signal) => this.onExit(generation, code, signal));
      const activeChild = child;
      const checkStartup = () => {
        this.throwIfStopped();
        if (spawnError) throw new Error(`spawn failed: ${spawnError.message}`);
        if (
          this.child !== activeChild ||
          activeChild.exitCode !== null ||
          activeChild.signalCode !== null
        ) {
          throw new Error("daemon exited during startup");
        }
      };

      const timeout = this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        checkStartup();
        const ready = await this.socketReady(this.socketPath);
        checkStartup();
        if (ready) {
          this.state = "running";
          this.lastError = undefined;
          this.log("cua_driver_running", { generation, socketPath: this.socketPath });
          return;
        }
        await this.sleep(50);
      }
      throw new Error(`socket not ready after ${timeout}ms`);
    } catch (error) {
      const terminated = !child || this.child !== child || (await this.terminateChild(child));
      if (terminated) {
        if (this.child === child) this.child = undefined;
        this.cleanSocket();
      }
      this.throwIfStopped();
      this.lastError = terminated
        ? errorMessage(error)
        : `${errorMessage(error)}; previous daemon did not exit after SIGKILL`;
      this.state = "failed";
      throw new Error(this.lastError, { cause: error });
    }
  }

  private onExit(generation: number, code: number | null, signal: NodeJS.Signals | null): void {
    if (generation !== this.generation || this.state === "stopped") return;
    this.child = undefined;
    this.log("cua_driver_exited", { generation, code, signal });
    if (this.state !== "running") return; // startup loop reports its own failure
    // Remove the exited generation's socket before backoff and relinquish its
    // claim. Another listener may legitimately bind an explicit path while we
    // wait; restart and stop must then preserve that listener.
    this.cleanSocket();
    // In-flight actions of this generation have unknown completion; the MCP
    // proxy surfaces the broken socket and callers must re-observe. Never
    // replay an action here.
    this.scheduleRestart(`daemon exited (code=${code}, signal=${signal})`);
  }

  private scheduleRestart(reason: string): void {
    if (this.state === "stopped") return;
    const maxRestarts = this.options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.lastError = reason;
    if (this.child) {
      this.state = "failed";
      return;
    }
    if (this.restarts >= maxRestarts) {
      this.state = "failed";
      this.lastError = `${reason}; restart budget exhausted`;
      return;
    }
    const delay = 1_000 * 2 ** this.restarts++;
    this.relaunch(() => this.sleep(delay));
  }
}
