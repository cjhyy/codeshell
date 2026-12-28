/**
 * SafeSpawn — unified subprocess lifecycle wrapper.
 *
 * Responsibilities:
 *   1. Optional sandbox wrap (Seatbelt / bubblewrap) via {@link SandboxBackend}.
 *   2. UTF-8 IO drain via {@link StringDecoder} (no half-character corruption
 *      when a multi-byte sequence spans two `data` events).
 *   3. Per-stream byte cap with a `truncated` flag (no unbounded buffer fill).
 *   4. `ctx.signal` abort cascade — SIGTERM, then SIGKILL after
 *      `ioDrainGraceMs` (default 100ms). This is the snappy path because
 *      the user is waiting on the cancel.
 *   5. Hard timeout — SIGTERM, then SIGKILL after 2s. Longer grace because
 *      we expect the child to be wedged.
 *   6. Listener cleanup on every exit path (no MaxListeners leak across a
 *      long session that reuses one AbortSignal across many spawns).
 *
 * Explicit non-goals:
 *
 *   - Permission classification. {@link ToolExecutor} already classifies
 *     builtin tools BEFORE the tool function runs; re-classifying here
 *     would double-prompt. Install/marketplace paths (gitOps) are consented
 *     at user-initiated install time.
 *   - Retries. The caller decides retry policy if any.
 *   - Output formatting. SafeSpawn returns structured fields and lets the
 *     caller compose its own user-facing string (Bash's "STDERR:\n…" /
 *     "Exit code: N" / "Killed by signal: X" formatting lives in bash.ts;
 *     REPL/PowerShell have their own messages).
 *
 * Two entry points, both share the same internal lifecycle:
 *   - {@link safeSpawn}(file, args, opts) — direct argv spawn. Use from
 *     REPL, PowerShell, gitOps where the binary + args are known.
 *   - {@link safeSpawnShell}(command, opts) — runs `command` through the
 *     sandbox backend (or a plain shell if no sandbox). Use from Bash
 *     where the LLM provides a free-form shell string.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { SandboxBackend } from "../tool-system/sandbox/index.js";
import {
  resolveSpawnTarget,
  defaultShellBinary,
  groupAlive,
  killChildTree,
  killProcessGroup,
  withSandboxGitConfig,
} from "./spawn-common.js";

export interface SafeSpawnOptions {
  /** Process working directory. Required — callers know their cwd; SafeSpawn does not fall back to process.cwd(). */
  cwd: string;
  /** Environment for the child. Required — callers decide whether to forward host env (Bash and REPL build a hardened env via buildSandboxEnv; PowerShell/gitOps forward process.env). */
  env: NodeJS.ProcessEnv;
  /** Hard timeout in ms. On expiry: SIGTERM, then SIGKILL after 2s. */
  timeoutMs: number;
  /** Per-stream max bytes captured. Stream output beyond this is dropped and a `truncated` flag is set. Default {@link DEFAULT_MAX_OUTPUT_BYTES}. */
  maxOutputBytes?: number;
  /**
   * Grace period after SIGTERM before SIGKILL when ABORTING via ctx.signal.
   * Defaults to {@link DEFAULT_IO_DRAIN_GRACE_MS}. The timeout path uses a
   * fixed 2s grace because the caller has been waiting; abort comes from
   * a user cancel where snappiness matters.
   */
  ioDrainGraceMs?: number;
  /** Optional cancellation signal. If already aborted, SafeSpawn resolves immediately without spawning. */
  signal?: AbortSignal;
  /**
   * POSIX only: launch the direct child as a process-group leader so timeout
   * and abort terminate helpers such as git-remote-https as well. Windows
   * already uses taskkill /T for direct children.
   */
  processGroup?: boolean;
  /** Optional write-only diagnostics pipe at fd 3; never mixed into command output. */
  diagnosticPipe?: { data(chunk: Uint8Array): void; finish(status: "failed" | "cancelled"): void };
  /** Optional sandbox to run in. Without one, a shell command runs through `shell ?? /bin/bash -c`. */
  sandbox?: SandboxBackend;
}

export interface SafeSpawnShellOptions extends SafeSpawnOptions {
  /** Shell to invoke when no sandbox is provided (also forwarded to sandbox.wrap()). Default `/bin/bash`. */
  shell?: string;
}

/**
 * Outcome discriminant for {@link SafeSpawnResult}. Lets SDK callers
 * `switch (result.reason)` instead of reading three booleans and
 * deciding which one to branch on first. `ok` is the normal-exit case
 * (any `exitCode`, including non-zero); `spawn_failed` covers both
 * synchronous `spawn()` throws and the child's `error` event mid-stream
 * — both mean "we never got a clean lifecycle". The existing boolean
 * flags (`timedOut`, `aborted`, `spawnFailed`) are preserved so the
 * per-tool output formatting in Bash/REPL/PowerShell keeps working;
 * `reason` is additive.
 */
export type SafeSpawnReason = "ok" | "timeout" | "aborted" | "spawn_failed";

export interface SafeSpawnResult {
  /** A requested tree kill finished but the OS still reports the group present. */
  unreapedGroup?: number;
  /**
   * Discriminant for the outcome. `ok` means the process exited
   * normally (any `exitCode`, including non-zero). Mutually exclusive
   * by construction with the boolean flags below — e.g.
   * `reason === "timeout"` ⇒ `timedOut === true`.
   */
  reason: SafeSpawnReason;
  /** UTF-8 decoded stdout (truncated to `maxOutputBytes` characters when over). */
  stdout: string;
  /** UTF-8 decoded stderr (truncated to `maxOutputBytes` characters when over). */
  stderr: string;
  /** null when killed by signal without an exit code. */
  exitCode: number | null;
  /** Set when the OS reports the child died from a signal. */
  signal: NodeJS.Signals | null;
  /** True when stdout was capped. */
  stdoutTruncated: boolean;
  /** True when stderr was capped. */
  stderrTruncated: boolean;
  /** True when the timeoutMs fired. */
  timedOut: boolean;
  /** True when ctx.signal aborted us (including pre-spawn). */
  aborted: boolean;
  /** True when the spawn itself failed (file not found, permission). `error` carries the message. */
  spawnFailed: boolean;
  /** Spawn error message when spawnFailed is set. */
  error?: string;
}

export const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
export const DEFAULT_IO_DRAIN_GRACE_MS = 100;
const TIMEOUT_SIGKILL_GRACE_MS = 2000;

/**
 * Spawn `(file, args)` directly under the unified lifecycle policy. Use this
 * when you know the binary and args (REPL, PowerShell, gitOps). For
 * shell-string spawning, see {@link safeSpawnShell}.
 */
export function safeSpawn(
  file: string,
  args: string[],
  opts: SafeSpawnOptions,
): Promise<SafeSpawnResult> {
  if (opts.sandbox && opts.sandbox.name !== "off") {
    // Sandboxes run a shell command, so give them one that turns into this program.
    const command = `exec ${[file, ...args].map(quoteForSh).join(" ")}`;
    return safeSpawnShell(command, { ...opts, shell: "/bin/sh" });
  }
  return runLifecycle({
    file,
    args,
    opts,
    cleanup: undefined,
    resolveMs: undefined,
    detached: opts.processGroup === true && process.platform !== "win32",
  });
}

/**
 * Spawn a shell `command` string under an optional sandbox. The sandbox
 * backend decides the actual `(file, args)` (e.g. Seatbelt becomes
 * `/usr/bin/sandbox-exec -f profile shell -c command`). The backend's
 * `cleanup` callback is invoked on every exit path — close, error,
 * abort, timeout, pre-spawn-abort. Used by the Bash tool.
 */
export function safeSpawnShell(
  command: string,
  opts: SafeSpawnShellOptions,
): Promise<SafeSpawnResult> {
  const resolveStartedAt = spawnProfileEnabled() ? performance.now() : 0;
  // Don't hardcode a POSIX default here — resolveSpawnTarget →
  // resolveShellInvocation picks the platform shell (cmd.exe on Windows,
  // $SHELL/bin/bash on POSIX) when opts.shell is omitted.
  const shell = opts.shell ?? defaultShellBinary();
  const { file, args, cleanup } = resolveSpawnTarget(command, {
    cwd: opts.cwd,
    shell,
    sandbox: opts.sandbox,
  });
  if (opts.diagnosticPipe && opts.sandbox?.name === "bwrap") args.unshift("--preserve-fds", "1");
  // Shell commands run free-form LLM strings that routinely background
  // grandchildren (`pytest &`, `sh → npm → node`). Spawn as a process-group
  // leader (detached) so a timeout/abort kill reaches the WHOLE subtree, not
  // just the direct shell — otherwise an orphaned grandchild keeps the
  // inherited stdout pipe open and Node's `close` never fires (the hang).
  return runLifecycle({
    file,
    args,
    opts: { ...opts, env: withSandboxGitConfig(opts.env, opts.sandbox) },
    cleanup,
    resolveMs: elapsedMs(resolveStartedAt),
    detached: true,
  });
}

function quoteForSh(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

interface LifecycleArgs {
  file: string;
  args: string[];
  opts: SafeSpawnOptions;
  cleanup: (() => void) | undefined;
  resolveMs: number | undefined;
  /** Spawn as a process-group leader so kills reap the whole subtree (shell mode). */
  detached?: boolean;
}

function runLifecycle({
  file,
  args,
  opts,
  cleanup,
  resolveMs,
  detached,
}: LifecycleArgs): Promise<SafeSpawnResult> {
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const abortGrace = opts.ioDrainGraceMs ?? DEFAULT_IO_DRAIN_GRACE_MS;
  const lifecycleStartedAt = spawnProfileEnabled() ? performance.now() : 0;

  // Pre-spawn abort: don't pay spawn cost.
  if (opts.signal?.aborted) {
    safeCleanup(cleanup);
    return Promise.resolve(emptyResult({ reason: "aborted", aborted: true }));
  }

  return new Promise<SafeSpawnResult>((resolve) => {
    let settled = false;
    let terminatingGroup: Promise<void> | undefined;
    // Declared before finish() so the spawn-failed early-return (which calls
    // finish before these are assigned) doesn't hit a TDZ reference.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const finish = (result: SafeSpawnResult) => {
      if (settled) return;
      settled = true;
      try {
        opts.diagnosticPipe?.finish(result.aborted || result.timedOut ? "cancelled" : "failed");
      } catch {
        /* Observer only. */
      }
      if (timer) clearTimeout(timer);
      if (settleTimer) clearTimeout(settleTimer);
      logSpawnProfile(file, args, resolveMs, elapsedMs(lifecycleStartedAt), result.reason);
      // Always release backend-allocated resources, regardless of exit path.
      // cleanup is best-effort — see seatbelt backend for rationale.
      safeCleanup(cleanup);
      const complete = () => {
        if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
        if (opts.processGroup && terminatingGroup && child.pid && groupAlive(child.pid)) {
          result.unreapedGroup = child.pid;
        }
        resolve(result);
      };
      // A Git helper can close its pipes and survive its leader. Keep the
      // worker and abort listener alive until its group is reaped. An explicit
      // abort can still shorten a timeout's longer SIGTERM grace.
      if (terminatingGroup) void terminatingGroup.then(complete);
      else complete();
    };

    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env: opts.env,
        detached,
        ...(opts.diagnosticPipe ? { stdio: ["pipe", "pipe", "pipe", "pipe"] as const } : {}),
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
      }
    } catch (err) {
      finish(
        emptyResult({ reason: "spawn_failed", spawnFailed: true, error: (err as Error).message }),
      );
      return;
    }

    const stdoutDec = new StringDecoder("utf-8");
    const stderrDec = new StringDecoder("utf-8");
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let lastExitCode: number | null = null;
    let lastExitSignal: NodeJS.Signals | null = null;

    // Terminate the child on timeout/abort. When detached (shell mode) the
    // child leads its own process group, so kill the WHOLE group — this reaps
    // backgrounded grandchildren (`pytest &`, `sh → npm → node`) that a bare
    // child.kill() would orphan. After the kill, arm a settle deadline:
    // Node's `close` waits for every inherited stdio pipe to close, and an
    // orphaned grandchild can hold stdout open forever, so `close` may never
    // fire. Force a resolve via the last-seen `exit` code once the kill grace
    // has elapsed — the promise must never hang past terminate().
    const terminate = (graceMs: number) => {
      if ((detached || opts.processGroup) && typeof child.pid === "number") {
        terminatingGroup = killProcessGroup(child.pid, { graceMs });
      } else {
        killChildTree(child, graceMs);
      }
      if (settled || settleTimer) return;
      settleTimer = setTimeout(() => {
        finishFromExit();
      }, graceMs + 500);
      settleTimer.unref?.();
    };

    timer = setTimeout(() => {
      timedOut = true;
      terminate(TIMEOUT_SIGKILL_GRACE_MS);
    }, opts.timeoutMs);

    if (opts.signal) {
      onAbort = () => {
        aborted = true;
        terminate(abortGrace);
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    // Fallback finish when `close` never arrives because a killed process's
    // orphaned grandchild still holds a stdio pipe. Uses whatever `exit` code
    // we saw (exit fires when the direct child dies, independent of stdio).
    const finishFromExit = () => {
      if (settled) return;
      // The kill grace elapsed without close. An escaped descendant may still
      // hold a copy of stdout, stderr or the diagnostic fd. Settling the promise
      // alone keeps those sockets referenced by Node until that process exits.
      // Stop draining only on the forced timeout/abort path, never on normal exit.
      for (const pipe of child.stdio) pipe?.destroy();
      const reason: SafeSpawnReason = timedOut ? "timeout" : aborted ? "aborted" : "ok";
      finish({
        reason,
        stdout,
        stderr,
        exitCode: lastExitCode,
        signal: lastExitSignal,
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        aborted,
        spawnFailed: false,
      });
    };

    child.on("exit", (code, sig) => {
      lastExitCode = code;
      lastExitSignal = sig;
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutTruncated) return;
      const piece = stdoutDec.write(chunk);
      if (stdout.length + piece.length > maxBytes) {
        stdoutTruncated = true;
        stdout += piece.slice(0, maxBytes - stdout.length);
      } else {
        stdout += piece;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrTruncated) return;
      const piece = stderrDec.write(chunk);
      if (stderr.length + piece.length > maxBytes) {
        stderrTruncated = true;
        stderr += piece.slice(0, maxBytes - stderr.length);
      } else {
        stderr += piece;
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      // Mid-stream child error (e.g. spawn race where the exec fails after
      // the parent got the ChildProcess handle). SDK-wise this maps to the
      // same "never got a clean lifecycle" meaning as the synchronous spawn
      // throw above, so we surface the same reason. If timeout or abort
      // fired concurrently, give those precedence — the user-facing cause
      // is the cancel/timeout, not the resulting process death.
      const reason: SafeSpawnReason = timedOut ? "timeout" : aborted ? "aborted" : "spawn_failed";
      finish({
        reason,
        stdout,
        stderr,
        exitCode: null,
        signal: null,
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        aborted,
        spawnFailed: true,
        error: (err as Error).message,
      });
    });

    child.on("close", (code, sig) => {
      clearTimeout(timer);
      // Flush trailing incomplete utf-8 (returns "" when last write completed
      // a sequence). Skip when already truncated — preserves the cap exactly.
      const tailOut = stdoutDec.end();
      const tailErr = stderrDec.end();
      if (tailOut && !stdoutTruncated) {
        if (stdout.length + tailOut.length > maxBytes) {
          stdoutTruncated = true;
          stdout += tailOut.slice(0, maxBytes - stdout.length);
        } else {
          stdout += tailOut;
        }
      }
      if (tailErr && !stderrTruncated) {
        if (stderr.length + tailErr.length > maxBytes) {
          stderrTruncated = true;
          stderr += tailErr.slice(0, maxBytes - stderr.length);
        } else {
          stderr += tailErr;
        }
      }
      const reason: SafeSpawnReason = timedOut ? "timeout" : aborted ? "aborted" : "ok";
      finish({
        reason,
        stdout,
        stderr,
        exitCode: code,
        signal: sig,
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        aborted,
        spawnFailed: false,
      });
    });
  });
}

function spawnProfileEnabled(): boolean {
  return process.env.CODESHELL_SPAWN_PROFILE === "1";
}

function elapsedMs(startedAt: number): number | undefined {
  return startedAt > 0 ? Math.round(performance.now() - startedAt) : undefined;
}

function logSpawnProfile(
  file: string,
  args: string[],
  resolveMs: number | undefined,
  lifecycleMs: number | undefined,
  reason: SafeSpawnReason,
): void {
  if (!spawnProfileEnabled()) return;
  console.error(
    `[spawn-profile] shell=${JSON.stringify(file)} flag=${JSON.stringify(args[0] ?? "")} resolveMs=${resolveMs ?? "n/a"} lifecycleMs=${lifecycleMs ?? "n/a"} reason=${reason}`,
  );
}

function safeCleanup(cleanup: (() => void) | undefined): void {
  if (!cleanup) return;
  try {
    cleanup();
  } catch {
    /* best-effort */
  }
}

function emptyResult(overrides: Partial<SafeSpawnResult>): SafeSpawnResult {
  return {
    // Callers always supply `reason` via overrides; the "ok" default is just
    // a placeholder for the shape — it's never observed because every
    // emptyResult() callsite sets reason explicitly.
    reason: "ok",
    stdout: "",
    stderr: "",
    exitCode: null,
    signal: null,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: false,
    spawnFailed: false,
    ...overrides,
  };
}
