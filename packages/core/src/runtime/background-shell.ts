import type {
  ShellAttempt,
  ShellDeliveryRef,
  PrepareShellTask,
} from "./background-shell-delivery.js";
import { reportBackgroundWorkChange } from "./background-work-lifecycle.js";
import { backgroundWaitRef, type BackgroundWaitSnapshot } from "./background-wait.js";
import { randomUUID } from "node:crypto";
import {
  isServicePort,
  supportsOwnedServiceReadiness,
  verifyOwnedService,
} from "./owned-service-readiness.js";
/**
 * BackgroundShellManager — session-scoped registry + lifecycle for
 * fire-and-forget background shells (design §4).
 *
 * A background shell is a long-lived process (typically `npm run dev`)
 * started via `Bash(run_in_background=true)`. Unlike the foreground Bash
 * path (which awaits the command to completion), this:
 *
 *   - spawns the command **detached** so it owns its own process group
 *     (so KillShell can reap the whole `sh → npm → node vite` tree, §难点2);
 *   - returns a `shell_id` immediately, never blocking the turn;
 *   - streams output to an in-memory ring buffer + a wrap-around disk file,
 *     stripping ANSI/progress noise only when handed to the agent (§难点4);
 *   - detects a served port best-effort from the output (§难点3);
 *   - is **completely separate** from `asyncAgentRegistry` so Engine.run's
 *     wait-for-background loop never waits on a dev server (§难点5);
 *   - on exit, enqueues a one-line completion notification (no output body,
 *     §难点6 / D6) keyed by sessionId.
 *
 * Lifetime is process-local and session-scoped: `killSession(sid)` on
 * explicit session deletion, `killAll()` on app/worker exit. Crashing the
 * worker leaks the detached children as orphans — pidfiles name the process
 * that owns each command, and let one later process take over those whose owner
 * is gone and reap them (§难点1, `reapOrphansFromPidfiles`).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { utf8SafeCutLength } from "./utf8-cut.js";
import {
  resolveSpawnTarget,
  buildSandboxEnv,
  mergeShellEnv,
  killProcessGroup,
  groupAlive,
  defaultShellBinary,
  withSandboxGitConfig,
} from "./spawn-common.js";
import { RingFile } from "./ring-file.js";
import { cleanOutput } from "./output-clean.js";
import { notificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { logger } from "../logging/logger.js";
import type { SandboxBackend } from "../tool-system/sandbox/index.js";
import {
  bgShellsRoot,
  claimShell,
  groupAliveSince,
  shellIdTaken,
  storedShells,
  writeShellRecord,
  type ShellRecord,
  type StoredShell,
} from "./background-shell-record.js";
export { endedShell, readShellTail } from "./background-shell-record.js";

export type BgShellStatus = "starting" | "running" | "exited" | "killed" | "orphaned";
/**
 * How a shell's completion reaches the Session. `none` = continued: the run did
 * not declare wait_for_exit, but a natural exit still queues an idle-drain notice.
 */
export type BackgroundWakePolicy = "automatic" | "explicit" | "none";

/** Per-session soft cap on background shells (design §7 — fork-bomb guard). */
export const MAX_SHELLS_PER_SESSION = 16;

/** Disk ring-file cap: keep the most recent 8MB of raw output (design §6). */
const DISK_CAP_BYTES = 8 * 1024 * 1024;

/** BashOutput single-return cap (strip后尾部 ~16KB) so one read can't blow context. */
const READ_RETURN_CAP = 16 * 1024;

/** Keep only a potentially valid, incomplete UTF-8 suffix for the next live peek. */
function completeUtf8PrefixLength(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let start = buf.length - 1;
  while (start > 0 && buf.length - start < 4 && (buf[start] & 0xc0) === 0x80) start--;
  const lead = buf[start];
  const required =
    lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 0;
  const available = buf.length - start;
  if (!required || available >= required) return buf.length;
  // Invalid/overlong/surrogate/out-of-range prefixes cannot become valid by
  // waiting. Preserve replacement decoding and forward progress for those.
  const second = buf[start + 1];
  if (
    available > 1 &&
    ((lead === 0xe0 && second < 0xa0) ||
      (lead === 0xed && second > 0x9f) ||
      (lead === 0xf0 && second < 0x90) ||
      (lead === 0xf4 && second > 0x8f))
  )
    return buf.length;
  return start;
}

const KILL_GRACE_MS = 3000;

export interface BgShell {
  shellDelivery?: ShellDeliveryRef;
  shellId: string;
  sessionId: string;
  command: string;
  cwd: string;
  pgid: number;
  status: BgShellStatus;
  startedAt: number;
  exitedAt?: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  detectedPort?: number;
  /** Absolute stream position (RingFile.totalWritten) already returned to the
   *  agent. Absolute — not window-relative — so it survives ring wraparound. */
  agentReadOffset: number;
  /** Total bytes the shell has written so far (monotonic, survives ring
   *  wraparound). Lets the UI show live progress for long jobs like downloads
   *  ("↑ 1.1 GB") even though the panel doesn't parse the output itself. */
  totalBytes: number;
  didWrap: boolean;
  diskAvailable: boolean;
}

export interface SpawnBackgroundOptions {
  command: string;
  cwd: string;
  sessionId: string;
  shell?: string;
  sandbox?: SandboxBackend;
  /**
   * Project `localEnvironment.env` to layer on top of the base shell env
   * (see mergeShellEnv). Same source as the foreground Bash tool's
   * `ctx.shellEnv` — passed through so a background dev server sees the same
   * project env as a one-shot command.
   */
  shellEnv?: Record<string, string>;
  diagnosticPipe?: { data(chunk: Uint8Array): void; finish(status: "failed" | "cancelled"): void };
  /**
   * The caller explicitly declared this a finite command whose exit the turn
   * waits for (Bash background_behavior=wait_for_exit). Services never set it.
   */
  waitForExit?: boolean;
  observeOnly?: boolean;
  servicePort?: number;
  /** Client id of the user turn that launched it; the completion returns there. */
  originClientMessageId?: string;
}

export type SpawnResult = { ok: true; shellId: string } | { ok: false; error: string };

export type ReadResult = { ok: true; text: string; header: string } | { ok: false; error: string };

export type KillResult =
  | { ok: true; alreadyExited?: boolean; status: BgShellStatus }
  | { ok: false; error: string };

// `totalBytes` is a derived public-snapshot field (computed from `ring` in
// toPublic), so the internal record omits it rather than storing a stale copy.
type Reservation = {
  origin?: string;
  owner: string;
  done: Promise<void>;
  settle(): void;
};
type ShellTask = {
  reservation: Reservation;
  attempt: ShellAttempt;
  lease: Awaited<ReturnType<PrepareShellTask>>;
  abort: AbortController;
};
interface InternalShell extends Omit<BgShell, "totalBytes"> {
  task?: ShellTask;
  taskRef?: string;
  finishing?: boolean;
  child: ChildProcess | null;
  ring: RingFile;
  pidfilePath: string;
  stdoutDec: StringDecoder;
  stderrDec: StringDecoder;
  /** Accumulated raw (un-stripped) text, for port detection scanning window. */
  portScanBuf: string;
  waitForExit: boolean;
  observeOnly?: boolean;
  originClientMessageId?: string;
  stdioClosed?: boolean;
  leaderExited?: boolean;
  groupTimer?: ReturnType<typeof setTimeout>;
  killSettled?: boolean;
  waitOutcome?: BackgroundWaitSnapshot["status"];
  suppressReceipt?: boolean;
  /** Identity of this exact exit, never inferred from a shell id or command. */
  exitNoticeId?: string;
  readiness?: { ref: string; port: number };
  /** Of another process: when its record was written. No exit event reports its end. */
  recordedAt?: number;
  /** Its owner may still be running, so only the user ends it. */
  notOurs?: boolean;
}

// After the leader was reaped, no process can take its PID while the
// original POSIX group still exists. A new leader means the ID was reused.
function hasRemainingGroup(sh: InternalShell): boolean {
  if (process.platform === "win32" || !sh.leaderExited || !groupAlive(sh.pgid)) return false;
  try {
    process.kill(sh.pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** A process group this manager may still need to terminate. */
function isLiveStatus(status: BgShellStatus): boolean {
  return status === "running" || status === "starting" || status === "orphaned";
}

function nextShellId(sessionId: string): string {
  let id: string;
  // Random, because a process lists the commands it took over next to its own.
  // A reused id would overwrite the Session's earlier log and end up on that
  // command's item.
  do id = `bg_${randomUUID().slice(0, 8)}`;
  while (shellIdTaken(sessionId, id));
  return id;
}

const PORT_REGEXES = [
  /localhost:(\d{2,5})/i,
  /127\.0\.0\.1:(\d{2,5})/,
  /0\.0\.0\.0:(\d{2,5})/,
  /:(\d{4,5})\b/,
];

function detectPort(text: string): number | undefined {
  for (const re of PORT_REGEXES) {
    const m = re.exec(text);
    if (m) {
      const p = Number(m[1]);
      if (p >= 1 && p <= 65535) return p;
    }
  }
  return undefined;
}

export class BackgroundShellManager {
  private shells = new Map<string, InternalShell>();

  private readonly preparing = new Map<AbortController, Reservation>();

  async spawnTask(
    opts: SpawnBackgroundOptions,
    prepare: PrepareShellTask,
    signal?: AbortSignal,
  ): Promise<SpawnResult> {
    const owner = opts.sessionId;
    const active = this.listForSession(owner).filter((sh) => isLiveStatus(sh.status)).length;
    if (
      active + [...this.preparing.values()].filter((entry) => entry.owner === owner).length >=
      MAX_SHELLS_PER_SESSION
    )
      return { ok: false, error: "Too many background shells for this session" };
    const shellId = nextShellId(owner);
    const identity = { sessionId: owner, shellId, startedAt: Date.now() };
    const attempt = Object.freeze({
      ...identity,
      workRef: backgroundWaitRef("shell", shellId, identity),
    });
    const abort = new AbortController();
    // One barrier follows this attempt from preparation through release.
    // Repeated shutdowns must join it even after status becomes "killed".
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const reservation = { owner, done, settle, origin: opts.originClientMessageId };
    this.preparing.set(abort, reservation);
    let transferred = false;
    let lease: ShellTask["lease"] | undefined;
    try {
      const starting = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      lease = await prepare(attempt, starting);
      starting.throwIfAborted();
      if (!lease.current()) throw new Error("Shell Session changed before spawn");
      const result = this.spawn(
        { ...opts, cwd: lease.cwd, sandbox: lease.sandbox },
        { attempt, lease, abort, reservation },
      );
      transferred = result.ok; // The close handler now owns a successful launch.
      return result;
    } catch (error) {
      return { ok: false, error: String(error) };
    } finally {
      if (!transferred) {
        try {
          await lease?.release();
        } catch {
          logger.warn("bg_shell.release_failed", { shellId });
        } finally {
          settle();
        }
      }
      this.preparing.delete(abort);
    }
  }

  spawnBackground(opts: SpawnBackgroundOptions): SpawnResult {
    return this.spawn(opts);
  }

  private spawn(opts: SpawnBackgroundOptions, task?: ShellTask): SpawnResult {
    if (opts.servicePort !== undefined) {
      if (!opts.observeOnly || !isServicePort(opts.servicePort)) {
        return {
          ok: false,
          error: "Service readiness requires observe_only and a valid loopback port.",
        };
      }
      if (opts.sandbox?.network === "deny" || !supportsOwnedServiceReadiness()) {
        return { ok: false, error: "Owned loopback readiness is unavailable for this shell." };
      }
    }
    // Defense-in-depth: sessionId becomes a directory under bgShellsRoot()
    // (`join(root, sessionId)`, below). It's engine-generated/validated today,
    // but a `..`/separator/empty id would write the shell log + record OUTSIDE
    // the bg-shells root — refuse rather than trust the caller. Mirrors
    // SessionManager.assertSafeSessionId without importing across the layer.
    const sid = opts.sessionId;
    if (
      typeof sid !== "string" ||
      sid.length === 0 ||
      sid.includes("..") ||
      sid.includes("/") ||
      sid.includes("\\")
    ) {
      return { ok: false, error: `invalid sessionId for background shell` };
    }
    // Per-session soft cap (fork-bomb guard, §7).
    const live = [...this.shells.values()].filter(
      (s) => s.sessionId === opts.sessionId && (s.status === "running" || s.status === "starting"),
    );
    if (live.length >= MAX_SHELLS_PER_SESSION) {
      return {
        ok: false,
        error: `Too many background shells for this session (max ${MAX_SHELLS_PER_SESSION}). KillShell some first.`,
      };
    }

    const profileStartedAt = backgroundSpawnProfileEnabled() ? performance.now() : 0;
    const shell = opts.shell ?? defaultShellBinary();
    const { file, args, cleanup } = resolveSpawnTarget(opts.command, {
      cwd: opts.cwd,
      shell,
      sandbox: opts.sandbox,
    });
    const baseEnv =
      opts.sandbox && opts.sandbox.name !== "off" ? buildSandboxEnv() : { ...process.env };
    const env = withSandboxGitConfig(mergeShellEnv(baseEnv, opts.shellEnv), opts.sandbox);
    if (opts.diagnosticPipe && opts.sandbox?.name === "bwrap") args.unshift("--preserve-fds", "1");

    // Own backend resources even when spawn throws or returns a no-pid child.
    // A child's error need not end its process or pipes; only close releases
    // resources after a successful spawn. Guard before invoking user cleanup.
    let cleanedUp = false;
    const cleanupOnce = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      try {
        cleanup?.();
      } catch (err) {
        logger.warn("bg_shell.cleanup_error", { error: (err as Error).message });
      }
    };

    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env,
        // POSIX: detached → own process group so a negative-pid signal reaps
        // the whole tree (npm → node → vite). Windows has no process groups;
        // detached there spawns a separate console window instead, so we keep
        // it attached and rely on `taskkill /T` (killProcessGroup's win32
        // branch) to reap the tree. windowsHide stops a console flashing up.
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: opts.diagnosticPipe
          ? ["ignore", "pipe", "pipe", "pipe"]
          : ["ignore", "pipe", "pipe"],
      });
      if (opts.diagnosticPipe) {
        const pipe = child.stdio[3] as import("node:stream").Readable | undefined;
        pipe?.on("data", (chunk: Buffer) => {
          try {
            opts.diagnosticPipe!.data(chunk);
          } catch {
            /* Observer only. */
          }
        });
        pipe?.on("error", () => {
          try {
            opts.diagnosticPipe!.finish("failed");
          } catch {
            /* Observer only. */
          }
        });
        child.once("close", (_code, signal) => {
          try {
            opts.diagnosticPipe!.finish(signal ? "cancelled" : "failed");
          } catch {
            /* Observer only. */
          }
        });
      }
    } catch (err) {
      try {
        opts.diagnosticPipe?.finish("failed");
      } catch {
        /* Observer only. */
      }
      cleanupOnce();
      logBackgroundSpawnProfile(file, args, elapsedProfileMs(profileStartedAt), "spawn_failed");
      return { ok: false, error: `Failed to spawn background shell: ${(err as Error).message}` };
    }

    // Node emits spawn failures asynchronously, including when pid is absent.
    // Install both owners before any early return or successful-shell setup.
    child.on("error", (err) => {
      logger.warn("bg_shell.child_error", { pgid: child.pid, error: (err as Error).message });
    });
    child.once("close", cleanupOnce);
    logBackgroundSpawnProfile(file, args, elapsedProfileMs(profileStartedAt), "started");

    if (child.pid === undefined) {
      return { ok: false, error: "Failed to spawn background shell: no pid" };
    }

    const shellId = task?.attempt.shellId ?? nextShellId(opts.sessionId);
    const pgid = child.pid; // detached ⇒ pgid == pid
    const dir = join(bgShellsRoot(), opts.sessionId);
    const pidfilePath = join(dir, `${shellId}.json`);
    const logPath = join(dir, `${shellId}.log`);

    let ring: RingFile;
    try {
      mkdirSync(dir, { recursive: true });
      ring = new RingFile(logPath, DISK_CAP_BYTES);
    } catch {
      // Disk unavailable — degrade to a memory-only ring at a temp-less path.
      ring = new RingFile(join(dir, `${shellId}.log`), DISK_CAP_BYTES);
    }

    const startedAt = task?.attempt.startedAt ?? Date.now();
    const sh: InternalShell = {
      task,
      taskRef: task?.attempt.workRef,
      shellId,
      sessionId: opts.sessionId,
      command: opts.command,
      cwd: opts.cwd,
      pgid,
      status: "running",
      startedAt,
      exitCode: null,
      signal: null,
      agentReadOffset: 0,
      didWrap: false,
      diskAvailable: ring.diskAvailable(),
      child,
      ring,
      pidfilePath,
      stdoutDec: new StringDecoder("utf-8"),
      stderrDec: new StringDecoder("utf-8"),
      portScanBuf: "",
      waitForExit: opts.waitForExit === true,
      observeOnly: opts.observeOnly === true,
      ...(opts.originClientMessageId ? { originClientMessageId: opts.originClientMessageId } : {}),
      ...(opts.servicePort !== undefined
        ? { readiness: { ref: `tcp1.${randomUUID()}`, port: opts.servicePort } }
        : {}),
    };
    this.writePidfile(sh);
    this.shells.set(shellId, sh);
    reportBackgroundWorkChange("shell", sh.shellId, sh);

    const onData = (chunk: Buffer): void => {
      sh.ring.write(chunk);
      sh.didWrap = sh.ring.didWrap();
      if (sh.detectedPort === undefined) {
        // Scan a bounded recent window of decoded text for a port.
        sh.portScanBuf = (sh.portScanBuf + chunk.toString("utf8")).slice(-4096);
        const p = detectPort(sh.portScanBuf);
        if (p !== undefined) {
          sh.detectedPort = p;
          this.writePidfile(sh);
        }
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    child.once("exit", () => {
      sh.leaderExited = true;
    });
    child.once("close", (code, sig) => {
      sh.stdioClosed = true;
      sh.exitCode = code;
      sh.signal = sig;
      this.finishGroup(sh);
    });

    return { ok: true, shellId };
  }

  // Redirected children can outlive both the shell and its pipes. Keep the
  // record, reservation and stop controls until their group is gone.
  private finishGroup(sh: InternalShell): void {
    if (sh.status === "killed" && !sh.killSettled) return;
    if (sh.status === "running" && hasRemainingGroup(sh)) {
      sh.groupTimer = setTimeout(() => this.finishGroup(sh), 250);
      sh.groupTimer.unref();
      return;
    }
    if (sh.task) {
      void this.finishTask(sh);
      return;
    }
    if (sh.exitedAt === undefined) {
      if (sh.status !== "killed") sh.status = "exited";
      this.finalize(sh, sh.exitCode, sh.signal);
      if (!sh.observeOnly && sh.status === "exited" && !sh.suppressReceipt)
        this.enqueueExitNotification(sh);
    }
    this.settleWait(sh);
  }

  /** Both notification policies wait for closed pipes and one terminal publication. */
  private async finishTask(sh: InternalShell): Promise<void> {
    const task = sh.task;
    if (!task || sh.finishing || !sh.stdioClosed || (sh.status === "killed" && !sh.killSettled))
      return;
    sh.finishing = true;
    const { attempt, lease, abort } = task;
    const owned = () =>
      this.shells.get(sh.shellId) === sh &&
      sh.task === task &&
      attempt.sessionId === sh.sessionId &&
      attempt.shellId === sh.shellId &&
      attempt.startedAt === sh.startedAt &&
      !sh.suppressReceipt &&
      !abort.signal.aborted &&
      sh.status === "running";
    try {
      if (owned() && sh.exitCode === 0 && !sh.signal && !groupAlive(sh.pgid)) {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]);
        const delivery = await lease.capture(signal);
        if (delivery && !signal.aborted && owned() && lease.current() && !groupAlive(sh.pgid))
          sh.shellDelivery = lease.publish(delivery);
      }
    } catch {
      // Losing authority or storage must never manufacture a successful delivery.
      logger.warn("bg_shell.delivery_unavailable", { shellId: sh.shellId });
    } finally {
      try {
        await lease.release();
      } catch {
        logger.warn("bg_shell.release_failed", { shellId: sh.shellId });
      } finally {
        task.reservation.settle();
      }
    }
    // Do not retain the owning Engine and sandbox via a completed task.
    sh.task = undefined;
    if (this.shells.get(sh.shellId) !== sh) return;
    if (sh.status !== "killed") sh.status = "exited";
    this.finalize(sh, sh.exitCode, sh.signal);
    this.settleWait(sh);
    if (!sh.observeOnly && !sh.suppressReceipt && sh.status !== "killed")
      this.enqueueExitNotification(sh);
  }

  private settleWait(sh: InternalShell): void {
    if (sh.waitOutcome || !sh.stdioClosed || (sh.status === "killed" && !sh.killSettled)) return;
    if (groupAlive(sh.pgid)) sh.waitOutcome = "unavailable";
    else if (sh.status === "killed") sh.waitOutcome = "cancelled";
    else sh.waitOutcome = sh.exitCode === 0 ? "completed" : "failed";
    reportBackgroundWorkChange("shell", sh.shellId, sh);
    if (sh.waitOutcome === "unavailable") return;
    // A stopped shell never wakes the model, but the Session must still record
    // its end: without one every client shows it running forever.
    if (sh.observeOnly || sh.status === "killed") this.recordObservedExit(sh);
  }

  private recordObservedExit(sh: InternalShell): void {
    if (sh.suppressReceipt) return;
    this.enqueueExitNotification(sh, sh.taskRef ?? backgroundWaitRef("shell", sh.shellId, sh));
  }

  private finalize(sh: InternalShell, code: number | null, sig: NodeJS.Signals | null): void {
    sh.exitCode = code;
    sh.signal = sig;
    sh.exitedAt = Date.now();
    reportBackgroundWorkChange("shell", sh.shellId, sh);
    sh.child = null;
    try {
      sh.ring.close();
    } catch {
      /* best-effort */
    }
    try {
      rmSync(sh.pidfilePath, { force: true });
    } catch {
      /* best-effort */
    }
  }

  private enqueueExitNotification(sh: InternalShell, workRef?: string): void {
    const ok = sh.exitCode === 0;
    const cancelled = sh.status === "killed";
    const exitDesc = sh.signal ? `signal ${sh.signal}` : `exit ${sh.exitCode ?? "?"}`;
    const notice = notificationQueue.enqueue(
      {
        agentId: sh.shellId,
        // English description is the agent-facing wakeup text. The UI ignores
        // it for the toast and uses workKind + command to build a localized
        // label (see bgCompletionText in desktop renderer types.ts). No `name`
        // so legacy UIs fall back to their own default rather than showing the
        // English "background shell" brand string.
        description: cancelled
          ? `Background shell cancelled: ${sh.command}`
          : `Background shell exited (${exitDesc}): ${sh.command}`,
        status: cancelled ? "cancelled" : ok ? "completed" : "failed",
        ...(workRef ? { delivery: "observe-only" as const, workRef } : {}),
        ...(sh.shellDelivery
          ? { workRef: sh.shellDelivery.workRef, shellDelivery: { ...sh.shellDelivery } }
          : {}),
        workKind: "shell",
        command: sh.command,
        cwd: sh.cwd,
        ...(sh.exitCode !== null ? { exitCode: sh.exitCode } : {}),
        ...(sh.signal !== null ? { signal: sh.signal } : {}),
        ...(sh.originClientMessageId ? { originClientMessageId: sh.originClientMessageId } : {}),
        error:
          ok || cancelled
            ? undefined
            : `Background shell ${sh.shellId} exited with ${exitDesc}. Use BashOutput("${sh.shellId}") to inspect.`,
        enqueuedAt: Date.now(),
      },
      sh.sessionId,
    );
    if (notice?.delivery === "idle-drain" && !sh.waitForExit && !sh.shellDelivery)
      sh.exitNoticeId = notice.id;
  }

  /** BashOutput already delivered the terminal header. Keep the published
   * work event, but do not start another turn to announce that same exit.
   * Explicit waits, worktree delivery and already claimed results are separate. */
  acknowledgeExitRead(shellId: string, sessionId: string): void {
    const sh = this.shells.get(shellId);
    if (!sh?.exitNoticeId || sh.sessionId !== sessionId || sh.status !== "exited") return;
    const id = sh.exitNoticeId;
    notificationQueue.drain(
      sessionId,
      (item) =>
        item.kind === "result" &&
        item.delivery === "idle-drain" &&
        item.id === id &&
        item.payload.workKind === "shell" &&
        item.payload.workId === shellId,
    );
  }

  private writePidfile(sh: InternalShell): void {
    try {
      writeShellRecord(sh.pidfilePath, { ...sh, port: sh.detectedPort });
    } catch {
      /* pidfile is best-effort; orphan reaping just won't see this one */
    }
  }

  get(shellId: string): BgShell | undefined {
    const sh = this.shells.get(shellId);
    return sh ? this.toPublic(sh) : undefined;
  }

  waitSnapshot(shellId: string, sessionId: string): BackgroundWaitSnapshot | undefined {
    const shell = this.shells.get(shellId);
    if (!shell || shell.sessionId !== sessionId) return;
    const status = shell.waitOutcome ?? (shell.status === "orphaned" ? "unavailable" : "running");
    return {
      work_ref: shell.taskRef ?? backgroundWaitRef("shell", shellId, shell),
      ...(status === "completed" && shell.shellDelivery
        ? { shell_delivery: { ...shell.shellDelivery } }
        : {}),
      status,
      ...(status !== "running" && shell.exitCode !== null ? { exit_code: shell.exitCode } : {}),
      ...(status !== "running" && shell.signal !== null ? { signal: shell.signal } : {}),
    };
  }

  readinessRef(shellId: string, sessionId: string, workRef: string): string | undefined {
    const entry = this.shells.get(shellId);
    if (entry?.sessionId === sessionId && backgroundWaitRef("shell", shellId, entry) === workRef)
      return entry.readiness?.ref;
  }

  readinessBoundary(
    shellId: string,
    sessionId: string,
    workRef: string,
    readinessRef: string,
  ): BackgroundWaitSnapshot {
    const shell =
      this.readinessRef(shellId, sessionId, workRef) === readinessRef
        ? this.waitSnapshot(shellId, sessionId)
        : undefined;
    if (!shell) return { work_ref: workRef, status: "unavailable" };
    return shell.status === "running" || shell.status === "unavailable"
      ? shell
      : { ...shell, status: "condition_unreachable" };
  }

  async checkReadiness(
    shellId: string,
    sessionId: string,
    workRef: string,
    readinessRef: string,
    signal: AbortSignal,
  ): Promise<BackgroundWaitSnapshot> {
    const before = this.readinessBoundary(shellId, sessionId, workRef, readinessRef);
    const entry = this.shells.get(shellId);
    if (before.status !== "running" || !entry?.readiness) return before;
    const verified = await verifyOwnedService(entry.pgid, entry.readiness.port, signal);
    const after = this.readinessBoundary(shellId, sessionId, workRef, readinessRef);
    return verified && after.status === "running" ? { ...after, status: "ready" } : after;
  }

  isObservedWait(shellId: string, sessionId: string, reference: string): boolean {
    const entry = this.shells.get(shellId);
    return (
      entry?.observeOnly === true &&
      entry.sessionId === sessionId &&
      (entry.taskRef ?? backgroundWaitRef("shell", shellId, entry)) === reference
    );
  }

  wakePolicy(shellId: string, sessionId: string): BackgroundWakePolicy {
    const shell = this.shells.get(shellId);
    if (shell?.sessionId !== sessionId) return "none";
    if (shell.observeOnly) return "explicit";
    return shell.waitForExit ? "automatic" : "none";
  }

  /** Raw retained output (no cleaning) — test/UI helper. */
  readOutputRaw(shellId: string): string | undefined {
    return this.shells.get(shellId)?.ring.readAll();
  }

  /**
   * Whether the session still has an explicitly declared wait_for_exit shell
   * running. Its exit publishes a completion notification; a host that cannot
   * yield a provider turn (external runtimes) waits on this instead of
   * continuing a Goal while it runs. Services (continue) never count.
   */
  private *exitWaits(sessionId: string) {
    for (const shell of this.shells.values()) {
      if (
        shell.sessionId === sessionId &&
        shell.waitForExit &&
        (shell.status === "running" || shell.status === "starting")
      )
        yield shell;
    }
  }

  hasExitWaitForSession(sessionId: string): boolean {
    return !this.exitWaits(sessionId).next().done;
  }

  listExitWaitsForSession(sessionId: string): BgShell[] {
    return Array.from(this.exitWaits(sessionId), (shell) => this.toPublic(shell));
  }

  listForSession(sessionId: string): BgShell[] {
    return [...this.shells.values()]
      .filter((s) => s.sessionId === sessionId)
      .map((s) => this.toPublic(s));
  }

  list(): BgShell[] {
    return [...this.shells.values()].map((s) => this.toPublic(s));
  }

  /**
   * Read a shell's output. `mode=incremental` (default) returns text since the
   * agent's last read; `mode=all` returns the full retained buffer. Output is
   * ANSI-stripped and progress-folded, capped at the last READ_RETURN_CAP
   * chars. `expectSessionId`, when given, enforces session ownership.
   */
  readOutput(
    shellId: string,
    mode: "incremental" | "all" = "incremental",
    expectSessionId?: string,
  ): ReadResult {
    const sh = this.shells.get(shellId);
    if (!sh) return { ok: false, error: `Unknown shell_id: ${shellId}` };
    if (expectSessionId !== undefined && sh.sessionId !== expectSessionId) {
      return { ok: false, error: `Unknown shell_id: ${shellId}` };
    }

    let rawSlice: string;
    let capped = false;
    if (mode === "all") {
      // Snapshot of the full retained buffer. This is explicitly a "show me the
      // tail" view — when it exceeds the cap we keep the LAST 16KB (most recent
      // output) and don't touch the incremental cursor.
      rawSlice = sh.ring.readAll();
      let text = cleanOutput(rawSlice);
      if (text.length > READ_RETURN_CAP) {
        text = text.slice(-READ_RETURN_CAP);
        capped = true;
      }
      return { ok: true, text, header: this.buildHeader(sh, capped, "all") };
    }

    // Incremental: deliver bytes since the agent's last read WITHOUT dropping
    // any. A single burst larger than the cap is paginated across successive
    // reads — we consume only the leading READ_RETURN_CAP *raw* bytes this call
    // and advance the absolute cursor by exactly that many, so the remainder is
    // returned next read. (Truncating to the trailing 16KB while advancing the
    // cursor to the end silently dropped the earliest bytes forever — #5.)
    //
    // Absolute stream cursor — survives ring wraparound (a window-relative
    // offset would silently skip new bytes once the window slides).
    sh.agentReadOffset = Math.max(
      sh.agentReadOffset,
      sh.ring.totalWritten() - sh.ring.byteLength(),
    );
    const sliceBuf = sh.ring.sliceFromAbsolute(sh.agentReadOffset);
    // A live stream may currently end inside a character. Leave its bytes at
    // the absolute cursor until more arrive. Terminal/orphan snapshots consume
    // an incomplete EOF with normal replacement decoding instead of waiting.
    const availableBytes =
      sh.status === "running" || sh.status === "starting"
        ? completeUtf8PrefixLength(sliceBuf)
        : sliceBuf.length;
    let consumedBytes = availableBytes;
    let rawBuf = sliceBuf.subarray(0, availableBytes);
    if (rawBuf.length > READ_RETURN_CAP) {
      // Cap on RAW bytes (not cleaned length): cleanOutput only ever shrinks,
      // so the cleaned result of the first 16KB raw bytes is itself ≤ 16KB and
      // won't need a second truncation. Advancing the cursor by exactly
      // consumedBytes keeps the next read seamless.
      // Back the cut off to the last complete UTF-8 char boundary so a
      // multibyte char straddling the 16KB line isn't split into a `�` — and
      // so consumedBytes lands on a boundary and the next read resumes cleanly.
      // Guard against a pathological 0 (buffer starting mid-char) to guarantee
      // forward progress.
      const safeCut = utf8SafeCutLength(rawBuf, READ_RETURN_CAP) || READ_RETURN_CAP;
      rawBuf = rawBuf.subarray(0, safeCut);
      consumedBytes = safeCut;
      capped = true;
    }
    rawSlice = rawBuf.toString("utf8");
    sh.agentReadOffset += consumedBytes;

    const text = cleanOutput(rawSlice);
    return { ok: true, text, header: this.buildHeader(sh, capped, "incremental") };
  }

  /**
   * Build the status header line for a readOutput result. `mode` shapes the cap
   * note: `all` keeps the trailing 16KB (older output omitted from THIS view),
   * while incremental paginates (more output available on the next read).
   */
  private buildHeader(sh: InternalShell, capped: boolean, mode: "incremental" | "all"): string {
    const portPart = sh.detectedPort !== undefined ? ` port=${sh.detectedPort}` : "";
    const exitPart =
      sh.status === "exited" || sh.status === "killed"
        ? sh.signal
          ? ` signal=${sh.signal}`
          : ` exit=${sh.exitCode ?? "?"}`
        : "";
    const wrapNote = sh.didWrap ? " (older output discarded)" : "";
    const capNote = capped
      ? mode === "all"
        ? " (showing last 16KB)"
        : " (16KB this read; call again for more)"
      : "";
    const diskNote = sh.diskAvailable ? "" : " (disk buffer unavailable)";
    return `[${sh.shellId} status=${sh.status}${portPart}${exitPart}]${wrapNote}${capNote}${diskNote}`;
  }

  /** Terminate a shell (its whole process group). Idempotent. */
  async kill(shellId: string, expectSessionId?: string): Promise<KillResult> {
    if (expectSessionId !== undefined && !this.shells.has(shellId))
      this.findRecorded(expectSessionId, shellId);
    const sh = this.shells.get(shellId);
    if (!sh) return { ok: false, error: `Unknown shell_id: ${shellId}` };
    if (expectSessionId !== undefined && sh.sessionId !== expectSessionId) {
      return { ok: false, error: `Unknown shell_id: ${shellId}` };
    }
    const orphan = sh.status === "orphaned";
    const pending = sh.task?.reservation.done;
    if (sh.status === "exited" || sh.status === "killed" || sh.shellDelivery) {
      if (pending) await pending;
      return {
        ok: true,
        alreadyExited: true,
        status: sh.status === "killed" ? "killed" : "exited",
      };
    }
    sh.status = "killed";
    clearTimeout(sh.groupTimer);
    sh.task?.abort.abort();
    if (sh.finishing) {
      sh.killSettled = true;
      await pending;
      return { ok: true, status: "killed" };
    }
    // By now the number of a command that ended unnoticed may be someone else's.
    const ended = sh.leaderExited
      ? !hasRemainingGroup(sh)
      : sh.recordedAt !== undefined && !groupAliveSince(sh.pgid, sh.recordedAt);
    if (!ended) await killProcessGroup(sh.pgid, { graceMs: KILL_GRACE_MS });
    if (sh.task) {
      sh.killSettled = true;
      await this.finishTask(sh);
      await pending;
      return { ok: true, status: "killed" };
    }
    // A recorded group has no close event. An observed task waits for its pipes.
    if (sh.exitedAt === undefined && (!sh.observeOnly || sh.stdioClosed || !sh.child)) {
      this.finalize(sh, sh.exitCode, sh.signal);
    }
    sh.killSettled = true;
    this.settleWait(sh);
    // An adopted shell has no child to observe; its own group is the proof.
    if (orphan && (ended || !groupAlive(sh.pgid))) this.recordObservedExit(sh);
    return { ok: true, status: "killed" };
  }

  /**
   * Kill every background shell belonging to `sessionId`, whichever process
   * started it: the user ends the whole Session.
   */
  async killSession(sessionId: string): Promise<void> {
    const preparing = this.cancelPreparing(sessionId);
    this.findRecorded(sessionId);
    const ids: string[] = [];
    for (const shell of this.shells.values()) {
      if (shell.sessionId !== sessionId) continue;
      // A late close event must not recreate notification files after Session deletion.
      shell.suppressReceipt = true;
      if (shell.task || isLiveStatus(shell.status)) ids.push(shell.shellId);
    }
    await Promise.all([...preparing, ...ids.map((id) => this.kill(id))]);
  }

  /** Kill every background shell of this process (app/worker exit), including those it took over. */
  async killAll(): Promise<void> {
    const preparing = this.cancelPreparing();
    const ids = [...this.shells.values()]
      .filter((s) => (s.task || isLiveStatus(s.status)) && !s.notOurs)
      .map((s) => s.shellId);
    await Promise.all([...preparing, ...ids.map((id) => this.kill(id))]);
  }

  hasForInput(sessionId: string, origin: string): boolean {
    return (
      [...this.preparing.values()].some(
        (entry) => entry.owner === sessionId && entry.origin === origin,
      ) ||
      [...this.shells.values()].some(
        (sh) =>
          sh.sessionId === sessionId &&
          sh.originClientMessageId === origin &&
          isLiveStatus(sh.status),
      )
    );
  }

  async killForInput(sessionId: string, origin: string) {
    const pending = this.cancelPreparing(sessionId, origin);
    for (const shell of this.shells.values()) {
      if (shell.sessionId !== sessionId || shell.originClientMessageId !== origin) continue;
      shell.suppressReceipt = true;
      if (isLiveStatus(shell.status) || shell.task)
        pending.push(
          this.kill(shell.shellId, sessionId).then((result) => {
            if (!result.ok) throw Error(result.error);
          }),
        );
    }
    await Promise.all(pending);
    return pending.length > 0;
  }

  private cancelPreparing(sessionId?: string, origin?: string) {
    const pending: Promise<void>[] = [];
    for (const [abort, reservation] of this.preparing) {
      if (sessionId !== undefined && reservation.owner !== sessionId) continue;
      if (origin !== undefined && reservation.origin !== origin) continue;
      pending.push(reservation.done);
      abort.abort();
    }
    return pending;
  }

  /**
   * Take over the shells of processes that died without ending them, in one
   * Session or in all. Of several processes that try, one gets each shell: it
   * lists it as `orphaned` and ends it on its own exit. A shell whose owner
   * cannot be told is listed as well, but only KillShell or the Session's
   * deletion ends it. Returns the listed records.
   */
  reapOrphansFromPidfiles(sessionId?: string): ShellRecord[] {
    const orphans: ShellRecord[] = [];
    for (const stored of storedShells(sessionId)) {
      // Skip ones we already track in-process.
      if (this.shells.has(stored.shellId)) continue;
      const claim = claimShell(stored);
      if (claim === "none") continue;
      this.registerOrphan(stored, claim === "unknown");
      orphans.push(stored);
    }
    return orphans;
  }

  /** What the user ends may run in another process, which this one does not list. */
  private findRecorded(sessionId: string, shellId?: string): void {
    for (const stored of storedShells(sessionId))
      if (!this.shells.has(stored.shellId) && (!shellId || stored.shellId === shellId))
        this.registerOrphan(stored, true);
  }

  private registerOrphan(rec: StoredShell, notOurs: boolean): void {
    // A minimal entry: we have no live child/ring (different process), but
    // ListShells should show it and KillShell should be able to reap it.
    const sh: InternalShell = {
      shellId: rec.shellId,
      sessionId: rec.sessionId,
      originClientMessageId: rec.originClientMessageId,
      command: rec.command,
      cwd: "",
      pgid: rec.pgid,
      status: "orphaned",
      startedAt: rec.startedAt,
      exitCode: null,
      signal: null,
      detectedPort: rec.port,
      agentReadOffset: 0,
      didWrap: false,
      diskAvailable: false,
      child: null,
      // Read the orphan's ALREADY-captured output from its on-disk .log (the
      // live process in the other worker owns/writes it). Opening it read-only
      // surfaces the real tail instead of a fresh EMPTY .orphan ring that made
      // a recovered shell always show "(无输出)". (#7)
      ring: new RingFile(
        join(bgShellsRoot(), rec.sessionId, `${rec.shellId}.log`),
        DISK_CAP_BYTES,
        true,
      ),
      pidfilePath: rec.path,
      stdoutDec: new StringDecoder("utf-8"),
      stderrDec: new StringDecoder("utf-8"),
      portScanBuf: "",
      // A recovered orphan's exit is not observable, so nothing may wait on it.
      waitForExit: false,
      waitOutcome: "unavailable",
      recordedAt: rec.writtenAt,
      notOurs,
    };
    this.shells.set(rec.shellId, sh);
    reportBackgroundWorkChange("shell", sh.shellId, sh);
  }

  /** Test/reset helper — clears the registry without killing (used in tests). */
  _clear(): void {
    this.shells.clear();
  }

  private toPublic(s: InternalShell): BgShell {
    return {
      ...(s.shellDelivery ? { shellDelivery: { ...s.shellDelivery } } : {}),
      shellId: s.shellId,
      sessionId: s.sessionId,
      command: s.command,
      cwd: s.cwd,
      pgid: s.pgid,
      status: s.status,
      startedAt: s.startedAt,
      exitedAt: s.exitedAt,
      exitCode: s.exitCode,
      signal: s.signal,
      detectedPort: s.detectedPort,
      agentReadOffset: s.agentReadOffset,
      totalBytes: s.ring.totalWritten(),
      didWrap: s.didWrap,
      diskAvailable: s.diskAvailable,
    };
  }
}

/** Process-local singleton, mirroring asyncAgentRegistry's lifetime contract. */
export const backgroundShellManager = new BackgroundShellManager();

function backgroundSpawnProfileEnabled(): boolean {
  return process.env.CODESHELL_SPAWN_PROFILE === "1";
}

function elapsedProfileMs(startedAt: number): number | undefined {
  return startedAt > 0 ? Math.round(performance.now() - startedAt) : undefined;
}

function logBackgroundSpawnProfile(
  file: string,
  args: string[],
  elapsedMs: number | undefined,
  status: "started" | "spawn_failed",
): void {
  if (!backgroundSpawnProfileEnabled()) return;
  console.error(
    `[spawn-profile] background shell=${JSON.stringify(file)} flag=${JSON.stringify(args[0] ?? "")} elapsedMs=${elapsedMs ?? "n/a"} status=${status}`,
  );
}
