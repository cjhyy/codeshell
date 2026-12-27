import type { ClaudeRuntimeOptions } from "./claude-code/runtime.js";
/**
 * The composition root for an external-runtime session.
 *
 * Until now every piece existed but nothing assembled them, so
 * `createSessionToolHost` had no production caller. That absence is exactly how a
 * real security defect slipped in earlier (an untrusted project could
 * self-authorize, because no caller was passing `projectTrusted`) — an options
 * object with no real caller is an options object nobody has had to get right.
 * This module is that caller.
 *
 * It owns the assembly order, which is not arbitrary:
 *
 *  1. bridge first — it mints the token and port the runtime will be told about;
 *  2. host second — it needs the exposure policy and the permission inputs;
 *  3. register the session in the store BEFORE the runtime starts, so a tool call
 *     on the runtime's very first turn can already be routed (§13.1);
 *  4. runtime last.
 *
 * Teardown reverses it, and unregisters before disposing the host so a late
 * request finds nothing rather than a disposed host (§13.4).
 */
import type {
  PermissionMode,
  PermissionRule,
  StreamEvent,
  ToolDefinition,
} from "@cjhyy/code-shell-core/extension";
import {
  createSessionToolHost,
  deriveExternalToolExposure,
  intersectExternalToolExposure,
  type ExternalToolExposurePolicy,
  type SessionToolHost,
  type ToolVisibilityInputs,
} from "@cjhyy/code-shell-core/extension";
import {
  startLoopbackMcpBridge,
  type BridgeToolHost,
  type McpBridgeHandle,
} from "./shared/mcp-bridge.js";
import { SessionContextStore } from "./shared/session-context-store.js";
import type { ExternalHostMcpServer } from "./shared/host-mcp-servers.js";
import type { CodexRuntime, CodexRuntimeHooks, CodexRuntimeOptions } from "./codex/runtime.js";
import type { ClaudeCodeRuntime, ClaudeRuntimeHooks } from "./claude-code/runtime.js";
import type { ClaudePermissionMode } from "./claude-code/permissions.js";
import type { ExternalRuntimeTurnInput } from "./turn-input.js";
import type { AcpSessionCapabilities } from "./acp/session.js";
import type { StructuredQuestionHandler } from "./acp/structured-questions.js";
import {
  protocolAdapterFor,
  type ProtocolSession,
  type RuntimeConnection,
} from "./adapters/index.js";
import { builtinExternalRuntimes, validateRuntimeImplementation } from "./registry/registry.js";
import {
  RUNTIME_CAPABILITIES,
  RUNTIME_PROTOCOL_KIND,
  type ExternalRuntimeAdmission,
  type ExternalRuntimeKind,
  type RuntimeCapabilities,
  type RuntimeOption,
} from "./registry/descriptor.js";

export type { ExternalRuntimeKind } from "./registry/descriptor.js";

/**
 * Everything the host must decide. Deliberately no defaults for the
 * security-relevant fields: see `CreateSessionToolHostOptions`, where the same
 * rule is enforced and tested. A default here would reintroduce the fail-open
 * shape one layer up.
 */
type ProviderKeys = "runtimeSessionId" | "resolvedModel" | "send" | "interrupt" | "close";
export type CodexProvider = Pick<CodexRuntime, ProviderKeys | "start"> &
  Partial<Pick<CodexRuntime, "steer" | "threadSandbox">>;
export type ClaudeProvider = Pick<ClaudeCodeRuntime, ProviderKeys | "releaseIdle"> &
  Partial<Pick<ClaudeCodeRuntime, "hasLiveBackgroundTask">>;
/** A desktop Host may own provider processes while the same scoped MCP bridge authorizes tools. */
export interface ExternalProviderFactories {
  codex(
    options: CodexRuntimeOptions,
    hooks: CodexRuntimeHooks,
    disconnected: () => void,
  ): Promise<CodexProvider>;
  claude(
    options: ClaudeRuntimeOptions,
    hooks: ClaudeRuntimeHooks,
    disconnected: () => void,
  ): Promise<ClaudeProvider>;
}

export interface ExternalRuntimeSessionOptions {
  admission?: ExternalRuntimeAdmission;
  /** Current Host grant may only narrow the session's effective operations. */
  getRuntimeAuthorization?: () => RuntimeCapabilities;
  providerFactories?: ExternalProviderFactories;
  onProviderDisconnect?: () => void;
  kind: ExternalRuntimeKind;
  cwd: string;
  businessSessionId: string;
  /** Registry holding the tools that may be exposed. */
  registry: Parameters<typeof createSessionToolHost>[0]["registry"];
  permissionMode: Parameters<typeof createSessionToolHost>[0]["permissionMode"];
  /** Host-selected file access, independent of tool rules and exposure. */
  pathAccess?: Parameters<typeof createSessionToolHost>[0]["pathAccess"];
  presetRules: readonly PermissionRule[];
  /** Whether the user has trusted the project at `cwd`. No default — §12.2. */
  projectTrusted: boolean;
  mainRoot?: string;
  planMode: boolean;
  visibility: ToolVisibilityInputs;
  /**
   * Optional further restriction on the composed registry's reviewed contracts.
   * The Host revalidates those contracts on every operation; this cannot grant
   * an undeclared, changed or unreviewed tool.
   */
  exposure?: ExternalToolExposurePolicy;
  /** Current Host permission to offer and serve tools through a negotiated bridge. */
  getRuntimeToolAuthorization?: () => boolean;
  approvalBackend?: Parameters<typeof createSessionToolHost>[0]["approvalBackend"];
  /** Host-scoped, once-only decisions for advisory ACP permission requests. */
  acpApprovalBackend?: Parameters<typeof createSessionToolHost>[0]["approvalBackend"];
  /** Host seams the tools need (panels, browser, askUser, …). */
  contextOverrides?: Parameters<typeof createSessionToolHost>[0]["contextOverrides"];
  captureRunContext?: Parameters<typeof createSessionToolHost>[0]["captureRunContext"];
  settingsScope?: Parameters<typeof createSessionToolHost>[0]["settingsScope"];
  /** Resolve the pinned Host Profile's current capability overrides for each tool operation. */
  getProfileOverrides?: Parameters<typeof createSessionToolHost>[0]["getProfileOverrides"];
  getVisibility?: Parameters<typeof createSessionToolHost>[0]["getVisibility"];
  mcpServers?: Parameters<typeof createSessionToolHost>[0]["mcpServers"];
  /** Connect the trusted session to its CodeShell MCP configuration. */
  configuredMcp?: boolean;
  resolveConfiguredMcpServers?: Parameters<
    typeof createSessionToolHost
  >[0]["resolveConfiguredMcpServers"];
  /** A Host-owned version-checked Goal controller is registered in this catalog. */
  goalController?: boolean;
  /** Host-owned Mimi executors (NotifyMe, ReportToMimi) are registered in this catalog. */
  mimiHost?: boolean;
  /**
   * Override the runtime's declared image capability (e.g. a host that knows
   * the selected model is text-only). Defaults per runtime kind.
   */
  modelSupportsVision?: boolean;
  model?: string;
  /** Runtime thread/session id recovered from durable Desktop state. */
  resumeRuntimeSessionId?: string;
  /** Context replayed only when resume is unavailable and a fresh thread starts. */
  initialContext?: string;
  /** Stable host guidance applied to new and resumed runtime threads. */
  developerInstructions?: string;
  /** Codex only. Kebab-case per protocol. */
  sandbox?: string;
  /** Codex only. Kebab-case per protocol. */
  approvalPolicy?: string;
  /** Restrict the external provider to the Host's reviewed bridge tools. */
  disableNativeTools?: boolean;
  /**
   * Host-owned stdio MCP servers offered beside the bridge (Desktop's gated
   * Computer Use proxy). They bypass `ToolExecutor`: the Host decides whether a
   * session gets one, the server enforces its own execution policy, and each
   * call is approved through `approvalBackend` (Codex) or the Claude permission
   * prompt. Never offered in plan mode or with `disableNativeTools`.
   */
  hostMcpServers?: readonly ExternalHostMcpServer[];
  /** Claude Code only: extra CLI args. */
  claudeExtraArgs?: readonly string[];
  /**
   * Claude Code only: a Host-owned launcher for each turn's process. Desktop
   * rooms use it to publish the same process-ownership claims as their
   * previous driver. Not available to an admitted (described) runtime.
   */
  claudeSpawn?: ClaudeRuntimeOptions["spawnProcess"];
  /**
   * Claude Code only: also route asks under `bypassPermissions` to
   * `hooks.onClaudePermissionPrompt`. The CLI asks nothing there except
   * interactive tools such as AskUserQuestion, which a room must answer the
   * way its previous stdio driver did. Plan and dontAsk never prompt.
   */
  claudePermissionPromptAlways?: true;
  /**
   * Claude Code only: `--permission-mode` for its native tools. Defaults to
   * `claudePermissionModeFor({ permissionMode, planMode })`. A host whose
   * user-facing selection differs from the host-tool `permissionMode` it passes
   * (Desktop maps full access to `acceptEdits` for host tools) passes it
   * explicitly.
   */
  claudePermissionMode?: ClaudePermissionMode;
  /**
   * Override how the runtime process is launched (Codex: app-server client
   * options; Claude: the `claude` binary). Exists so the assembly can be tested
   * against a fake runtime — a composition root that can only be exercised with a
   * logged-in binary is a composition root nobody tests.
   */
  /** Host-pinned command and environment; the adapter supplies its own protocol args. */
  providerLaunch?: { command: string; env?: NodeJS.ProcessEnv };
  /** Original user choice, before Host tool permission mapping. */
  nativePermissionMode?: PermissionMode;
  codexClient?: CodexRuntimeOptions["client"];
  codexThreadWriter?: () => NonNullable<CodexRuntimeOptions["threadWriter"]>;
  claudeCommand?: string;
  hooks?: CodexRuntimeHooks &
    ClaudeRuntimeHooks & {
      onStructuredQuestion?: StructuredQuestionHandler;
      /** The turn sink must acknowledge each question record and fence its pending output. */
      requireStructuredQuestionRecording?: true;
    };
  log?: (event: string, data: Record<string, unknown>) => void;
}

export interface ExternalRuntimeSession {
  readonly kind: ExternalRuntimeKind;
  readonly runtimeId?: string;
  readonly capabilities?: RuntimeCapabilities;
  readonly acpCapabilities?: AcpSessionCapabilities;
  readonly businessSessionId: string;
  /** Runtime-side id (Codex thread / Claude session). Resume + routing only. */
  readonly runtimeSessionId: string | undefined;
  readonly launchOutdated?: boolean;
  readonly continuation?: RuntimeConnection["continuation"];
  /** Latest CLI-reported model; requested model is the fallback when unavailable. */
  readonly resolvedModel?: string;
  /** Only the live provider can attest to this. It cannot wake a closed turn. */
  readonly hasLiveBackgroundTask?: boolean;
  /** Tools actually exposed, after the allowlist and visibility guards. */
  listTools(): readonly ToolDefinition[];
  send(
    input: ExternalRuntimeTurnInput,
    onEvent?: (event: StreamEvent) => void,
  ): Promise<{
    done: Promise<void>;
    /** Explicit provider start acknowledgement; spawning a process does not qualify. */
    accepted?: true;
  }>;
  steer?(text: string, clientMessageId?: string): Promise<void>;
  /** Ordinary input is separate from the running Goal answer channel.
   * Only report insertion after confirming delivery to the captured turn. */
  append?(input: Extract<import("@cjhyy/code-shell-core/session-v2").SessionControl,
    { kind: "append" }>): Promise<"inserted" | "unsupported" | "stale" | "unknown">;
  interrupt(): Promise<void>;
  /**
   * End a provider process that finished its reply and only lingers for its own
   * background shell (Claude Code). True when one was ended. `sticky` ends the
   * running turn's process as soon as it reaches that state.
   */
  releaseIdle?(sticky?: boolean): Promise<boolean>;
  /** Reverses the assembly order; safe to call more than once. */
  close(): Promise<void>;
}

/**
 * Assemble and start an external-runtime session.
 *
 * The bridge is pinned to this one session for BOTH runtimes. Codex could share
 * one bridge across threads (it sends `_meta.threadId`), but its first
 * `tools/list` arrives before the thread exists and therefore cannot be routed —
 * measured, and when Codex does not re-list, the tool stays invisible for the
 * whole session. Claude Code sends no thread identity at all. One bridge per
 * session makes the port the attribution and removes both problems; §22.7's cost
 * (an extra port per session) is the price.
 */
export async function startExternalRuntimeSession(
  requested: ExternalRuntimeSessionOptions,
): Promise<ExternalRuntimeSession> {
  const admission = requested.admission;
  const descriptor = admission?.descriptor ?? builtinExternalRuntimes.get(requested.kind);
  if (!descriptor || RUNTIME_PROTOCOL_KIND[descriptor.protocol] !== requested.kind)
    throw new Error("Unknown or incompatible external runtime");
  validateRuntimeImplementation(descriptor);
  const adapter = protocolAdapterFor(descriptor.protocol)!;
  if (admission) {
    admission.assertCurrent();
    const requireOption = (used: unknown, option: RuntimeOption) => {
      if (used && !descriptor.options.includes(option))
        throw new Error(`Runtime ${descriptor.id} does not support ${option}`);
    };
    requireOption(requested.model, "model");
    requireOption(requested.resumeRuntimeSessionId, "resume");
    requireOption(requested.developerInstructions || requested.initialContext, "instructions");
    requireOption(requested.planMode, "plan");
    if (
      requested.model &&
      descriptor.modelSource === "static" &&
      !descriptor.models.some(({ id }) => id === requested.model)
    )
      throw new Error("The selected model is unavailable for this runtime");
    if (
      requested.providerFactories ||
      requested.claudeCommand ||
      requested.claudeExtraArgs ||
      requested.claudeSpawn ||
      requested.claudePermissionPromptAlways ||
      requested.codexClient ||
      requested.providerLaunch ||
      requested.pathAccess === "full" ||
      (requested.permissionMode !== "default" && requested.permissionMode !== "plan") ||
      descriptor.permissions !== "reviewed-bridge" ||
      descriptor.nativeTools !== "disabled"
    )
      throw new Error("The requested runtime cannot honor this launch authority");
  }
  adapter.validateStart?.(requested);
  const options = admission
    ? {
        ...requested,
        disableNativeTools: true,
        configuredMcp: false,
        sandbox: "read-only",
        approvalPolicy: "never",
        claudePermissionMode: "dontAsk" as const,
      }
    : requested;
  const log = options.log ?? (() => {});
  const selectedModel = descriptor.models.find(({ id }) => id === options.model);
  const configuredMcp =
    options.configuredMcp === true &&
    options.projectTrusted &&
    !options.planMode &&
    !options.disableNativeTools;
  const hostControllers = {
    goalController: options.goalController,
    mimiHost: options.mimiHost,
    configuredMcpHost: configuredMcp,
  };
  const exposure = intersectExternalToolExposure(
    deriveExternalToolExposure(options.registry, hostControllers),
    options.exposure,
  );
  const pinnedThreadId = `codeshell-${options.businessSessionId}`;

  // 1. Bridge — mints the port and token the runtime is configured with.
  const store = new SessionContextStore<BridgeToolHost>();
  const bridge: McpBridgeHandle = await startLoopbackMcpBridge({
    store,
    singleSessionThreadId: pinnedThreadId,
    log,
  });

  let host: SessionToolHost | undefined;
  let runtime: RuntimeConnection | undefined;
  let protocolSession: ProtocolSession | undefined;
  // Once a started connection or a current grant disallows a capability it
  // cannot reappear on this physical session.
  const narrowed = new Set<(typeof RUNTIME_CAPABILITIES)[number]>();
  const effectiveCapabilities = (): RuntimeCapabilities => {
    if (closed) return {};
    const authorization = options.getRuntimeAuthorization?.();
    if (!admission && adapter.processPerTurn && options.getRuntimeToolAuthorization?.() === false)
      narrowed.add("toolResultImages");
    const result: Partial<Record<(typeof RUNTIME_CAPABILITIES)[number], boolean>> = {};
    for (const operation of RUNTIME_CAPABILITIES) {
      if (
        (authorization !== undefined && authorization[operation] !== true) ||
        runtime?.negotiatedCapabilities?.[operation] === false
      )
        narrowed.add(operation);
      const methodMissing =
        operation !== "toolResultImages" && typeof runtime?.[operation] !== "function";
      result[operation] =
        descriptor.capabilities[operation] === true &&
        !narrowed.has(operation) &&
        !methodMissing &&
        (runtime?.negotiatedCapabilities?.[operation] === true ||
          (!admission && adapter.intrinsicCapabilities?.[operation] === true)) &&
        (operation !== "toolResultImages" ||
          (options.modelSupportsVision !== false && selectedModel?.supportsVision !== false));
    }
    return Object.freeze(result);
  };
  let closed = false;
  let closing: Promise<void> | undefined;
  let turnSink: ((event: StreamEvent) => void) | undefined;
  let turnActive = false;

  const close = (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    admission?.signal?.removeEventListener("abort", closeOnRevocation);
    // A late request finds no registration before disposal can yield.
    store.unregister(pinnedThreadId);
    closing = Promise.resolve().then(async () => {
      try {
        await runtime?.close();
      } finally {
        try {
          await host?.dispose();
        } finally {
          try {
            protocolSession?.dispose?.();
          } finally {
            await bridge.close();
          }
        }
      }
    });
    return closing;
  };
  const closeOnRevocation = () => {
    void close().catch((error) =>
      log("runtime.revocation_cleanup_failed", { error: String(error) }),
    );
  };

  const disconnected = () => {
    // Revoke the pinned MCP registration synchronously when its provider disappears.
    if (closed) return;
    try {
      options.onProviderDisconnect?.();
    } finally {
      void close().catch((error) =>
        log("runtime.disconnected_cleanup_failed", { error: String(error) }),
      );
    }
  };

  try {
    admission?.signal?.throwIfAborted();
    admission?.signal?.addEventListener("abort", closeOnRevocation, { once: true });
    // 2. Host — the authorization boundary for every tool call the runtime makes.
    host = createSessionToolHost({
      businessSessionId: options.businessSessionId,
      cwd: options.cwd,
      registry: options.registry,
      permissionMode: options.permissionMode,
      pathAccess: options.pathAccess,
      presetRules: options.presetRules,
      projectTrusted: options.projectTrusted,
      planMode: options.planMode,
      exposure,
      getExposure: () => {
        const live = intersectExternalToolExposure(
          deriveExternalToolExposure(options.registry, hostControllers),
          options.exposure,
        );
        const offered = runtime?.offeredHostToolNames;
        if (offered === undefined) return live;
        return intersectExternalToolExposure(live, {
          mode: "allowlist",
          toolNames: new Set(
            closed || options.getRuntimeToolAuthorization?.() === false ? [] : offered,
          ),
        });
      },
      visibility: options.visibility,
      ...(options.approvalBackend ? { approvalBackend: options.approvalBackend } : {}),
      ...(options.contextOverrides ? { contextOverrides: options.contextOverrides } : {}),
      // Outside a concrete provider call there is no run output owner. Never
      // capture the lifetime callback and let it borrow a later active turn.
      getStreamCallback: () => turnSink,
      ...(options.captureRunContext ? { captureRunContext: options.captureRunContext } : {}),
      ...(options.settingsScope ? { settingsScope: options.settingsScope } : {}),
      ...(options.getProfileOverrides ? { getProfileOverrides: options.getProfileOverrides } : {}),
      ...(options.getVisibility ? { getVisibility: options.getVisibility } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      ...(configuredMcp ? { configuredMcp: true } : {}),
      resolveConfiguredMcpServers: options.resolveConfiguredMcpServers,
      getModelSupportsVision: () => effectiveCapabilities().toolResultImages === true,
      // `hooks` is deliberately not passed: the host then loads the same
      // settings/plugin tool hooks a Native Engine registers for this cwd,
      // filtered by `projectTrusted` and `settingsScope`. The runtime's own
      // native hooks follow the same project decision at process launch.
    });

    protocolSession = adapter.prepare({ descriptor, options, host });
    const bridgeHost = protocolSession.bridgeHost;
    store.register(pinnedThreadId, {
      businessSessionId: options.businessSessionId,
      listTools: () => {
        admission?.assertCurrent();
        return bridgeHost.listTools();
      },
      execute: async (...args) => {
        admission?.assertCurrent();
        const outcome = await bridgeHost.execute(...args);
        admission?.assertCurrent();
        if (outcome.contentBlocks && effectiveCapabilities().toolResultImages !== true) {
          return {
            ...outcome,
            contentBlocks: outcome.contentBlocks.filter(({ type }) => type !== "image"),
          };
        }
        return outcome;
      },
    });

    admission?.assertCurrent();
    admission?.assertLaunchCurrent?.();
    runtime = await protocolSession.connect({
      bridge,
      exposedToolNames: host.listTools().map(({ name }) => name),
      hostMcpServers:
        options.disableNativeTools || options.planMode ? [] : (options.hostMcpServers ?? []),
      disconnected,
      own: (connection) => {
        runtime = connection;
      },
      log,
    });
    admission?.assertCurrent();
    effectiveCapabilities();
  } catch (error) {
    // A runtime that failed to start must not leave an orphaned bridge holding a
    // port and a live token (§13.1).
    await close();
    throw error;
  }

  const activeHost = host;
  const activeRuntime = runtime;
  const listTools = (): readonly ToolDefinition[] => {
    if (activeRuntime.offeredHostToolNames === undefined) {
      admission?.assertCurrent();
      return activeHost.listTools();
    }
    if (closed || admission?.signal?.aborted) return [];
    try {
      admission?.assertCurrent();
      return activeHost.listTools();
    } catch {
      return [];
    }
  };
  return {
    kind: options.kind,
    runtimeId: descriptor.id,
    get capabilities() {
      admission?.assertCurrent();
      return effectiveCapabilities();
    },
    get acpCapabilities(): AcpSessionCapabilities | undefined {
      const acp = activeRuntime.acpCapabilities;
      if (!acp || closed || admission?.signal?.aborted) return undefined;
      const tools = listTools();
      if (closed || admission?.signal?.aborted) return undefined;
      return {
        ...acp,
        continuation: descriptor.options.includes("resume") ? acp.continuation : "unsupported",
        reviewedTools: tools.length ? "offered" : "unsupported",
        structuredQuestions:
          acp.structuredQuestions === "elicitation"
            ? "elicitation"
            : tools.some(({ name }) => name === "AskUserQuestion")
              ? "host-tool"
              : "unsupported",
      };
    },
    businessSessionId: options.businessSessionId,
    get launchOutdated() {
      return activeRuntime.launchOutdated;
    },
    get runtimeSessionId() {
      return activeRuntime.runtimeSessionId;
    },
    get continuation() {
      return activeRuntime.continuation;
    },
    get hasLiveBackgroundTask() {
      return (
        turnActive &&
        !closed &&
        !admission?.signal?.aborted &&
        activeRuntime.hasLiveBackgroundTask === true
      );
    },
    get resolvedModel() {
      return activeRuntime.resolvedModel;
    },
    listTools,
    send: async (input, onEvent) => {
      admission?.assertCurrent();
      if (closed) throw new Error("External runtime is closed");
      if (turnActive) throw new Error("An external runtime turn is already running");
      turnActive = true;
      const sink = onEvent ?? options.hooks?.onEvent;
      turnSink = sink;
      try {
        const turn = await activeRuntime.send(input, sink);
        return {
          ...("accepted" in turn && turn.accepted === true ? { accepted: true as const } : {}),
          done: turn.done.finally(() => {
            // A process may decline without ever calling a tool. Remember the
            // refusal before its replacement clears the handshake.
            if (adapter.processPerTurn) {
              for (const operation of RUNTIME_CAPABILITIES) {
                if (activeRuntime.negotiatedCapabilities?.[operation] === false)
                  narrowed.add(operation);
              }
            }
            turnSink = undefined;
            turnActive = false;
          }),
        };
      } catch (error) {
        turnSink = undefined;
        turnActive = false;
        throw error;
      }
    },
    get steer() {
      admission?.assertCurrent();
      if (!effectiveCapabilities().steer) return undefined;
      return async (text: string, clientMessageId?: string) => {
        admission?.assertCurrent();
        if (!effectiveCapabilities().steer) throw new Error("Runtime steering is unavailable");
        await activeRuntime.steer!(text, clientMessageId);
      };
    },
    interrupt: () => activeRuntime.interrupt(),
    get releaseIdle() {
      // Releasing is also used during teardown. Losing admission must not
      // prevent interrupt/close from disposing an existing provider.
      if (!effectiveCapabilities().releaseIdle) return undefined;
      return async (sticky?: boolean) => {
        if (!effectiveCapabilities().releaseIdle) return false;
        return activeRuntime.releaseIdle!(sticky);
      };
    },
    close,
  };
}
