/**
 * Unified tool registry — built-in tools + MCP tools.
 */

import type { RegisteredTool, ToolDefinition, ToolResult } from "../types.js";
import {
  ConfigError,
  ToolNotFoundError,
  ToolExecutionError,
  ToolTimeoutError,
} from "../exceptions.js";
import {
  BUILTIN_TOOLS,
  type BuiltinTool,
  type BuiltinToolFn,
  type BuiltinToolGuard,
  type BuiltinToolExposure,
  toToolExecutionResult,
} from "./builtin/index.js";
import type { ToolContext } from "./context.js";
import type { ToolTiming } from "./tool-timing.js";
import { beginBrowserCall } from "./builtin/browser-activity.js";
import { validateToolMetadata } from "./validate-tool-metadata.js";
import { assertPublicToolName } from "./tool-name.js";
import { onceDispose, type Dispose } from "../utils/dispose.js";

/**
 * Default execution timeout for any tool that does not declare its own
 * timeoutMs at registration time. Tools that need to run longer (Agent,
 * Bash, or custom capability tools) should set timeoutMs explicitly.
 */
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

export interface ToolRegistryOptions {
  builtinTools?: readonly string[];
  /** Core catalog plus any tools contributed by host capability packages. */
  toolCatalog?: readonly BuiltinTool[];
}

type ToolImplementation = (args: Record<string, unknown>, ctx?: ToolContext) => Promise<unknown>;

const nativeExecutors = new Map(BUILTIN_TOOLS.map((t) => [t.definition.name, t.execute]));

export class ToolRegistry {
  private tools = new Map<string, RegisteredTool>();
  private builtinExecutors = new Map<string, BuiltinToolFn>();
  private availabilityGuards = new Map<string, BuiltinToolGuard>();
  private exposures = new Map<string, BuiltinToolExposure>();
  private registrationIds = new Map<string, object>();
  private moduleOwners = new Map<string, string>();

  constructor(options: ToolRegistryOptions = {}) {
    this.registerBuiltins(options.builtinTools, options.toolCatalog ?? BUILTIN_TOOLS);
  }

  private registerBuiltins(
    selectedBuiltinTools: readonly string[] | undefined,
    toolCatalog: readonly BuiltinTool[],
  ): void {
    for (const tool of toolCatalog) assertPublicToolName(tool.definition.name);
    const availableNames = new Set(toolCatalog.map((tool) => tool.definition.name));
    if (availableNames.size !== toolCatalog.length) {
      throw new ConfigError("Tool catalog contains duplicate names");
    }
    const selectedNames = selectedBuiltinTools ? new Set(selectedBuiltinTools) : null;

    if (selectedNames) {
      const unknown = [...selectedNames].filter((name) => !availableNames.has(name));
      if (unknown.length > 0) {
        throw new ConfigError(`Unknown built-in tool(s): ${unknown.join(", ")}`, {
          unknownBuiltinTools: unknown,
        });
      }
    }

    for (const tool of toolCatalog) {
      if (selectedNames && !selectedNames.has(tool.definition.name)) {
        continue;
      }
      // Fail loud on pathPolicy.arg drift rather than silently disabling path
      // protection (assessment §4.1).
      validateToolMetadata(tool.definition);
      this.tools.set(tool.definition.name, tool.definition);
      this.builtinExecutors.set(tool.definition.name, tool.execute);
      this.setExposure(tool.definition.name, tool.exposure);
    }
  }

  registerTool(
    tool: RegisteredTool,
    executor?: ToolImplementation,
    exposure?: BuiltinToolExposure,
  ): Dispose {
    assertPublicToolName(tool.name);
    validateToolMetadata(tool);
    const name = tool.name;
    // A replacement must carry its own policy. Reusing the old declaration
    // would authorize a different implementation under stale metadata.
    this.exposures.delete(name);
    this.availabilityGuards.delete(name);
    this.tools.set(name, tool);
    if (exposure) this.setExposure(name, exposure);
    const registration = {};
    this.registrationIds.set(name, registration);
    if (executor) {
      this.builtinExecutors.set(name, async (args, ctx) =>
        toToolExecutionResult(await executor(args, ctx)),
      );
    }
    return onceDispose(() => {
      if (this.registrationIds.get(name) === registration) this.unregisterTool(name);
    });
  }

  /** Only the declaring module's private service is visible to its executors. */
  setModuleOwner(name: string, moduleId: string): void {
    this.moduleOwners.set(name, moduleId);
  }

  /** Trusted composition metadata, attached only to an existing implementation. */
  setExposure(name: string, exposure: BuiltinToolExposure): void {
    if (!this.tools.has(name)) return;
    this.exposures.set(name, exposure);
    if (exposure.availability) this.availabilityGuards.set(name, exposure.availability);
    else this.availabilityGuards.delete(name);
  }

  getExposure(name: string): BuiltinToolExposure | undefined {
    return this.exposures.get(name);
  }

  clear(): void {
    for (const name of this.tools.keys()) this.unregisterTool(name);
  }

  /** Create an engine-local registry view without sharing mutable maps. */
  fork(): ToolRegistry {
    const fork = new ToolRegistry({ builtinTools: [] });
    fork.tools = new Map(this.tools);
    fork.builtinExecutors = new Map(this.builtinExecutors);
    fork.registrationIds = new Map(this.registrationIds);
    // Availability is part of the executable tool contract, not just prompt
    // decoration. Engine instances run against this fork, so dropping the
    // guards here lets a model invoke a tool that was correctly hidden from
    // its current turn (for example GatewayReply in a desktop Mimi chat).
    fork.availabilityGuards = new Map(this.availabilityGuards);
    fork.exposures = new Map(this.exposures);
    fork.moduleOwners = new Map(this.moduleOwners);
    return fork;
  }

  unregisterTool(name: string): void {
    this.tools.delete(name);
    this.builtinExecutors.delete(name);
    this.availabilityGuards.delete(name);
    this.exposures.delete(name);
    this.registrationIds.delete(name);
    this.moduleOwners.delete(name);
  }

  getToolDefinitions(): ToolDefinition[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      sensitiveResult: t.sensitiveResult,
    }));
  }

  /** Identity of this installed implementation. Re-registering a definition replaces it. */
  registrationOf(name: string): object | undefined {
    return this.registrationIds.get(name);
  }

  getTool(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  /** An overlay may reuse the name and even a copy of the native definition. */
  isBuiltinImplementation(name: string) {
    const execute = nativeExecutors.get(name);
    return (
      !!execute && !this.registrationIds.has(name) && this.builtinExecutors.get(name) === execute
    );
  }

  /** Test/harness introspection: definitions without implementations are valid
   * for some dynamic registrations, but every builtin catalog entry must have
   * an executor. */
  hasExecutor(name: string): boolean {
    return this.builtinExecutors.has(name);
  }

  getAvailabilityGuard(name: string): BuiltinToolGuard | undefined {
    return this.availabilityGuards.get(name);
  }

  async executeTool(
    name: string,
    args: Record<string, unknown>,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      ctx?: ToolContext;
      timing?: ToolTiming;
      onPending?: (settled: Promise<void>) => void;
    },
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolNotFoundError(name);
    }

    const executor = this.builtinExecutors.get(name);
    if (!executor) {
      throw new ToolExecutionError(name, "No executor registered for this tool");
    }

    // Tool timeout precedence:
    //   options.timeoutMs (per-call override) > tool.timeoutMs (declared at registration) > default 120s.
    // To run longer, declare timeoutMs on the tool (e.g. Agent: 30min, Bash: 1h).
    const timeout = options?.timeoutMs ?? tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const parentSignal = options?.signal;
    const id = `tool_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    // Check if already aborted before starting
    if (parentSignal?.aborted) {
      return {
        id,
        toolName: name,
        error: `Tool aborted before execution: ${name}`,
        isError: true,
      };
    }

    // Create a child AbortController that aborts on timeout OR parent abort
    const childController = new AbortController();
    let timedOut = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let remainingExecutionMs = timeout;
    let executionStartedAt = Date.now();
    let waitingForUser = 0;
    let finished = false;
    const questionControllers = new Set<AbortController>();
    const resumeExecutionTimer = () => {
      if (timeout <= 0 || waitingForUser > 0 || finished || childController.signal.aborted) return;
      executionStartedAt = Date.now();
      timerId = setTimeout(
        () => {
          timedOut = true;
          childController.abort(new ToolTimeoutError(name, timeout));
        },
        Math.max(0, remainingExecutionMs),
      );
    };
    resumeExecutionTimer();

    // Cascade parent abort to child
    const onParentAbort = () => childController.abort(parentSignal?.reason);
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    if (parentSignal?.aborted) onParentAbort();

    // Inject the abort signal into args so tools (like Agent) can use it
    const argsWithSignal = { ...args, __signal: childController.signal };

    // Build per-call ctx: caller's ctx (if any) + this call's signal
    const ctx: ToolContext | undefined = options?.ctx
      ? { ...options.ctx, signal: childController.signal }
      : undefined;
    if (ctx) {
      const beginUserDecisionWait = () => {
        childController.signal.throwIfAborted();
        if (finished) throw new DOMException("The owning tool has finished", "AbortError");
        if (waitingForUser++ === 0) {
          clearTimeout(timerId);
          remainingExecutionMs -= Date.now() - executionStartedAt;
        }
        const questionController = new AbortController();
        questionControllers.add(questionController);
        return {
          signal: AbortSignal.any([childController.signal, questionController.signal]),
          finish() {
            if (!questionControllers.delete(questionController)) return;
            waitingForUser -= 1;
            resumeExecutionTimer();
          },
        };
      };
      ctx.beginUserDecisionWait = beginUserDecisionWait;
      ctx.executionDeadline = () =>
        timeout > 0 && waitingForUser === 0 ? executionStartedAt + remainingExecutionMs : undefined;
      const askUser = ctx.askUser;
      if (askUser) {
        ctx.askUser = async (question, askOptions) => {
          const wait = beginUserDecisionWait();
          const signal = askOptions?.signal
            ? AbortSignal.any([wait.signal, askOptions.signal])
            : wait.signal;
          let onAbort: (() => void) | undefined;
          try {
            signal.throwIfAborted();
            const abortedQuestion = new Promise<never>((_, reject) => {
              onAbort = () => reject(signal.reason);
              signal.addEventListener("abort", onAbort, { once: true });
            });
            return await Promise.race([
              askUser(question, { ...askOptions, signal }),
              abortedQuestion,
            ]);
          } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort);
            wait.finish();
          }
        };
      }
    }
    const moduleId = this.moduleOwners.get(name);
    if (ctx && moduleId && ctx.capabilityServices) {
      ctx.capabilityServices = Object.freeze(
        moduleId in ctx.capabilityServices ? { [moduleId]: ctx.capabilityServices[moduleId] } : {},
      );
    }

    let onChildAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onChildAbort = () => {
        const reason = childController.signal.reason;
        reject(
          reason instanceof Error
            ? reason
            : Object.assign(new Error("Tool aborted"), { name: "AbortError" }),
        );
      };
      childController.signal.addEventListener("abort", onChildAbort, { once: true });
      if (childController.signal.aborted) onChildAbort();
    });
    const cleanup = () => {
      finished = true;
      clearTimeout(timerId);
      for (const controller of questionControllers) {
        controller.abort(new DOMException("The owning tool has finished", "AbortError"));
      }
      parentSignal?.removeEventListener("abort", onParentAbort);
      if (onChildAbort) childController.signal.removeEventListener("abort", onChildAbort);
    };

    let pending: Promise<unknown> | undefined;
    try {
      const capture =
        ctx && this.isBuiltinImplementation(name) ? beginBrowserCall(ctx, name, args) : undefined;
      const handler = () => executor(argsWithSignal, ctx);
      const running = options?.timing ? options.timing.execute(handler) : handler();
      pending = running;
      const rawResult = await Promise.race([running, aborted]);
      const result = toToolExecutionResult(rawResult);
      if (childController.signal.aborted) {
        throw childController.signal.reason instanceof Error
          ? childController.signal.reason
          : Object.assign(new Error("Tool aborted"), { name: "AbortError" });
      }
      cleanup();
      const browser = capture?.();
      if (!result.ok) {
        return {
          id,
          toolName: name,
          ...(browser && { browser }),
          error: result.error,
          isError: true,
          sandbox: result.sandbox,
        };
      }
      return {
        id,
        toolName: name,
        ...(browser && { browser }),
        result: result.result ?? (result.contentBlocks ? "(image)" : ""),
        contentBlocks: result.contentBlocks,
        sandbox: result.sandbox,
        sensitive: result.sensitive,
        displayResult: result.displayResult,
        transcriptResult: result.transcriptResult,
        ...(result.question ? { question: result.question } : {}),
        ...(result.sources?.length ? { sources: result.sources } : {}),
        isError: false,
      };
    } catch (err) {
      cleanup();

      // Always return error as ToolResult, never throw
      let errorMsg: string;
      const isAbort = (err as Error)?.name === "AbortError" || parentSignal?.aborted === true;
      let cleanupPending = false;
      if (pending && childController.signal.aborted) {
        // Give the handler time to reap its process group or discard staged files.
        // A third-party handler can ignore cancellation indefinitely.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            pending.catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                cleanupPending = true;
                resolve();
              }, 750);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (cleanupPending && pending)
        options?.onPending?.(
          pending.then(
            () => {},
            () => {},
          ),
        );
      let note = tool.interruptionNote
        ? `\n${tool.interruptionNote}`
        : "\nThe operation may have partially completed. Check its effects before retrying.";
      if (cleanupPending) note += "\nThe handler has not finished and may still be running.";
      if (timedOut || err instanceof ToolTimeoutError) {
        errorMsg = `Tool timed out after ${timeout}ms: ${name}${note}`;
      } else if (isAbort) {
        errorMsg = `Tool aborted: ${name}${note}`;
      } else {
        errorMsg = (err as Error).message;
      }

      return { id, toolName: name, error: errorMsg, isError: true };
    }
  }

  listTools(): string[] {
    return [...this.tools.keys()];
  }

  listToolsDetailed(): RegisteredTool[] {
    return [...this.tools.values()];
  }
}
