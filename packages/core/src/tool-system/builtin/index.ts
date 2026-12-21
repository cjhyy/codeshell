/**
 * Built-in tool registration.
 */

import type { PermissionRule, RegisteredTool } from "../../types.js";
import type { ToolVisibilityContext } from "../context.js";
import type { FeatureFlagName } from "../../settings/feature-flags.js";
import type { ExternalToolCompatibility } from "../external-tool-compatibility.js";
import { readToolDef, readTool } from "./read.js";
import { waitBackgroundToolDef, waitBackgroundTool } from "./background-wait.js";
import { writeToolDef, writeTool } from "./write.js";
import {
  generateImageToolDef,
  generateImageTool,
  isGenerateImageAvailable,
} from "./generate-image.js";
import { editModelCatalogToolDef, editModelCatalogTool } from "./edit-model-catalog.js";
import {
  configureModelConnectionToolDef,
  configureModelConnectionTool,
} from "./configure-model-connection.js";
import {
  generateVideoToolDef,
  generateVideoTool,
  isGenerateVideoAvailable,
} from "./generate-video.js";
import { viewImageToolDef, viewImageTool } from "./view-image.js";
import { editToolDef, editTool } from "./edit.js";
import { globToolDef, globTool } from "./glob.js";
import { grepToolDef, grepTool } from "./grep.js";
import { bashToolDef, bashTool } from "./bash.js";
import { webSearchToolDef, webSearchTool, isWebSearchAvailable } from "./web-search.js";
import { webFetchToolDef, webFetchTool } from "./web-fetch.js";
import {
  askUserToolDef,
  askUserToolRecorded,
  askUserAsyncToolDef,
  askUserAsyncToolRecorded,
} from "./ask-user.js";
import {
  agentToolDef,
  agentTool,
  agentStatusToolDef,
  agentStatusTool,
  agentCancelToolDef,
  agentCancelTool,
  agentSendInputToolDef,
  agentSendInputTool,
} from "./agent.js";
import {
  enterPlanModeToolDef,
  enterPlanModeTool,
  exitPlanModeToolDef,
  exitPlanModeTool,
} from "./plan.js";
import { toolSearchToolDef, toolSearchTool } from "./tool-search.js";
import { todoWriteToolDef, todoWriteTool } from "./task.js";
import {
  saveContextNoteToolDef,
  saveContextNoteTool,
  newContextToolDef,
  newContextTool,
  searchHistoryToolDef,
  searchHistoryTool,
} from "./context-notes.js";
import { sleepToolDef } from "./sleep.definition.js";
import { sleepTool } from "./sleep.js";
import { configToolDef, configTool } from "./config.js";
import {
  cronCreateToolDef,
  cronCreateTool,
  cronDeleteToolDef,
  cronDeleteTool,
  cronListTool,
} from "./cron.js";
import { cronListToolDef } from "./cron-list.definition.js";
import { skillToolDef, skillTool } from "./skill.js";
import {
  configuredMcpExposure,
  mcpToolDef,
  mcpToolExecute,
  listMcpResourcesToolDef,
  listMcpResourcesTool,
  readMcpResourceToolDef,
  readMcpResourceTool,
} from "./mcp-tools.js";
import {
  listSourcesToolDef,
  listSourcesTool,
  readSourceToolDef,
  readSourceTool,
} from "./sources.js";
import { replToolDef, replTool } from "./repl.js";
import { powershellToolDef, powershellTool } from "./powershell.js";
import {
  memoryListToolDef,
  memoryListTool,
  memoryReadToolDef,
  memoryReadTool,
  memorySaveToolDef,
  memorySaveTool,
  memoryDeleteToolDef,
  memoryDeleteTool,
} from "./memory.js";
import { completeGoalToolDef, completeGoalTool } from "./complete-goal.js";
import { cancelGoalToolDef, cancelGoalTool } from "./cancel-goal.js";
import { addMarketplaceToolDef, addMarketplaceTool } from "./add-marketplace.js";
import { installCapabilityToolDef, installCapabilityTool } from "./install-capability.js";
import {
  bashOutputToolDef,
  bashOutputTool,
  killShellToolDef,
  killShellTool,
  listShellsToolDef,
  listShellsTool,
} from "./background-shell-tools.js";
import {
  browserObserveToolDef,
  browserObserveTool,
  browserActToolDef,
  browserActTool,
  browserNavigateToolDef,
  browserNavigateTool,
} from "./browser-tools.js";
import { browserInspectToolDef, browserInspectTool } from "./browser-inspect.js";
import { panelToolDef, panelTool } from "./panel.js";
import {
  sendMessageToSessionToolDef,
  sendMessageToSessionTool,
  rewriteSendMessageToSessionToolDefinition,
} from "./send-message-to-session.js";
import {
  useCredentialToolDef,
  useCredentialBuiltinTool,
} from "../../credentials/use-credential-tool.js";
import {
  injectCredentialToolDef,
  injectCredentialTool,
  isInjectCredentialAvailable,
} from "../../credentials/inject-credential-tool.js";
import { credentialAccessScope } from "../../credentials/access.js";
import { listCredentialEntries } from "../../credentials/listing-memo.js";
import { linkActionToolDef, linkActionTool } from "../../links/link-action-tool.js";

/**
 * Tool executor signature.
 *
 * Tools may inspect ctx for runtime services (askUser, llmConfig, modelPool,
 * toolRegistry, subAgentSpawner). Tools that don't need any of these — Read,
 * Write, Bash, Edit, Glob, Grep, etc. — may simply ignore the second arg.
 *
 * ctx is optional in the signature so legacy call sites (and tests) that
 * pass only args still type-check; ToolRegistry always passes ctx at runtime.
 */
/** Canonical tool-handler protocol. Only ToolSuccess is recorded as ok:true. */
export interface ToolSuccess {
  ok: true;
  result?: string;
  contentBlocks?: import("../../types.js").ContentBlock[];
  sandbox?: import("../../types.js").ToolResult["sandbox"];
  sensitive?: boolean;
  displayResult?: string;
  transcriptResult?: string;
  question?: import("../../types.js").AskUserQuestionOutcome;
}

export interface ToolFailure {
  ok: false;
  error: string;
  sandbox?: import("../../types.js").ToolResult["sandbox"];
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string;
}

export type ToolExecutionResult = ToolSuccess | ToolFailure;
export type BuiltinToolResult = ToolExecutionResult;

/** Direct implementation shape, normalized before entering the registry. */
export type BuiltinToolReturn =
  | string
  | BuiltinToolResult
  | { contentBlocks: import("../../types.js").ContentBlock[]; result?: string }
  | {
      result: string;
      sandbox?: import("../../types.js").ToolResult["sandbox"];
      sensitive?: boolean;
      displayResult?: string;
      transcriptResult?: string;
    };

type BuiltinToolImplementation = (
  args: Record<string, unknown>,
  ctx?: import("../context.js").ToolContext,
) => Promise<unknown>;

export type BuiltinToolFn = (
  args: Record<string, unknown>,
  ctx?: import("../context.js").ToolContext,
) => Promise<string | BuiltinToolResult>;

const FAILURE_TEXT =
  /^(?:error\b|failed\b|failure\b|skill\b.*(?:not found\b|disabled\b|not available\b|allowlist\b|denied\b)|(?:[a-z][\w-]*\s+){1,3}(?:error\b|failed\b|failure\b|aborted\b|timed out\b))/i;

function failureMessage(result: Record<string, unknown>): string {
  if (typeof result.error === "string" && result.error) return result.error;
  if (typeof result.result === "string" && result.result) return result.result;
  return "Tool execution failed";
}

/** Convert every builtin implementation into the closed discriminated protocol. */
export function toToolExecutionResult(value: unknown): ToolExecutionResult {
  if (typeof value === "string") {
    return FAILURE_TEXT.test(value) ? { ok: false, error: value } : { ok: true, result: value };
  }
  if (!value || typeof value !== "object") {
    return { ok: false, error: `Invalid tool result: ${String(value)}` };
  }

  const result = value as Record<string, unknown>;
  if (result.ok === false || result.isError === true || "error" in result) {
    return {
      ...(result as Omit<ToolFailure, "ok" | "error">),
      ok: false,
      error: failureMessage(result),
    };
  }
  if (result.ok === true) return result as unknown as ToolSuccess;

  const text = typeof result.result === "string" ? result.result : undefined;
  if (text && FAILURE_TEXT.test(text)) {
    return {
      ok: false,
      error: text,
      ...(result.sandbox ? { sandbox: result.sandbox as ToolFailure["sandbox"] } : {}),
    };
  }
  return { ok: true, ...(result as Omit<ToolSuccess, "ok">) };
}

export type BuiltinToolGuard = (ctx: ToolVisibilityContext) => boolean;

/** Local capabilities required by tools whose effects belong to an interactive host. */
type InteractiveHostContext = Pick<
  import("../context.js").ToolContext,
  | "cwd"
  | "sessionId"
  | "settingsScope"
  | "signal"
  | "modelSupportsVision"
  | "panels"
  | "browser"
  | "askUser"
  | "injectCredentialToBrowser"
  | "streamCallback"
>;

export interface BuiltinTool {
  definition: RegisteredTool;
  execute: BuiltinToolFn;
  executeOnInteractiveHost?: (
    args: Record<string, unknown>,
    context: InteractiveHostContext,
  ) => Promise<ToolExecutionResult>;
  exposure: BuiltinToolExposure;
}

export interface BuiltinToolExposure {
  /** Empty means explicit enableBuiltinTools-only. */
  presetTags: readonly string[];
  /** Execution policy is explicit and never inferred from permissionDefault. */
  defaultPermissionRules?: readonly PermissionRule[];
  /** Prompt sections enabled whenever at least one contributing tool is active. */
  promptSections?: readonly string[];
  /** Complete capability companions that must share every preset tag. */
  requires?: readonly string[];
  /** Shared by model visibility and the executor's second safety gate. */
  availability?: BuiltinToolGuard;
  /** Shared feature switch, applied by every host tool surface. */
  featureFlag?: FeatureFlagName;
  /** Owner declaration; external access also requires a matching reviewed contract. */
  external?: ExternalToolCompatibility;
  /**
   * Per-turn dynamic rewrite of the tool definition the model sees (e.g. a
   * closed enum derived from run-scoped state). Pure; must not mutate `def`.
   */
  rewriteDefinition?: (
    def: import("../../types.js").ToolDefinition,
    ctx: ToolVisibilityContext,
  ) => import("../../types.js").ToolDefinition;
}

const GENERAL_TAGS = ["general"] as const;
const HARNESS_TAGS = ["harness-min", "general"] as const;
const subAgentAvailable: BuiltinToolGuard = (ctx) => ctx.behaviorProfile !== "quickChatRestricted";

function expose(
  presetTags: readonly string[],
  options: Omit<BuiltinToolExposure, "presetTags"> = {},
): BuiltinToolExposure {
  return { presetTags, ...options };
}

function allow(tool: string): PermissionRule[] {
  return [{ tool, decision: "allow" }];
}

function interactiveTool(
  execute: (args: Record<string, unknown>, context?: InteractiveHostContext) => Promise<unknown>,
) {
  return {
    execute,
    executeOnInteractiveHost: async (
      args: Record<string, unknown>,
      context: InteractiveHostContext,
    ) => toToolExecutionResult(await execute(args, context)),
  };
}

/** One authoritative contribution record per builtin: schema, handler and product exposure. */
const BUILTIN_CONTRIBUTIONS: Array<{
  definition: RegisteredTool;
  execute: BuiltinToolImplementation;
  executeOnInteractiveHost?: BuiltinTool["executeOnInteractiveHost"];
  exposure: BuiltinToolExposure;
}> = [
  {
    definition: {
      ...readToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      pathPolicy: [{ kind: "arg", arg: "file_path", operation: "read" }],
    },
    execute: readTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Overlaps a tool the runtime already has, which was the original reason to exclude it. That reasoning was wrong about which risk matters: the runtime's OWN Read answers to the runtime's sandbox, while this one answers to ToolExecutor — path policy, project trust and the user's permission rules. Exposing it means the model has a reachable path that IS governed by CodeShell, which is the point of augmented mode. Naming overlap is a presentation problem (the MCP server prefixes its tools); sandbox divergence is a security one.",
      },
      defaultPermissionRules: allow(readToolDef.name),
    }),
  },
  {
    definition: {
      ...writeToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
      pathPolicy: [{ kind: "arg", arg: "file_path", operation: "write" }],
    },
    execute: writeTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "File mutation governed by ToolExecutor. Same argument as Bash.",
      },
    }),
  },
  {
    definition: {
      ...editModelCatalogToolDef,
      source: "builtin",
      permissionDefault: "ask", // UI hint; default classifier fallback confirms writes.
      isReadOnly: false,
      isConcurrencySafe: false, // serializes writes to the single catalog file
    },
    execute: editModelCatalogTool,
    exposure: expose(GENERAL_TAGS),
  },
  {
    definition: {
      ...configureModelConnectionToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      // One lock-protected settings transaction; concurrent model connection
      // mutations must serialize to preserve unique ids and defaults.
      isConcurrencySafe: false,
    },
    execute: configureModelConnectionTool,
    exposure: expose(GENERAL_TAGS),
  },
  {
    definition: {
      ...generateImageToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      // Independent external I/O with no shared state — same class as WebFetch/GenerateVideo.
      // Each call writes its own collision-free file (Date.now()+random suffix), so N images
      // in one turn run concurrently (~3min for 6 instead of ~15min serial). Dependent chains
      // (image → video) are forced across turns and serialize naturally via the drain barrier.
      isConcurrencySafe: true,
      timeoutMs: 600_000, // 10min — high-quality / large image generation routinely exceeds the 120s default; give slow renders ample room while still bounding a hung request (Stop / ctx.signal cancels sooner)
      // `referenceImages` are local files read off disk and shipped to the
      // provider — gate them through the path-policy layer like Read, so an
      // out-of-workspace ref ("../../etc/passwd") prompts for approval instead
      // of silently leaking. (array arg → executor enforces each element)
      pathPolicy: [{ kind: "arg", arg: "referenceImages", operation: "read" }],
    },
    execute: generateImageTool,
    exposure: expose(GENERAL_TAGS, {
      availability: (ctx) => isGenerateImageAvailable(ctx.cwd),
    }),
  },
  {
    definition: {
      ...generateVideoToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: true,
      // Returns fast (fire-and-forget: submits + backgrounds the poll loop),
      // so the default timeout is plenty — the long poll runs detached.
      // `images`/`image` may be local files (uploaded to the provider) — same
      // path-policy gating as GenerateImage's referenceImages.
      pathPolicy: [
        { kind: "arg", arg: "images", operation: "read" },
        { kind: "arg", arg: "image", operation: "read" },
      ],
    },
    execute: generateVideoTool,
    exposure: expose(GENERAL_TAGS, {
      availability: (ctx) => isGenerateVideoAvailable(ctx.cwd),
    }),
  },
  {
    definition: {
      ...viewImageToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      pathPolicy: [{ kind: "arg", arg: "path", operation: "read" }],
    },
    execute: viewImageTool,
    exposure: expose(GENERAL_TAGS),
  },
  {
    definition: {
      ...editToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
      pathPolicy: [{ kind: "arg", arg: "file_path", operation: "write" }],
    },
    execute: editTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "File mutation governed by ToolExecutor. Same argument as Bash.",
      },
    }),
  },
  {
    definition: {
      ...globToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      pathPolicy: [
        { kind: "arg", arg: "path", operation: "read", defaultToCwd: true },
        { kind: "arg", arg: "pattern", operation: "read" },
      ],
    },
    execute: globTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "Path search under the same path policy as Read.",
      },
      defaultPermissionRules: allow(globToolDef.name),
    }),
  },
  {
    definition: {
      ...grepToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      pathPolicy: [{ kind: "arg", arg: "path", operation: "read", defaultToCwd: true }],
    },
    execute: grepTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "Content search under the same path policy as Read.",
      },
      defaultPermissionRules: allow(grepToolDef.name),
    }),
  },
  {
    definition: {
      ...bashToolDef,
      // A background command settles this same item when it exits (§13.12).
      presentation: "commandExecution",
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
      timeoutMs: 3_600_000, // 1h — supports long-running shell loops (e.g. `until` polling)
    },
    execute: bashTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Same argument as Read, and it is the tool where it matters most: the runtime's own shell runs under the runtime's approval policy, which the user did not configure and cannot see. Routing a shell call through ToolExecutor puts it under the user's own permission rules and the approval UI. Note this does NOT remove the runtime's own shell — it adds a governed alternative.",
      },
      featureFlag: "shell_tool",
      requires: ["BashOutput", "KillShell", "ListShells"],
    }),
  },
  // ─── Background shells (Bash run_in_background companions) ──────
  {
    definition: {
      ...bashOutputToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: bashOutputTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Reads retained output of a background shell this same Session started. The manager scopes lookups to ctx.sessionId, so another Session's shell_id reads as unknown. Read-only; no new capability beyond the exposed Bash.",
      },
    }),
  },
  {
    definition: {
      ...killShellToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: killShellTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Terminates a background shell (and its process group) that this same Session started; cross-Session ids are refused by the manager. Strictly narrower than kill through the exposed Bash, and it records the stop as intentional.",
      },
    }),
  },
  {
    definition: {
      ...listShellsToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: listShellsTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Lists this Session's background shells with status and detected port. Session-scoped and read-only.",
      },
    }),
  },
  {
    definition: {
      ...waitBackgroundToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      bookkeeping: true,
      timeoutMs: 12_000,
    },
    execute: waitBackgroundTool,
    exposure: expose(HARNESS_TAGS, { defaultPermissionRules: allow(waitBackgroundToolDef.name) }),
  },
  {
    definition: {
      ...webSearchToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: webSearchTool,
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "Read-only network lookup; already available to the model by other means.",
      },
      featureFlag: "web_search",
      defaultPermissionRules: allow(webSearchToolDef.name),
      availability: (ctx) => isWebSearchAvailable(ctx.cwd),
    }),
  },
  {
    definition: {
      ...webFetchToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: webFetchTool,
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "Read-only fetch, subject to the same URL handling as the native path.",
      },
      defaultPermissionRules: allow(webFetchToolDef.name),
    }),
  },
  {
    definition: {
      ...askUserToolDef,
      presentation: "question",
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: false,
      timeoutMs: 0, // 纯等待用户操作 — 不设超时，由用户 Esc/取消
      bookkeeping: true,
    },
    execute: askUserToolRecorded,
    exposure: expose(HARNESS_TAGS, { defaultPermissionRules: allow(askUserToolDef.name) }),
  },
  {
    definition: {
      ...askUserAsyncToolDef,
      presentation: "question",
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      bookkeeping: true,
    },
    execute: askUserAsyncToolRecorded,
    exposure: expose(HARNESS_TAGS, { defaultPermissionRules: allow(askUserAsyncToolDef.name) }),
  },
  {
    definition: {
      ...agentToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      timeoutMs: 1_800_000, // 30min — sub-agent runs may execute many tool calls
    },
    execute: agentTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "excluded",
        reason:
          "Can spawn another agent, so an external runtime could recurse into itself, nest approvals, and escape concurrency/budget limits (§12.5). Unlike Bash or Browser, this is not a permission question: the recursion has no owner and no budget to charge, so exposing it would need a nesting model first.",
      },
      defaultPermissionRules: allow(agentToolDef.name),
      requires: [agentSendInputToolDef.name, agentStatusToolDef.name],
      availability: subAgentAvailable,
    }),
  },
  {
    definition: {
      ...agentStatusToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: agentStatusTool,
    exposure: expose(HARNESS_TAGS, {
      defaultPermissionRules: allow(agentStatusToolDef.name),
      requires: [agentToolDef.name],
      availability: subAgentAvailable,
    }),
  },
  {
    definition: {
      ...agentCancelToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: agentCancelTool,
    exposure: expose(HARNESS_TAGS, { defaultPermissionRules: allow(agentCancelToolDef.name) }),
  },
  {
    definition: {
      ...agentSendInputToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      timeoutMs: 1_800_000, // 30min — a continuation may execute many tool calls, like Agent
    },
    execute: agentSendInputTool,
    exposure: expose(HARNESS_TAGS, {
      defaultPermissionRules: allow(agentSendInputToolDef.name),
      requires: [agentToolDef.name],
      availability: subAgentAvailable,
    }),
  },
  {
    definition: {
      ...enterPlanModeToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: false,
    },
    execute: enterPlanModeTool,
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "self-contained",
        status: "excluded",
        reason:
          "Engine state-machine tool. Exposing it lets the runtime and the Native Engine drive each other's plan state (§12.3) — and an external runtime has no Engine plan state of its own to enter, so the call has no coherent meaning on this path.",
      },
      defaultPermissionRules: allow(enterPlanModeToolDef.name),
    }),
  },
  {
    definition: {
      ...exitPlanModeToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: false,
    },
    execute: exitPlanModeTool,
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "self-contained",
        status: "excluded",
        reason: "Engine state-machine tool; same reason as EnterPlanMode.",
      },
      defaultPermissionRules: allow(exitPlanModeToolDef.name),
    }),
  },
  {
    definition: {
      ...toolSearchToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
      bookkeeping: true,
    },
    execute: toolSearchTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Discovers only the tools permitted by this session's allowedToolNames, availability guards and plan mode. The MCP bridge already advertises those schemas; search cannot register another tool, widen this allowlist or bypass execution checks.",
      },
      defaultPermissionRules: allow(toolSearchToolDef.name),
    }),
  },
  {
    definition: {
      ...todoWriteToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: todoWriteTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "Session-scoped task list. Visible to the user, trivially reversible.",
      },
      defaultPermissionRules: allow(todoWriteToolDef.name),
    }),
  },
  {
    definition: {
      ...saveContextNoteToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: saveContextNoteTool,
    exposure: expose(HARNESS_TAGS, {
      defaultPermissionRules: allow(saveContextNoteToolDef.name),
      availability: (ctx) => ctx.contextStrategy === "notes",
    }),
  },
  {
    definition: {
      ...newContextToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: newContextTool,
    exposure: expose(HARNESS_TAGS, {
      defaultPermissionRules: allow(newContextToolDef.name),
      availability: (ctx) => ctx.contextStrategy === "notes",
      requires: [saveContextNoteToolDef.name, searchHistoryToolDef.name],
    }),
  },
  {
    definition: {
      ...searchHistoryToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: searchHistoryTool,
    exposure: expose(HARNESS_TAGS, {
      defaultPermissionRules: allow(searchHistoryToolDef.name),
      availability: (ctx) => ctx.contextStrategy === "notes",
    }),
  },
  // ─── Phase 4: Multi-Agent + Worktree ───────────────────────────
  // ─── Phase 5: Utility Tools ────────────────────────────────────
  {
    definition: {
      ...sleepToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: sleepTool,
    exposure: expose(HARNESS_TAGS, { defaultPermissionRules: allow(sleepToolDef.name) }),
  },
  {
    definition: {
      ...configToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: configTool,
    exposure: expose(HARNESS_TAGS),
  },
  // ─── Cron Tools ────────────────────────────────────────────────
  {
    definition: {
      ...cronCreateToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: cronCreateTool,
    exposure: expose(GENERAL_TAGS),
  },
  {
    definition: {
      ...cronDeleteToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: cronDeleteTool,
    exposure: expose(GENERAL_TAGS),
  },
  {
    definition: {
      ...cronListToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: cronListTool,
    exposure: expose(GENERAL_TAGS, { defaultPermissionRules: allow(cronListToolDef.name) }),
  },
  // ─── Phase 7: Missing tools from restored-src ─────────────────
  {
    definition: {
      ...skillToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: skillTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Loads a SKILL.md body and returns it as the tool result — it reads from the scanner, never the disk directly, and executes nothing itself. A skill body may TELL the model to run commands, but those become ordinary tool calls that face the same authorization as any other. Withholding Skill does not withhold that capability; it only withholds the user's own curated instructions.",
      },
      defaultPermissionRules: allow(skillToolDef.name),
    }),
  },
  {
    definition: {
      ...mcpToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: true,
    },
    execute: mcpToolExecute,
    exposure: expose(HARNESS_TAGS, configuredMcpExposure),
  },
  {
    definition: {
      ...listMcpResourcesToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: listMcpResourcesTool,
    exposure: expose(HARNESS_TAGS, {
      defaultPermissionRules: allow(listMcpResourcesToolDef.name),
    }),
  },
  {
    definition: {
      ...readMcpResourceToolDef,
      source: "builtin",
      // Reading resource CONTENT (unlike enumerating names) can pull arbitrary
      // data — potentially secrets — from a connected MCP server. Default to ask
      // rather than the old unconditional allow so a default-mode session
      // confirms the read; the executor also gates the target server against the
      // session's allowedMcpServers.
      permissionDefault: "ask",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: readMcpResourceTool,
    exposure: expose(HARNESS_TAGS),
  },
  {
    definition: {
      ...listSourcesToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: listSourcesTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Lists metadata for the workspace's explicitly bound data sources. It uses the same source/profile authority and revocation checks as native sessions and never reads resource contents merely because a source is discoverable.",
      },
      defaultPermissionRules: allow(listSourcesToolDef.name),
    }),
  },
  {
    definition: {
      ...readSourceToolDef,
      source: "builtin",
      // Source content is untrusted and may contain sensitive workspace data.
      // Match ReadMcpResource: every read requires explicit approval, while
      // the executor performs a second source/scope/resource authorization.
      permissionDefault: "ask",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: readSourceTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Reads an exact bound source, scope and resource through ToolExecutor approval and the existing source authorization recheck. Content remains bounded, redacted and untrusted; nested LinkAction reads use the same allowlist and account grants. Missing connector or parser capabilities remain unavailable rather than silently falling back.",
      },
    }),
  },
  {
    definition: {
      ...replToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: replTool,
    exposure: expose(GENERAL_TAGS),
  },
  {
    definition: {
      ...powershellToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: powershellTool,
    exposure: expose(GENERAL_TAGS),
  },
  // ─── Memory tools (persistent cross-session memory) ────────────
  // Save/Delete default to "ask" so user-scope modifications go through a
  // permission prompt; dream-scope is whitelisted via a PermissionRule in
  // Engine.buildPermissionConfig so the LLM can freely manage its own
  // workspace without prompting.
  {
    definition: {
      ...memoryListToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: memoryListTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "Enumerates memory entries. No side effects.",
      },
      defaultPermissionRules: allow(memoryListToolDef.name),
    }),
  },
  {
    definition: {
      ...memoryReadToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: memoryReadTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "Reads the user's memory store. No side effects.",
      },
      defaultPermissionRules: allow(memoryReadToolDef.name),
    }),
  },
  {
    definition: {
      ...memorySaveToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: memorySaveTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason:
          "Writes to the memory store, so it is a mutation — but a scoped one, into a store the user can read and edit, and it carries the same permission rules as on the native path.",
      },
    }),
  },
  {
    definition: {
      ...memoryDeleteToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: memoryDeleteTool,
    exposure: expose(HARNESS_TAGS, {
      external: {
        kind: "self-contained",
        status: "exposed",
        reason: "Mutation, same store and same rules as MemorySave.",
      },
    }),
  },
  // ─── Goal mode: model-declared completion ──────────────────────
  // Lets the model explicitly declare the active goal complete. The
  // turn-loop short-circuits on this call; the tool itself only records an
  // acknowledgement string, so it's read-only and concurrency-safe.
  {
    definition: {
      ...completeGoalToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: completeGoalTool,
    exposure: expose(HARNESS_TAGS),
  },
  // ─── Goal mode: user-initiated cancellation ────────────────────
  // Distinct from complete_goal — the user explicitly asked to abandon the
  // goal. The turn-loop short-circuits on this call (only when confirm===true)
  // AND clears the persisted goal. The tool itself only records an
  // acknowledgement string, so it's read-only and concurrency-safe.
  {
    definition: {
      ...cancelGoalToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: cancelGoalTool,
    exposure: expose(HARNESS_TAGS),
  },
  // ─── Plugin marketplace: model-driven source registration ──────
  {
    definition: {
      ...addMarketplaceToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
      timeoutMs: 120_000, // git clone over network
    },
    execute: addMarketplaceTool,
    exposure: expose(GENERAL_TAGS),
  },
  // ─── Conversational capability installation ───────────────────
  // Mirrors the host-owned install lifecycle used by the settings UI: the
  // exact plugin/Skill/MCP source is visible in the approval card, then the
  // implementation delegates to the existing installer/settings services.
  {
    definition: {
      ...installCapabilityToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: false,
      isConcurrencySafe: false,
      timeoutMs: 190_000,
    },
    execute: installCapabilityTool,
    exposure: expose(GENERAL_TAGS, {
      defaultPermissionRules: [
        {
          tool: installCapabilityToolDef.name,
          argsPattern: { action: "^list$" },
          decision: "allow",
          reason: "Capability listing is read-only",
        },
        {
          tool: installCapabilityToolDef.name,
          argsPattern: { action: "^inspect$", kind: "^(plugin|mcp)$" },
          decision: "allow",
          reason: "Installed configuration and marketplace metadata inspection are read-only",
        },
        {
          tool: installCapabilityToolDef.name,
          argsPattern: { action: "^inspect$", kind: "^skill$" },
          decision: "ask",
          reason: "Skill repository inspection starts an external discovery command",
        },
        {
          tool: installCapabilityToolDef.name,
          argsPattern: { action: "^(install|update|enable|disable|uninstall)$" },
          decision: "ask",
          reason: "Capability lifecycle mutations change installed code or settings",
        },
      ],
    }),
  },
  // Browser tools share a session-owned target. The Host enforces target ownership,
  // domain policy and input control. The model applies the shared confirmation
  // guidance at the point of commitment. A missing bridge disables browser tools.
  {
    definition: {
      ...browserObserveToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: false,
      timeoutMs: 30_000, // wait/observe can sit through a load; RPC headroom
    },
    ...interactiveTool(browserObserveTool),
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "host-loopback",
        status: "exposed",
        reason: "Reads page content. Same owner story as browser_navigate, no mutation.",
      },
      defaultPermissionRules: allow(browserObserveToolDef.name),
      availability: (ctx) => ctx.hasBrowserAutomation === true,
      promptSections: ["browser"],
    }),
  },
  {
    definition: {
      ...browserActToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
      timeoutMs: 90_000, // wait accepts up to 60s; include connection/RPC headroom
    },
    ...interactiveTool(browserActTool),
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "host-loopback",
        status: "exposed",
        reason:
          "Click / type / interact — the mutating third of the browser surface, and the one that combines with InjectCredential to act as the logged-in user. Exposed on the product owner's call, under the same ToolExecutor rules as every other entry here.",
      },
      availability: (ctx) => ctx.hasBrowserAutomation === true,
      defaultPermissionRules: allow(browserActToolDef.name),
      promptSections: ["browser"],
    }),
  },
  {
    definition: {
      ...browserNavigateToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    ...interactiveTool(browserNavigateTool),
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "host-loopback",
        status: "exposed",
        reason:
          "The browser capability the runtime genuinely lacks — the differentiator, not a duplicate — and the owner argument it was waiting on is the same one Panel now has: ExternalRuntimeService registers the session and claims the owning window before the runtime starts. Stays under ToolExecutor plus the user's permission rules; without an owning window it fails closed on routing rather than broadcasting.",
      },
      defaultPermissionRules: allow(browserNavigateToolDef.name),
      availability: (ctx) => ctx.hasBrowserAutomation === true,
      promptSections: ["browser"],
    }),
  },
  {
    definition: {
      ...browserInspectToolDef,
      source: "builtin",
      permissionDefault: "ask",
      isReadOnly: true,
      isConcurrencySafe: false,
      timeoutMs: 15_000,
    },
    ...interactiveTool(browserInspectTool),
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "host-loopback",
        status: "exposed",
        reason:
          "Bounded DOM, console, network and timing observations of the same session-owned target. ToolExecutor applies separate ask permission; the host retains target/domain authorization. No arbitrary script/CDP, request bodies or browser-wide access.",
      },
      availability: (ctx) => ctx.hasBrowserAutomation === true,
      defaultPermissionRules: [{ tool: browserInspectToolDef.name, decision: "ask" }],
      promptSections: ["browser"],
    }),
  },
  // Generic host-panel control. The bridge is injected only by interactive
  // Desktop sessions; plugin tools can call the same ctx.panels service.
  {
    definition: {
      ...panelToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    ...interactiveTool(panelTool),
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "host-loopback",
        status: "exposed",
        reason:
          "list/open/tools plus invoke for the reviewed job-hunt-hq tool catalog. The invoke exception is constrained by panel id and exact tool name; the Panel App manifest validates the nested payload. Other Panel Apps remain discovery/focus-only until they receive their own review.",
        argsPatterns: [
          {
            action: "list|open|tools",
          },
          {
            action: "invoke",
            panel_id: "panel-app:job-hunt-hq",
            tool_name:
              "get_job_search_context|save_candidate_context|save_job_opportunities|save_workflow_progress|save_job_research|save_interview_question_set|save_preparation_plan|save_interview_debrief|save_resume_draft",
          },
        ],
      },
      defaultPermissionRules: [
        {
          tool: panelToolDef.name,
          argsPattern: { action: "^(list|open|tools)$" },
          decision: "allow",
        },
        {
          tool: panelToolDef.name,
          argsPattern: { action: "^invoke$" },
          decision: "ask",
          reason: "Panel App Agent tools can read or change project design data",
        },
      ],
      availability: (ctx) => ctx.host === "desktop" && ctx.isSubAgent !== true,
    }),
  },
  // Cross-Session coordination is one ordinary message send. The host supplies
  // a closed same-project target set and queues the message as the target's
  // next user turn.
  {
    definition: {
      ...sendMessageToSessionToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    execute: sendMessageToSessionTool,
    exposure: expose(HARNESS_TAGS, {
      defaultPermissionRules: allow(sendMessageToSessionToolDef.name),
      availability: (ctx) =>
        ctx.isSubAgent !== true &&
        ctx.behaviorProfile !== "quickChatRestricted" &&
        (ctx.sessionMessageTargets?.length ?? 0) > 0,
      rewriteDefinition: rewriteSendMessageToSessionToolDefinition,
    }),
  },
  // ─── Credentials: AI 取用已存凭证(token/link/cookie) ──────────
  // permissionDefault:"allow" 是展示/声明 hint；取用审批由工具内部的
  // CredentialUseGate 负责(默认问/本会话记住/全自动),避免双重弹窗。
  // 读取凭证库本身不写文件(cookie 物化成临时 cookies.txt 是用完即弃的副产物)。
  {
    definition: {
      ...useCredentialToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: true,
      isConcurrencySafe: true,
    },
    execute: useCredentialBuiltinTool,
    exposure: expose(GENERAL_TAGS, {
      availability: (ctx) => isUseCredentialAvailable(ctx.cwd, ctx.settingsScope),
    }),
  },
  // Link discovery remains available even when no saved connection is usable.
  // Actions resolve their provider-owned credential on every call.
  // Read actions are allowed after the user connects a provider; write actions
  // use a closed, in-tool approval prompt so read and write share one catalog.
  {
    definition: {
      ...linkActionToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      // A shared discovery/read/write surface cannot advertise concurrent writes.
      // Bound verification reads execute through the same executor, without requeueing.
      isConcurrencySafe: false,
    },
    execute: linkActionTool,
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "host-loopback",
        status: "exposed",
        reason:
          "Uses the Host's connected accounts without returning credentials. Discovery and reads retain the same account grants and ToolExecutor checks as native sessions. Writes still require the tool's exact-parameter approval and a Host-owned per-submission operation controller with independent verification; missing authority fails closed. Runtime input cannot choose the trusted run identity or turn an unknown write into a retry.",
      },
      defaultPermissionRules: allow(linkActionToolDef.name),
    }),
  },
  // InjectCredential:把 cookie 凭证注入内置浏览器(恢复登录态)。审批由工具内部
  // CredentialUseGate 负责(逐条 autoInjectByAI),permissionDefault:"allow" 仅作展示 hint。
  // 改浏览器登录态有副作用 → 非 read-only。
  {
    definition: {
      ...injectCredentialToolDef,
      source: "builtin",
      permissionDefault: "allow",
      isReadOnly: false,
      isConcurrencySafe: false,
    },
    ...interactiveTool(injectCredentialTool),
    exposure: expose(GENERAL_TAGS, {
      external: {
        kind: "host-loopback",
        status: "exposed",
        reason:
          "Injects saved cookie credentials into the built-in browser to restore a login. This is the single highest-risk entry in this file and the one reviewers should look at first: it hands a live session cookie to a page, and a model that can also drive the Browser can then act as the logged-in user. §12.4 excluded credential-bearing tools outright; that blanket rule is relaxed here on the product owner's explicit call because credential restore is what makes browser automation usable at all. The mitigation is NOT the allowlist — it is the tool's own in-tool approval, which stays mandatory (see builtin/index.ts) and is never auto-approved for an external runtime. If that approval is ever made skippable, this entry must go back to excluded.",
      },
      availability: (ctx) => isInjectCredentialAvailable(ctx.cwd, ctx.settingsScope),
    }),
  },
];

export const BUILTIN_TOOLS: BuiltinTool[] = BUILTIN_CONTRIBUTIONS.map(
  ({ execute, ...contribution }) => ({
    ...contribution,
    execute: async (args, ctx) => toToolExecutionResult(await execute(args, ctx)),
  }),
);

const KNOWN_TOOL_PROMPT_SECTIONS = new Set(["browser"]);

export function validateBuiltinToolExposures(tools: readonly BuiltinTool[] = BUILTIN_TOOLS): void {
  const byName = new Map(tools.map((tool) => [tool.definition.name, tool]));
  if (byName.size !== tools.length)
    throw new Error("Builtin tool catalog contains duplicate names");
  for (const tool of tools) {
    const { name } = tool.definition;
    if (!Array.isArray(tool.exposure.presetTags)) {
      throw new Error(`Builtin tool '${name}' is missing presetTags`);
    }
    for (const section of tool.exposure.promptSections ?? []) {
      if (!KNOWN_TOOL_PROMPT_SECTIONS.has(section)) {
        throw new Error(`Builtin tool '${name}' references unknown prompt section '${section}'`);
      }
    }
    for (const requiredName of tool.exposure.requires ?? []) {
      const required = byName.get(requiredName);
      if (!required)
        throw new Error(`Builtin tool '${name}' requires unknown tool '${requiredName}'`);
      for (const tag of tool.exposure.presetTags) {
        if (!required.exposure.presetTags.includes(tag)) {
          throw new Error(`Builtin tool '${name}' requires '${requiredName}' in preset '${tag}'`);
        }
      }
    }
  }
}

validateBuiltinToolExposures();

/** Derive a preset's tool list and safe defaults from any composed tool catalog. */
export function derivePresetExposure(
  tag: string,
  tools: readonly BuiltinTool[] = BUILTIN_TOOLS,
): {
  builtinTools: string[];
  defaultPermissionRules: PermissionRule[];
} {
  const selected = tools.filter((tool) => tool.exposure.presetTags.includes(tag));
  return {
    builtinTools: selected.map((tool) => tool.definition.name),
    defaultPermissionRules: selected.flatMap((tool) => [
      ...(tool.exposure.defaultPermissionRules ?? []),
    ]),
  };
}

/** Backwards-compatible name for callers deriving only from the core catalog. */
export function deriveBuiltinPresetExposure(tag: string): {
  builtinTools: string[];
  defaultPermissionRules: PermissionRule[];
} {
  return derivePresetExposure(tag, BUILTIN_TOOLS);
}

export function deriveToolGatedPromptSections(
  tools: readonly BuiltinTool[] = BUILTIN_TOOLS,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const tool of tools) {
    for (const section of tool.exposure.promptSections ?? []) {
      (result[section] ??= []).push(tool.definition.name);
    }
  }
  return result;
}

/** Compatibility view consumed by engine + executor; metadata is authoritative. */
export const BUILTIN_TOOL_GUARDS: Map<string, BuiltinToolGuard> = new Map(
  BUILTIN_TOOLS.flatMap((tool) =>
    tool.exposure.availability
      ? ([[tool.definition.name, tool.exposure.availability]] as const)
      : [],
  ),
);

/** UseCredential is available when the cwd's credential metadata has ≥1 entry. */
export function isUseCredentialAvailable(
  cwd: string,
  settingsScope?: import("../../settings/manager.js").SettingsScope,
): boolean {
  try {
    return listCredentialEntries(cwd, credentialAccessScope(settingsScope)).length > 0;
  } catch {
    return false;
  }
}
