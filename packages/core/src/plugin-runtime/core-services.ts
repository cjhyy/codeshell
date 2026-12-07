import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { PluginCoreToolResult, PluginModelInput } from "../plugin-sdk.js";
import type { ToolContext } from "../tool-system/context.js";

export const MAX_PLUGIN_NESTED_TOOL_DEPTH = 4;
const MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
const MAX_MODEL_MESSAGES = 32;
const executionChain = new AsyncLocalStorage<{ names: readonly string[]; signal: AbortSignal }>();

export function parsePluginModelInput(input: unknown): PluginModelInput {
  if (typeof input !== "object" || !input || Array.isArray(input))
    throw new Error("INVALID_ARGUMENT");
  const { model, system, messages } = input as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => key !== "model" && key !== "system" && key !== "messages") ||
    (model !== "main" && model !== "aux") ||
    (system !== undefined && typeof system !== "string") ||
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > MAX_MODEL_MESSAGES ||
    Buffer.byteLength(JSON.stringify(input)) > MAX_ARGUMENT_BYTES
  )
    throw new Error("INVALID_ARGUMENT");
  const textMessages = messages.map((message: unknown) => {
    if (!message || typeof message !== "object" || Array.isArray(message))
      throw new Error("INVALID_ARGUMENT");
    const { role, content } = message as Record<string, unknown>;
    if (
      Object.keys(message).some((key) => key !== "role" && key !== "content") ||
      (role !== "user" && role !== "assistant") ||
      typeof content !== "string"
    )
      throw new Error("INVALID_ARGUMENT");
    return { role, content } as const;
  });
  if (!textMessages.some((message) => message.role === "user")) throw new Error("INVALID_ARGUMENT");
  return { model, system, messages: textMessages };
}

export interface PluginBoundTool {
  readonly chain: readonly string[];
  readonly readOnly: boolean;
  readonly concurrencySafe: boolean;
  readonly runToolSurface: ToolContext["runToolSurface"];
  readonly execute?: ToolContext["executeBoundTool"];
  readonly completeModel?: ToolContext["completePluginModel"];
  readonly sessions?: ToolContext["pluginSessions"];
  readonly injectSession?: ToolContext["injectPluginSession"];
}

export function capturePluginBoundTool(
  name: string,
  readOnly: boolean,
  concurrencySafe: boolean,
  context: ToolContext,
): PluginBoundTool {
  const parent = executionChain.getStore();
  const chain = parent && !parent.signal.aborted ? parent.names : [];
  return {
    chain: chain.at(-1) === name ? chain : [...chain, name],
    readOnly,
    concurrencySafe,
    runToolSurface: context.runToolSurface,
    execute: context.executeBoundTool,
    completeModel: context.completePluginModel,
    sessions: context.pluginSessions,
    injectSession: context.injectPluginSession,
  };
}

export function parsePluginSessionInjection(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("INVALID_ARGUMENT");
  const { text, options } = input as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => key !== "text" && key !== "options") ||
    typeof text !== "string" ||
    !text.trim() ||
    Buffer.byteLength(text) > 16_384 ||
    (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options)))
  )
    throw new Error("INVALID_ARGUMENT");
  const { sessionId, wake } = (options ?? {}) as Record<string, unknown>;
  if (
    Object.keys(options ?? {}).some((key) => key !== "sessionId" && key !== "wake") ||
    (sessionId !== undefined &&
      (typeof sessionId !== "string" || !sessionId || sessionId.length > 128)) ||
    (wake !== undefined && typeof wake !== "boolean")
  )
    throw new Error("INVALID_ARGUMENT");
  return { text, sessionId, wake };
}

export function readPluginSessions(sessions: PluginBoundTool["sessions"], input: unknown) {
  if (!sessions) throw new Error("SESSION_REQUIRED");
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("INVALID_ARGUMENT");
  const { method, sessionId } = input as Record<string, unknown>;
  const keys = Object.keys(input);
  if (method === "list" && keys.length === 1) return sessions.list();
  if (
    method !== "read" ||
    keys.length !== 2 ||
    typeof sessionId !== "string" ||
    sessionId.length > 128
  )
    throw new Error("INVALID_ARGUMENT");
  return sessions.read(sessionId);
}

/** Resolve the parent's live execution authority. Never take Session metadata from the plugin. */
export async function callPluginBoundTool(
  parent: PluginBoundTool,
  request: unknown,
  assertCurrent: () => void,
  signal: AbortSignal,
  /** Trusted label for approval prompts, e.g. the requesting plugin. */
  origin?: string,
): Promise<PluginCoreToolResult> {
  const execute = parent.execute;
  if (!execute) throw new Error("SESSION_REQUIRED");
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    Object.keys(request).some((key) => key !== "name" && key !== "input")
  )
    throw new Error("INVALID_ARGUMENT");
  const { name, input } = request as Record<string, unknown>;
  if (
    typeof name !== "string" ||
    name.startsWith("__") ||
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(name) ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Buffer.byteLength(JSON.stringify(input)) > MAX_ARGUMENT_BYTES
  )
    throw new Error("INVALID_ARGUMENT");
  if (parent.chain.includes(name) || parent.chain.length > MAX_PLUGIN_NESTED_TOOL_DEPTH)
    throw new Error("TOOL_RECURSION");
  const check = () => {
    if (signal.aborted) throw new Error("CANCELLED");
    assertCurrent();
    if (parent.runToolSurface && !parent.runToolSurface.isCallable(name))
      throw new Error("TOOL_UNAVAILABLE");
  };
  check();
  const result = await executionChain.run({ names: [...parent.chain, name], signal }, () =>
    execute(
      { id: `native-tool-${randomUUID()}`, toolName: name, args: input as Record<string, unknown> },
      {
        signal,
        assertAuthorized: check,
        requireReadOnly: parent.readOnly,
        requireConcurrencySafe: parent.concurrencySafe,
        ...(origin ? { origin } : {}),
      },
    ),
  );
  check();
  if (result.sensitive) throw new Error("PERMISSION_DENIED");
  const reply = {
    content: result.isError ? (result.error ?? "Nested tool failed.") : (result.result ?? ""),
    ...(result.isError ? { isError: true } : {}),
    ...(!result.isError && result.contentBlocks ? { contentBlocks: result.contentBlocks } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(reply)) > MAX_RESULT_BYTES)
    throw new Error("RESULT_TOO_LARGE");
  return reply;
}
