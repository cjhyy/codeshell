/**
 * Run tooling — per-run tool surface assembly for Engine.runExclusive:
 * ToolContext construction, the permission classifier + executor pipeline,
 * MCP connection, and the per-turn tool-definition visibility pass.
 * The sub-agent spawner and sandbox resolution stay in engine.ts (the
 * `new Engine(` allowlist and RunEnvironmentResolver own them).
 */
import { recordModelTraceEvent } from "../model-traces/context.js";
import { VERSION } from "../version.js";
import type {
  MCPServerConfig,
  PermissionMode,
  SessionToolSelection,
  TaskInfo,
  ToolCall,
  ToolDefinition,
} from "../types.js";
import type { SettingsScope } from "../settings/manager.js";
import type {
  ToolContext,
  ToolRunYieldReason,
  ToolRunYieldReceipt,
} from "../tool-system/context.js";
import { ToolExecutor } from "../tool-system/executor.js";
import { InvestigationGuard } from "../tool-system/investigation-guard.js";
import { TaskGuard } from "../tool-system/task-guard.js";
import { PermissionClassifier, InteractiveApprovalBackend } from "../tool-system/permission.js";
import { liveProfileCeilings } from "../profile/permission-ceiling.js";
import { readWorkspaceProfile } from "../profile/store.js";
import { MCPManager } from "../tool-system/mcp-manager.js";
import { mcpToolOrigin } from "../tool-system/mcp-tool-name.js";
import type { ToolRegistry } from "../tool-system/registry.js";
import type { HookRegistry } from "../hooks/registry.js";
import type { FeatureFlagOverrides } from "../settings/feature-flags.js";
import type { CapabilityOverride } from "../settings/schema.js";
import { buildToolVisibility } from "../tool-system/tool-visibility.js";
import {
  prepareToolPolicySnapshot,
  snapshotMcpToolPolicies,
} from "../tool-system/prepare-tool-policy.js";
import { resolveToolPolicySnapshot } from "../tool-system/tool-policy-snapshot.js";
import type { PreloadedToolTexts } from "./run-context-ledger.js";
import type { PermissionController } from "./permission-controller.js";
import type { EngineRunOptions, RunBehaviorProfile, RunToolRegistration } from "./run-types.js";
import type { LifetimeScope } from "../composition/lifetime.js";
import { normalizeSessionToolSelection, RunToolSurface } from "../tool-system/run-tool-surface.js";
import { routeInitialTools, type TaskToolRoutingPolicy } from "../preset/task-tool-routing.js";
import { logger } from "../logging/logger.js";
import { canExposeNativeToolDefinition } from "../llm/native-tool-discovery.js";
import { resolvePromptCachePolicy } from "../llm/prompt-cache.js";
import { addShellWorkspaceOption } from "../tool-system/builtin/bash.js";
import { callToolDef } from "../tool-system/builtin/call-tool.js";
import { formatPreloadedToolSchemas } from "../tool-system/builtin/tool-search.js";
import {
  formatSessionMessageTargets,
  sendMessageToSessionToolDef,
} from "../tool-system/builtin/send-message-to-session.js";
import type { SessionMessageTarget } from "../session/session-message.js";
import {
  rebaseToolSelection,
  selectionForToolCacheCycle,
  toolCacheIdleLimitMs,
  toolCacheIdentity,
} from "./tool-cache-cycle.js";

/** Fold once per Run from the unmodified transport baseline; unknown names cannot create servers. */
export function snapshotRunMcpServers(
  baseline: Record<string, MCPServerConfig>,
  overrides?: Record<string, CapabilityOverride>,
): Record<string, MCPServerConfig> {
  return Object.fromEntries(
    Object.entries(baseline).map(([name, config]) => {
      const snapshot = structuredClone(config);
      const override = overrides?.[name];
      if (override === "on" || override === "off") snapshot.enabled = override === "on";
      return [name, snapshot];
    }),
  );
}

/**
 * Load the routed tools missing from the frozen head, on a Session's first run
 * only: their schemas ride the context ledger after the head (a snapshot-only
 * section) and they become callable exactly like a ToolSearch selection. At
 * the next cold boundary they join the head like any other discovery.
 */
export function preloadRoutedTools(
  surface: RunToolSurface,
  routedNames: readonly string[],
): string {
  const head = new Set(surface.snapshot().map((tool) => tool.name));
  const extras = routedNames.filter(
    (name) => name !== "CallTool" && !head.has(name) && surface.isEligible(name),
  );
  if (extras.length === 0) return "";
  const { output, loaded } = formatPreloadedToolSchemas(surface.getCatalog(), extras);
  if (loaded.length === 0) return "";
  surface.select(loaded);
  return `Tools loaded for this task in addition to the tools field:\n\n${output}`;
}

/** What each team role's instructions tell it to call. */
const TEAM_ROLE_TOOLS = {
  member: ["TeamControl"],
  lead: ["TeamControl", "SendMessageToSession"],
} as const;

/**
 * Load the tools of the role the Host established for this turn. Unlike routed
 * tools this happens on every turn with the role: the same Session can be a
 * direct chat on one turn and an assigned member on the next. The frozen head
 * stays as it is; the schemas ride a context section of their own, sent again
 * only when they change and withdrawn on a turn without the role.
 *
 * The catalog's SendMessageToSession names this turn's targets, which change
 * with every @. Here it is described without them, and they go in a small
 * section of their own, so a new choice of targets does not repeat the schemas.
 */
export function preloadTeamTools(
  surface: RunToolSurface,
  role: keyof typeof TEAM_ROLE_TOOLS | undefined,
  targets: readonly SessionMessageTarget[] = [],
): Pick<PreloadedToolTexts, "teamTools" | "teamTargets"> {
  // Without the discovery adapter every eligible tool is already in the head.
  if (!role || !surface.isEligible("CallTool")) return {};
  const names = TEAM_ROLE_TOOLS[role].filter((name) => surface.isEligible(name));
  if (names.length === 0) return {};
  const { name: messaging, description, inputSchema } = sendMessageToSessionToolDef;
  const { output, loaded } = formatPreloadedToolSchemas(
    surface
      .getCatalog()
      .map((tool) => (tool.name === messaging ? { ...tool, description, inputSchema } : tool)),
    names,
  );
  if (loaded.length === 0) return {};
  surface.select(loaded);
  return {
    teamTools: `Tools loaded for your role in the team, no ToolSearch needed:\n\n${output}`,
    ...(loaded.includes(messaging) && {
      teamTargets: `For ${messaging}, target_session_id must be one of these ids.\n${formatSessionMessageTargets(targets)}`,
    }),
  };
}

export function registerRunTools(
  scope: LifetimeScope,
  registry: ToolRegistry,
  registrations: readonly RunToolRegistration[] = [],
): void {
  const names = new Set<string>();
  for (const { definition } of registrations) {
    if (names.has(definition.name) || registry.hasTool(definition.name))
      throw new Error(`Run tool name is already in use: ${definition.name}`);
    names.add(definition.name);
  }
  for (const { definition, execute } of registrations) {
    const owner = definition.clientHosted;
    scope.own(
      registry.registerTool(
        definition,
        execute,
        owner
          ? {
              presetTags: [],
              availability: ({ sessionId }) =>
                sessionId === owner.route.sessionId && owner.isAuthorized(),
            }
          : undefined,
      ),
    );
  }
}

/** Keep current eligibility separate from schemas frozen for the cache cycle. */
export function initializeRunToolSurface(
  toolCtx: ToolContext,
  initialToolNames: readonly string[] | undefined,
  assembleCatalog: () => ToolDefinition[],
  routing?: {
    taskText: string;
    policy?: TaskToolRoutingPolicy;
    /** A profile's allowlist can opt into a small, stable discovery surface. */
    fixedHead?: boolean;
    toolCacheRevision?: number;
    injected?: boolean;
    selection?: unknown;
    onSelectionChanged?: (selection: SessionToolSelection) => void;
    /**
     * Context text carrying schemas loaded after the head, for the task or for
     * this turn's team role; empty when none were loaded.
     */
    onPreloadedTools?: (contextText: string, kind: keyof PreloadedToolTexts) => void;
  },
): ToolDefinition[] {
  const toolDiscovery = toolCtx.llmConfig
    ? resolvePromptCachePolicy(toolCtx.llmConfig).toolDiscovery
    : "call-tool";
  // CallTool is a wire adapter, never a product capability or an external Host tool.
  const assembleModelCatalog = () => {
    const definitions = assembleCatalog().map((definition) =>
      toolDiscovery === "tool-reference" && definition.name === "ToolSearch"
        ? {
            ...definition,
            description:
              'Find available tools by keyword, then use "select:ToolName" (or comma-separated names) to load their definitions. ' +
              "Invoke tools returned as native references directly by their exact names with schema-matching arguments. " +
              "For tools returned as full schema text, use CallTool with the exact name and matching args. " +
              "If an exact tool is unavailable, do not retry unless the Session context changes.",
          }
        : definition,
    );
    return definitions.some((tool) => tool.name === "ToolSearch")
      ? [...definitions.filter((tool) => tool.name !== "CallTool"), callToolDef]
      : definitions.filter((tool) => tool.name !== "CallTool");
  };
  const catalog = assembleModelCatalog();
  const identity = toolCacheIdentity(toolCtx.llmConfig);
  // A static profile revision can invalidate a persisted declaration once.
  // Live visibility, user settings and tool results must never enter this key.
  const revision = routing?.fixedHead ? routing.toolCacheRevision : undefined;
  const cacheVersion = revision === undefined ? VERSION : `${VERSION}/${revision}`;
  let selection = normalizeSessionToolSelection(
    selectionForToolCacheCycle(routing?.selection, identity, {
      now: Date.now(),
      cacheVersion,
      idleLimitMs: toolCacheIdleLimitMs(toolCtx.llmConfig),
    }),
  );
  // A legacy selection has no frozen native directory. Its first native request
  // is a cold boundary; an explicitly saved empty directory is already complete.
  // Unsendable legacy declarations could not establish a native cache prefix;
  // migrate them once into portable discoveries instead of repeating API errors.
  if (
    toolDiscovery === "tool-reference" &&
    selection &&
    (selection.deferredDefinitions === undefined ||
      [...(selection.frozenDefinitions ?? []), ...selection.deferredDefinitions].some(
        (definition) => !canExposeNativeToolDefinition(definition),
      ))
  )
    selection = rebaseToolSelection(selection);
  // Preserve unrecognized stored state. A recognized legacy table, however, must
  // be replaced by the migrated snapshot on this run.
  const preserveUnknownSelection = routing?.selection !== undefined && !selection;
  // An existing eager Session can have a frozen catalog without any discovery
  // adapters. On migration or a cold rebase, start from the profile's fixed set
  // instead of promoting every previously loaded tool to a permanent declaration.
  // A warm compatible snapshot and its selected tools must remain untouched.
  if (routing?.fixedHead && selection) {
    const discovery = catalog.some((tool) => tool.name === "ToolSearch");
    const frozen = new Set(selection.frozenDefinitions?.map((tool) => tool.name));
    if (
      discovery
        ? !frozen.has("ToolSearch") || !frozen.has("CallTool")
        : selection.names.includes("ToolSearch")
    ) {
      selection = undefined;
    }
  }
  const persistSelection = preserveUnknownSelection
    ? undefined
    : (next: SessionToolSelection) => routing?.onSelectionChanged?.(next);
  const routed =
    selection || routing?.injected
      ? {
          // A host continuation carries results, not a new tool-routing intent.
          initialToolNames: selection && initialToolNames !== undefined ? [] : initialToolNames,
          reason: "no_match" as const,
          matchedRuleIds: [],
        }
      : routeInitialTools({
          initialToolNames,
          eligibleToolNames: catalog.map((tool) => tool.name),
          taskText: routing?.taskText ?? "",
          policy: routing?.policy,
        });
  if (routed.reason === "matched") {
    logger.info("tool.surface.routed", {
      cat: "tool",
      reason: routed.reason,
      ruleIds: routed.matchedRuleIds,
      initialTools: routed.initialToolNames,
      initialCount: routed.initialToolNames?.length ?? 0,
      eligibleCount: catalog.length,
    });
  }
  // The frozen head is the preset's fixed set, never the routed one: two new
  // Sessions of one preset then send identical tools and system prompts, so a
  // later Session reads the head an earlier one cached. Routed extras are
  // loaded after the head instead (preloadRoutedTools).
  const surface = new RunToolSurface(
    catalog.some((tool) => tool.name === "ToolSearch")
      ? routed.reason === "matched"
        ? initialToolNames
        : routed.initialToolNames
      : undefined,
    {
      selection:
        selection && (routing?.selection as { version?: unknown })?.version === 1
          ? { ...selection, version: 1 }
          : selection,
      onSelectionChanged: persistSelection,
      fixedHead: routing?.fixedHead,
      cacheVersion,
      cacheIdentity: identity,
      toolDiscovery,
      ...(toolDiscovery === "tool-reference"
        ? { canExposeDefinition: canExposeNativeToolDefinition }
        : {}),
    },
  );
  toolCtx.runToolSurface = surface;
  surface.updateCatalog(catalog);
  if (routed.reason === "matched")
    routing?.onPreloadedTools?.(
      preloadRoutedTools(surface, routed.initialToolNames ?? []),
      "routedTools",
    );
  const { teamTools, teamTargets } = preloadTeamTools(
    surface,
    toolCtx.teamControl?.role,
    toolCtx.sessionMessages?.targets,
  );
  if (teamTools) routing?.onPreloadedTools?.(teamTools, "teamTools");
  if (teamTargets) routing?.onPreloadedTools?.(teamTargets, "teamTargets");
  persistSelection?.(surface.getSelection());
  toolCtx.refreshRunToolEligibility = () => surface.updateCatalog(assembleModelCatalog());
  let previousNames: string[] | undefined;
  toolCtx.refreshRunTools = () => {
    toolCtx.refreshRunToolEligibility!();
    const snapshot = surface.snapshot();
    // Goal/domain state rebases may replace the live Session since selection changed.
    persistSelection?.(surface.getSelection());
    const names = snapshot.map((tool) => tool.name);
    toolCtx.modelToolNames = new Set(names);
    if (JSON.stringify(names) !== JSON.stringify(previousNames)) {
      logger.info("tool.surface.changed", {
        cat: "tool",
        reason: previousNames ? "selection_or_eligibility_change" : "initial",
        activeTools: names,
        eligibleCount: surface.getCatalog().length,
      });
      previousNames = names;
    }
    return surface.requestSnapshot();
  };
  return surface.snapshot();
}

/** engine.ts L1485-1522 —— ToolContext 组装(spawner、agentDefinitions、base 由调用方传入)。 */
export function buildRunToolContext(args: {
  base: ToolContext; // this.buildToolContext(cwd, sessionProfileOverrides, profileMemoryDir)
  options: EngineRunOptions | undefined;
  configApprovalRouter: ToolContext["approvalRouter"];
  runPermissionMode: ToolContext["permissionMode"];
  runPlanMode: boolean;
  subAgentSpawner: ToolContext["subAgentSpawner"];
  agentDefinitions: ToolContext["agentDefinitions"];
  sandbox: ToolContext["sandbox"]; // engine 已完成 network 贴附的 backend(或 off)
  cwd: string;
  workspace: ToolContext["workspace"];
  shellEnv: ToolContext["shellEnv"];
  profile: RunBehaviorProfile | undefined;
  profileParams: Readonly<Record<string, unknown>>;
  reportResult: (key: string, value: unknown) => void;
}): ToolContext {
  const { options, profile, profileParams } = args;
  const pendingRunYield = new Set<ToolRunYieldReason>();
  let preparedPark: { origin: string; id: string; activate(): boolean } | undefined;
  const consumeRunYield = (reason: ToolRunYieldReason): ToolRunYieldReceipt => {
    if (!pendingRunYield.delete(reason)) return false;
    if (reason !== "background_notification" || !preparedPark) return true;
    const park = preparedPark;
    preparedPark = undefined;
    return park.origin === (toolCtx.originClientMessageId ?? toolCtx.backgroundParkOrigin) &&
      park.activate()
      ? { waitId: park.id }
      : false;
  };
  // sessionId is filled in after the session bundle is resolved below
  // (the session may be cold-started or resumed). Until then this is
  // intentionally shaped as a mutable local; we treat it as immutable
  // after the assignment.
  const toolCtx: ToolContext = {
    ...args.base,
    approvalRouter: options?.approvalRouter ?? args.configApprovalRouter,
    permissionMode: args.runPermissionMode,
    ...(options?.permissionCeiling && { runPermissionCeiling: options.permissionCeiling }),
    allowBackgroundShells:
      args.base.allowBackgroundShells !== false && options?.allowBackgroundShells !== false,
    signal: options?.signal,
    planMode: args.runPlanMode,
    // Calls receive copies of the context. Update the one the executor checks,
    // keeping the original Host permission intact for this and later runs.
    setRunPlanning(active) {
      if (args.runPlanMode) return false;
      toolCtx.planMode = active;
      return true;
    },
    subAgentSpawner: args.subAgentSpawner,
    agentDefinitions: args.agentDefinitions,
    // Stamp the resolved network policy onto the backend the tools see so
    // Bash can surface "网络 deny" on its result. Shallow-copy (don't mutate
    // the cached backend) — `wrap`/`hintForBlockedOutput` are plain function
    // properties and survive the spread. Off keeps network undefined.
    sandbox: args.sandbox,
    cwd: args.cwd,
    workspace: args.workspace,
    shellEnv: args.shellEnv,
    // TodoWrite reads this to push task_update events independently
    // of its return value, so the UI's pinned task panel refreshes
    // immediately rather than after the LLM next surfaces the
    // snapshot. wrappedOnStream snoops the same channel to keep
    // latestTodos current for TaskGuard.
    streamCallback: options?.onStream,
    setCwd(nextCwd: string) {
      toolCtx.cwd = nextCwd;
    },
    ...(options?.prepareBackgroundPark && {
      backgroundParkOrigin: options.backgroundParkOrigin,
      armBackgroundPark(request: import("../runtime/background-wait.js").BackgroundParkRequest) {
        if (preparedPark) return;
        const prepared = options.prepareBackgroundPark?.(request);
        if (!prepared) return;
        preparedPark = { origin: request.origin, id: prepared.id, activate: prepared.activate };
        pendingRunYield.add("background_notification");
        return prepared.id;
      },
    }),
    runYield: {
      // Reasons accumulate independently — a batch may both commit a host
      // reply and launch background work; the turn loop decides precedence.
      request(reason) {
        pendingRunYield.add(reason);
      },
      peek(reason) {
        return pendingRunYield.has(reason);
      },
      consume(reason) {
        return !!consumeRunYield(reason);
      },
      consumeWithReceipt: consumeRunYield,
    },
    skillAllowlist:
      options?.skillAllowlist !== undefined
        ? [...options.skillAllowlist]
        : args.base.skillAllowlist,
  };
  if (options?.toolAllowlist !== undefined) {
    toolCtx.allowedToolNames = new Set(options.toolAllowlist);
  } else if (profile?.allowedToolNames) {
    toolCtx.allowedToolNames = profile.allowedToolNames;
  }
  if (profile?.createRunServices) {
    toolCtx.runScopedServices = profile.createRunServices({
      profileParams,
      reportResult: (key, value) => {
        args.reportResult(key, value);
      },
    });
  }
  return toolCtx;
}

/** engine.ts L1876-1933 —— 权限分类器 + 审批监听 + ToolExecutor + guards。 */
export function buildRunPermissionPipeline(args: {
  permissionController: PermissionController;
  unresolvedToolUses?: readonly ToolCall[];
  mode: PermissionMode;
  cwd: string;
  approvalRouter: ToolContext["approvalRouter"];
  sessionId: string;
  toolRegistry: ToolRegistry;
  hooks: HookRegistry;
  toolCtx: ToolContext;
  signal: AbortSignal | undefined;
  readOnlySession: boolean;
  headless: boolean;
  getLatestTodos: () => TaskInfo[];
  onApprovalPhase: (waiting: boolean, toolName: string | undefined) => void;
}): { permission: PermissionClassifier; toolExecutor: ToolExecutor } {
  const mode = args.mode;
  const { rules: defaultRules, backend: approvalBackend } = args.permissionController.build(
    mode,
    args.cwd,
    args.approvalRouter,
  );

  const permission = new PermissionClassifier(
    defaultRules,
    mode,
    approvalBackend,
    (toolName) => mcpToolOrigin(args.toolRegistry.getTool(toolName)),
    args.cwd,
  );
  // The digital human's ceiling binds every tool decision of this run, read live,
  // together with any ceiling the Host imposed on this run (scheduled tasks).
  const profileCeilings = liveProfileCeilings(
    () => args.toolCtx.workspaceProfileName,
    readWorkspaceProfile,
  );
  permission.setCeiling(() => {
    const run = args.toolCtx.runPermissionCeiling;
    return run ? [...profileCeilings(), run] : profileCeilings();
  });
  permission.setApprovalStateListener((waiting, toolName) => {
    args.onApprovalPhase(waiting, toolName);
  });
  // Approval waits are traced here. The `notification` hook for them is
  // emitted where the user-facing decision is registered (protocol
  // decision-notification-hooks.ts), which also knows the request id.
  const approvalSpans = new Map<string, number>();
  permission.setApprovalEventListener((event) => {
    const startedAt =
      event.phase === "requested" ? Date.now() : approvalSpans.get(event.observationId);
    if (event.phase === "requested" && startedAt !== undefined)
      approvalSpans.set(event.observationId, startedAt);
    if (event.phase === "resolved") approvalSpans.delete(event.observationId);
    if (startedAt !== undefined)
      recordModelTraceEvent({
        id: event.observationId,
        startedAt,
        kind: "approval",
        name: event.toolName,
        sessionId: args.sessionId,
        status:
          event.phase === "requested"
            ? "waiting"
            : event.error
              ? "failed"
              : event.approved
                ? "approved"
                : "rejected",
        ...(event.phase === "requested" ? { first: true } : {}),
        ...(event.phase === "resolved" ? { endedAt: Date.now() } : {}),
        input: { riskLevel: event.riskLevel },
        error: event.error,
        ...(event.approved !== undefined ? { output: { approved: event.approved } } : {}),
      });
  });
  args.permissionController.attach(permission, args.approvalRouter);

  // If the backend is the interactive one, wire it for project-scope
  // persistence: it needs cwd to find settings.local.json, and a callback
  // to apply newly-saved rules to the live classifier so subsequent calls
  // in this same session don't re-prompt. Headless/auto backends skip
  // this — they don't prompt, so there are no project rules to persist.
  if (approvalBackend instanceof InteractiveApprovalBackend) {
    approvalBackend.setSessionContext(args.sessionId, {
      cwd: args.cwd,
      onProjectRules: (rules) => {
        // A new project grant must not precede an existing denial or question.
        permission.reconfigure(mode, approvalBackend, [...defaultRules, ...rules]);
      },
    });
  }

  const toolExecutor = new ToolExecutor(
    args.toolRegistry,
    permission,
    args.hooks,
    args.unresolvedToolUses,
  );
  const investigationGuard = new InvestigationGuard();
  if (args.readOnlySession) {
    investigationGuard.setPolicy("read-only-review");
  } else if (args.headless) {
    investigationGuard.setSoftMode(true);
  }
  toolExecutor.setInvestigationGuard(investigationGuard);
  toolExecutor.setTaskGuard(new TaskGuard(() => args.getLatestTodos()));

  // Wire abort signal for cascading cancellation + per-Engine ToolContext
  toolExecutor.setSignal(args.signal);
  toolExecutor.setContext(args.toolCtx);

  return { permission, toolExecutor };
}

/** engine.ts L1986-2003 —— MCP 连接(Runtime 池优先,回退 per-Engine)。 */
export async function connectRunMcp(args: {
  mcpServers: Record<string, MCPServerConfig>;
  mcpDisabled: boolean;
  getManager: () => MCPManager | undefined;
  setManager: (manager: MCPManager) => void;
  runtimePool: MCPManager | undefined;
  toolRegistry: ToolRegistry;
  engineForConnect: Parameters<MCPManager["connectAll"]>[1];
  toolContext?: Parameters<MCPManager["connectAll"]>[3] &
    Pick<ToolContext, "mcpServerFailures" | "allowedMcpServers">;
  emitNotificationHook: (payload: Record<string, unknown>) => void;
  retainRun?: (release: () => Promise<void>) => void;
}): Promise<ReadonlyMap<string, string>> {
  const failures = new Map<string, string>();
  if (args.toolContext) args.toolContext.mcpServerFailures = failures;
  // A pool may outlive a run and the engine registry may predate discovery.
  // Refresh scope and the engine's MCP-only view on every run (including cwd
  // and project changes); identical scopes still share a single transport.
  const enabledServers = args.mcpDisabled ? {} : args.mcpServers;
  if (!args.getManager() && Object.keys(enabledServers).length > 0) {
    args.setManager(args.runtimePool ?? new MCPManager(args.toolRegistry));
  }
  const manager = args.getManager();
  if (!manager) return failures;
  if (args.toolContext && args.retainRun)
    args.retainRun(() => manager.releaseRun(args.toolContext!));
  await manager.connectAll(
    enabledServers,
    args.engineForConnect,
    (event) => {
      if (
        event.type === "mcp_server_failed" &&
        (!args.toolContext?.allowedMcpServers ||
          args.toolContext.allowedMcpServers.has(event.server))
      ) {
        failures.set(event.server, event.error ?? "Initialization failed.");
      }
      args.emitNotificationHook({
        kind: event.type,
        server: event.server,
        ...(event.error ? { error: event.error } : {}),
      });
    },
    args.toolContext,
    args.retainRun !== undefined,
  );
  const requiredFailures = [...failures].filter(
    ([server]) => enabledServers[server]?.required === true,
  );
  if (requiredFailures.length > 0) {
    args.toolContext?.signal?.throwIfAborted();
    const details = requiredFailures.map(
      ([server, error]) => `- ${JSON.stringify(server)}: ${error}`,
    );
    throw new Error(["Required MCP servers failed to initialize.", ...details].join("\n"));
  }
  manager.syncToolsToRegistry(
    args.toolRegistry,
    args.toolContext,
    new Set(
      Object.entries(enabledServers)
        .filter(([, config]) => config.enabled !== false)
        .map(([name]) => name),
    ),
  );
  return failures;
}

/**
 * Inputs to {@link buildToolVisibility}. This is the whole set of run state that
 * a tool-availability guard is allowed to branch on — naming it keeps the
 * contract explicit for callers that assemble a tool surface WITHOUT an Engine
 * run (e.g. a session-scoped host exposing tools to an external Agent Runtime).
 */
export { buildToolVisibility, type ToolVisibilityInputs } from "../tool-system/tool-visibility.js";

/** Prepare shared eligibility data, then write native per-run execution context explicitly. */
export function assembleRunToolDefs(args: {
  toolRegistry: ToolRegistry;
  toolCtx: ToolContext;
  guardCwd: string;
  hasRunnableGoal: boolean;
  settingsScope: SettingsScope;
  builtinToolHost: string | undefined;
  isSubAgent: boolean;
  behaviorProfileId: string | undefined;
  profileMeta: Record<string, unknown> | undefined;
  builtinOverride: Record<string, CapabilityOverride> | undefined;
  mcpServers: Record<string, MCPServerConfig>;
  mcpDisabled: boolean;
  featureFlags: FeatureFlagOverrides | undefined;
  profileAllowedToolNames: ReadonlySet<string> | undefined;
  runPlanMode: boolean;
}): ToolDefinition[] {
  const { toolCtx } = args;
  const visibility = buildToolVisibility({
    cwd: args.guardCwd,
    contextStrategy: toolCtx.contextNotes ? toolCtx.contextStrategy : undefined,
    workspace: toolCtx.workspace,
    hasGoal: args.hasRunnableGoal,
    sessionId: toolCtx.sessionId,
    settingsScope: args.settingsScope,
    projectTrusted: toolCtx.projectTrusted,
    host: args.builtinToolHost,
    hasBrowserAutomation: toolCtx.browser !== undefined,
    isSubAgent: args.isSubAgent,
    rootSessionId: toolCtx.rootSessionId,
    behaviorProfile: args.behaviorProfileId,
    teamRole: toolCtx.teamControl?.role,
    sessionMessageTargets: toolCtx.sessionMessages?.targets,
    profileMeta: args.profileMeta,
  });
  const registryNames = new Set(args.toolRegistry.getToolDefinitions().map((tool) => tool.name));
  const disabledBuiltinNames = Object.entries(args.builtinOverride ?? {})
    .filter(([name, state]) => state === "off" && registryNames.has(name))
    .map(([name]) => name);
  const snapshot = prepareToolPolicySnapshot({
    registry: args.toolRegistry,
    visibility,
    disabledBuiltinNames,
    allowedToolNames: args.profileAllowedToolNames,
    mcpServers: args.mcpServers,
    mcpDisabled: args.mcpDisabled,
    featureFlags: args.featureFlags,
    agentDefinitions: toolCtx.agentDefinitions,
    planMode: args.runPlanMode,
  });
  const definitions = resolveToolPolicySnapshot(snapshot);
  if (
    toolCtx.prepareShellTask &&
    toolCtx.allowBackgroundShells !== false &&
    !args.runPlanMode &&
    !args.isSubAgent &&
    args.toolRegistry.getTool("Bash")?.source === "builtin"
  ) {
    const bash = definitions.find((tool) => tool.name === "Bash");
    if (bash) addShellWorkspaceOption(bash);
  }
  toolCtx.toolVisibility = visibility;
  toolCtx.disabledBuiltins = args.builtinOverride
    ? new Set(snapshot.disabledBuiltinNames)
    : undefined;
  toolCtx.allowedMcpServers = new Set(snapshot.allowedMcpServers);
  toolCtx.mcpToolPolicies = snapshotMcpToolPolicies(snapshot);
  toolCtx.searchableToolDefinitions = definitions;
  return definitions;
}
