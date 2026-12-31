/**
 * Tool executor — orchestrates permission checks, hooks, and execution.
 */

import { toolsWithHostApproval } from "./host-mcp-servers.js";
import { setMaxListeners } from "node:events";
import { randomUUID } from "node:crypto";
import { recordModelTraceEvent } from "../model-traces/context.js";
import { resolve as resolvePath, isAbsolute as isAbsolutePath } from "node:path";
import type {
  ToolCall,
  ToolResult,
  PermissionDecision,
  RegisteredTool,
  ToolPathPolicy,
  ToolPathPolicyOperation,
} from "../types.js";
import { isMcpToolNameAllowed, isRegisteredMcpToolAllowed } from "./mcp-tool-policy.js";
import type { HookRegistry } from "../hooks/registry.js";
import { ToolRegistry } from "./registry.js";
import { ToolTiming } from "./tool-timing.js";
import { isDeepStrictEqual } from "node:util";
import { gitReads } from "./bash-safety.js";
import { PermissionClassifier, classifyBashCommand, lacksSandbox } from "./permission.js";
import { isProjectTrusted } from "../settings/project-trust.js";
import { repositoryStartsPrograms } from "../workspace/repository-git.js";
import { ToolNotFoundError } from "../exceptions.js";
import { logger as rootLogger, getCurrentSid } from "../logging/logger.js";
import { recordToolCall, recordToolResult } from "../logging/session-recorder.js";
import { validateToolArgs, validateToolArgsStrict } from "./validation.js";
import { MAX_CLIENT_TOOL_ARG_BYTES, publicToolJson } from "./portable-tool-data.js";
import type { ToolContext } from "./context.js";
import { rememberBoundToolResult } from "./bound-tool-result.js";
import type { InvestigationGuard } from "./investigation-guard.js";
import type { TaskGuard } from "./task-guard.js";
import { PLAN_MODE_ALLOWED_TOOLS } from "./plan-mode-allowlist.js";
import {
  attachFinalWritePathSnapshot,
  enforcePathPolicyWithApproval,
  type PathOperation,
} from "./path-policy.js";
import { COMPLETE_GOAL_TOOL_NAME } from "./builtin/complete-goal.js";
import { CANCEL_GOAL_TOOL_NAME } from "./builtin/cancel-goal.js";
import { toolResultDisplayText } from "./tool-result-redaction.js";

type Logger = typeof rootLogger;

const PERMISSION_DECISION_RANK: Record<PermissionDecision, number> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

// Permission hooks may only keep or tighten the current decision. The merge
// order is deny > ask > allow, so classifier deny/rules stay hard-deny even if
// a hook asks the user for confirmation.
function clampHookDecision(
  classifier: PermissionDecision,
  hook: PermissionDecision | undefined,
): { decision: PermissionDecision; rejectedUpgrade: boolean } {
  if (!hook) return { decision: classifier, rejectedUpgrade: false };
  if (PERMISSION_DECISION_RANK[hook] < PERMISSION_DECISION_RANK[classifier]) {
    return { decision: classifier, rejectedUpgrade: true };
  }
  return { decision: hook, rejectedUpgrade: false };
}

function permissionAskReason(
  preHookMessages: string[] | undefined,
  permissionHookMessages: string[] | undefined,
  origin?: string,
): string | undefined {
  const parts = origin ? [origin] : [];
  if (preHookMessages?.length) {
    parts.push(`pre_tool_use:\n${preHookMessages.join("\n")}`);
  }
  if (permissionHookMessages?.length) {
    parts.push(`on_permission_check:\n${permissionHookMessages.join("\n")}`);
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

const REPOSITORY_PROGRAMS_NOTICE =
  "This folder's own Git configuration runs programs, which this command would start. The project is not trusted.";

function planModeBlockedError(toolName: string): string {
  return `Plan mode: ${toolName} is blocked. Only read-only tools (Read, Glob, Grep, WebSearch, WebFetch, Bash read-only) are allowed. You MUST output your plan as text in the conversation instead. Do NOT retry this tool call.`;
}

export class ToolExecutor {
  private signal?: AbortSignal;
  /** Per-Engine ToolContext injected for every tool call. */
  private toolCtx?: ToolContext;
  /**
   * Turn-scoped logger set by TurnLoop at the top of each iteration.
   * Falls back to the root logger so executor calls outside the turn loop
   * (tests, ad-hoc tool runs) still write log lines, just without turn tags.
   */
  private log: Logger = rootLogger;
  private guard?: InvestigationGuard;
  private taskGuard?: TaskGuard;
  private parentTraceEventId?: string;
  private completionObservers = new Set<
    (toolCallId: string, isError: boolean, pending?: Promise<void>) => void | Promise<void>
  >();

  constructor(
    private readonly registry: ToolRegistry,
    private readonly permission: PermissionClassifier,
    private readonly hooks: HookRegistry,
    private readonly unresolvedToolUses: readonly ToolCall[] = [],
  ) {}

  /** Trusted execution observers run after all tool hooks, including on failure. */
  observeCompletion(
    observer: (
      toolCallId: string,
      isError: boolean,
      pending?: Promise<void>,
    ) => void | Promise<void>,
  ): () => void {
    this.completionObservers.add(observer);
    return () => {
      this.completionObservers.delete(observer);
    };
  }

  setInvestigationGuard(guard: InvestigationGuard | undefined): void {
    this.guard = guard;
  }

  getInvestigationGuard(): InvestigationGuard | undefined {
    return this.guard;
  }

  setTaskGuard(guard: TaskGuard | undefined): void {
    this.taskGuard = guard;
  }

  getTaskGuard(): TaskGuard | undefined {
    return this.taskGuard;
  }

  /** Set the abort signal for cascading cancellation. */
  setSignal(signal?: AbortSignal): void {
    this.signal = signal;
    // Each parallel tool call attaches its own `abort` listener to this
    // session-wide signal (registry.ts:115). With 11+ concurrent tools —
    // common when an Agent subagent fans out reads — Node's default
    // limit of 10 fires a MaxListenersExceededWarning. The listeners are
    // removed correctly in finally blocks; raise the ceiling to silence
    // the noise without masking real leaks.
    if (signal) setMaxListeners(50, signal);
  }

  /** Set the per-Engine ToolContext (askUser, llmConfig, modelPool, etc.). */
  setContext(ctx: ToolContext | undefined): void {
    this.toolCtx = ctx;
  }

  /** Inject a turn-scoped logger so tool-execution lines carry turn/turnId. */
  setLogger(log: Logger): void {
    this.log = log;
    this.permission.setLogger(log);
  }

  /** History metadata belongs to the installed implementation, never the wire definition. */
  presentationOf(toolName: string) {
    return this.registry.getTool(toolName)?.presentation;
  }

  /** Check if a tool is safe for concurrent execution (read-only). */
  isConcurrencySafe(toolName: string): boolean {
    const tool = this.registry.getTool(toolName);
    return tool?.isConcurrencySafe ?? false;
  }

  /** True when this tool still runs after a committed reply in the same batch. */
  runsAfterCommittedReply(toolName: string): boolean {
    return this.registry.getTool(toolName)?.runsAfterCommittedReply === true;
  }

  async executeSingle(
    callIn: ToolCall,
    constraint?: { pinnedInput?: string; assertAuthorized?: () => void; origin?: string },
    batchTiming?: ToolTiming,
  ): Promise<ToolResult> {
    const timing = batchTiming ?? new ToolTiming(callIn);
    timing.mark("dequeuedAt");
    const id = randomUUID();
    const startedAt = Date.now();
    let effectiveInput = callIn.args;
    const event = () => ({
      id,
      kind: "tool" as const,
      name: callIn.toolName,
      startedAt,
      parentId: this.parentTraceEventId,
      input: { toolCallId: callIn.id, args: effectiveInput },
    });
    recordModelTraceEvent({ ...event(), status: "running", first: true });
    // A running handler owns its completion observers even if the enclosing
    // run is disposed before the handler has finished cancelling.
    const observers = [...this.completionObservers];
    let isError = true;
    let pending: Promise<void> | undefined;
    try {
      const result = await this.executeSingleAuthorized(callIn, constraint, {
        id,
        timing,
        onPending: (settled) => {
          pending = settled;
        },
        onEffectiveInput: (args) => {
          effectiveInput = args;
          recordModelTraceEvent({ ...event(), status: "running" });
        },
      });
      isError = result.isError === true;
      if (this.signal?.aborted) timing.settle("cancelled");
      else timing.settleResult(isError);
      recordModelTraceEvent({
        ...event(),
        endedAt: Date.now(),
        status: this.signal?.aborted ? "cancelled" : result.isError ? "failed" : "completed",
        output: toolResultDisplayText(result),
        ...(result.sensitive ? { outputState: "redacted" as const } : {}),
        error: result.error,
      });
      if (result.isError) await this.toolCtx?.operations?.onToolFailure?.();
      return result;
    } catch (error) {
      timing.settle(this.signal?.aborted ? "cancelled" : "failed");
      recordModelTraceEvent({
        ...event(),
        endedAt: Date.now(),
        status: this.signal?.aborted ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      await this.toolCtx?.operations?.onToolFailure?.();
      throw error;
    } finally {
      for (const observer of observers) {
        try {
          await observer(callIn.id, isError, pending);
        } catch (error) {
          this.log.warn("tool.completion_observer_failed", {
            toolCallId: callIn.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (!batchTiming) timing.report();
    }
  }

  private enforceArgumentPolicy(call: ToolCall): ToolResult | undefined {
    if (
      (call.toolName === COMPLETE_GOAL_TOOL_NAME || call.toolName === CANCEL_GOAL_TOOL_NAME) &&
      (this.toolCtx?.hasActiveGoal?.() ?? this.toolCtx?.toolVisibility?.hasGoal) !== true
    ) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool ${call.toolName} is only available while an active goal is present. Do NOT retry this tool call unless a goal is active.`,
        isError: true,
      };
    }
    if (call.toolName === CANCEL_GOAL_TOOL_NAME && call.args.confirm !== true) {
      return {
        id: call.id,
        toolName: call.toolName,
        isError: true,
        error:
          "cancel_goal ignored: confirm must remain true after hooks and approval. The goal was not cancelled.",
      };
    }
    if (this.toolCtx?.validateToolArguments) {
      let error: string | undefined;
      try {
        error = this.toolCtx.validateToolArguments(call.toolName, call.args);
      } catch {
        error = "Host tool argument policy is unavailable. Do NOT retry this tool call.";
      }
      if (error) return { id: call.id, toolName: call.toolName, error, isError: true };
    }
    // Same gate for MCP tools: the registry is worker-shared, so it can hold
    // tools from servers OTHER sessions enabled. Visibility filtering hides
    // them from this session's tool list; this rejects a direct call anyway.
    if (this.toolCtx?.allowedMcpServers) {
      const allowed = this.toolCtx.allowedMcpServers;
      const reg = this.registry.getTool(call.toolName) as {
        source?: string;
        serverName?: string;
        mcpToolName?: string;
      } | null;
      if (reg?.source === "mcp" && !allowed.has(reg.serverName ?? "")) {
        return {
          id: call.id,
          toolName: call.toolName,
          error: `Tool ${call.toolName} belongs to an MCP server that is not enabled for this project. Do NOT retry this tool call.`,
          isError: true,
        };
      }
      if (
        reg?.source === "mcp" &&
        !isRegisteredMcpToolAllowed(
          {
            source: "mcp",
            serverName: reg.serverName,
            mcpToolName: reg.mcpToolName,
          },
          this.toolCtx.mcpToolPolicies,
        )
      ) {
        return {
          id: call.id,
          toolName: call.toolName,
          error: `MCP tool "${reg.mcpToolName ?? call.toolName}" is disabled by this project's tool policy. Do NOT retry this tool call.`,
          isError: true,
        };
      }
      // The generic MCP builtins (MCPTool / ReadMcpResource) take the target
      // server as an ARGUMENT and call MCPManager directly, so the source==="mcp"
      // check above can't see them — without this a session could invoke a tool
      // or read a resource on a server only ANOTHER session enabled. Gate on the
      // server arg. ListMcpResources has an optional server filter and would
      // otherwise enumerate every connected server's resources. Its trusted
      // allowlist is injected after hooks, before permission classification.
      if (call.toolName === "MCPTool" || call.toolName === "ReadMcpResource") {
        const server = String((call.args as Record<string, unknown>).server ?? "");
        const discovery =
          call.toolName === "MCPTool" &&
          this.toolCtx.configuredMcpTools !== undefined &&
          call.args.tool === undefined;
        if (!allowed.has(server) && !(discovery && call.args.server === undefined)) {
          return {
            id: call.id,
            toolName: call.toolName,
            error: `MCP server "${server}" is not enabled for this project. Do NOT retry this tool call.`,
            isError: true,
          };
        }
        if (call.toolName === "MCPTool" && !discovery) {
          const tool = String((call.args as Record<string, unknown>).tool ?? "");
          if (!isMcpToolNameAllowed(this.toolCtx.mcpToolPolicies, server, tool)) {
            return {
              id: call.id,
              toolName: call.toolName,
              error: `MCP tool "${tool}" is disabled by this project's tool policy. Do NOT retry this tool call.`,
              isError: true,
            };
          }
        }
      } else if (call.toolName === "ListMcpResources") {
        const server = String((call.args as Record<string, unknown>).server ?? "");
        if (server && !allowed.has(server)) {
          return {
            id: call.id,
            toolName: call.toolName,
            error: `MCP server "${server}" is not enabled for this project. Do NOT retry this tool call.`,
            isError: true,
          };
        }
      }
    }
    // 0. Plan mode: only allow read-only tools — no file writes at all
    if (this.toolCtx?.planMode) {
      // Shared with engine.ts's tool-visibility filter so the set the model
      // SEES and the set the executor RUNS can't drift (they had).
      // Bash is in the allow-list so the model can SEE it for read-only probing,
      // but membership alone must NOT grant write access: a Bash command that
      // modifies files (echo >, sed -i, mv, ...) has to be blocked here too, or it
      // would slip past plan mode into the normal permission flow (where the user
      // could approve it) AND leave no diff, since it never touches Write/Edit.
      const allowed = PLAN_MODE_ALLOWED_TOOLS.has(call.toolName);
      // Defer to the canonical shell classifier (the same one the permission
      // flow uses) instead of a second hand-rolled allowlist that drifted and
      // let find -delete / awk system() / process substitution / git difftool
      // through. Plan mode is strictly read-only, so ONLY "safe-read" passes —
      // safe-write (mkdir/touch/cp), unsafe, and dangerous are all blocked.
      const bashWrite =
        call.toolName === "Bash" &&
        classifyBashCommand(String(call.args.command ?? "")) !== "safe-read";
      if (!allowed || bashWrite) {
        return {
          id: call.id,
          toolName: call.toolName,
          error:
            allowed && bashWrite
              ? `Plan mode is read-only: this Bash command changes something, or could not be recognized as only reading. To look around, use Read, Grep, Glob or a plain command such as ls or git log. Present your plan as text. ExitPlanMode ends only temporary planning. Only the user can lift a session restriction. Do NOT retry this command in plan mode.`
              : planModeBlockedError(call.toolName),
          isError: true,
        };
      }
    }

    return undefined;
  }

  /** Whether a command that only reads would have Git start programs of an untrusted repository. */
  private async startsRepositoryPrograms(call: ToolCall): Promise<boolean> {
    const cwd = this.toolCtx?.cwd ?? process.cwd();
    if (call.toolName !== "Bash" || isProjectTrusted(cwd, this.toolCtx?.projectTrusted))
      return false;
    const reads = gitReads(String(call.args.command ?? ""));
    return reads.length > 0 && (await repositoryStartsPrograms(cwd, reads));
  }

  private async executeSingleAuthorized(
    callIn: ToolCall,
    constraint:
      | { pinnedInput?: string; assertAuthorized?: () => void; origin?: string }
      | undefined,
    trace: {
      id: string;
      timing: ToolTiming;
      onPending: (settled: Promise<void>) => void;
      onEffectiveInput: (args: ToolCall["args"]) => void;
    },
  ): Promise<ToolResult> {
    // Local `call` so we can rewrite args via pre_tool_use updatedInput
    // without mutating the caller's object.
    let call: ToolCall = callIn;
    // 0. Abort fast-path: if the run signal is already aborted, return a
    // synthetic error result WITHOUT running pre_tool_use hooks, the
    // permission classifier, or the handler. registry.executeTool also checks
    // abort, but only after this method has paid for all the per-tool
    // hook/permission round-trips. For an aborted sub-agent whose turn queued
    // a batch of tools (e.g. 10 Reads), this collapses the whole batch
    // instantly instead of round-tripping each one — part of the sub-agent
    // leak fix that keeps an aborted child from burning work post-abort.
    if (this.signal?.aborted) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool aborted before execution: ${call.toolName}`,
        isError: true,
      };
    }
    if (call.invalidArguments) {
      return {
        id: call.id,
        toolName: call.toolName,
        error:
          "Invalid tool arguments: the model response was not a complete JSON object. The tool was not executed. Resubmit the tool call with valid JSON and all required arguments.",
        isError: true,
      };
    }
    this.toolCtx?.refreshRunToolEligibility?.();
    if (this.toolCtx?.allowedToolNames && !this.toolCtx.allowedToolNames.has(call.toolName)) {
      return {
        id: call.id,
        toolName: call.toolName,
        // Plan mode also narrows the allowed set; keep its actionable refusal.
        error:
          this.toolCtx.planMode && !PLAN_MODE_ALLOWED_TOOLS.has(call.toolName)
            ? planModeBlockedError(call.toolName)
            : `Tool ${call.toolName} is not allowed by this run profile. Do NOT retry this tool call.`,
        isError: true,
      };
    }
    const surface = this.toolCtx?.runToolSurface;
    if (surface && !surface.isEligible(call.toolName)) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool ${call.toolName} is not available in the current session context. Do NOT retry unless the relevant context changes.`,
        isError: true,
      };
    }
    // Discovery is append-only; current eligibility and all authority gates still apply.
    // Bound implementation calls retain authority gates but need no model discovery.
    if (surface && !constraint && !surface.isCallable(call.toolName)) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool ${call.toolName} is available but not loaded. Use ToolSearch with query "select:${call.toolName}" first.`,
        isError: true,
      };
    }
    // 0. Capability override: a builtin the project marked `off` is HIDDEN from
    // the model's tool list (engine.ts applyBuiltinOverrideVisibility), but the
    // model can still NAME it (hallucination, or a remembered earlier turn). The
    // registry still holds the tool, so without a gate here it would execute.
    // Reject it the same way plan mode rejects a disallowed tool — return an
    // error result, never run the handler.
    if (this.toolCtx?.disabledBuiltins?.has(call.toolName)) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool ${call.toolName} is disabled by this project's capability override and cannot be used. Do NOT retry this tool call.`,
        isError: true,
      };
    }
    const visibilityGuard = this.registry.getAvailabilityGuard(call.toolName);
    if (
      visibilityGuard &&
      this.toolCtx?.toolVisibility &&
      !visibilityGuard(this.toolCtx.toolVisibility)
    ) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool ${call.toolName} is not available in the current session context. Do NOT retry this tool call unless the relevant context changes.`,
        isError: true,
      };
    }
    const argumentPolicyError = this.enforceArgumentPolicy(call);
    if (argumentPolicyError) return argumentPolicyError;

    // 0.5. Validate tool args
    const toolDef = this.registry.getTool(call.toolName);
    const clientHosted = toolDef?.clientHosted;
    const validateInput = (args: Record<string, unknown>) => {
      if (!toolDef?.inputSchema) return null;
      if (!clientHosted) return validateToolArgs(call.toolName, args, toolDef.inputSchema);
      return publicToolJson(args, MAX_CLIENT_TOOL_ARG_BYTES)
        ? validateToolArgsStrict(call.toolName, args, toolDef.inputSchema)
        : "Client tool input contains private or oversized data";
    };
    if (toolDef?.inputSchema) {
      const validationError = validateInput(call.args);
      if (validationError) {
        return {
          id: call.id,
          toolName: call.toolName,
          error: `Invalid input: ${validationError}`,
          isError: true,
        };
      }
    }

    // A new model request may generate a fresh ID for the same interrupted
    // operation. Check both proposed and hook-rewritten inputs.
    const matchesInterrupted = (args: ToolCall["args"]) =>
      toolDef?.isReadOnly !== true &&
      this.unresolvedToolUses.some(
        (previous) => previous.toolName === call.toolName && isDeepStrictEqual(previous.args, args),
      );
    const repeatedInput = matchesInterrupted(call.args);

    // 0.6. Pre-tool-use hook (can approve/deny before execution)
    const hookResult = await this.hooks.emit("pre_tool_use", {
      toolName: call.toolName,
      args: call.args,
      toolCallId: call.id,
      signal: this.signal ?? this.toolCtx?.signal,
    });
    if (hookResult.decision === "deny") {
      trace.timing.settle("denied");
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Blocked by pre_tool_use hook: ${hookResult.messages?.join(", ") ?? "denied"}`,
        isError: true,
      };
    }
    // pre_tool_use can rewrite the args for sanitizer / normalizer use
    // cases. Re-validate against the schema so a malformed rewrite
    // surfaces as the standard "Invalid input" error rather than
    // silently corrupting downstream execution.
    if (hookResult.updatedInput !== undefined) {
      call = { ...call, args: hookResult.updatedInput };
      if (toolDef?.inputSchema) {
        const revalidation = validateInput(call.args);
        if (revalidation) {
          return {
            id: call.id,
            toolName: call.toolName,
            error: `Invalid input (after pre_tool_use rewrite): ${revalidation}`,
            isError: true,
          };
        }
      }
      this.log.info("hook.updated_input", {
        cat: "tool",
        tool: call.toolName,
        toolCallId: call.id,
      });
    }
    if (
      constraint?.pinnedInput !== undefined &&
      JSON.stringify(call.args) !== constraint.pinnedInput
    ) {
      return {
        id: call.id,
        toolName: call.toolName,
        isError: true,
        error: "Bound tool input cannot be changed by hooks.",
      };
    }

    // Detach from input references retained by a rewriting hook before any
    // further asynchronous observers or approvals can run.
    call = { ...call, args: structuredClone(call.args) };
    // Hooks can mutate args in place without returning updatedInput. Recheck
    // the effective input unconditionally, without emitting the hook again.
    const effectivePolicyError = this.enforceArgumentPolicy(call);
    if (effectivePolicyError) return effectivePolicyError;
    if (this.toolCtx?.allowedMcpServers && call.toolName === "ListMcpResources") {
      call = {
        ...call,
        args: { ...call.args, __allowedMcpServers: this.toolCtx.allowedMcpServers },
      };
    }

    // 0.65. Centralized file path policy. Tool handlers declare their file
    // path surface on RegisteredTool.pathPolicy; the executor enforces it
    // after hooks have had a chance to rewrite args, but before permission
    // classification or the handler can touch the filesystem.
    if (
      (call.toolName === "Write" || call.toolName === "Edit") &&
      this.toolCtx?.cwd &&
      typeof call.args.file_path === "string"
    ) {
      const raw = call.args.file_path;
      const target = isAbsolutePath(raw) ? raw : resolvePath(this.toolCtx.cwd, raw);
      call = {
        ...call,
        args: attachFinalWritePathSnapshot(
          call.args,
          target,
          this.toolCtx.cwd,
          this.toolCtx.workspace?.roots.map((root) => root.path),
          this.toolCtx.workspace?.rootsDigest,
        ),
      };
    }
    const pathPolicyError = await this.enforceDeclaredPathPolicy(toolDef, call.args);
    if (pathPolicyError) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: pathPolicyError,
        isError: true,
      };
    }

    // 0.7. Investigation guard — block redundant reads and tag soft reminders
    // onto results. See investigation-guard.ts for the rules; they enforce the
    // soft prompt guidance in coding.md ("never re-read", "3-call budget").
    // A missing registration will yield a tool error and cannot count as an action.
    const guardDecision = toolDef && this.guard?.preToolCheck(call, toolDef);
    if (guardDecision?.block) {
      this.log.info("guard.block", {
        cat: "guard",
        tool: call.toolName,
        reason: guardDecision.block.slice(0, 200),
      });
      return {
        id: call.id,
        toolName: call.toolName,
        error: guardDecision.block,
        isError: true,
      };
    }

    const startsPrograms = await this.startsRepositoryPrograms(call);
    if (startsPrograms && this.toolCtx?.planMode) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Plan mode is read-only. ${REPOSITORY_PROGRAMS_NOTICE} Use Read, Grep or Glob instead. Do NOT retry this command in plan mode.`,
        isError: true,
      };
    }

    // 1. Permission check. `pre_tool_use: ask` only adds a stricter ask
    // requirement; user approval for that ask cannot bypass classifier deny
    // rules. Final merge order is deny > ask > allow, and at most one prompt
    // is shown for the merged ask decision.
    const registration = this.registry.registrationOf(call.toolName);
    const isMcpTool = this.registry.getTool(call.toolName)?.source === "mcp";
    const hostApproval = !!registration && toolsWithHostApproval.has(registration);
    // Include inherited choices in what is approved, without changing the
    // arguments the tool uses to distinguish inherited and explicit settings.
    const parent = this.toolCtx?.pathAccess === "full" ? "bypassPermissions" : this.permission.getMode();
    const inherited = parent === "bypassPermissions" || parent === "acceptEdits" ? parent : "default";
    const approvalArgs = toolDef?.delegation ? {
      ...call.args,
      cli: call.args.cli ?? toolDef.delegation.defaultCli,
      permissionMode: call.args.permissionMode ?? inherited,
    } : call.args;
    const elevation = !!toolDef?.delegation && inherited !== "bypassPermissions" &&
      (approvalArgs.permissionMode === "bypassPermissions" ||
        (approvalArgs.permissionMode === "acceptEdits" && inherited !== "acceptEdits"));
    const classified = this.permission.classify(
      call.toolName,
      approvalArgs,
      hostApproval,
      !!clientHosted,
      this.toolCtx,
      startsPrograms,
    );
    const unsandboxed = classified === "ask" && lacksSandbox(call.toolName, this.toolCtx);
    const interrupted = repeatedInput || matchesInterrupted(call.args);
    // Merge the checkout and command into a single explicit decision. Denials
    // and the interrupted-operation warning still take precedence.
    const isolatedShell =
      call.toolName === "Bash" &&
      toolDef?.source === "builtin" &&
      call.args.isolation === "worktree" &&
      call.args.run_in_background === true &&
      call.args.background_behavior !== undefined &&
      call.args.service_port === undefined &&
      !!this.toolCtx?.prepareShellTask;
    const actionApproval =
      call.toolName === "browser_act" &&
      toolDef?.source === "builtin" &&
      call.args.action === "request_approval";
    if (actionApproval) {
      const summary = call.args.summary;
      if (
        typeof summary !== "string" ||
        !summary.trim() ||
        summary.length > 360 ||
        /[\r\n]/u.test(summary) ||
        Object.keys(call.args).some((key) => key !== "action" && key !== "summary")
      ) {
        trace.timing.settle("denied");
        return {
          id: call.id,
          toolName: call.toolName,
          error: "request_approval requires only a short, single-line summary without private values.",
          isError: true,
        };
      }
    }
    // Even an allowlisted browser tool goes through the live Session policy
    // for sensitive operations. Only a full-access grant can skip the card.
    // Explicit recovery and isolation decisions still require a person.
    const explicit = interrupted || isolatedShell || elevation;
    const classifierDecision =
      (clientHosted || explicit || actionApproval) && classified === "allow" ? "ask" : classified;
    this.log.info("permission.classify", {
      cat: "permission",
      tool: call.toolName,
      decision: classifierDecision,
      mode: this.permission.getMode(),
    });

    // on_permission_check hook: lets handlers audit and tighten the decision
    // (e.g. `allow → ask/deny`). Attempts to relax classifier/pre-hook deny or
    // ask are rejected by clampHookDecision.
    const permHook = await this.hooks.emit("on_permission_check", {
      toolName: call.toolName,
      args: structuredClone(call.args),
      toolCallId: call.id,
      classifierDecision,
      signal: this.signal ?? this.toolCtx?.signal,
    });

    const preClamped = clampHookDecision(classifierDecision, hookResult.decision);
    let decision = preClamped.decision;
    if (preClamped.rejectedUpgrade) {
      this.log.info("permission.hook_upgrade_rejected", {
        cat: "permission",
        tool: call.toolName,
        site: "pre_tool_use",
        attempted: hookResult.decision,
        classifier: classifierDecision,
      });
    }

    const permClamped = clampHookDecision(decision, permHook.decision);
    decision = permClamped.decision;
    if (permClamped.rejectedUpgrade) {
      this.log.info("permission.hook_upgrade_rejected", {
        cat: "permission",
        tool: call.toolName,
        site: "on_permission_check",
        attempted: permHook.decision,
        classifier: classifierDecision,
      });
    }
    if (decision !== classifierDecision) {
      this.log.info("permission.hook_override", {
        cat: "permission",
        tool: call.toolName,
        from: classifierDecision,
        to: decision,
      });
    }

    if (decision === "deny") {
      trace.timing.settle("denied");
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Permission denied for tool: ${call.toolName}`,
        isError: true,
      };
    }

    // Per call: only this call's own prompt can set it, never a cached grant.
    let approvalBinding: unknown;
    if (decision === "ask") {
      if (clientHosted) {
        const failure = clientHosted.isAuthorized()
          ? validateInput(call.args)
          : "Client tool owner is no longer authorized";
        if (failure) return { id: call.id, toolName: call.toolName, error: failure, isError: true };
        call = { ...call, args: structuredClone(call.args) };
      }
      const origin = clientHosted
        ? `Client-hosted tool · ${clientHosted.label} · this call only`
        : isolatedShell
          ? [
              constraint?.origin,
              `Create and retain a dedicated task worktree from ${this.toolCtx?.cwd} and run this command there. Its committed range will be available for review.`,
            ]
              .filter(Boolean)
              .join("\n")
          : startsPrograms
            ? [constraint?.origin, REPOSITORY_PROGRAMS_NOTICE].filter(Boolean).join("\n")
            : constraint?.origin;
      const reason = permissionAskReason(
        hookResult.decision === "ask" ? hookResult.messages : undefined,
        permHook.decision === "ask" ? permHook.messages : undefined,
        [
          interrupted &&
            "Previous tool outcome unknown. Verify the effect before approving another execution.",
          elevation && "This task requests more access than its parent conversation. Approve this task only.",
          unsandboxed &&
            "The sandbox is on in the settings, but this computer has none: this would run without the sandbox.",
          origin,
        ]
          .filter(Boolean)
          .join("\n"),
      );
      const approval = await trace.timing.approve(() =>
        this.permission.handleAskResult(
          call.toolName,
          clientHosted || isolatedShell || actionApproval ? structuredClone(approvalArgs) : approvalArgs,
          reason,
          {
            sessionId: this.toolCtx?.sessionId,
            origin: { toolCallId: call.id },
            ...(explicit ? { requireExplicitApproval: true } : {}),
            ...(startsPrograms ? { startsPrograms } : {}),
            ...(unsandboxed ? { unsandboxed: true } : {}),
            ...(constraint || clientHosted || explicit || actionApproval
              ? { signal: this.signal ?? this.toolCtx?.signal }
              : {}),
            ...(clientHosted
              ? {
                  clientTool: { route: clientHosted.route, router: this.toolCtx?.approvalRouter },
                }
              : {}),
          },
        ),
      );
      if (!approval.approved) {
        trace.timing.settle("denied");
        return {
          id: call.id,
          toolName: call.toolName,
          error:
            approval.failure && approval.failure !== "denied"
              ? `Permission approval ${approval.failure} for tool: ${call.toolName}${approval.reason ? `. ${approval.reason}` : ""}`
              : `Permission denied by user for tool: ${call.toolName}${approval.reason ? `. ${approval.reason}` : ""}`,
          isError: true,
        };
      }
      approvalBinding = approval.binding;
    }

    // 2. Pre-tool hook
    await this.hooks.emit("on_tool_start", {
      toolName: call.toolName,
      args: structuredClone(call.args),
      toolCallId: call.id,
      signal: this.signal ?? this.toolCtx?.signal,
    });

    if (constraint) {
      try {
        if (
          constraint.pinnedInput !== undefined &&
          JSON.stringify(call.args) !== constraint.pinnedInput
        )
          throw new Error("Bound tool input cannot be changed by hooks.");
        constraint.assertAuthorized?.();
        // Hooks may retain nested objects and mutate them after this point,
        // while the handler awaits credentials or IO. Record and execute a
        // fresh snapshot that shares no references with hook-visible input.
        if (constraint.pinnedInput !== undefined)
          call = { ...call, args: JSON.parse(constraint.pinnedInput) };
      } catch {
        return {
          id: call.id,
          toolName: call.toolName,
          isError: true,
          error: "Bound tool authority or input changed before execution.",
        };
      }
    }

    // Hooks and approvals may await while the host revokes a capability. This
    // refresh changes eligibility only, never the completed model step's tools.
    this.toolCtx?.refreshRunToolEligibility?.();
    if (this.toolCtx?.disabledBuiltins?.has(call.toolName)) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool ${call.toolName} was disabled before execution. Do NOT retry unless the Session context changes.`,
        isError: true,
      };
    }
    if (this.toolCtx?.allowedToolNames && !this.toolCtx.allowedToolNames.has(call.toolName)) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool ${call.toolName} is no longer available in the current session context. Do NOT retry unless the relevant context changes.`,
        isError: true,
      };
    }
    if (this.toolCtx?.validateToolArguments) {
      // Approval handlers may retain their input object. Execute the exact
      // detached values accepted by this final Host policy check.
      call = { ...call, args: structuredClone(call.args) };
    }
    if (hostApproval && this.registry.registrationOf(call.toolName) !== registration)
      return {
        id: call.id,
        toolName: call.toolName,
        error: "The host tool registration changed during approval.",
        isError: true,
      };
    if (isMcpTool && this.registry.registrationOf(call.toolName) !== registration)
      return {
        id: call.id,
        toolName: call.toolName,
        error:
          "The MCP tool registration changed before execution. Observe the available tools again.",
        isError: true,
      };
    const lateArgumentPolicyError = this.enforceArgumentPolicy(call);
    if (lateArgumentPolicyError) return lateArgumentPolicyError;
    if (surface && !surface.isEligible(call.toolName)) {
      return {
        id: call.id,
        toolName: call.toolName,
        error: `Tool ${call.toolName} is no longer available in the current session context. Do NOT retry unless the relevant context changes.`,
        isError: true,
      };
    }

    // 3. Execute. Use a span so begin/end share one cat and end carries
    // duration_ms; widen args truncation from 200→2000 so Edit/Write payloads
    // (file_path + a chunk of code) actually show what was changed instead of
    // just the path. End-event also records a result snippet on failure for
    // post-mortem without having to crack the full transcript.
    const span = this.log.span("tool.exec", {
      cat: "tool",
      tool: call.toolName,
      toolCallId: call.id,
      args: JSON.stringify(call.args).slice(0, 2000),
    });
    const sid = getCurrentSid();
    recordToolCall(sid, { id: call.id, toolName: call.toolName, args: call.args });
    const toolStartedAt = Date.now();
    trace.onEffectiveInput(call.args);
    let result: ToolResult;
    const delegatedSessionId = this.toolCtx?.sessionId;
    const delegatedRunId = this.toolCtx?.operations?.runId;
    try {
      result = await this.registry.executeTool(call.toolName, call.args, {
        signal: this.signal,
        timing: trace.timing,
        onPending: trace.onPending,
        ctx: this.toolCtx
          ? {
              ...this.toolCtx,
              toolCallId: call.id,
              approvalBinding,
              shellTaskApproved: isolatedShell,
              previewToolPermission: (name, args) => {
                if (this.toolCtx?.allowedToolNames && !this.toolCtx.allowedToolNames.has(name))
                  return "deny";
                return this.permission.classify(name, args);
              },
              requestDelegatedToolApproval: async (request) => {
                // The classifier is reconfigured in place when the Session's
                // mode or backend changes, so a background worker that asks
                // later is answered by the Session's CURRENT policy.
                const decision = await this.permission.handleAskResult(
                  request.toolName,
                  request.args,
                  request.reason,
                  {
                    ...(delegatedSessionId ? { sessionId: delegatedSessionId } : {}),
                    ...(request.signal ? { signal: request.signal } : {}),
                    ...(request.requireExplicitApproval ? { requireExplicitApproval: true } : {}),
                    // No tool call id: refusing one operation of the worker does
                    // not decline the call that launched it.
                    origin: {
                      ...(delegatedRunId ? { runId: delegatedRunId } : {}),
                      ...(request.detached && request.signal ? { detached: true } : {}),
                    },
                  },
                );
                return decision.approved
                  ? { approved: true }
                  : {
                      approved: false,
                      ...(decision.reason ? { reason: decision.reason } : {}),
                      ...(decision.failure ? { failure: decision.failure } : {}),
                    };
              },
              executeBoundTool: async (nestedCall, options) => {
                const honorsParentTraits = () => {
                  const tool = this.registry.getTool(nestedCall.toolName);
                  return (!options?.requireReadOnly || tool?.isReadOnly === true) &&
                    (!options?.requireConcurrencySafe || tool?.isConcurrencySafe === true);
                };
                if (!honorsParentTraits()) return {
                  id: nestedCall.id,
                  toolName: nestedCall.toolName,
                  error: "Nested tool cannot run under the parent tool's read-only or concurrency policy.",
                  isError: true,
                };
                // A distinct wrapper preserves the per-call cancellation signal
                // without racing another call's executor state. Authority, rules,
                // hooks, guards and recording remain the same as the parent call.
                const nested = new ToolExecutor(
                  this.registry,
                  this.permission,
                  this.hooks,
                  this.unresolvedToolUses,
                );
                nested.completionObservers = this.completionObservers;
                nested.setContext(
                  this.toolCtx
                    ? {
                        ...this.toolCtx,
                        // JSON arguments and hook updatedInput cannot create these
                        // symbol keys. Copy the map and do not inherit parent services.
                        boundToolServices: options?.privateServices
                          ? new Map(options.privateServices)
                          : undefined,
                      }
                    : undefined,
                );
                nested.parentTraceEventId = trace.id;
                nested.setInvestigationGuard(this.guard);
                nested.setTaskGuard(this.taskGuard);
                nested.setLogger(this.log);
                const signals = [this.signal, options?.signal].filter(
                  (item): item is AbortSignal => !!item,
                );
                nested.setSignal(signals.length ? AbortSignal.any(signals) : undefined);
                const pinnedInput = JSON.stringify(nestedCall.args);
                return nested.executeSingle(
                  { ...nestedCall, args: JSON.parse(pinnedInput) },
                  {
                    pinnedInput,
                    ...(options?.origin ? { origin: options.origin } : {}),
                    assertAuthorized: () => {
                      if (!honorsParentTraits()) throw new Error("Bound tool traits changed.");
                      options?.assertAuthorized?.();
                    },
                  },
                );
              },
            }
          : undefined,
      });
    } catch (err) {
      span.fail(err);
      recordToolResult(sid, {
        id: call.id,
        toolName: call.toolName,
        ok: false,
        durationMs: Date.now() - toolStartedAt,
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      });
      // A model calling a tool that isn't in the registry (hallucinated name,
      // or a builtin missing from the active preset's whitelist) must not kill
      // the turn. Feed it back as a normal tool error so the model can retry
      // or pick a different tool — same path as permission denials above.
      if (err instanceof ToolNotFoundError) {
        return {
          id: call.id,
          toolName: call.toolName,
          error: `Tool not found: ${call.toolName}. It is not available in this session — do not call it again; use a different tool.`,
          isError: true,
        };
      }
      throw err;
    }
    result.id = call.id;
    this.guard?.noteToolResult(call, result);
    const executedOutput = constraint
      ? Object.freeze({
          id: result.id,
          toolName: result.toolName,
          isError: result.isError,
          result: toolResultDisplayText(result),
          error: result.error,
        })
      : undefined;
    // Prepend any non-blocking guard reminder onto a successful result so the
    // model sees it on its next turn alongside the content it just fetched.
    if (guardDecision?.prepend && !result.isError && result.result) {
      result.result = `${guardDecision.prepend}\n${result.result}`;
      if (result.contentBlocks) {
        result.contentBlocks = [
          { type: "text", text: `${guardDecision.prepend}\n` },
          ...result.contentBlocks,
        ];
      }
    }
    const observerResult = toolResultDisplayText(result);
    const payload = observerResult ?? result.error ?? "";
    span.end({
      ok: !result.isError,
      chars: payload.length,
      // Snippet only on failure — successful tool output can be huge and is
      // already on the transcript. Failures are rare and the first 500 chars
      // usually contain the message we need.
      ...(result.isError ? { errorSnippet: payload.slice(0, 500) } : {}),
    });
    recordToolResult(sid, {
      id: call.id,
      toolName: call.toolName,
      ok: !result.isError,
      durationMs: Date.now() - toolStartedAt,
      output: result.isError ? undefined : observerResult,
      error: result.error,
    });

    // 4. Post-tool hook
    await this.hooks.emit("on_tool_end", {
      toolName: call.toolName,
      toolCallId: call.id,
      result: observerResult,
      error: result.error,
      isError: result.isError,
      signal: this.signal ?? this.toolCtx?.signal,
    });

    // 5. Post-tool-use hook (after execution, can observe/modify result)
    const postHook = await this.hooks.emit("post_tool_use", {
      toolName: call.toolName,
      toolCallId: call.id,
      result: observerResult,
      error: result.error,
      signal: this.signal ?? this.toolCtx?.signal,
    });
    // Append handler-supplied context (linter output, type-check result,
    // etc.) onto the tool result so the model sees it on the next turn.
    // Tagged with a separator so the model can tell hook output from
    // tool output. Skip when the tool errored — additional context on a
    // failed tool would be confusing.
    if (postHook.additionalContext && !result.isError) {
      const tag = "--- additional context from post_tool_use hook ---";
      const addition = `${result.result ? "\n\n" : ""}${tag}\n${postHook.additionalContext}`;
      if (result.contentBlocks) {
        result.contentBlocks = [...result.contentBlocks, { type: "text", text: addition }];
      }
      result.result = result.result
        ? `${result.result}\n\n${tag}\n${postHook.additionalContext}`
        : `${tag}\n${postHook.additionalContext}`;
      this.log.info("hook.additional_context", {
        cat: "tool",
        tool: call.toolName,
        toolCallId: call.id,
        chars: postHook.additionalContext.length,
      });
    }

    // 6. file_changed hook for Write/Edit tools
    if ((call.toolName === "Write" || call.toolName === "Edit") && !result.isError) {
      await this.hooks.emit("file_changed", {
        toolName: call.toolName,
        filePath: call.args.file_path as string,
        signal: this.signal ?? this.toolCtx?.signal,
      });
    }

    if (executedOutput) rememberBoundToolResult(result, executedOutput);
    return result;
  }

  private resolvePolicyOperation(
    op: ToolPathPolicyOperation,
    args: Record<string, unknown>,
  ): PathOperation {
    if (op === "read" || op === "write") return op;
    const raw = args[op.fromArg];
    const value = typeof raw === "string" ? raw : String(raw ?? "");
    if (op.readValues?.includes(value)) return "read";
    if (op.writeValues?.includes(value)) return "write";
    return op.default;
  }

  private async enforceDeclaredPathPolicy(
    tool: RegisteredTool | undefined,
    args: Record<string, unknown>,
  ): Promise<string | null> {
    if (tool?.pathResolver) {
      let targets: readonly string[];
      try {
        targets = tool.pathResolver.resolve(args, this.toolCtx?.cwd ?? process.cwd());
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
      for (const target of targets) {
        const blocked = await enforcePathPolicyWithApproval(
          target,
          tool.pathResolver.operation,
          this.toolCtx,
        );
        if (blocked) return blocked;
      }
    }

    const policies = tool?.pathPolicy;
    if (!policies?.length) return null;

    for (const policy of policies) {
      const targets = this.resolvePathPolicyTargets(policy, args);
      if (typeof targets === "string") return targets;
      const operation = this.resolvePolicyOperation(policy.operation, args);
      for (const target of targets) {
        const blocked = await enforcePathPolicyWithApproval(target, operation, this.toolCtx);
        if (blocked) return blocked;
      }
    }
    return null;
  }

  private resolvePathPolicyTargets(
    policy: ToolPathPolicy,
    args: Record<string, unknown>,
  ): string[] | string {
    const raw = args[policy.arg];
    if (typeof raw === "string" && raw.length > 0) {
      // Resolve a RELATIVE single-string path arg against ctx.cwd before
      // classification, mirroring the array branch below and the apply_patch
      // branch — otherwise classifyPath's process.cwd()-based resolution
      // mis-places an in-workspace relative path (e.g. Read "src/x.ts") as
      // "outside workspace" and over-prompts. Absolute paths pass through.
      const cwd = this.toolCtx?.cwd ?? process.cwd();
      return [isAbsolutePath(raw) ? raw : resolvePath(cwd, raw)];
    }
    // Array path args (e.g. GenerateImage `referenceImages`, GenerateVideo
    // `images`): enforce EVERY element. Without this an array yielded zero
    // targets, so out-of-workspace reads bypassed the path-policy "ask" gate
    // that Read/Write enforce. http(s) URLs aren't file reads → skip them.
    // Relative paths resolve against ctx.cwd (the workspace) before
    // classification, like the apply_patch branch — otherwise classifyPath's
    // process.cwd()-based resolution would mis-place an in-workspace relative
    // path as "outside" and over-prompt. Non-string / empty elements skipped.
    if (Array.isArray(raw)) {
      const cwd = this.toolCtx?.cwd ?? process.cwd();
      const paths = raw
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .filter((v) => !/^https?:\/\//i.test(v))
        .map((v) => (isAbsolutePath(v) ? v : resolvePath(cwd, v)));
      if (paths.length > 0) return paths;
    }
    if (policy.defaultToCwd && this.toolCtx?.cwd) return [this.toolCtx.cwd];
    return [];
  }
}
