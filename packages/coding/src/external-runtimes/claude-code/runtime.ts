import { claudeRepositoryArgs } from "../shared/repository-config.js";
import type { RuntimeCapabilities } from "../registry/descriptor.js";
/**
 * Claude Code as a CodeShell Agent Runtime.
 *
 * Drives `claude -p --output-format stream-json`, translates the stream into
 * `StreamEvent`, and wires the loopback MCP bridge so the model can reach
 * CodeShell tools mid-turn.
 *
 * Not an `LLMClientBase` (§6.1): Claude Code brings its own agent loop, tools and
 * permission layer. This sits beside the Engine.
 *
 * One structural difference from Codex worth stating plainly: Codex's app-server
 * is a long-lived process serving many turns, whereas `claude -p` is **one process
 * per turn**. Continuity therefore comes from `--resume <sessionId>`, using the id
 * learned from the first turn's `system/init` line — not from keeping a socket
 * open. That is why there is no `start()` here: the first `send()` IS the start.
 */
import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
} from "node:child_process";
import { createInterface } from "node:readline";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import { reportedTurnModel } from "../shared/turn-model.js";
import { ClaudeBackgroundTasks } from "./background-tasks.js";
import { ClaudeEventTranslator } from "./event-translator.js";
import { ClaudeResumeText } from "./resume-text.js";
import {
  claudeBridgeArgs,
  CLAUDE_MCP_SERVER_NAME,
  writeClaudeSystemPromptFile,
} from "./mcp-config.js";
import { OWN_PROCESS_GROUP, stopProcessGroup } from "../shared/process-group.js";
import { buildRuntimeSpawnEnv } from "../shared/spawn-env.js";
import {
  CLAUDE_PERMISSION_MODES,
  type ClaudePermissionMode,
  type ClaudePermissionPromptDecider,
} from "./permissions.js";
import type { McpBridgeHandle } from "../shared/mcp-bridge.js";
import type { ExternalHostMcpServer } from "../shared/host-mcp-servers.js";
import type { ExternalRuntimeTurnInput } from "../turn-input.js";
import { buildClaudeUserMessage } from "./user-message.js";
import { withoutInheritedClaudeEnv } from "./child-env.js";

export interface ClaudeRuntimeOptions {
  cwd: string;
  projectTrusted?: boolean;
  projectFolders?: readonly string[];
  /** CodeShell business session id — the authorization subject. */
  businessSessionId: string;
  bridge: McpBridgeHandle;
  /** CodeShell tool names the bridge exposes, for `--allowed-tools`. */
  exposedToolNames: readonly string[];
  /** Executable; defaults to `claude` on PATH. */
  command?: string;
  /** Login-shell executable search path from the desktop launcher. */
  searchPath?: string;
  environment?: NodeJS.ProcessEnv;
  assertLaunchCurrent?: () => void;
  /**
   * Host-owned launcher for each turn's process (a Desktop room records its
   * process ownership through it). It receives the same command, argv and
   * environment as the default `spawn` and must return a piped child. It keeps
   * `detached`: a stop signals the process group that gives the CLI.
   */
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  /** Extra args, inserted before the runtime's own. */
  extraArgs?: readonly string[];
  model?: string;
  /** Names to show for the models this CLI can report. */
  models?: readonly { id: string; label: string }[];
  /** Exact model IDs trusted by the built-in adapter for MCP image results. */
  builtinVisionModels?: readonly string[];
  resumeRuntimeSessionId?: string;
  initialContext?: string;
  /**
   * Stable host guidance, appended to Claude's system prompt on EVERY turn —
   * new and resumed alike, because each turn is a new process. Contrast
   * `initialContext`, a one-time transcript replay for a fresh conversation.
   */
  developerInstructions?: string;
  /**
   * `--permission-mode` for Claude's NATIVE tools. Derive it with
   * `claudePermissionModeFor`; see `permissions.ts` for why it is always sent.
   */
  permissionMode?: ClaudePermissionMode;
  /**
   * Plain name of the bridge tool that answers Claude's permission prompts
   * (`withClaudePermissionPrompt`). Qualified here as `mcp__<server>__<name>`.
   */
  permissionPromptTool?: string;
  serverName?: string;
  /** Host-owned stdio MCP servers declared beside the bridge; never pre-approved. */
  hostMcpServers?: readonly ExternalHostMcpServer[];
  /**
   * How long `interrupt()`/`close()` wait after SIGTERM before SIGKILL.
   * Defaults to {@link DEFAULT_INTERRUPT_GRACE_MS}.
   */
  interruptGraceMs?: number;
  log?: (event: string, data: Record<string, unknown>) => void;
}

/** SIGTERM grace before escalating to SIGKILL. */
export const DEFAULT_INTERRUPT_GRACE_MS = 3_000;
/**
 * Makes `claude -p` emit `system/session_state_changed` (idle / running /
 * requires_action). `idle` comes after the last `result` and after background
 * work the CLI waits on — the turn is over. Undocumented, so process exit stays
 * the fallback terminal for a CLI that ignores it.
 */
export const CLAUDE_SESSION_STATE_ENV = "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS";
/**
 * Bound on waiting for `close` once the process group is gone. Only a lost event
 * or an unrelated holder of its pipes needs it; the turn is settled regardless.
 */
const KILL_SETTLE_MS = 2_000;

/** One running `claude -p` process — and therefore one turn. */
interface ActiveTurn {
  readonly child: ChildProcessWithoutNullStreams;
  /** Resolves once the turn is terminal and its resources are released. */
  readonly settled: Promise<void>;
  /** Settle now, even without an `exit` event. Idempotent. */
  finish(code?: number | null, error?: Error): void;
  /** Set by interrupt()/close(): the exit was requested, not a failure. */
  interrupted: boolean;
  failure?: Error;
  stopping?: Promise<void>;
  /**
   * Terminal events of the latest `result`, published when the process ends.
   * A `result` does not end the process: the CLI first answers a queued
   * task-notification with a `result` of its own before it reads the submitted
   * message, and it stays alive after a `result` while a background shell
   * runs, working again when that shell completes. Publishing the first
   * `result` as the end of the turn dropped everything that followed.
   */
  held?: { events: StreamEvent[]; notificationOnly: boolean };
  background: ClaudeBackgroundTasks;
  terminal?: boolean;
  /** Once an input waits for an agent, let its final model continuation run through idle. */
  waitForAgent?: boolean;
  releaseWhenIdle?: boolean;
  sawSessionState?: boolean;
}

function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export interface ClaudeRuntimeHooks {
  onEvent?: (event: StreamEvent) => void;
  /**
   * Answer Claude's permission prompts for its NATIVE tools (Bash, Edit, …).
   * Wired by the session factory through the bridge's permission-prompt tool;
   * without it every native ask is denied. CodeShell Host Tools never reach it.
   */
  onClaudePermissionPrompt?: ClaudePermissionPromptDecider;
}

export interface ClaudeTurnHandle {
  readonly done: Promise<void>;
}

export class ClaudeCodeRuntime {
  negotiatedCapabilities?: RuntimeCapabilities;
  readonly kind = "claude-code" as const;
  private readonly log: (event: string, data: Record<string, unknown>) => void;
  private active?: ActiveTurn;
  /** Set while send() reads attachments, before `active` exists. */
  private preparing = false;
  private claudeSessionId?: string;
  private resuming: boolean;
  private reportedModel?: string;
  private closed = false;
  private firstTurn = true;
  private turnCount = 0;

  constructor(
    private readonly options: ClaudeRuntimeOptions,
    private readonly hooks: ClaudeRuntimeHooks = {},
  ) {
    // Typed, but also reachable from untyped callers: an unknown mode must not
    // reach the CLI, where e.g. `auto` would mean classifier auto-approval.
    if (
      options.permissionMode !== undefined &&
      !(CLAUDE_PERMISSION_MODES as readonly string[]).includes(options.permissionMode)
    ) {
      throw new Error(`Unsupported Claude permission mode: ${String(options.permissionMode)}`);
    }
    if (
      options.permissionPromptTool !== undefined &&
      !/^[A-Za-z][A-Za-z0-9_]*$/.test(options.permissionPromptTool)
    ) {
      throw new Error("permissionPromptTool must be a plain bridge tool name");
    }
    this.log = options.log ?? (() => {});
    this.claudeSessionId = options.resumeRuntimeSessionId;
    this.resuming = this.claudeSessionId !== undefined;
  }

  /** Claude session id, once the first turn has reported it. Resume key only. */
  get runtimeSessionId(): string | undefined {
    return this.claudeSessionId;
  }

  /** Process-local evidence only. The CLI itself owns the continuation. */
  get hasLiveBackgroundTask(): boolean {
    const turn = this.active;
    return !!turn && !turn.terminal && !turn.interrupted && turn.background.hasLiveBackgroundTask;
  }

  private resumeConfirmed = false;

  /** The print CLI has no startup handshake separate from the first resumed turn. */
  get continuation() {
    if (!this.claudeSessionId || !this.resuming) return undefined;
    return this.resumeConfirmed
      ? ("confirmed" as const)
      : ("pending_provider_confirmation" as const);
  }

  /** CLI-reported model, falling back to the requested model until reported. */
  get resolvedModel(): string | undefined {
    return this.reportedModel ?? this.options.model;
  }

  /**
   * Run one turn. Resolves when the process exits, which is also when the turn is
   * terminal — `claude -p` is one process per turn, and may emit more than one
   * `result` before it exits (see `ActiveTurn.held`).
   *
   * The prompt goes on **stdin**, not argv: `--mcp-config` is variadic, so a
   * positional prompt after it is swallowed as another config value (measured),
   * and a prompt on the command line would also be visible in `ps`.
   *
   * Every turn — text-only included — is ONE `--input-format stream-json` user
   * line, so image attachments ride as native content blocks. stdin is then
   * closed: `-p` runs that message to its result (tool calls included) and exits.
   */
  async send(
    input: ExternalRuntimeTurnInput,
    onEvent?: (event: StreamEvent) => void,
  ): Promise<ClaudeTurnHandle> {
    if (this.closed) throw new Error("ClaudeCodeRuntime is closed");
    if (this.active || this.preparing) throw new Error("a turn is already running");
    // Clear the last process's grants before even preparing the next input.
    this.negotiatedCapabilities = undefined;
    this.preparing = true;
    let message: Awaited<ReturnType<typeof buildClaudeUserMessage>>;
    try {
      const replayContext =
        this.firstTurn && !this.options.resumeRuntimeSessionId
          ? this.options.initialContext
          : undefined;
      message = await buildClaudeUserMessage(input, (text) =>
        replayContext
          ? `${replayContext}\n\n<current_user_request>\n${text}\n</current_user_request>`
          : text,
      );
    } finally {
      this.preparing = false;
    }
    if (this.closed) throw new Error("ClaudeCodeRuntime is closed");
    if (message.inlineImages > 0 || message.imageFallbacks.length > 0) {
      // Counts and reasons only: never image data or paths.
      this.log("claude.image_attachments", {
        inline: message.inlineImages,
        fallbacks: message.imageFallbacks.map((fallback) => fallback.reason),
      });
    }
    let waitingForAction = false;
    const turnNumber = ++this.turnCount;
    const translator = new ClaudeEventTranslator({
      sessionId: this.options.businessSessionId,
      codeshellServerName: this.options.serverName ?? CLAUDE_MCP_SERVER_NAME,
    });
    translator.beginTurn();

    const wiring = claudeBridgeArgs({
      bridge: this.options.bridge,
      exposedToolNames: this.options.exposedToolNames,
      ...(this.options.serverName ? { serverName: this.options.serverName } : {}),
      ...(this.options.hostMcpServers ? { hostMcpServers: this.options.hostMcpServers } : {}),
    });

    // Per turn: each `claude -p` is a new process, and `--resume` does not carry a
    // previous invocation's appended system prompt forward.
    const systemPrompt = this.options.developerInstructions?.trim()
      ? writeClaudeSystemPromptFile(this.options.developerInstructions)
      : undefined;
    const cleanupTurnFiles = (): void => {
      wiring.cleanup();
      systemPrompt?.cleanup();
    };

    const resumeId = this.claudeSessionId;
    // Each print process must establish its own identity and optional capabilities.
    this.resuming = resumeId !== undefined;
    this.resumeConfirmed = false;
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      // stream-json output requires --verbose; without it the CLI refuses.
      "--verbose",
      ...(this.options.model ? ["--model", this.options.model] : []),
      // Continuity across turns: a fresh process per turn means the session id is
      // the only thread of memory.
      ...(resumeId ? ["--resume", resumeId] : []),
      ...(systemPrompt ? ["--append-system-prompt-file", systemPrompt.path] : []),
      ...(this.options.permissionMode ? ["--permission-mode", this.options.permissionMode] : []),
      ...(this.options.permissionPromptTool
        ? [
            "--permission-prompt-tool",
            `mcp__${this.options.serverName ?? CLAUDE_MCP_SERVER_NAME}__${this.options.permissionPromptTool}`,
          ]
        : []),
      ...(this.options.extraArgs ?? []),
      ...wiring.args,
      ...claudeRepositoryArgs(this.options, this.options.environment),
    ];

    let child: ChildProcessWithoutNullStreams;
    try {
      this.options.assertLaunchCurrent?.();
      const launch: (command: string, argv: string[], options: SpawnOptions) => ChildProcess =
        this.options.spawnProcess ?? spawn;
      child = launch(this.options.command ?? "claude", args, {
        cwd: this.options.cwd,
        env: buildRuntimeSpawnEnv({
          base: withoutInheritedClaudeEnv({
            ...(this.options.environment ?? process.env),
            ...(this.options.searchPath ? { PATH: this.options.searchPath } : {}),
            // Ask the CLI for its own turn-over signal (see `onLine`'s idle).
            [CLAUDE_SESSION_STATE_ENV]: "1",
          }),
          bridgeToken: {
            name: this.options.bridge.tokenEnvVar,
            value: this.options.bridge.token,
          },
        }),
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        ...OWN_PROCESS_GROUP,
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      // A synchronous spawn failure never reaches the exit/error handlers below.
      cleanupTurnFiles();
      throw error;
    }

    child.stdout.setEncoding("utf8");
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let noted: string | undefined;
    const publish = (event: StreamEvent): void => {
      if (event.type === "turn_complete") {
        // Idle already closed the turn; never report a second terminal.
        if (active.terminal) return this.log("claude.terminal_after_idle", {});
        active.terminal = true;
        if (active.interrupted) event = { type: "turn_complete", reason: "aborted_streaming" };
      }
      this.emit(event.type === "stream_request_start" ? { ...event, turnNumber } : event, onEvent);
      if (
        event.type === "stream_request_start" &&
        this.resolvedModel &&
        noted !== this.resolvedModel
      ) {
        noted = this.resolvedModel;
        this.emit(reportedTurnModel(noted, this.options.models), onEvent);
      }
    };
    const resumeText = new ClaudeResumeText(resumeId ? "resume" : "live");
    let idle = false;
    let exited = false;
    let drainTimer: NodeJS.Timeout | undefined;
    // A helper can inherit the pipes and outlive the print process. Once both
    // idle and exit have arrived, give already buffered output a short drain.
    const drainAfterExit = () => {
      if (!idle || !exited || finished || drainTimer) return;
      drainTimer = setTimeout(() => {
        active.finish(child.exitCode);
        child.stdout.destroy();
        child.stderr.destroy();
      }, 250);
    };
    lines.on("line", (line) => {
      if (active.terminal) return;
      const { type, state, system, events, notificationOnly, resumeMismatch, root, resultText } =
        this.onLine(line, translator, resumeText);
      if (resumeMismatch) {
        active.held = undefined;
        publish({ type: "error", error: "Claude did not confirm the requested session" });
        publish({ type: "turn_complete", reason: "replay_incomplete" });
        active.stopping ??= this.terminate(active);
        return;
      }
      if (state) active.sawSessionState = true;
      if (state === "requires_action" && !waitingForAction) {
        waitingForAction = true;
        publish({
          type: "runtime_thread_status",
          provider: "claude-code",
          status: "waiting_input",
        });
      } else if (state === "running" && waitingForAction) {
        waitingForAction = false;
        publish({ type: "runtime_thread_status", provider: "claude-code", status: "active" });
      }
      if (system && active.background.observe(system)) {
        if (active.background.needsContinuation) active.waitForAgent = true;
        const update = active.background.display(!!active.held);
        if (update) publish(update);
        this.releaseWhenReady(active);
        return;
      }
      if (state === "idle") {
        // The CLI's authoritative turn-over signal: no further `result` and no
        // background wake follow, so the held result is final. The process is
        // still settled on `exit` (it flushes before quitting).
        for (const event of active.held?.events ?? []) publish(event);
        active.held = undefined;
        idle = true;
        drainAfterExit();
        return;
      }
      const terminalIndex = events.findIndex((event) => event.type === "turn_complete");
      const terminal = events[terminalIndex];
      if (terminal?.type === "turn_complete") {
        if ((!resumeId || this.resumeConfirmed) && !notificationOnly) {
          for (const piece of resumeText.take(
            true,
            terminal.reason === "completed" ? resultText : undefined,
          ))
            publish({ type: "text_delta", ...piece });
          if (terminal.reason === "completed") {
            // The root result can substitute for missing text only before any
            // assistant output has been delivered. It often covers only the
            // final model message, so never append it to an existing prefix.
            if (!resumeText.hasPublished && resultText) {
              events.unshift({ type: "text_delta", text: resultText });
            } else if (resumeText.incomplete) {
              events[terminalIndex] = { type: "turn_complete", reason: "replay_incomplete" };
            }
          }
        }
        if (terminal.reason === "model_error") {
          active.held = undefined;
          for (const event of events) publish(event);
          return;
        }
        active.held = { events, notificationOnly: notificationOnly === true };
        const update = active.background.display(true);
        if (update) publish(update);
        this.releaseWhenReady(active);
        return;
      }
      const activity = root && (type === "stream_event" || type === "assistant" || type === "user");
      // Model or tool activity after a `result`: that result was not the end.
      if (active.held && !root) return;
      if (active.held && activity) {
        active.held = undefined;
        const update = active.background.display(false);
        if (update) publish(update);
        translator.reopenTurn();
        this.log("claude.result_superseded", {});
      }
      for (const event of events) {
        if (event.type === "text_delta") continue;
        publish(event);
      }
      if (!resumeId || this.resumeConfirmed)
        for (const piece of resumeText.take()) publish({ type: "text_delta", ...piece });
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const trimmed = chunk.trim();
      if (trimmed) this.log("claude.stderr", { bytes: trimmed.length });
    });

    this.firstTurn = false;
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => (resolveSettled = resolve));
    let finished = false;
    let inputMayHaveReachedCli = false;
    const active: ActiveTurn = {
      child,
      settled,
      interrupted: false,
      background: new ClaudeBackgroundTasks(),
      finish: (code, error) => {
        if (finished) return;
        finished = true;
        clearTimeout(drainTimer);
        lines.close();
        // Clean up the config file that carried the bearer token, and the
        // system-prompt file.
        cleanupTurnFiles();
        if (this.active === active) this.active = undefined;
        if (!active.sawSessionState) this.log("claude.session_state_unavailable", {});
        for (const event of active.held?.events ?? []) publish(event);
        active.held = undefined;
        if (!active.terminal) {
          if (active.interrupted) {
            // A stop the user asked for is not a model failure. Same terminal
            // reason Codex reports for an interrupted turn.
            this.emit({ type: "turn_complete", reason: "aborted_streaming" }, onEvent);
          } else {
            const detail =
              (error ?? active.failure)?.message ??
              `Claude Code exited without a terminal result (code ${code ?? "unknown"})`;
            this.emit({ type: "error", error: detail }, onEvent);
            this.emit(
              {
                type: "turn_complete",
                reason: inputMayHaveReachedCli ? "replay_incomplete" : "model_error",
              },
              onEvent,
            );
          }
        }
        resolveSettled();
      },
    };
    this.active = active;
    child.once("exit", () => {
      exited = true;
      drainAfterExit();
    });
    child.once("close", (code) => active.finish(code));
    child.once("error", (error) => {
      this.log("claude.spawn_failed", { error: error.message.slice(0, 200) });
      active.finish(undefined, error);
    });
    // ChildProcess's error event does not own stdin's asynchronous EPIPE. Keep
    // this listener after exit too: buffered writes can fail during teardown.
    child.stdin.on("error", (error) => {
      if (finished) return;
      active.failure ??= new Error(`Claude Code input pipe closed: ${error.message}`);
      // Reap even a CLI that ignores SIGTERM before releasing the transport.
      active.stopping ??= this.terminate(active);
    });
    // Withhold the final JSON brace as well as the newline. A failed prefix
    // write cannot deliver a parseable user frame, even to an EOF-tolerant reader.
    // Once the suffix is attempted, a pipe error cannot prove non-delivery.
    const suffixStart = message.line.length - "}\n".length;
    child.stdin.write(message.line.slice(0, suffixStart), (error) => {
      if (error || finished || active.stopping) return;
      inputMayHaveReachedCli = true;
      child.stdin.end(message.line.slice(suffixStart));
    });

    return { done: settled };
  }

  private onLine(
    line: string,
    translator: ClaudeEventTranslator,
    resumeText?: ClaudeResumeText,
  ): {
    type?: unknown;
    state?: string;
    system?: Record<string, unknown>;
    notificationOnly?: boolean;
    resumeMismatch?: boolean;
    root?: boolean;
    resultText?: string;
    events: StreamEvent[];
  } {
    if (!line.trim()) return { events: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // The CLI may print non-JSON diagnostics; one bad line is not fatal.
      this.log("claude.unparsable_line", { bytes: line.length });
      return { events: [] };
    }
    // Capture identity before publishing terminal output so post-turn work sees
    // the model this process actually used, including aliases resolved by Claude.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const message = parsed as Record<string, any>;
      if (
        this.continuation === "pending_provider_confirmation" &&
        message.parent_tool_use_id != null
      )
        return { events: [] };
      // Sub-agent assistant output can name a different model from the root CLI.
      if (message.parent_tool_use_id == null) {
        if (
          this.continuation === "pending_provider_confirmation" &&
          typeof message.session_id === "string" &&
          ((message.type === "system" && message.subtype === "init") || message.type === "result")
        ) {
          if (message.session_id !== this.claudeSessionId)
            return { events: [], resumeMismatch: true };
          this.resumeConfirmed = true;
          if (message.type === "result") translator.runtimeSessionId = this.claudeSessionId;
        }
        if (this.continuation === "pending_provider_confirmation") {
          if (message.session_id === this.claudeSessionId) resumeText?.observe(message);
          return { events: [] };
        }
        if (
          this.resuming &&
          typeof message.session_id === "string" &&
          message.session_id !== this.claudeSessionId
        )
          return { events: [] };
        if (resumeText && !resumeText.observe(message)) return { events: [] };
        if (message.type === "system" && message.subtype === "init") {
          const declared = message.capabilities as Record<string, unknown> | undefined;
          const previous = this.negotiatedCapabilities;
          let images = declared?.toolResultImages;
          // --model aliases can resolve to versioned IDs. For a CLI-selected
          // default use only this root init, never a previous or assistant model.
          if (
            images === undefined &&
            (declared === undefined ||
              (declared && typeof declared === "object" && !Array.isArray(declared))) &&
            typeof message.session_id === "string" &&
            message.session_id.trim() &&
            (!this.claudeSessionId || message.session_id === this.claudeSessionId) &&
            this.options.builtinVisionModels?.includes(this.options.model ?? message.model)
          )
            images = true;
          this.negotiatedCapabilities = {
            ...previous,
            ...(typeof images === "boolean" && {
              toolResultImages: images && previous?.toolResultImages !== false,
            }),
            ...(typeof declared?.releaseIdle === "boolean" && {
              releaseIdle: declared.releaseIdle && previous?.releaseIdle !== false,
            }),
          };
        }

        const model =
          message.type === "system" && message.subtype === "init"
            ? message.model
            : message.type === "assistant"
              ? message.message?.model
              : message.type === "stream_event" && message.event?.type === "message_start"
                ? message.event.message?.model
                : undefined;
        if (typeof model === "string") {
          const identity = model.trim();
          if (identity && identity !== "<synthetic>") this.reportedModel = identity;
        }
      }
    }
    const record = parsed as Record<string, unknown> | null;
    if (
      record?.type === "system" &&
      record.parent_tool_use_id == null &&
      (record.session_id === undefined ||
        (translator.runtimeSessionId && record.session_id === translator.runtimeSessionId))
    ) {
      if (record.subtype === "session_state_changed" && typeof record.state === "string")
        return { type: "system", state: record.state, events: [] };
      if (
        record.subtype === "background_tasks_changed" ||
        record.subtype === "task_started" ||
        record.subtype === "task_updated" ||
        record.subtype === "task_notification"
      )
        return { type: "system", system: record, events: [] };
    }
    const events = translator.translate(parsed);
    if (!this.claudeSessionId && translator.runtimeSessionId) {
      this.claudeSessionId = translator.runtimeSessionId;
      this.log("claude.session_started", {
        businessSessionId: this.options.businessSessionId,
        runtimeSessionIdPrefix: this.claudeSessionId.slice(0, 8),
      });
    }
    const usage = record?.usage as Record<string, unknown> | undefined;
    // A resumed CLI may drain a queued task notification before reading our input.
    const notificationOnly =
      record?.type === "result" &&
      record.subtype === "success" &&
      usage?.input_tokens === 0 &&
      usage.output_tokens === 0 &&
      !usage.cache_read_input_tokens &&
      !usage.cache_creation_input_tokens;
    const root = record?.parent_tool_use_id == null;
    const resultText =
      (!this.resuming || this.resumeConfirmed) &&
      root &&
      record?.type === "result" &&
      typeof record.result === "string"
        ? record.result
        : undefined;
    return { type: record?.type, events, notificationOnly, root, resultText };
  }

  private canRelease(active: ActiveTurn): boolean {
    return (
      !!active.held &&
      !active.held.notificationOnly &&
      active.background.shellOnly &&
      !active.waitForAgent
    );
  }

  private releaseWhenReady(active: ActiveTurn): void {
    if (active.releaseWhenIdle && this.canRelease(active))
      active.stopping ??= this.terminate(active);
  }

  /** A shell-only CLI after its result can yield to queued input. A subagent owns its process through its final reply. */
  async releaseIdle(sticky = false): Promise<boolean> {
    const active = this.active;
    if (!active) return false;
    if (sticky) active.releaseWhenIdle = true;
    if (!this.canRelease(active)) return false;
    active.stopping ??= this.terminate(active);
    await active.stopping;
    return true;
  }

  private emit(event: StreamEvent, onEvent?: (event: StreamEvent) => void): void {
    try {
      (onEvent ?? this.hooks.onEvent)?.(event);
    } catch (error) {
      this.log("claude.event_handler_failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  /**
   * Interrupt the active turn and wait until its process is gone.
   *
   * `claude -p` has no interrupt RPC, so this is a signal: SIGTERM, then SIGKILL
   * after the grace period. Returning while the process still runs would let a
   * CLI that ignores SIGTERM keep working — and keep the turn pending — after
   * the host believes it stopped. The turn settles with `aborted_streaming`.
   *
   * As with Codex, it cannot retract side effects already dispatched — it only
   * stops further steps.
   */
  async interrupt(): Promise<void> {
    const active = this.active;
    if (!active) return;
    active.interrupted = true;
    active.stopping ??= this.terminate(active);
    await active.stopping;
  }

  private async terminate(active: ActiveTurn): Promise<void> {
    await stopProcessGroup(
      active.child,
      this.options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS,
    );
    if (await settlesWithin(active.settled, KILL_SETTLE_MS)) return;
    // No `exit` event even after SIGKILL (or the spawn never produced a process).
    // Settle the turn anyway so neither the caller nor the session hangs.
    this.log("claude.exit_not_observed", {});
    active.finish(null);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.interrupt();
  }

  /** Start a fresh conversation on the next `send()`, discarding resume state. */
  resetConversation(): void {
    this.claudeSessionId = undefined;
    this.turnCount = 0;
    this.resumeConfirmed = false;
  }
}
