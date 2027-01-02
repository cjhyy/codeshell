/**
 * Session-scoped tool host for external Agent Runtimes.
 *
 * An external runtime (Codex, Claude Code) drives its own agent loop and its own
 * native tools. When it wants a CODESHELL tool it comes back in over MCP, and
 * this is what it reaches: a narrow, per-business-session surface that exposes an
 * explicitly allowlisted subset of the registry.
 *
 * The single rule that matters: **every call goes through
 * `ToolExecutor.executeSingle()`**. `ToolRegistry` is not a security boundary —
 * calling it directly would skip visibility, plan mode, argument validation, path
 * policy, permission, sandbox, hooks, and result redaction. The MCP transport,
 * the model's chosen tool name, and its arguments are all untrusted; the business
 * session context is bound here by the host, out of band.
 *
 * Deliberately domain-agnostic: no Claude/Codex/Electron/coding literals. The
 * runtime adapters live in the coding capability and talk to this through the
 * `SessionToolHost` interface.
 */
import type { MCPServerConfig, PermissionMode, ToolDefinition, ToolResult } from "../types.js";
import type { ToolContext } from "./context.js";
import { ToolExecutor } from "./executor.js";
import { ToolRegistry } from "./registry.js";
import { PermissionClassifier, type ApprovalBackend } from "./permission.js";
import { rememberSessionApprovals } from "./session-approval-memory.js";

/** The memory this host keeps, for a runtime adapter's own native-tool prompts. */
export { rememberSessionApprovals };
import { HookRegistry } from "../hooks/registry.js";
import { registerConfiguredHooks } from "../hooks/register-configured-hooks.js";
import { SettingsManager } from "../settings/manager.js";
import { buildToolVisibility, type ToolVisibilityInputs } from "./tool-visibility.js";
import { composePermissionRules } from "../engine/permission-controller.js";
import type { CapabilityOverrides } from "../settings/schema.js";
import {
  readSessionToolPolicy,
  SessionToolPolicyError,
  type SessionToolPolicyOptions,
} from "./session-tool-policy.js";
import { prepareToolPolicySnapshot, snapshotMcpToolPolicies } from "./prepare-tool-policy.js";
import {
  ConfiguredMcpPermissionClassifier,
  ConfiguredSessionMcp,
} from "./session-configured-mcp.js";
import { mcpToolOrigin } from "./mcp-tool-name.js";
import { resolveToolPolicySnapshot } from "./tool-policy-snapshot.js";

/**
 * Permission modes an external session may use.
 *
 * `bypassPermissions` and `dontAsk` are excluded at the type level because they
 * short-circuit `PermissionClassifier` entirely (it returns allow / deny before
 * consulting any rule). Under either one, "the call went through ToolExecutor"
 * becomes true but meaningless. The external runtime's OWN permission mode is a
 * separate thing and is unaffected by this — it governs that runtime's native
 * tools, not CodeShell's.
 */
export type ExternalSessionPermissionMode = Exclude<
  PermissionMode,
  "bypassPermissions" | "dontAsk"
>;

const FORBIDDEN_MODES: ReadonlySet<string> = new Set(["bypassPermissions", "dontAsk"]);

/**
 * Which tools an external runtime may see and call.
 *
 * Allowlist only — no "everything in the registry", no prefix matching. A tool
 * that is not named here does not exist as far as the runtime is concerned, and
 * naming it anyway is an error rather than a silent no-op.
 */
export interface ExternalToolExposurePolicy {
  mode: "allowlist";
  toolNames: ReadonlySet<string>;
  /**
   * Optional per-tool argument narrowing, for tools that multiplex several
   * operations behind one name (e.g. a Panel tool with list/open/tools/invoke).
   * Each value is a regex source matched against the whole argument value —
   * patterns are anchored for you, see {@link matchesWholeValue}.
   *
   * This binds on `execute()`, not just `listTools()`: describing a limit only in
   * the advertised schema would leave it advisory, and the arguments come from
   * the model.
   *
   * **Scope, stated plainly:** this constrains only the keys it names. Keys the
   * pattern does not mention pass through untouched, so it is a good fit for
   * "which action may run" and a poor one for "what may that action do".
   * Restricting a nested payload (e.g. the arguments a Panel tool forwards to a
   * Panel App) is the tool's own schema validation, not this. Do not treat an
   * `argsPatterns` entry as a sandbox for everything a tool might accept.
   */
  argsPatterns?: ReadonlyMap<
    string,
    Readonly<Record<string, string>> | readonly Readonly<Record<string, string>>[]
  >;
}

export interface SessionToolHost {
  readonly businessSessionId: string;
  /**
   * The base session ToolContext. Each invocation refreshes capability policy
   * into its own context, so concurrent calls do not mutate this shared base.
   *
   * Exposed read-only for stable host context such as `toolVisibility` and
   * `allowedToolNames`. The live disabled lists belong to each invocation and
   * are not reflected here. Do not mutate it; narrow the exposure policy instead.
   */
  readonly toolContext: ToolContext;
  listTools(): readonly ToolDefinition[];
  execute(
    call: { id: string; name: string; input: unknown },
    signal?: AbortSignal,
  ): Promise<ToolResult>;
  dispose(): Promise<void>;
}

/** Captured by the trusted Host, never decoded from a tool's JSON arguments. */
export interface SessionToolHostRunContext {
  /** Capability services captured for this exact submission, never a later turn. */
  runScopedServices?: ToolContext["runScopedServices"];
  runYield?: ToolContext["runYield"];
  /** Absent when a Host reminder has no recoverable real user intent. */
  operations: ToolContext["operations"];
  originClientMessageId: string;
  signal: AbortSignal;
  assertCurrent(): void;
  /** Pin observational recording to this invocation's captured submission owner. */
  runToolWithTrace?(
    toolCallId: string,
    operation: () => Promise<ToolResult>,
    toolName?: string,
  ): Promise<ToolResult>;
  workspaceProfileName?: ToolContext["workspaceProfileName"];
  isSourceProfileCurrent?: ToolContext["isSourceProfileCurrent"];
}

export interface CreateSessionToolHostOptions {
  businessSessionId: string;
  cwd: string;
  registry: ToolRegistry;
  permissionMode: ExternalSessionPermissionMode;
  /**
   * Trusted host grant for file paths, independent of tool permission rules.
   * Only pass "full" when the user selected full access for this session;
   * runtime tool arguments and contextOverrides cannot elevate this grant.
   */
  pathAccess?: ToolContext["pathAccess"];
  /**
   * The agent preset's permission rules (e.g.
   * `BUILTIN_AGENT_PRESETS.general.defaultPermissionRules`).
   *
   * Only the PRESET layer is supplied here. The rest of the stack — the standing
   * memory-scope carve-outs, mode-derived rules, and the user's own
   * `settings.permissions.rules` — is composed internally by
   * {@link composePermissionRules}, the same function the Native Engine uses.
   *
   * That composition is deliberately not left to the caller. An earlier revision
   * took a finished rule array, which turned an equivalence guarantee into an
   * unenforceable obligation: nothing checked that a caller reproduced
   * `PermissionController.build()`, and the easy mistake — omitting
   * `settings.permissions.rules` — meant a user's explicit "deny this tool" bound
   * the Native Engine but not the external runtime.
   */
  presetRules: readonly import("../types.js").PermissionRule[];
  /** Settings scope used to resolve the user's own permission rules. */
  settingsScope?: import("../settings/manager.js").SettingsScope;
  /** Trusted live session Profile overrides; {} suppresses project-profile fallback. */
  getProfileOverrides?: () => CapabilityOverrides;
  /** Already-authorized Host MCP connections. Defaults to none; never creates connections. */
  mcpServers?: Readonly<Record<string, MCPServerConfig>>;
  /** Allow this trusted Host to resolve CodeShell's configured MCP servers. */
  configuredMcp?: boolean;
  resolveConfiguredMcpServers?: SessionToolPolicyOptions["resolveConfiguredMcpServers"];
  /**
   * Whether the project at `cwd` has been trusted by the user.
   *
   * **Required, and there is no default** — an untrusted project's
   * `settings.permissions.rules` are withheld precisely to stop a cloned repo
   * self-authorizing. Every protocol-layer caller resolves this explicitly and
   * defaults it to `false`; an optional field defaulting to "trusted" here would
   * let a hostile repo grant an external runtime tools the user never trusted,
   * without the approval backend ever being consulted.
   *
   * Optional-plus-unsafe-default is the exact shape of the bug this whole
   * options object has now been bitten by twice. Hence: required.
   */
  projectTrusted: boolean;
  planMode: boolean;
  exposure: ExternalToolExposurePolicy;
  /** Revalidate reviewed contracts; can only narrow the names admitted at construction. */
  getExposure?: () => ExternalToolExposurePolicy;
  /**
   * Availability-guard inputs. Required, not optional: `ToolExecutor` SKIPS its
   * visibility gate when `toolCtx.toolVisibility` is absent, so omitting this
   * would not merely under-expose tools — it would make host-gated tools
   * callable in a context their guard was written to exclude.
   */
  visibility: ToolVisibilityInputs;
  /** Trusted live goal/profile/workspace facts; stable session authority is retained. */
  getVisibility?: () => ToolVisibilityInputs;
  approvalBackend?: ApprovalBackend;
  /**
   * Tool hooks for this session. When absent — the production path — the host
   * loads the SAME configured hooks a top-level Native Engine registers for
   * `cwd`: approved installed-plugin hooks plus `settings.hooks`, read through
   * `settingsScope` and `projectTrusted`, so an untrusted project's own hooks
   * are stripped exactly as they are for the Engine.
   *
   * An empty default used to mean `pre_tool_use` / `post_tool_use` were emitted
   * into nothing: every external-runtime call passed through ToolExecutor, yet
   * a user's deny hook never ran. Pass a registry only to replace that set
   * (tests, SDK embedders that own their hooks).
   */
  hooks?: HookRegistry;
  /**
   * Whether the model that will read this session's tool results accepts image
   * input. Tools such as browser_observe skip loading pixels otherwise.
   *
   * An external runtime has no CodeShell `llmConfig` to infer this from — its
   * model is chosen and called by the runtime — so the host declares it. Absent
   * falls back to `llmConfig`, which itself fails closed to "no vision".
   * Decided here, not through `contextOverrides`.
   */
  modelSupportsVision?: boolean;
  getModelSupportsVision?: () => boolean;
  /** Extra ToolContext seams the host supplies (panels, browser, askUser, …). */
  contextOverrides?: Partial<ToolContext>;
  /** Capture a concrete output owner once per tool invocation, before awaits. */
  getStreamCallback?: () => ToolContext["streamCallback"];
  /** Bind tool calls to one active logical submission before their first await. */
  captureRunContext?: () => SessionToolHostRunContext | undefined;
  signal?: AbortSignal;
}

/**
 * Whole-string match for an exposure pattern.
 *
 * Patterns are ANCHORED here rather than trusting the author to write `^…$`.
 * An unanchored `action: "list"` would also admit `"invoke_list"` — a silent
 * widening of a rule whose entire purpose is to narrow. Anchoring in one place
 * makes the safe reading the only reading; an author who deliberately writes
 * `^(list|open)$` gets the same result either way.
 */
function matchesWholeValue(source: string, value: string): boolean {
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${source})$`, "u");
  } catch {
    // A malformed pattern must not silently permit everything.
    return false;
  }
  return re.test(value);
}

function argsMatch(
  patterns:
    | Readonly<Record<string, string>>
    | readonly Readonly<Record<string, string>>[]
    | undefined,
  input: Record<string, unknown>,
): boolean {
  if (!patterns) return true;
  const alternatives = Array.isArray(patterns) ? patterns : [patterns];
  return alternatives.some((alternative) => argsPatternMatches(alternative, input));
}

function argsPatternMatches(
  patterns: Readonly<Record<string, string>>,
  input: Record<string, unknown>,
): boolean {
  for (const [key, source] of Object.entries(patterns)) {
    // Read own properties only: a model-supplied JSON body cannot smuggle a
    // match through the prototype chain.
    const value = Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined;
    // Only primitives are comparable. Objects/arrays are rejected rather than
    // stringified — `String(["list"])` is `"list"`, which would let an array
    // satisfy a scalar pattern.
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return false;
    }
    if (!matchesWholeValue(source, String(value))) return false;
  }
  return true;
}

/**
 * The configured hooks for this session, loaded the way a top-level Native
 * Engine loads them: same SettingsManager inputs (scope + trust) and the same
 * registration helper.
 */
function configuredHooks(options: CreateSessionToolHostOptions): HookRegistry {
  const hooks = new HookRegistry();
  hooks.setIdentity(() => ({ cwd: options.cwd }));
  const settings = new SettingsManager(
    options.cwd,
    options.settingsScope ?? "project",
    options.projectTrusted,
  );
  registerConfiguredHooks(hooks, settings, options.cwd, undefined, () =>
    readSessionToolPolicy(options),
  );
  return hooks;
}

export function createSessionToolHost(options: CreateSessionToolHostOptions): SessionToolHost {
  if (FORBIDDEN_MODES.has(options.permissionMode)) {
    throw new Error(
      `SessionToolHost refuses permission mode '${options.permissionMode}': it short-circuits ` +
        `PermissionClassifier, so CodeShell tool authorization would not actually run. ` +
        `An external runtime's own permission mode is separate and unaffected.`,
    );
  }

  const { registry, exposure } = options;
  const configuredMcp =
    options.configuredMcp && options.projectTrusted && !options.planMode
      ? new ConfiguredSessionMcp()
      : undefined;
  const ownsHooks = options.hooks === undefined;
  const hooks = options.hooks ?? configuredHooks(options);
  // "Allow for this session" is remembered the way a Native Engine remembers
  // it. Handing the classifier the raw backend answered the prompt and forgot
  // the scope, so the same tool asked again on its next call. The memory is
  // consulted only where the classifier would otherwise ask: deny rules, plan
  // mode and the exposure policy are decided before it and are unaffected.
  const approvals = options.approvalBackend
    ? rememberSessionApprovals(options.approvalBackend, {
        sessionId: options.businessSessionId,
        cwd: options.cwd,
      })
    : undefined;
  // Composed HERE, by the same function the Native Engine uses, so the two paths
  // cannot drift. In particular this is what pulls in the user's own
  // `settings.permissions.rules` — a deny the user wrote must bind an external
  // runtime exactly as it binds the Native Engine.
  // A configured MCPTool call is decided like the inner MCP tool it reaches.
  const Classifier = configuredMcp ? ConfiguredMcpPermissionClassifier : PermissionClassifier;
  const permission = new Classifier(
    composePermissionRules({
      mode: options.permissionMode,
      cwd: options.cwd,
      presetRules: options.presetRules,
      projectTrusted: options.projectTrusted,
      ...(options.settingsScope ? { settingsScope: options.settingsScope } : {}),
    }),
    options.permissionMode,
    approvals?.backend,
    (toolName) => mcpToolOrigin(registry.getTool(toolName)),
    options.cwd,
  );

  // Every in-flight call is chained to this, so dispose() can actually stop work
  // that is mid-execution or parked on an approval prompt (§13.4).
  const lifetime = new AbortController();
  const sessionSignal = options.signal
    ? AbortSignal.any([options.signal, lifetime.signal])
    : lifetime.signal;

  const toolCtx = {
    cwd: options.cwd,
    toolRegistry: registry,
    // The COMBINED signal, not just the caller's: a tool that cooperates with
    // ctx.signal must observe session disposal too.
    signal: sessionSignal,
    // Caller-supplied host seams (panels, browser, askUser, …) come FIRST so the
    // security-relevant fields below always win. Spreading them last would let a
    // caller — or a careless refactor — set `toolVisibility: undefined` (which
    // makes ToolExecutor skip its availability guard entirely), widen
    // `allowedToolNames`, or re-introduce a permission mode the throw above
    // just rejected.
    ...options.contextOverrides,
    sessionId: options.businessSessionId,
    settingsScope: options.settingsScope ?? "project",
    projectTrusted: options.projectTrusted,
    externalRuntime: true,
    get modelSupportsVision() {
      return options.getModelSupportsVision?.() ?? options.modelSupportsVision;
    },
    // This bridge owns tool calls, not a native model loop that can apply a
    // context rollover. Never expose native working-memory controls here.
    contextStrategy: undefined,
    contextNotes: undefined,
    configuredMcpTools: undefined,
    planMode: options.planMode,
    permissionMode: options.permissionMode,
    pathAccess: options.pathAccess ?? "default",
    toolVisibility: buildToolVisibility({
      ...options.visibility,
      projectTrusted: options.projectTrusted,
      contextStrategy: undefined,
      configuredMcpHost: configuredMcp !== undefined,
      hasBrowserAutomation:
        options.contextOverrides?.browser !== undefined ||
        options.contextOverrides?.delegatedBrowserAvailable === true,
    }),
    // Belt and braces with the exposure check in execute(): the executor
    // enforces this too, so a future refactor that loses one still fails closed.
    allowedToolNames: new Set(exposure.toolNames),
    validateToolArguments: (name: string, args: Record<string, unknown>) =>
      argsMatch(exposure.argsPatterns?.get(name), args)
        ? undefined
        : `Tool ${name} was called with arguments outside the scope exposed to this session. Do NOT retry this tool call with the same arguments.`,
  } as unknown as ToolContext;

  // Explicit embedding restrictions remain an upper bound, even when settings
  // later force a capability on. Copy them once rather than accumulating policy
  // snapshots across refreshes (which would prevent a later re-enable).
  const fixedDisabledBuiltins = [...(options.contextOverrides?.disabledBuiltins ?? [])];
  const fixedDisabledSkills = [...(options.contextOverrides?.disabledSkills ?? [])];
  const fixedDisabledPlugins = [...(options.contextOverrides?.disabledPlugins ?? [])];
  const fixedAllowedToolNames = new Set(
    [...exposure.toolNames].filter(
      (name) =>
        !options.contextOverrides?.allowedToolNames ||
        options.contextOverrides.allowedToolNames.has(name),
    ),
  );
  toolCtx.allowedToolNames = fixedAllowedToolNames;
  const policyOptions = {
    ...options,
    configuredMcp: configuredMcp !== undefined,
    mcpServers: structuredClone(options.mcpServers ?? {}),
  };
  const fixedAllowedMcpServers = options.contextOverrides?.allowedMcpServers
    ? new Set(options.contextOverrides.allowedMcpServers)
    : undefined;
  const fixedMcpPolicies = options.contextOverrides?.mcpToolPolicies
    ? new Map(
        [...options.contextOverrides.mcpToolPolicies].map(([serverName, policy]) => [
          serverName,
          {
            allowedTools: policy.allowedTools ? new Set(policy.allowedTools) : undefined,
            disabledTools: new Set(policy.disabledTools),
          },
        ]),
      )
    : undefined;
  // A normal function deliberately refreshes its receiver. Bound nested tool
  // calls clone ToolContext; a closure over toolCtx/callContext would refresh
  // the wrong call and could leak another invocation's capability snapshot.
  toolCtx.refreshRunToolEligibility = function (this: ToolContext): void {
    const policy = readSessionToolPolicy(policyOptions);
    this.disabledBuiltins = new Set([...fixedDisabledBuiltins, ...policy.disabledBuiltins]);
    this.disabledSkills = [...new Set([...fixedDisabledSkills, ...policy.disabledSkills])];
    this.disabledPlugins = [...new Set([...fixedDisabledPlugins, ...policy.disabledPlugins])];
    let liveVisibility: ToolVisibilityInputs;
    let liveExposure: ExternalToolExposurePolicy;
    try {
      liveVisibility = options.getVisibility?.() ?? options.visibility;
      liveExposure = options.getExposure?.() ?? exposure;
    } catch (error) {
      throw new SessionToolPolicyError(error);
    }
    if (Object.prototype.hasOwnProperty.call(liveVisibility, "workspace")) {
      // A trusted explicit undefined revokes the previous workspace binding.
      this.workspace = liveVisibility.workspace;
    }
    this.validateToolArguments = (name, args) =>
      liveExposure.toolNames.has(name) &&
      argsMatch(exposure.argsPatterns?.get(name), args) &&
      argsMatch(liveExposure.argsPatterns?.get(name), args)
        ? undefined
        : `Tool ${name} was called with arguments outside the scope exposed to this session. Do NOT retry this tool call with the same arguments.`;
    this.toolVisibility = buildToolVisibility({
      ...liveVisibility,
      cwd: options.cwd,
      sessionId: options.businessSessionId,
      settingsScope: options.settingsScope ?? "project",
      projectTrusted: options.projectTrusted,
      host: options.visibility.host,
      isSubAgent: options.visibility.isSubAgent,
      contextStrategy: undefined,
      configuredMcpHost: configuredMcp !== undefined,
      workspace: this.workspace,
      hasBrowserAutomation: this.browser !== undefined || this.delegatedBrowserAvailable === true,
      teamRole: this.teamControl?.role,
      sessionMessageTargets: this.sessionMessages?.targets ?? liveVisibility.sessionMessageTargets,
    });
    const snapshot = prepareToolPolicySnapshot({
      registry,
      visibility: this.toolVisibility,
      disabledBuiltinNames: this.disabledBuiltins,
      allowedToolNames: [...fixedAllowedToolNames].filter((name) =>
        liveExposure.toolNames.has(name),
      ),
      mcpServers: policy.mcpServers,
      mcpDisabled: false,
      featureFlags: policy.featureFlags,
      agentDefinitions: this.agentDefinitions,
      planMode: options.planMode,
    });
    // Embedding grants are an additional upper bound, never an alternative
    // source of MCP authority to the explicitly supplied transport baseline.
    const allowedServers = fixedAllowedMcpServers;
    if (allowedServers)
      snapshot.allowedMcpServers = snapshot.allowedMcpServers.filter((name) =>
        allowedServers.has(name),
      );
    const fixedPolicies = fixedMcpPolicies;
    if (fixedPolicies) {
      const merged = new Map(snapshot.mcpPolicies.map((entry) => [entry.serverName, entry]));
      for (const [serverName, fixed] of fixedPolicies) {
        const live = merged.get(serverName);
        merged.set(serverName, {
          serverName,
          allowedTools: !fixed.allowedTools
            ? live?.allowedTools
            : !live?.allowedTools
              ? [...fixed.allowedTools]
              : live.allowedTools.filter((name) => fixed.allowedTools!.has(name)),
          disabledTools: [...new Set([...(live?.disabledTools ?? []), ...fixed.disabledTools])],
        });
      }
      snapshot.mcpPolicies = [...merged.values()];
    }
    this.allowedMcpServers = new Set(snapshot.allowedMcpServers);
    this.mcpToolPolicies = snapshotMcpToolPolicies(snapshot);
    this.searchableToolDefinitions = resolveToolPolicySnapshot(snapshot);
    this.allowedToolNames = new Set(this.searchableToolDefinitions.map((tool) => tool.name));
  };

  let disposed = false;

  const failClosed = (id: string, name: string, error: string): ToolResult => ({
    id,
    toolName: name,
    error,
    isError: true,
  });

  return {
    businessSessionId: options.businessSessionId,
    toolContext: toolCtx,

    listTools(): readonly ToolDefinition[] {
      if (disposed) return [];
      const context = { ...toolCtx };
      context.refreshRunToolEligibility!();
      return context.searchableToolDefinitions!;
    },

    async execute(call, callSignal): Promise<ToolResult> {
      if (disposed) {
        return failClosed(call.id, call.name, "This tool session has been closed.");
      }
      let run: SessionToolHostRunContext | undefined;
      try {
        run = options.captureRunContext?.();
        if (options.captureRunContext && !run) throw new Error("No active runtime submission");
        run?.assertCurrent();
      } catch {
        return failClosed(call.id, call.name, "This runtime submission is no longer active.");
      }
      if (!exposure.toolNames.has(call.name)) {
        // Fail closed on a KNOWN-but-unexposed name too. Not listing a tool is a
        // boundary, not a hint to the model.
        return failClosed(
          call.id,
          call.name,
          `Tool ${call.name} is not exposed to this session. Do NOT retry this tool call.`,
        );
      }
      const input =
        call.input && typeof call.input === "object" && !Array.isArray(call.input)
          ? (call.input as Record<string, unknown>)
          : {};
      if (!argsMatch(exposure.argsPatterns?.get(call.name), input)) {
        return failClosed(
          call.id,
          call.name,
          `Tool ${call.name} was called with arguments outside the scope exposed to this ` +
            `session. Do NOT retry this tool call with the same arguments.`,
        );
      }
      // `sessionSignal` folds in the session lifetime and the caller-supplied
      // signal; `callSignal` is the optional per-call one (an MCP cancellation).
      if (sessionSignal.aborted || callSignal?.aborted || run?.signal.aborted) {
        return failClosed(call.id, call.name, `Tool aborted before execution: ${call.name}`);
      }

      const signals = [sessionSignal, callSignal, run?.signal].filter(
        (signal): signal is AbortSignal => signal !== undefined,
      );
      const signal = signals.length > 1 ? AbortSignal.any(signals) : sessionSignal;
      const callContext: ToolContext = {
        ...toolCtx,
        ...(options.getStreamCallback ? { streamCallback: options.getStreamCallback() } : {}),
        ...(run
          ? {
              operations: run.operations,
              originClientMessageId: run.originClientMessageId,
              ...(run.runScopedServices ? { runScopedServices: run.runScopedServices } : {}),
              ...(run.runYield ? { runYield: run.runYield } : {}),
            }
          : {}),
        signal,
        ...(run
          ? {
              workspaceProfileName: run.workspaceProfileName,
              isSourceProfileCurrent: run.isSourceProfileCurrent,
            }
          : {}),
      };
      if (configuredMcp && call.name === "MCPTool") {
        let initialServers: Readonly<Record<string, MCPServerConfig>>;
        try {
          initialServers = readSessionToolPolicy(policyOptions).mcpServers;
        } catch (error) {
          if (!(error instanceof SessionToolPolicyError)) throw error;
          return failClosed(call.id, call.name, error.message);
        }
        callContext.configuredMcpTools = configuredMcp.bind({
          context: callContext,
          initialServers,
          currentServers: () => {
            signal.throwIfAborted();
            run?.assertCurrent();
            callContext.refreshRunToolEligibility?.();
            if (!callContext.allowedToolNames?.has("MCPTool"))
              throw new Error("Configured MCP is unavailable in the current session.");
            return readSessionToolPolicy(policyOptions).mcpServers;
          },
          denied: (name, args) => permission.classify(name, args) === "deny",
        });
      }
      const execute = async (): Promise<ToolResult> => {
        const emit = async (event: import("../types.js").StreamEvent): Promise<void> => {
          try {
            await callContext.streamCallback?.(event);
          } catch {
            // Stream projection is observational; a broken renderer/recorder must
            // not turn an authorized tool execution into an unrelated failure.
          }
        };
        const presentation = registry.getTool(call.name)?.presentation;
        const declared = presentation ? { presentation } : {};
        await emit({
          type: "tool_use_start",
          toolCall: { id: call.id, toolName: call.name, args: input, ...declared },
        });

        // Forward the per-call signal rather than only checking it at entry: an MCP
        // cancellation arriving mid-flight has to actually stop the work.
        //
        // Every call has its own executor and refreshed policy context. Sharing
        // these would race both cancellation signals and live capability lists.
        const scoped = new ToolExecutor(registry, permission, hooks);
        scoped.setContext(callContext);
        scoped.setSignal(signal);
        let result: ToolResult;
        try {
          result = await scoped.executeSingle(
            {
              id: call.id,
              toolName: call.name,
              args: input,
            },
            run ? { assertAuthorized: run.assertCurrent } : undefined,
          );
        } catch (error) {
          if (!(error instanceof SessionToolPolicyError)) throw error;
          result = failClosed(call.id, call.name, error.message);
        }
        if (presentation) result = { ...result, presentation };
        await emit({ type: "tool_result", result });
        return result;
      };
      return run?.runToolWithTrace ? run.runToolWithTrace(call.id, execute, call.name) : execute();
    },

    async dispose(): Promise<void> {
      // Order matters (§13.4): stop accepting new calls, THEN abort in-flight
      // ones. Marking disposed without aborting would let a call that is already
      // running — or parked on an approval prompt — continue and complete after
      // the session is gone.
      disposed = true;
      lifetime.abort();
      approvals?.clear();
      if (ownsHooks) hooks.clear();
      await configuredMcp?.dispose();
    },
  };
}
