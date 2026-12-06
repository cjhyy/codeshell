import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { PluginCoreToolResult } from "../plugin-sdk.js";
import type { ToolContext } from "../tool-system/context.js";

export const MAX_PLUGIN_NESTED_TOOL_DEPTH = 4;
const MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
const executionChain = new AsyncLocalStorage<{ names: readonly string[]; signal: AbortSignal }>();

export interface PluginBoundTool {
  readonly chain: readonly string[];
  readonly readOnly: boolean;
  readonly concurrencySafe: boolean;
  readonly runToolSurface: ToolContext["runToolSurface"];
  readonly execute?: ToolContext["executeBoundTool"];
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
  };
}

/** Resolve the parent's live execution authority. Never take Session metadata from the plugin. */
export async function callPluginBoundTool(
  parent: PluginBoundTool,
  request: unknown,
  assertCurrent: () => void,
  signal: AbortSignal,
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
