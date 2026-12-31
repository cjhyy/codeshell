/**
 * Dream consolidation — the LLM tool-call loop that cleans up the `dream`
 * memory scope (deduplicate, merge, drop stale, improve descriptions).
 *
 * This logic used to live as two private methods on Engine
 * (`runDreamLoop` + `dispatchDreamTool`). It was extracted here so it can be
 * driven from two places:
 *   - the end-of-session auto-dream pipeline (Engine.runDreamLoop delegates here)
 *   - a manual "整理 / Dream" trigger from the desktop host, which constructs a
 *     seed Engine purely to obtain a toolRegistry + LLM client and then calls
 *     this directly (it never runs a turn).
 *
 * The loop is intentionally small and offline:
 *   - No streaming, no UI events — it runs in the background.
 *   - No permission prompts — there is no interactive backend on this path, so
 *     Save/Delete goes through an origin guard before dispatching. Dream may
 *     maintain origin:dream/auto entries but never touches origin:manual.
 *   - Capped at MAX_TURNS LLM round-trips and MAX_WRITES total mutations to
 *     bound damage on misbehavior.
 */

import { modelStepStatus } from "../llm/stop-reason.js";
import type { LLMClientBase } from "../llm/client-base.js";
import type { ToolRegistry } from "../tool-system/registry.js";
import type { ToolContext } from "../tool-system/context.js";
import type { Message, ContentBlock, ToolCall, TokenUsage } from "../types.js";
import { MemoryManager, type MemoryEntry } from "../session/memory.js";
import { buildDreamSystemPrompt, buildDreamUserPrompt } from "./auto-dream.js";
import { logger } from "../logging/logger.js";

const MAX_TURNS = 8;
const MAX_WRITES = 10;
const FRESH_ENTRY_GRACE_MS = 10 * 60 * 1000;
export const MEMORY_TOOL_NAMES = ["MemoryList", "MemoryRead", "MemorySave", "MemoryDelete"];

export interface DreamConsolidationInput {
  signal?: AbortSignal;
  /** LLM client for the consolidation calls. */
  llmClient: LLMClientBase;
  /** Tool registry that must contain the four Memory* tools. */
  toolRegistry: ToolRegistry;
  /**
   * Base tool context. `cwd` is overridden with `projectDir` (or process.cwd())
   * so the memory tools resolve the right memory directory. Callers with an
   * Engine pass `engine.buildToolContext()`.
   */
  toolContext: ToolContext;
  /** Project root; when set, memories are scoped per-project. */
  projectDir?: string;
  /** Shared project/global root; overrides toolContext.memoryBaseDir when supplied. */
  baseDir?: string;
  /** For log attribution. */
  sessionId?: string;
  /** Owning Engine session/Goal recorder; process billing already happened. */
  onUsage?: (usage: TokenUsage) => void;
}

export interface DreamConsolidationResult {
  /** True if the loop ran (with or without writes); false if it bailed early. */
  ran: boolean;
  /** The LLM's final one-paragraph summary of what it changed (may be empty). */
  summary: string;
}

/**
 * Drive the dream-scope consolidation tool-call loop.
 *
 * Loads both scopes (user is read-only context; dream is the workspace),
 * builds the dream prompts, and runs the LLM with a whitelisted subset of
 * memory tools until it stops calling tools or hits the turn cap.
 *
 * Returns `ran: false` if the registry is missing the memory tools (nothing
 * happened); otherwise `ran: true` with the final summary text.
 */
export async function runDreamConsolidation(
  input: DreamConsolidationInput,
): Promise<DreamConsolidationResult> {
  const { llmClient, toolRegistry, projectDir, sessionId, signal } = input;
  const baseDir = input.baseDir ?? input.toolContext.memoryBaseDir;

  const memoryTools = MEMORY_TOOL_NAMES.map((n) => toolRegistry.getTool(n)).filter(
    (t): t is NonNullable<typeof t> => t != null,
  );
  if (memoryTools.length < MEMORY_TOOL_NAMES.length) {
    logger.warn("memory.dream_missing_tools", {
      sessionId,
      found: memoryTools.map((t) => t.name),
    });
    return { ran: false, summary: "" };
  }

  // Dream sees BOTH scopes — user/ is read-only context so it can spot
  // duplicates spanning scopes, dream/ is the workspace it edits.
  const mm = new MemoryManager({ projectDir, baseDir });
  const userMems = mm.loadScope("user");
  const dreamMems = mm.loadScope("dream");
  const globalDreamMems = projectDir
    ? new MemoryManager({ scope: "dream", baseDir }).loadAll()
    : [];

  const flagged = flaggedMemories(projectDir, baseDir);
  const globalOnly = !projectDir;
  const systemPrompt = buildDreamSystemPrompt(globalOnly);
  const userPrompt = buildDreamUserPrompt(
    userMems,
    dreamMems,
    globalDreamMems,
    flagged,
    globalOnly,
  );

  // Strip RegisteredTool down to the shape createMessage expects.
  const toolDefs = memoryTools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));

  const toolCtx: ToolContext = {
    ...input.toolContext,
    signal: signal ?? input.toolContext.signal,
    memoryBaseDir: mm.getStorageContext().baseDir,
    cwd: projectDir ?? process.cwd(),
  };

  const messages: Message[] = [{ role: "user", content: userPrompt }];
  let writeBudget = MAX_WRITES;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    signal?.throwIfAborted();
    const resp = await llmClient.createMessage({
      signal,
      systemPrompt,
      messages,
      tools: toolDefs,
      maxTokens: 8192,
      billingEnabled: true,
      requestVisible: false,
      reasoning: { mode: "off" },
    });
    signal?.throwIfAborted();
    if (resp.usage) input.onUsage?.(resp.usage);

    // A truncated batch can contain a deletion without its replacement.
    // Validate the whole reply before dispatching tools or clearing flags.
    if (modelStepStatus(resp) !== "complete") {
      throw new Error("Memory consolidation stopped because the model response was incomplete.");
    }
    if (resp.toolCalls.length === 0) {
      logger.info("memory.dream_finished", {
        sessionId,
        turn,
        finalText: resp.text.slice(0, 500),
      });
      // Every report was looked at. What still carries it was left as it is on
      // purpose, so it must not come up again until somebody reports it again.
      // Unless a guard was in the way: then the next pass has to finish it.
      if (writeBudget > 0)
        for (const { manager, entry } of flagged)
          if (!isFreshEntry(entry.createdAt))
            manager.setReviewReason(entry.id!, "", entry.reviewReason);
      return { ran: true, summary: resp.text };
    }

    // Echo the assistant turn back so subsequent turns see the tool_use ids.
    const assistantContent: ContentBlock[] = [];
    if (resp.text) assistantContent.push({ type: "text", text: resp.text });
    for (const tc of resp.toolCalls) {
      assistantContent.push({
        type: "tool_use",
        id: tc.id,
        name: tc.toolName,
        input: tc.args,
      });
    }
    messages.push({ role: "assistant", content: assistantContent });

    // Dispatch every tool call requested in this turn.
    const toolResults: ContentBlock[] = [];
    for (const tc of resp.toolCalls) {
      signal?.throwIfAborted();
      const result = await dispatchDreamTool(tc, toolRegistry, toolCtx, globalOnly, () => {
        if (writeBudget <= 0) return false;
        writeBudget--;
        return true;
      });
      toolResults.push({
        type: "tool_result",
        tool_use_id: tc.id,
        content: result,
      });
    }
    messages.push({ role: "user", content: toolResults });
  }

  logger.warn("memory.dream_hit_turn_cap", { sessionId, maxTurns: MAX_TURNS });
  return { ran: true, summary: "" };
}

/** Reported entries this loop may change, in every store it can reach. */
function flaggedMemories(projectDir: string | undefined, baseDir: string | undefined) {
  const found: {
    manager: MemoryManager;
    entry: MemoryEntry;
    location: "project" | "global";
    scope: "user" | "dream";
  }[] = [];
  for (const location of projectDir ? (["project", "global"] as const) : (["global"] as const))
    for (const scope of ["user", "dream"] as const) {
      const manager = new MemoryManager({
        baseDir,
        scope,
        projectDir: location === "project" ? projectDir : undefined,
      });
      for (const entry of manager.loadAll())
        if (entry.id && entry.reviewReason && manager.isOwnedBy(entry, ["auto", "dream"]))
          found.push({ manager, entry, location, scope });
    }
  return found;
}

/**
 * Execute one memory tool call inside the dream loop. Enforces the two
 * dream-loop invariants the prompt also states:
 *   - Only the 4 memory tools are dispatchable.
 *   - Save/Delete is allowed only for origin:auto/origin:dream owned entries.
 *     Missing origin is manual, and manual is always protected.
 */
async function dispatchDreamTool(
  tc: ToolCall,
  toolRegistry: ToolRegistry,
  ctx: ToolContext,
  globalOnly: boolean,
  consumeWriteBudget: () => boolean,
): Promise<string> {
  const allowed = new Set(MEMORY_TOOL_NAMES);
  if (!allowed.has(tc.toolName)) {
    return `Error: tool "${tc.toolName}" is not available in the dream loop`;
  }

  if (globalOnly) tc = { ...tc, args: { ...tc.args, location: "global" } };
  const isWrite = tc.toolName === "MemorySave" || tc.toolName === "MemoryDelete";
  if (isWrite) {
    const guard = checkDreamWriteGuard(tc, ctx);
    if (!guard.ok) {
      return guard.error;
    }
    if (!consumeWriteBudget()) {
      return "Error: dream write budget exhausted — stop calling write tools and summarize instead.";
    }
  }

  try {
    // Portable profile memory is intentionally not part of automatic dream
    // routing. Normal profile-bound runs may manage it explicitly, but the
    // consolidation loop remains limited to its existing global/project stores.
    const dreamCtx = { ...ctx, profileMemoryDir: undefined, __dreamLoop: true } as ToolContext;
    const result = await toolRegistry.executeTool(tc.toolName, tc.args, {
      ctx: dreamCtx,
      signal: dreamCtx.signal,
    });
    if (result.isError) return result.error ?? `Error executing ${tc.toolName}`;
    return result.result ?? "";
  } catch (err) {
    return `Error executing ${tc.toolName}: ${(err as Error).message}`;
  }
}

function checkDreamWriteGuard(
  tc: ToolCall,
  ctx: ToolContext,
): { ok: true } | { ok: false; error: string } {
  const scope = tc.args?.scope;
  if (scope !== "dream" && scope !== "user") {
    return {
      ok: false,
      error: `Error: dream loop may only write to scope "dream" or "user", got "${scope}".`,
    };
  }
  if (tc.args?.location === "profile") {
    return {
      ok: false,
      error: "Error: dream loop does not manage portable profile memory.",
    };
  }

  const location = tc.args?.location === "global" ? "global" : "project";
  const mm = new MemoryManager({
    baseDir: ctx.memoryBaseDir,
    projectDir: location === "project" ? ctx.cwd : undefined,
    scope,
  });

  const id = typeof tc.args?.id === "string" ? tc.args.id : undefined;
  const name = typeof tc.args?.name === "string" ? tc.args.name : undefined;
  const targetById = id ? mm.findById(id) : undefined;
  const targetByName = name ? mm.find(name) : undefined;
  const targets = [targetById, targetByName].filter(
    (target, index, all): target is NonNullable<typeof target> =>
      Boolean(target) && all.findIndex((item) => item?.id === target?.id) === index,
  );
  const protectedTarget = targets.find((target) => target.origin === "manual" || !target.origin);
  if (protectedTarget) {
    return {
      ok: false,
      error:
        `Error: dream loop cannot modify origin:manual memory "${protectedTarget.name}" ` +
        `(${location}/${scope}/${protectedTarget.id ?? protectedTarget.fileName}).`,
    };
  }
  const target = targetById ?? targetByName;
  if (!target) return { ok: true };

  if (target.origin !== "auto" && target.origin !== "dream") {
    return {
      ok: false,
      error:
        `Error: dream loop can only modify origin:auto or origin:dream memories; ` +
        `"${target.name}" has origin:${target.origin}.`,
    };
  }
  if (tc.toolName === "MemoryDelete" && isFreshEntry(target.createdAt)) {
    return {
      ok: false,
      error:
        `Error: dream loop cannot delete freshly-created memory "${target.name}" yet; ` +
        "leave it for the next consolidation pass.",
    };
  }

  return { ok: true };
}

function isFreshEntry(createdAt: string | undefined): boolean {
  if (!createdAt) return false;
  const createdMs = new Date(createdAt).getTime();
  return Number.isFinite(createdMs) && Date.now() - createdMs < FRESH_ENTRY_GRACE_MS;
}
