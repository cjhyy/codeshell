import { codexRepositoryArgs } from "../shared/repository-config.js";
import type { CodexThreadWriter } from "../codex/thread-writer.js";
import type { ChildProcess } from "node:child_process";
import type { RoomProcessTransport } from "./process-transport.js";
import { createInterface } from "node:readline";
import type { ResidentAgentEvent } from "./resident-agent.js";
import { pathWithCommonBins } from "./path-bins.js";
import { parseCodexJsonLine, extractThreadId } from "./codex-parse.js";

type RoomPermissionMode = "default" | "acceptEdits" | "bypassPermissions";

/** Map a room permission mode to codex's spawn-time sandbox tier. codex has no
 *  per-tool approval; the tier IS the guardrail. (Mirrors core's codexAdapter.) */
export function sandboxForMode(mode: RoomPermissionMode): {
  bypass: boolean;
  sandbox?: "read-only" | "workspace-write";
} {
  if (mode === "bypassPermissions") return { bypass: true, sandbox: undefined };
  return { bypass: false, sandbox: mode === "acceptEdits" ? "workspace-write" : "read-only" };
}

/** Build `codex exec` argv for one turn. Prompt is fed over stdin (trailing `-`).
 *  Pure → unit-testable. */
export function codexArgsForTurn(opts: {
  mode: RoomPermissionMode;
  cwd?: string;
  threadId?: string;
  model?: string;
  /** Continue `threadId` in a new thread forked from it instead of resuming it. */
  fork?: boolean;
}): string[] {
  const args = ["exec", "--json", "--color", "never", "--skip-git-repo-check"];
  const { bypass, sandbox } = sandboxForMode(opts.mode);
  if (bypass) args.push("--dangerously-bypass-approvals-and-sandbox");
  else if (sandbox) args.push("--sandbox", sandbox);
  if (opts.model) args.push("--model", opts.model);
  if (opts.cwd) args.push(...codexRepositoryArgs({ cwd: opts.cwd }));
  if (opts.threadId) args.push(opts.fork ? "fork" : "resume", opts.threadId, "-");
  else args.push("-");
  return args;
}

/**
 * Decide whether a finished codex turn should surface a stderr-based error.
 * Pure → unit-testable.
 *
 * codex `exec --json` reports most failures as `turn.failed`/`error` JSON on
 * STDOUT (handled by parseCodexJsonLine), but some (e.g. resuming a missing
 * thread id, arg-parse failures) print ONLY to stderr with a non-zero exit and
 * no JSON. So we report stderr as an error *only when the process actually
 * failed* (non-zero exit). On a clean exit, stderr is just warnings/notices and
 * must NOT become a red error in the room. Operating on full lines (not raw
 * chunks) avoids a chunk split mid-line being mis-judged.
 */
export function codexStderrError(stderrLines: string[], exitCode: number | null): string | null {
  if (exitCode === 0 || exitCode === null) return null;
  const text = stderrLines.join("\n").trim();
  if (!text) return null;
  return text.slice(0, 800);
}

/**
 * Codex lets one process write a thread at a time. Another writer (the Codex
 * app, a terminal `codex`) holding the thread makes `exec resume` exit
 * non-zero with this fixed error from codex's thread store, before any turn
 * output. The wording is codex's own error string, not model prose.
 */
const CODEX_ACTIVE_WRITER_ERROR = "already has an active writer";

/** True when a failed resume turn was refused only because another process writes the thread. */
export function codexResumeBlockedByWriter(
  stderrLines: string[],
  exitCode: number | null,
): boolean {
  if (exitCode === 0 || exitCode === null) return false;
  return stderrLines.some((line) => line.includes(CODEX_ACTIVE_WRITER_ERROR));
}

/** @deprecated Kept for existing consumers. Room sends never fork automatically. */
export const CODEX_FORKED_NOTICE =
  "【CodeShell】这条 Codex 会话正被另一个 Codex 进程打开（例如 Codex 桌面端），无法同时写入。" +
  "已复制出一个新会话（包含之前的全部上下文）继续这条消息，之后的消息也会在这个副本里进行；原会话不受影响。";

/**
 * Decide whether a finished codex turn needs a FALLBACK seal event so the room
 * UI doesn't hang on "working". Pure → unit-testable.
 *
 * The room is sealed (turn_end / error) the moment a `turn.completed` or
 * `turn.failed` JSON line arrives on stdout. But a codex process can die WITHOUT
 * emitting either — OOM-killed, segfaulted, or non-zero exit with output only
 * half-written — and then nothing tells the reducer the turn is over: the
 * progress card spins forever. This function returns the event the exit handler
 * must emit in that gap.
 *
 * Cases:
 *   - already sealed (turn JSON seen)        → null (don't double-seal)
 *   - user stopped the room                  → null (stop() tears down the UI)
 *   - a stderr error will be emitted          → null (that error seals the run)
 *   - otherwise (crash / silent exit)         → a turn_end so the UI settles.
 *     reason encodes how it ended for the transcript.
 */
export function sealEventOnExit(opts: {
  code: number | null;
  signal: NodeJS.Signals | null;
  turnSealed: boolean;
  stopping: boolean;
  hasStderrError: boolean;
}): ResidentAgentEvent | null {
  if (opts.turnSealed || opts.stopping || opts.hasStderrError) return null;
  const reason =
    opts.signal != null
      ? `killed:${opts.signal}`
      : opts.code && opts.code !== 0
        ? `exited:${opts.code}`
        : "completed";
  return { type: "turn_end", reason };
}

type CodexRoomAgentEvent =
  | ResidentAgentEvent
  | { type: "error"; error: string; reason: "thread_occupied"; diagnostic: string };

export interface CodexRoomAgentOptions {
  process: RoomProcessTransport;
  command: string; // e.g. "codex"
  cwd: string;
  permissionMode: RoomPermissionMode;
  model?: string;
  /** Resume an existing codex thread (across app restarts). */
  resumeThreadId?: string;
  onEvent: (event: CodexRoomAgentEvent) => void;
  /** Surfaced when codex mints/confirms its thread id, so the room can persist
   *  it for resume on the next turn / after restart. */
  onThreadId?: (threadId: string) => void;
  codexThreadWriter?: () => CodexThreadWriter;
  /** @deprecated Preserved for callers that supplied the old automatic-fork callback. */
  onFork?: (fromThreadId: string) => void;
}

/**
 * A codex-backed room agent. Unlike the claude resident process (one long-lived
 * stdin-fed process), codex `exec` runs ONE process per turn and the next turn
 * continues the conversation via `resume <thread_id>`. So `send()` spawns a
 * fresh `codex exec` each time, capturing the thread id from the first turn and
 * resuming it thereafter. Implements the same RoomAgent interface so RoomManager
 * treats it identically; it has no `respondControl` (codex has no per-tool
 * approval — the sandbox tier is the guardrail).
 */
export class CodexRoomAgent {
  private child?: ChildProcess;
  /** Last turn process, kept so stopAndWait() can prove it exited. */
  private lastChild?: ChildProcess;
  private threadId?: string;
  private started = false;

  constructor(private readonly opts: CodexRoomAgentOptions) {
    this.threadId = opts.resumeThreadId;
  }

  /** No persistent process to launch; a turn's process is spawned on send(). */
  start(): void {
    this.started = true;
  }

  send(text: string): boolean {
    if (!this.started) return false;
    if (this.child) return false; // a turn is already running; one turn at a time
    this.runTurn(text);
    return true;
  }

  private runTurn(text: string): void {
    let turnSealed = false; // This child owns only its own turn and callbacks.
    const resumedThread = this.threadId;
    let output = false;
    let unexpectedThread = false;
    let inputError: NodeJS.ErrnoException | undefined;
    let brokenInputTimer: ReturnType<typeof setTimeout> | undefined;
    let writerConflict = false;
    const args = codexArgsForTurn({
      mode: this.opts.permissionMode,
      cwd: this.opts.cwd,
      threadId: this.threadId,
      model: this.opts.model,
    });
    const writer = this.opts.codexThreadWriter?.();
    const spawnOptions: import("node:child_process").SpawnOptions = {
      cwd: this.opts.cwd,
      env: { ...process.env, PATH: pathWithCommonBins() },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    };
    const child = writer
      ? writer.launch(this.opts.command, args, spawnOptions, resumedThread)
      : this.opts.process.launch(this.opts.command, args, spawnOptions);
    this.child = child;
    this.lastChild = child;
    // Settle on `close` so trailing output is read, without waiting on grandchildren.
    this.opts.process.releaseStdioAfterExit(child);
    if (child.stdout) {
      const rl = createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        if (this.child !== child || unexpectedThread) return;
        // Capture the thread id (parseCodexJsonLine intentionally drops
        // thread.started — it's resume-control info, not a render event) so we
        // can resume on the next turn and persist it across restarts.
        output = true;
        const tid = extractThreadId(line);
        if (tid) {
          if (this.threadId && tid !== this.threadId) {
            unexpectedThread = true;
            this.opts.process.stop(child);
            return;
          }
          try {
            writer?.bind(tid);
          } catch (error) {
            unexpectedThread = true;
            turnSealed = true;
            this.opts.process.stop(child);
            this.opts.onEvent({
              type: "error",
              error: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          this.threadId = tid;
          this.opts.onThreadId?.(tid);
        }
        for (const ev of parseCodexJsonLine(line)) {
          // turn_end / error are the reducer's sealing events — once one fires
          // for this turn, the exit handler need not synthesize a fallback.
          if (ev.type === "turn_end" || ev.type === "error") turnSealed = true;
          this.opts.onEvent(ev);
        }
      });
    }
    // Accumulate stderr by LINE; only surface it as an error if the turn exits
    // non-zero (see codexStderrError). Per-chunk `/error/i` matching produced
    // spurious red errors from non-fatal warnings and could misjudge a line
    // split across chunks.
    const stderrLines: string[] = [];
    let stderrBudget = 800;
    if (child.stderr) {
      const errRl = createInterface({ input: child.stderr });
      errRl.on("line", (line) => {
        if (stderrBudget > 0) {
          stderrLines.push(line.slice(0, stderrBudget));
          stderrBudget -= line.length + 1;
        }
        // A diagnostic for the exact resumed thread is useful, but even
        // this refusal does not prove the Host can replay a handed-off input.
        if (!writerConflict && line.length <= 512) {
          const match =
            /^(?:ERROR (?:codex_core::session: Failed to create session: )?)?(?:thread-store conflict: )?thread ([a-zA-Z0-9_-]{1,128}) already has an active writer[.!]?$/.exec(
              line.trim(),
            );
          writerConflict = match !== null && match[1] === resumedThread;
        }
      });
    }
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.child = undefined;
      const isMissing = (err as NodeJS.ErrnoException).code === "ENOENT";
      turnSealed = true; // this error seals the run in the reducer
      this.opts.onEvent({
        type: "error",
        error: isMissing
          ? `未找到命令 "${this.opts.command}"。请先安装 Codex CLI 并确保它在 PATH 中。`
          : err.message,
      });
    });
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (this.child !== child || inputError) return;
      inputError = error;
      // Let an exiting process report its refusal before retiring a child
      // that closed stdin but keeps running. Until then it owns this turn.
      brokenInputTimer = setTimeout(() => {
        if (this.child === child) this.opts.process.stop(child);
      }, 100);
      brokenInputTimer.unref();
    });
    child.on("close", (code, signal) => {
      clearTimeout(brokenInputTimer);
      if (this.child !== child) return;
      this.child = undefined;
      if (unexpectedThread) {
        this.opts.onEvent({
          type: "error",
          error: "CLI 返回的线程与原会话不符，已停止此次运行。请核对原会话记录。",
        });
        return;
      }
      if (turnSealed) return;
      if (!output && resumedThread && code !== null && code !== 0 && writerConflict) {
        this.opts.onEvent({
          type: "error",
          reason: "thread_occupied",
          error:
            "原 Codex 会话正被另一个写入者占用，持有人未知。该输入已交给 CLI，但运行未完成。请在原窗口核对记录，等释放后再手动继续。",
          diagnostic: `Codex thread-store conflict: thread ${resumedThread} already has an active writer (exit ${code})`,
        });
        return;
      }
      // The turn's process is done; the room stays "running" (ready for the next
      // turn). We do NOT emit `exit` here — that would tear the room down in the
      // UI after every turn. turn.completed already produced a `turn_end`.
      // A non-zero exit whose error went only to stderr (no turn.failed JSON)
      // is surfaced now so the room shows *why* it failed.
      const stderrErr = codexStderrError(stderrLines, code);
      if (stderrErr || inputError || code === 0) {
        this.opts.onEvent({
          type: "error",
          error:
            stderrErr ??
            (inputError
              ? `Codex input pipe closed${inputError.code ? ` (${inputError.code})` : ""}`
              : "Codex 已退出，未报告此次运行完成。请核对原会话记录。"),
        });
        return;
      }
      // FALLBACK SEAL (#6): if the process died without ever sealing the turn
      // (no turn.completed / turn.failed JSON, no stderr error) and we didn't
      // stop it ourselves, the room UI would hang on "working" forever. Emit a
      // synthetic turn_end so the progress card settles.
      const seal = sealEventOnExit({
        code,
        signal,
        turnSealed,
        stopping: false,
        hasStderrError: false,
      });
      if (seal) this.opts.onEvent(seal);
    });
    // Register stdin's error owner before writing: early CLI exits fail writes
    // asynchronously even when end() itself returns successfully.
    child.stdin?.end(text);
  }

  /** The room is "running" once started — independent of whether a turn's
   *  process is currently alive (turns are ephemeral). */
  isRunning(): boolean {
    return this.started;
  }

  stop(): void {
    this.started = false;
    const child = this.child;
    this.child = undefined;
    if (child) this.opts.process.stop(child);
  }

  /** A turn's `codex exec` child may still be alive after turn_end was parsed. */
  isBusy(): boolean {
    return Boolean(this.child);
  }

  /** Stop, then resolve true only once the last turn process has exited. */
  stopAndWait(timeoutMs: number): Promise<boolean> {
    this.started = false;
    const child = this.child ?? this.lastChild;
    this.child = undefined;
    if (!child) return Promise.resolve(true);
    return this.opts.process.stopAndWait(child, timeoutMs);
  }
}
