import { codexRepositoryArgs } from "../shared/repository-config.js";
import type { RuntimeCapabilities } from "../registry/descriptor.js";
import { asyncQuestions } from "./async-questions.js";
/**
 * Codex as a CodeShell Agent Runtime.
 *
 * This is the piece that makes Codex usable as an execution backend rather than
 * just a caller of CodeShell tools: it owns the app-server process, starts a
 * thread, runs turns, translates notifications into `StreamEvent`, and wires the
 * loopback MCP bridge so the model can reach CodeShell tools mid-turn.
 *
 * Deliberately NOT an `LLMClientBase` (§6.1, §22.1): Codex brings its own agent
 * loop, tools, session and approval protocol. Wrapping it as a model client would
 * nest two agent loops. This sits beside the Engine, not inside it.
 *
 * Timeouts follow §13.3's ordering and Cindy's measurements: the client has no
 * global timeout (a late response is protocol-legal, and a global timeout
 * manufactures orphan turns), so only the calls where hanging is worse than
 * failing opt in.
 */
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import { reportedTurnModel } from "../shared/turn-model.js";
import {
  AppServerRequestTimeoutError,
  AppServerRpcError,
  CodexAppServerClient,
  type AppServerClientOptions,
} from "./app-server-client.js";
import { codexThreadIsGone } from "./thread-storage.js";
import type { CodexThreadWriter } from "./thread-writer.js";
import { CodexEventTranslator, type CodexCommandOutputChunk } from "./event-translator.js";
import { buildRuntimeSpawnEnv } from "../shared/spawn-env.js";
import { codexBridgeConfigArgs, type McpBridgeHandle } from "../shared/mcp-bridge.js";
import {
  codexHostMcpServerArgs,
  hostMcpSecretEnv,
  validateExternalHostMcpServers,
  type ExternalHostMcpServer,
} from "../shared/host-mcp-servers.js";
import {
  isImageAttachment,
  textWithAttachmentReferences,
  type ExternalRuntimeTurnInput,
} from "../turn-input.js";

/** A thread/start or turn/start that hangs is worse than one that fails. */
const CRITICAL_RPC_TIMEOUT_MS = 60_000;
/**
 * Provider ID an earlier build bound its new threads to. Codex saves the ID
 * with the thread and refuses to resume without a definition of it, so those
 * threads still need one. Never start a thread with a private ID: `codex exec`,
 * a terminal and other Codex clients cannot open it.
 */
const EARLIER_THREAD_PROVIDER = "codeshell-openai";
/** JSON-RPC "invalid request": how Codex refuses a thread it does not have, among others. */
const INVALID_REQUEST = -32600;

/** Only a refusal for the exact requested thread is evidence of another writer. */
export class CodexWriterOccupied extends Error {
  readonly code = "EXTERNAL_RUNTIME_WRITER_OCCUPIED";
  constructor(cause: unknown) {
    super("This conversation is open in another app.", { cause });
  }
}
/** Interrupt is a fail-safe; an unbounded wait silently defeats it. */
const INTERRUPT_TIMEOUT_MS = 10_000;
/**
 * Notifications a resumed turn holds until `turn/start` answers. The wait is
 * already bounded by CRITICAL_RPC_TIMEOUT_MS; past this count the turn is
 * ended as incomplete instead of growing without limit.
 */
const MAX_DEFERRED_NOTIFICATIONS = 1024;
/** Turns ended as incomplete whose later notifications are still dropped. */
const MAX_ABANDONED_TURNS = 16;

export class UnknownExternalRuntimeDelivery extends Error {}

/** The adapter can prove the running turn never accepted the steer input. */
export class ExternalRuntimeSteerRejected extends Error {}

export interface CodexRuntimeOptions {
  cwd: string;
  projectTrusted?: boolean;
  projectFolders?: readonly string[];
  /** CodeShell business session id — the authorization subject, never the thread id. */
  businessSessionId: string;
  /**
   * Loopback MCP bridge the model reaches CodeShell tools through. Absent for a
   * thread that gets no CodeShell tools (a delegated one-turn worker): nothing
   * is advertised, and no MCP elicitation is accepted as CodeShell's own.
   */
  bridge?: McpBridgeHandle;
  /**
   * MCP server name CodeShell's tools are advertised under. Used to decide which
   * approval elicitations are ours to accept — a name mismatch means the request
   * belongs to some other server and must be declined.
   */
  bridgeServerName?: string;
  /**
   * Host-owned stdio MCP servers declared beside the bridge. Their approval
   * elicitations go to `onHostMcpApproval`; ignored with `disableNativeTools`.
   */
  hostMcpServers?: readonly ExternalHostMcpServer[];
  model?: string;
  /** Names to show for the models this CLI can report. */
  models?: readonly { id: string; label: string }[];
  resumeRuntimeSessionId?: string;
  /** Read the parent history into a different, independently writable thread. */
  forkRuntimeSessionId?: string;
  initialContext?: string;
  developerInstructions?: string;
  /** Codex sandbox mode. Kebab-case per protocol (`workspace-write`, …). */
  sandbox?: string;
  /** Codex approval policy: a kebab-case name, or the protocol's `{ granular: … }` object. */
  approvalPolicy?: string | { readonly granular: Readonly<Record<string, boolean>> };
  /** Host-only manager mode: expose the reviewed bridge without native execution tools. */
  disableNativeTools?: boolean;
  /** Mirror the existing initialize capability when querying optional thread observations. */
  experimentalApi?: boolean;
  client?: AppServerClientOptions;
  threadWriter?: CodexThreadWriter;
  log?: (event: string, data: Record<string, unknown>) => void;
}

export interface CodexTurnHandle {
  /** The app-server acknowledged turn/start, even if output has not arrived. */
  readonly accepted: true;
  /** Codex turn id, once known. */
  readonly turnId: string | undefined;
  /** Resolves when the turn reaches a terminal state. */
  readonly done: Promise<void>;
}

/**
 * How the host answers Codex's own approval requests for its NATIVE tools.
 *
 * CodeShell Host Tools are NOT routed here — they go through the MCP bridge and
 * are authorized by `ToolExecutor` (§10.3/§11.4). Answering native approvals here
 * as well is what keeps a single operation from being approved twice.
 */
export type NativeApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

/** One file a pending Codex patch touches (`FileUpdateChange` without its diff). */
export interface CodexFileChangeSummary {
  path: string;
  /** `add` / `delete` / `update`; an update that moves the file names the new path. */
  kind: string;
  movePath?: string;
}

export interface CodexRuntimeHooks {
  onEvent?: (event: StreamEvent) => void;
  /** Called for Codex's native tool approvals. Defaults to `decline`. */
  onNativeApproval?: (request: {
    method: string;
    params: unknown;
    /**
     * `item/fileChange/requestApproval` carries no file list: the files of the
     * patch under review, as its `fileChange` item announced them (at most 50).
     */
    fileChanges?: CodexFileChangeSummary[];
    /** How many files the patch touches in all; more than `fileChanges` lists when truncated. */
    fileChangeCount?: number;
  }) => Promise<NativeApprovalDecision> | NativeApprovalDecision;
  /**
   * Called for an approval elicitation from one of `hostMcpServers`. These tools
   * bypass `ToolExecutor`, so nothing else authorizes the call. Defaults to decline.
   */
  onHostMcpApproval?: (request: {
    serverName: string;
    toolName?: string;
    /** The call's arguments, as Codex reports them for the prompt. */
    args?: Record<string, unknown>;
    message?: string;
  }) => Promise<boolean> | boolean;
  /**
   * Called for a tool-call approval elicitation from an MCP server that is
   * neither the bridge nor a declared Host server (one the user configured for
   * Codex itself). Defaults to decline.
   */
  onForeignMcpApproval?: (request: {
    serverName: string;
    toolName?: string;
    args?: Record<string, unknown>;
    message?: string;
  }) => Promise<boolean> | boolean;
  /**
   * Every app-server notification as received, before translation. Observation
   * only: for a host that needs item boundaries `StreamEvent` does not carry.
   */
  onNotification?: (method: string, params: unknown) => void;
  /** A translated turn start, after filtering out other turns on a resumed thread. */
  onTurnStarted?: (threadId: string, turnId: string) => void;
  /** Answer Codex's request_user_input tool through the owning CodeShell UI. */
  onUserInput?: (request: { method: string; params: unknown }) => Promise<unknown> | unknown;
  /** A human answered after the provider ended. The Host owns the next submission. */
  onDeferredUserInput?: (text: string) => void;
  /**
   * Live output of a visible command still running in the active turn, keyed
   * by the CLI turn id. Private to the Host: it never enters `onEvent`, and the
   * command's completed result still carries the whole output once.
   */
  onCommandOutput?: (chunk: CodexCommandOutputChunk) => void;
}

/** A Stop requested while the turn id was still unknown. */
interface DeferredInterrupt {
  readonly promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

/** The one turn this runtime is driving. */
interface ActiveTurn {
  /** Codex turn id — from `turn/started` or the `turn/start` response, whichever lands first. */
  id?: string;
  resolve: () => void;
  onEvent?: (event: StreamEvent) => void;
  /** `turn/start` has been sent and not yet answered. */
  starting: boolean;
  /** Stop arrived before the id; sent as soon as the id is known. */
  pendingInterrupt?: DeferredInterrupt;
  /** The deferred Stop has been sent; it must not be sent a second time. */
  interruptSent: boolean;
  /**
   * Resumed thread, `turn/start` not yet answered: notifications naming a turn
   * are held here in arrival order (with everything after them), because a
   * turn this process never saw may still be finishing. The answer's turn id
   * decides which of them are this turn's. Undefined once released.
   */
  deferred?: Array<{ method: string; params: unknown }>;
  /** Notifications that did not fit in `deferred`; the turn cannot be complete. */
  deferredOverflow: number;
  completed?: Extract<StreamEvent, { type: "turn_complete" }>;
  answering?: Promise<void>;
  stopping?: boolean;
}

/** Patches remembered for their approval prompt; older ones are dropped first. */
const MAX_TRACKED_FILE_CHANGES = 64;
/** Files listed per patch; the rest are counted (`fileChangeCount`), not listed. */
const MAX_FILE_CHANGES_LISTED = 50;

/**
 * Codex 0.162's empty environment selection removes shell, apply_patch and
 * view_image handlers. StableEnvironmentTools must also stay off: it otherwise
 * advertises environment tools even when no environment was selected.
 */
const NATIVE_TOOLS_DISABLED_CONFIG = Object.freeze({
  "features.shell_tool": false,
  "features.stable_environment_tools": false,
  "features.view_image": false,
  "features.multi_agent": false,
  "features.apps": false,
  "features.plugins": false,
  "features.remote_plugin": false,
  "features.browser_use": false,
  "features.browser_use_external": false,
  "features.computer_use": false,
  "features.image_generation": false,
  "features.hooks": false,
  "features.memories": false,
  "features.goals": false,
  "features.code_mode.enabled": false,
  "features.standalone_web_search": false,
  "tools.update_plan.enabled": false,
  "tools.experimental_request_user_input.enabled": false,
  web_search: "disabled",
});

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A patch's files for its approval prompt: the first ones listed, all of them counted. */
interface TrackedFileChanges {
  files: CodexFileChangeSummary[];
  total: number;
}

/** `FileUpdateChange[]` → paths and kinds (the diffs stay out of prompts). */
function summarizeFileChanges(changes: unknown): TrackedFileChanges | undefined {
  if (!Array.isArray(changes)) return undefined;
  const all = changes.flatMap((change) => {
    const entry = objectOf(change);
    if (!entry || typeof entry.path !== "string") return [];
    const kind = objectOf(entry.kind);
    const type = typeof kind?.type === "string" ? kind.type : "update";
    const movePath = typeof kind?.move_path === "string" ? kind.move_path : undefined;
    return [{ path: entry.path, kind: type, ...(movePath ? { movePath } : {}) }];
  });
  return { files: all.slice(0, MAX_FILE_CHANGES_LISTED), total: all.length };
}

/**
 * `item/permissions/requestApproval` answers with the permissions granted, not
 * a decision: exactly the requested profile for this turn on accept, nothing
 * on anything else.
 */
function permissionsResponse(params: unknown, decision: NativeApprovalDecision): unknown {
  const requested = objectOf(objectOf(params)?.permissions);
  const granted: Record<string, unknown> = {};
  if (decision === "accept" || decision === "acceptForSession") {
    const network = objectOf(requested?.network);
    const fileSystem = objectOf(requested?.fileSystem);
    if (network) granted.network = network;
    if (fileSystem) granted.fileSystem = fileSystem;
  }
  return { permissions: granted, scope: "turn" };
}

/** Read a turn id from a `turn/started` / `turn/completed` notification. */
function notificationTurnId(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const record = params as Record<string, unknown>;
  const turn =
    record.turn && typeof record.turn === "object" ? (record.turn as Record<string, unknown>) : {};
  if (typeof turn.id === "string" && turn.id) return turn.id;
  return typeof record.turnId === "string" && record.turnId ? record.turnId : undefined;
}

/**
 * True when a notification of this thread names, by structure, a turn other
 * than `boundTurnId`. Both the nested `turn.id` and `params.turnId` count;
 * a notification without either names no turn.
 */
function namesOtherTurn(params: unknown, threadId: string, boundTurnId: string): boolean {
  return turnIdsOf(params, threadId).some((turnId) => turnId !== boundTurnId);
}

/** Turn ids a notification of this thread names by structure (none for another thread). */
function turnIdsOf(params: unknown, threadId: string): string[] {
  const record = objectOf(params);
  if (!record) return [];
  if (typeof record.threadId === "string" && record.threadId !== threadId) return [];
  return [objectOf(record.turn)?.id, record.turnId].filter(
    (turnId): turnId is string => typeof turnId === "string" && turnId !== "",
  );
}

export class CodexRuntime {
  negotiatedCapabilities?: RuntimeCapabilities;
  readonly kind = "codex" as const;
  private readonly client: CodexAppServerClient;
  private readonly repositoryArgs: string[];

  /** The process reads its project configuration only on startup. */
  get launchOutdated(): boolean {
    const current = codexRepositoryArgs(this.options, this.options.client?.env);
    return this.repositoryArgs[1] !== current[1];
  }
  private readonly log: (event: string, data: Record<string, unknown>) => void;
  private translator?: CodexEventTranslator;
  private threadId?: string;
  private reportedModel?: string;
  private reportedSandbox?: unknown;
  private started = false;
  private resumed = false;
  /** Turns ended as incomplete by this runtime; their late notifications are dropped. */
  private readonly abandonedTurns = new Set<string>();

  get continuation() {
    return this.resumed ? ("confirmed" as const) : undefined;
  }
  private firstTurn = true;
  private readonly hostMcpServers: readonly ExternalHostMcpServer[];
  private activeTurn?: ActiveTurn;
  /** Files of each `fileChange` item still in flight, by item id (for its approval prompt). */
  private readonly fileChanges = new Map<string, TrackedFileChanges>();
  /**
   * `mcpToolCall` items still in flight, by item id. An approval elicitation
   * names the server but not the tool (measured, codex 0.162.0), so the tool
   * is read from the call it belongs to.
   */
  private readonly mcpToolCalls = new Map<string, { server: string; tool: string }>();

  constructor(
    private readonly options: CodexRuntimeOptions,
    private readonly hooks: CodexRuntimeHooks = {},
    /** The app-server went away on its own while no turn could report it. */
    private disconnected?: () => void,
  ) {
    this.log = options.log ?? (() => {});
    // A manager-mode thread is restricted to the reviewed bridge: no other server.
    this.hostMcpServers = options.disableNativeTools
      ? []
      : validateExternalHostMcpServers(
          options.hostMcpServers,
          options.bridgeServerName ?? "codeshell_tools",
        );
    const writer = options.threadWriter;
    this.repositoryArgs = codexRepositoryArgs(options, options.client?.env);
    this.client = new CodexAppServerClient({
      ...options.client,
      ...(writer && {
        launch: (command, args, spawnOptions) => {
          try {
            return writer.launch(command, args, spawnOptions, options.resumeRuntimeSessionId);
          } catch (error) {
            if (options.resumeRuntimeSessionId && writer.isOccupied?.(error))
              throw new CodexWriterOccupied(error);
            throw error;
          }
        },
      }),
      cwd: options.cwd,
      // Loopback must bypass any HTTP proxy, or Codex's Rust MCP client routes
      // 127.0.0.1 through it and every tool call dies as UnexpectedContentType.
      env: buildRuntimeSpawnEnv({
        base: options.client?.env,
        ...(options.bridge
          ? { bridgeToken: { name: options.bridge.tokenEnvVar, value: options.bridge.token } }
          : {}),
        secrets: hostMcpSecretEnv(this.hostMcpServers),
      }),
      // Point the thread at the bridge. The token travels by env var, not argv.
      args: [
        ...(options.client?.args ?? ["app-server"]),
        ...(options.bridge ? codexBridgeConfigArgs(options.bridge, options.bridgeServerName) : []),
        ...codexHostMcpServerArgs(this.hostMcpServers),
        ...this.repositoryArgs,
      ],
      log: this.log,
    });
  }

  /** Codex thread id, once the thread exists. Protocol routing only — never the
   *  authorization subject (§8.1). */
  get runtimeSessionId(): string | undefined {
    return this.threadId;
  }

  /** OS pid of the app-server process, once spawned. */
  get processId(): number | undefined {
    return this.client.processId;
  }

  /** CLI-reported model, falling back to the requested model until reported. */
  get resolvedModel(): string | undefined {
    return this.reportedModel ?? this.options.model;
  }

  /** The `sandbox` policy Codex answered thread/start or thread/resume with. */
  get threadSandbox(): unknown {
    return this.reportedSandbox;
  }

  /**
   * Spawn the app-server, handshake, and open a thread.
   *
   * Handler registration happens BEFORE `start()`: the server pushes
   * notifications as soon as the transport is up, and registering later drops
   * them (there is no readiness banner — the `initialize` reply is readiness).
   */
  async start(assertLaunchCurrent?: () => void): Promise<void> {
    if (this.started) return;
    assertLaunchCurrent?.();
    this.started = true;

    this.client.onNotification((method, params) => this.onNotification(method, params));
    this.client.onServerRequest((method, params) => this.onServerRequest(method, params));
    this.client.onClose((reason) => this.onTransportClosed(reason));
    this.client.start();

    const initialized = await this.client.request(
      "initialize",
      {
        clientInfo: { name: "codeshell", title: "CodeShell", version: "1" },
        capabilities: { experimentalApi: this.options.experimentalApi ?? true },
      },
      CRITICAL_RPC_TIMEOUT_MS,
    );
    const serverCapabilities = objectOf(objectOf(initialized)?.capabilities);
    // An initialize response without an advertised operation supplies no proof.
    if (serverCapabilities) {
      this.negotiatedCapabilities = {
        steer: typeof serverCapabilities.steer === "boolean" ? serverCapabilities.steer : undefined,
        toolResultImages:
          typeof serverCapabilities.toolResultImages === "boolean"
            ? serverCapabilities.toolResultImages
            : undefined,
      };
    }
    const config = await this.threadConfig(initialized);

    assertLaunchCurrent?.();
    const resumeId = this.options.resumeRuntimeSessionId;
    if (resumeId) this.options.threadWriter?.assertCurrent(resumeId);
    const forkId = this.options.forkRuntimeSessionId;
    if (forkId && resumeId) throw Error("Conflicting thread operations");
    const method = resumeId ? "thread/resume" : forkId ? "thread/fork" : "thread/start";
    const thread = (await this.client
      .request(
        method,
        {
          // Without `excludeTurns` Codex answers with the thread's whole history
          // on one line, which outgrows the client's line limit on a long thread.
          ...(resumeId || forkId ? { threadId: resumeId ?? forkId, excludeTurns: true } : {}),
          cwd: this.options.cwd,
          ...(this.options.model ? { model: this.options.model } : {}),
          ...(this.options.sandbox ? { sandbox: this.options.sandbox } : {}),
          ...(this.options.approvalPolicy ? { approvalPolicy: this.options.approvalPolicy } : {}),
          ...(config ? { config } : {}),
          ...(this.options.disableNativeTools && !resumeId ? { environments: [] } : {}),
          ...(this.options.developerInstructions
            ? { developerInstructions: this.options.developerInstructions }
            : {}),
        },
        CRITICAL_RPC_TIMEOUT_MS,
      )
      .catch(async (error) => {
        if (!resumeId) throw error;
        const refused = error instanceof AppServerRpcError;
        if (refused && error.code === INVALID_REQUEST && error.rpcMessage &&
            /^(?:thread-store conflict: )?thread ([a-zA-Z0-9_-]{1,128}) already has an active writer[.!]?$/.exec(error.rpcMessage)?.[1] === resumeId)
          throw new CodexWriterOccupied(error);
        const threadMissing =
          refused &&
          error.code === INVALID_REQUEST &&
          (await codexThreadIsGone(
            resumeId,
            this.options.cwd,
            this.options.client?.env ?? process.env,
          ));
        throw Object.assign(
          new Error(
            refused ? "Codex refused to resume the thread" : "Codex resume result is unknown",
            {
              cause: error,
            },
          ),
          {
            code: refused
              ? "EXTERNAL_RUNTIME_CONTINUATION_REFUSED"
              : "EXTERNAL_RUNTIME_CONTINUATION_UNKNOWN",
            threadMissing,
          },
        );
      })) as
      | {
          thread?: { id?: string; forkedFromId?: string | null };
          model?: unknown;
          sandbox?: unknown;
          supportsVision?: unknown;
        }
      | undefined;

    const threadId = thread?.thread?.id;
    if (forkId && (threadId === forkId || thread?.thread?.forkedFromId !== forkId))
      throw Error("Codex did not confirm the requested branch");
    if (resumeId && threadId !== resumeId)
      throw Object.assign(new Error("Codex did not confirm the requested thread"), {
        code: "EXTERNAL_RUNTIME_CONTINUATION_UNKNOWN",
      });
    if (typeof threadId !== "string" || !threadId)
      throw new Error(`${method} returned no thread id`);
    this.options.threadWriter?.bind(threadId);
    this.options.threadWriter?.assertCurrent(threadId);
    this.resumed = !!resumeId;
    this.threadId = threadId;
    this.reportedSandbox = thread?.sandbox;
    if (thread?.supportsVision === false)
      this.negotiatedCapabilities = { ...this.negotiatedCapabilities, toolResultImages: false };
    const reportedModel = thread?.model;
    if (typeof reportedModel === "string" && reportedModel.trim()) {
      this.reportedModel = reportedModel.trim();
    }
    this.translator = new CodexEventTranslator({
      threadId,
      onAsyncQuestions: (turnId, itemId, raw) => this.askAsync(turnId, itemId, raw),
      sessionId: this.options.businessSessionId,
      onCommandOutput: (chunk) => {
        try {
          this.hooks.onCommandOutput?.(chunk);
        } catch (error) {
          this.log("runtime.command_output_handler_failed", {
            error: error instanceof Error ? error.name : "unknown",
          });
        }
      },
    });
    this.log("runtime.thread_started", {
      businessSessionId: this.options.businessSessionId,
      threadIdPrefix: threadId.slice(0, 8),
      resumed: this.resumed,
    });
    // Announce the host identity after a successful start/resume. Codex may
    // deliver thread/started before this RPC settles (and before the translator
    // exists), so that notification cannot reliably establish the UI binding.
    this.emitEvent({
      type: "session_started",
      sessionId: this.options.businessSessionId,
      promptTokens: 0,
    });
  }

  private async threadConfig(initialized: unknown): Promise<Record<string, unknown> | undefined> {
    const userAgent = objectOf(initialized)?.userAgent;
    // initialize reports the CLI build version after its originator prefix,
    // independently of the clientInfo version supplied by CodeShell.
    const version =
      typeof userAgent === "string"
        ? /^[^/\r\n]+\/(\d+)\.(\d+)\.(\d+)(?:\s|$)/u.exec(userAgent)
        : undefined;
    const supports = (minor: number) =>
      !!version && (Number(version[1]) > 0 || Number(version[2]) >= minor);
    const manager = this.options.disableNativeTools;
    if (manager && !supports(162)) {
      throw new Error(
        "Mimi requires Codex CLI 0.162.0 or newer to disable native execution tools. " +
          "Update Codex and retry; no model request was started.",
      );
    }

    // Those threads come from 0.177 or newer, which pins the provider ID.
    const registers = !!(this.options.resumeRuntimeSessionId || this.options.forkRuntimeSessionId) && !!version && supports(177);
    if (!manager && !registers) return undefined;
    let config: Record<string, unknown> | undefined;
    try {
      const response = await this.client.request(
        "config/read",
        { includeLayers: false, cwd: this.options.cwd },
        manager ? CRITICAL_RPC_TIMEOUT_MS : 3_000,
      );
      config = objectOf(objectOf(response)?.config);
    } catch {
      // The registration below does not depend on it. Manager isolation still
      // fails closed.
    }
    const overrides = manager ? this.nativeToolsDisabledConfig(config) : undefined;
    const providers = objectOf(config?.model_providers);
    if (!registers || (providers && Object.hasOwn(providers, EARLIER_THREAD_PROVIDER)))
      return overrides;
    // Register the entry only: the saved ID decides which threads use it. Omit
    // base_url and credentials: Codex selects the endpoint for the signed-in
    // account itself. Never copy values from config/read (it can contain tokens).
    return {
      ...overrides,
      [`model_providers.${EARLIER_THREAD_PROVIDER}`]: {
        name: "OpenAI",
        wire_api: "responses",
        requires_openai_auth: true,
        supports_websockets: true,
        http_headers: { version: version.slice(1).join(".") },
        env_http_headers: {
          "OpenAI-Organization": "OPENAI_ORGANIZATION",
          "OpenAI-Project": "OPENAI_PROJECT",
        },
      },
    };
  }

  private nativeToolsDisabledConfig(config?: Record<string, unknown>): Record<string, unknown> {
    // An empty mcp_servers table would inherit the user's servers. Disable
    // each by name except the verified Host-owned bridge.
    const servers = objectOf(config?.mcp_servers);
    const bridgeName = this.options.bridgeServerName ?? "codeshell_tools";
    const bridge = this.options.bridge;
    if (!bridge || !servers || !Object.prototype.hasOwnProperty.call(servers, bridgeName)) {
      throw new Error(
        "Could not verify the CodeShell MCP bridge in Codex configuration; " +
          "no model request was started.",
      );
    }
    return {
      ...NATIVE_TOOLS_DISABLED_CONFIG,
      mcp_servers: Object.fromEntries(
        // The thread-level table replaces the bridge's CLI transport overrides.
        // Reapply the host-owned endpoint and reference its token by environment name.
        Object.keys(servers).map((name) => [
          name,
          name === bridgeName
            ? { enabled: true, url: bridge.url, bearer_token_env_var: bridge.tokenEnvVar }
            : { enabled: false },
        ]),
      ),
    };
  }

  /**
   * Run one turn. Resolves when the turn is terminal.
   *
   * A `turn/start` that times out does NOT mean the turn was not created — the
   * daemon may have accepted it and lost the response. The translator's
   * tombstones are what keep a late `turn/started` from reactivating a session
   * that already reported terminal.
   */
  async send(
    input: ExternalRuntimeTurnInput,
    onEvent?: (event: StreamEvent) => void,
  ): Promise<CodexTurnHandle> {
    if (!this.threadId) throw new Error("CodexRuntime.send() before start()");
    if (this.launchOutdated) throw new Error("Project trust changed. Reopen this Codex thread.");
    // A dead app-server can never run another turn. Fail now, before any turn
    // state exists, so the host rebuilds the runtime instead of waiting.
    if (this.client.isClosed) {
      throw new Error(
        `Codex app-server is not running (${this.client.closedReason ?? "closed"}); ` +
          `the runtime must be restarted`,
      );
    }
    this.options.threadWriter?.assertCurrent(this.threadId);
    if (this.activeTurn?.completed) this.publishCompletedTurn(this.activeTurn);
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => (resolveDone = resolve));
    const turn: ActiveTurn = {
      resolve: resolveDone,
      onEvent,
      starting: true,
      interruptSent: false,
      // A resumed thread excludes its history, so a turn id this process has
      // never seen may be an older turn. Only the answer can attribute it.
      ...(this.resumed ? { deferred: [] } : {}),
      deferredOverflow: 0,
    };
    this.activeTurn = turn;

    const attachments = (input.attachments ?? []).filter((attachment) => attachment.path.trim());
    let text = textWithAttachmentReferences({
      ...input,
      attachments: attachments.filter((attachment) => !isImageAttachment(attachment)),
    });
    if (this.firstTurn && !this.resumed && this.options.initialContext) {
      text = `${this.options.initialContext}\n\n<current_user_request>\n${text}\n</current_user_request>`;
    }
    this.firstTurn = false;
    const imageInputs = attachments.filter(isImageAttachment).map((attachment) => ({
      type: "localImage" as const,
      path: attachment.path,
      ...(attachment.detail === "low" || attachment.detail === "high"
        ? { detail: attachment.detail }
        : {}),
    }));
    let response: { turn?: { id?: string } } | undefined;
    try {
      response = (await this.client.request(
        "turn/start",
        {
          threadId: this.threadId,
          ...(input.clientMessageId ? { clientUserMessageId: input.clientMessageId } : {}),
          // `text_elements` is required by the protocol even when empty.
          input: [{ type: "text", text, text_elements: [] }, ...imageInputs],
          // Resume has no environment field, so fence every turn as well.
          ...(this.options.disableNativeTools ? { environments: [] } : {}),
        },
        CRITICAL_RPC_TIMEOUT_MS,
      )) as { turn?: { id?: string } } | undefined;
    } catch (error) {
      // The rejection is the caller's terminal signal for this turn. Release the
      // turn state so a Stop waiting on its id, or a later close, does not hang
      // on a turn the caller never received.
      turn.starting = false;
      if (this.activeTurn === turn) this.activeTurn = undefined;
      this.discardDeferred(turn, "turn_start_failed");
      turn.pendingInterrupt?.resolve();
      turn.pendingInterrupt = undefined;
      turn.resolve();
      if (this.client.isClosed || error instanceof AppServerRequestTimeoutError)
        throw new UnknownExternalRuntimeDelivery(
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      throw error;
    }
    turn.starting = false;

    // The response is authoritative for the id, but `turn/started` may already
    // have supplied it (and already delivered a deferred Stop).
    const turnId = response?.turn?.id;
    if (turn.deferred) this.releaseDeferred(turn, turnId);
    else if (turnId) this.bindTurnId(turn, turnId);
    return {
      accepted: true,
      get turnId() {
        return turn.id;
      },
      done,
    };
  }

  private askAsync(turnId: string, itemId: string, raw: unknown): boolean {
    const turn = this.activeTurn;
    const ask = this.hooks.onUserInput;
    const questions = asyncQuestions(raw);
    const defer = this.hooks.onDeferredUserInput;
    if (
      !turn ||
      turn.id !== turnId ||
      turn.stopping ||
      turn.completed ||
      !ask ||
      !defer ||
      !questions
    )
      return false;
    // The model can continue independent work. Only its final boundary waits
    // for the Host's decision, keeping the original request owner and Stop.
    const current = () =>
      this.activeTurn === turn &&
      !turn.stopping &&
      (!turn.completed || turn.completed.reason === "completed");
    const present = async () => {
      if (!current()) return;
      const response = await ask({
        method: "item/agentMessage/async",
        params: { threadId: this.threadId, turnId, itemId, questions },
      });
      if (!current()) return;
      const answers = objectOf(objectOf(response)?.answers);
      const lines = questions.flatMap(({ id }) => {
        const values = objectOf(answers?.[id])?.answers;
        const answer = Array.isArray(values) && values[0];
        return typeof answer === "string" && answer.trim() ? [`${id}. ${answer}`] : [];
      });
      if (!lines.length) return;
      const text = "User replies to your questions:\n" + lines.join("\n");
      if (!turn.completed) {
        try {
          await this.steer(text);
          return;
        } catch (error) {
          // Only a definite refusal can be queued. Do not retry a lost acknowledgement.
          if (!(error instanceof ExternalRuntimeSteerRejected) || !current()) throw error;
        }
      }
      defer(text);
    };
    turn.answering = (turn.answering ?? Promise.resolve()).then(present).catch(() => {
      if (current())
        this.emitEvent({
          type: "error",
          error:
            "Could not confirm delivery of the question reply. Check the conversation before sending it again.",
        });
    });
    return true;
  }

  async steer(text: string, clientMessageId?: string): Promise<void> {
    const turnId = this.activeTurn?.id;
    if (!this.threadId || !turnId) throw new ExternalRuntimeSteerRejected("No active Codex turn");
    this.options.threadWriter?.assertCurrent(this.threadId);
    try {
      await this.client.request(
        "turn/steer",
        {
          threadId: this.threadId,
          expectedTurnId: turnId,
          ...(clientMessageId ? { clientUserMessageId: clientMessageId } : {}),
          input: [{ type: "text", text, text_elements: [] }],
        },
        CRITICAL_RPC_TIMEOUT_MS,
      );
    } catch (error) {
      if (error instanceof AppServerRpcError)
        throw new ExternalRuntimeSteerRejected(error.message, { cause: error });
      throw error;
    }
  }

  /**
   * Interrupt the active turn.
   *
   * Bounded on purpose: a hung app-server would otherwise leave this RPC pending
   * forever, which silently defeats a stop request. Note what interrupt does NOT
   * do — it cannot retract side effects already dispatched, so it promises only
   * that no further step starts (§13.3).
   */
  async interrupt(): Promise<void> {
    const turn = this.activeTurn;
    if (turn) turn.stopping = true;
    if (turn?.completed && turn.answering) this.publishCompletedTurn(turn);
    if (turn?.completed) return;
    if (!this.threadId || !turn) return;
    if (turn.id) return this.requestInterrupt(turn.id);
    // Stop between sending turn/start and learning the turn id: Codex may
    // already be running the turn, so returning here would silently drop the
    // Stop. Remember it, and send turn/interrupt the moment the id is known.
    if (!turn.starting) return;
    if (!turn.pendingInterrupt) {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // Every caller awaits through the bounded race below; this only keeps a
      // rejection that arrives after that race from becoming unhandled.
      promise.catch(() => {});
      turn.pendingInterrupt = { promise, resolve, reject };
    }
    // Bounded like the RPC itself. A timeout leaves the Stop recorded: it is
    // still delivered if the id arrives later, but the caller learns now that
    // the stop has not landed.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `Codex did not report the turn id within ${INTERRUPT_TIMEOUT_MS}ms; ` +
                `the interrupt has not been delivered yet`,
            ),
          ),
        INTERRUPT_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([turn.pendingInterrupt.promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestInterrupt(turnId: string): Promise<void> {
    if (!this.threadId) return;
    try {
      this.options.threadWriter?.assertCurrent(this.threadId);
      await this.client.request(
        "turn/interrupt",
        { threadId: this.threadId, turnId },
        INTERRUPT_TIMEOUT_MS,
      );
    } catch (error) {
      // Surface rather than swallow: a stop the user asked for that did not land
      // must not look like it did.
      this.log("runtime.interrupt_failed", {
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
      throw error;
    }
  }

  async close(): Promise<void> {
    this.disconnected = undefined;
    if (this.activeTurn?.completed) this.publishCompletedTurn(this.activeTurn);
    // Settle any waiter first, so a close during a live turn cannot leave the
    // caller awaiting forever (§13.4).
    const turn = this.activeTurn;
    this.activeTurn = undefined;
    if (turn) this.discardDeferred(turn, "closed");
    turn?.pendingInterrupt?.resolve();
    turn?.resolve();
    await this.client.close();
  }

  /** Learn the active turn's id; deliver a Stop that was waiting for it, once. */
  private bindTurnId(turn: ActiveTurn, turnId: string): void {
    turn.id = turnId;
    const waiter = turn.pendingInterrupt;
    if (!waiter || turn.interruptSent) return;
    turn.interruptSent = true;
    turn.pendingInterrupt = undefined;
    this.requestInterrupt(turnId).then(waiter.resolve, waiter.reject);
  }

  /**
   * The app-server is gone (exited, failed, broken stream). A turn Codex already
   * accepted would otherwise wait forever for a `turn/completed` that can never
   * arrive, so record the outcome as unknown. A turn whose
   * `turn/start` is still unanswered is NOT reported here: that RPC rejects, and
   * the rejected `send()` is its caller's terminal signal. Between turns only the
   * owner can be told, before it sends the next message to a dead process.
   */
  private onTransportClosed(reason: string): void {
    if (this.activeTurn?.completed) this.publishCompletedTurn(this.activeTurn);
    const turn = this.activeTurn;
    if (!turn) return this.disconnected?.();
    this.activeTurn = undefined;
    this.discardDeferred(turn, "transport_closed");
    turn.pendingInterrupt?.resolve();
    turn.pendingInterrupt = undefined;
    if (!turn.starting) {
      this.log("runtime.turn_lost", {
        businessSessionId: this.options.businessSessionId,
        reason: reason.slice(0, 200),
      });
      const sink = turn.onEvent ?? this.hooks.onEvent;
      this.emitEvent(
        { type: "error", error: `Codex app-server stopped before the turn finished: ${reason}` },
        sink,
      );
      this.emitEvent({ type: "turn_complete", reason: "replay_incomplete" }, sink);
    }
    turn.resolve();
  }

  /**
   * Observe every notification at once (approval and MCP bookkeeping, the raw
   * hook, thread health), then deliver it to the turn — unless a resumed turn
   * is still waiting for its `turn/start` answer and the notification names a
   * turn (or follows one that did), in which case it is held in order.
   */
  private onNotification(method: string, params: unknown): void {
    this.trackFileChanges(method, params);
    this.trackMcpToolCalls(method, params);
    try {
      this.hooks.onNotification?.(method, params);
    } catch (error) {
      this.log("runtime.notification_hook_failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    }
    if (method === "thread/status/changed" && this.threadId) {
      const notification = objectOf(params);
      if (
        notification?.threadId === this.threadId &&
        objectOf(notification?.status)?.type === "systemError"
      )
        this.log("runtime.thread_system_error", {
          businessSessionId: this.options.businessSessionId,
        });
    }
    const pending = this.activeTurn?.deferred;
    if (pending && this.threadId && (pending.length || turnIdsOf(params, this.threadId).length)) {
      const turn = this.activeTurn!;
      if (pending.length < MAX_DEFERRED_NOTIFICATIONS) pending.push({ method, params });
      else turn.deferredOverflow += 1;
      return;
    }
    this.deliverNotification(method, params);
  }

  /**
   * The answer to a resumed turn's `turn/start` arrived. Its turn id owns the
   * turn: held notifications are delivered in arrival order, and those naming
   * another turn are dropped like any after binding. A Stop pressed meanwhile
   * goes to that id once.
   */
  private releaseDeferred(turn: ActiveTurn, turnId: string | undefined): void {
    const held = turn.deferred ?? [];
    turn.deferred = undefined;
    if (turn.deferredOverflow > 0) {
      const total = held.length + turn.deferredOverflow;
      this.log("runtime.deferred_notifications_overflow", {
        businessSessionId: this.options.businessSessionId,
        held: total,
      });
      this.abandonTurn(
        turn,
        turnId,
        `Codex sent more than ${MAX_DEFERRED_NOTIFICATIONS} notifications before confirming the turn`,
      );
      return;
    }
    if (!turnId) {
      // Nothing held: the original rule applies (this turn's `turn/started`
      // binds it). Something held: an older turn's start must not become this
      // turn, and nothing proves which held frames are this turn's, so the
      // turn ends incomplete rather than wait on a terminal it may have lost.
      if (!held.length) return;
      this.log("runtime.turn_start_answer_without_id", {
        businessSessionId: this.options.businessSessionId,
        held: held.length,
      });
      this.abandonTurn(turn, undefined, "Codex did not return the turn id for this turn");
      return;
    }
    this.bindTurnId(turn, turnId);
    for (const { method, params } of held) {
      if (this.threadId && namesOtherTurn(params, this.threadId, turnId)) continue;
      this.deliverNotification(method, params);
    }
  }

  /** The turn ended before it was answered; nothing held can be attributed to it. */
  private discardDeferred(turn: ActiveTurn, reason: string): void {
    const held = (turn.deferred?.length ?? 0) + turn.deferredOverflow;
    turn.deferred = undefined;
    turn.deferredOverflow = 0;
    if (held) this.log("runtime.deferred_notifications_discarded", { reason, held });
  }

  /**
   * A resumed turn whose held notifications cannot be delivered completely
   * ends now as incomplete, once. When its id is known it is stopped once and
   * its later notifications are dropped; without an id nothing is sent.
   */
  private abandonTurn(turn: ActiveTurn, turnId: string | undefined, error: string): void {
    turn.deferredOverflow = 0;
    if (this.activeTurn === turn) this.activeTurn = undefined;
    if (turnId) {
      turn.id = turnId;
      this.abandonedTurns.add(turnId);
      if (this.abandonedTurns.size > MAX_ABANDONED_TURNS) {
        const oldest = this.abandonedTurns.values().next().value;
        if (oldest !== undefined) this.abandonedTurns.delete(oldest);
      }
      if (!turn.interruptSent) {
        turn.interruptSent = true;
        this.requestInterrupt(turnId).catch(() => {});
      }
    }
    turn.pendingInterrupt?.resolve();
    turn.pendingInterrupt = undefined;
    const sink = turn.onEvent ?? this.hooks.onEvent;
    this.emitEvent({ type: "error", error }, sink);
    this.emitEvent({ type: "turn_complete", reason: "replay_incomplete" }, sink);
    turn.resolve();
  }

  private deliverNotification(method: string, params: unknown): void {
    if (
      this.threadId &&
      this.abandonedTurns.size &&
      turnIdsOf(params, this.threadId).some((turnId) => this.abandonedTurns.has(turnId))
    )
      return;
    if (this.activeTurn?.completed) return;
    // Once this turn's id is bound, a notification of this thread that names
    // another turn cannot start, end or reset it. An unbound turn (its
    // `turn/start` unanswered and no `turn/started` yet) still takes its id
    // from the first `turn/started`, as before.
    const bound = this.activeTurn?.id;
    if (bound && this.threadId && namesOtherTurn(params, this.threadId, bound)) return;
    const events = this.translator?.translate({ method, params }) ?? [];
    for (const event of events) {
      // A fresh turn announced while ours has no id yet IS ours: the translator
      // already discarded orphans of finished turns. This is the earliest point
      // the id is known, and a Stop pressed before the RPC answers depends on it.
      if (event.type === "stream_request_start" && method === "turn/started") {
        const turn = this.activeTurn;
        const turnId = notificationTurnId(params);
        if (turn && !turn.id && turnId) this.bindTurnId(turn, turnId);
        if (
          turnId &&
          turn?.id === turnId &&
          this.threadId &&
          objectOf(params)?.threadId === this.threadId
        ) {
          try {
            this.hooks.onTurnStarted?.(this.threadId, turnId);
          } catch (error) {
            this.log("runtime.turn_started_hook_failed", {
              error: error instanceof Error ? error.name : "unknown",
            });
          }
        }
      }
      const turn = this.activeTurn;
      if (event.type !== "turn_complete" || !turn) {
        this.emitEvent(event);
        if (event.type === "stream_request_start" && this.resolvedModel)
          this.emitEvent(reportedTurnModel(this.resolvedModel, this.options.models));
        continue;
      }
      turn.completed = event;
      turn.pendingInterrupt?.resolve();
      const finish = () => {
        if (this.activeTurn !== turn) return;
        if (method === "turn/completed" && this.options.experimentalApi !== false && this.threadId)
          void this.observeTerminals(turn, this.threadId);
        else this.publishCompletedTurn(turn);
      };
      if (turn.answering && event.reason === "completed" && !turn.stopping)
        void turn.answering.then(finish);
      else finish();
    }
  }

  private publishCompletedTurn(turn: ActiveTurn): void {
    if (this.activeTurn !== turn || !turn.completed) return;
    this.activeTurn = undefined;
    this.emitEvent(turn.completed, turn.onEvent ?? this.hooks.onEvent);
    turn.resolve();
  }

  private async observeTerminals(turn: ActiveTurn, threadId: string): Promise<void> {
    try {
      // One bounded page. Older servers may reject this experimental read; the
      // original completion remains authoritative even when the request times out.
      const result = objectOf(
        await this.client.request("thread/backgroundTerminals/list", { threadId, limit: 16 }, 400),
      );
      if (this.activeTurn !== turn || !Array.isArray(result?.data)) return;
      const terminals = result.data.slice(0, 16).flatMap((row) => {
        const terminal = objectOf(row);
        if (
          typeof terminal?.processId !== "string" ||
          !/^[a-zA-Z0-9._:-]{1,128}$/.test(terminal.processId)
        )
          return [];
        const pid = terminal.osPid;
        return [
          {
            processId: terminal.processId,
            ...(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}),
          },
        ];
      });
      if (terminals.length)
        this.emitEvent(
          {
            type: "runtime_background_terminals",
            terminals,
            hasMore: result.data.length > 16 || typeof result.nextCursor === "string",
          },
          turn.onEvent ?? this.hooks.onEvent,
        );
    } catch {
      this.log("runtime.background_terminals_unavailable", {
        businessSessionId: this.options.businessSessionId,
      });
    } finally {
      this.publishCompletedTurn(turn);
    }
  }

  /** Remember an MCP tool call from `item/started` until `item/completed`. */
  private trackMcpToolCalls(method: string, params: unknown): void {
    if (method !== "item/started" && method !== "item/completed") return;
    const item = objectOf(objectOf(params)?.item);
    if (item?.type !== "mcpToolCall" || typeof item.id !== "string") return;
    this.mcpToolCalls.delete(item.id);
    if (method === "item/completed") return;
    if (typeof item.server !== "string" || typeof item.tool !== "string") return;
    this.mcpToolCalls.set(item.id, { server: item.server, tool: item.tool });
    for (const oldest of this.mcpToolCalls.keys()) {
      if (this.mcpToolCalls.size <= MAX_TRACKED_FILE_CHANGES) break;
      this.mcpToolCalls.delete(oldest);
    }
  }

  /** The tool an approval for `server` is about: named by Codex, else the one call in flight. */
  private approvalToolName(meta: Record<string, unknown>, server: string): string | undefined {
    if (typeof meta.tool_name === "string") return meta.tool_name;
    const tools = new Set(
      [...this.mcpToolCalls.values()]
        .filter((call) => call.server === server)
        .map((call) => call.tool),
    );
    // Several different tools in flight: naming one would be a guess.
    return tools.size === 1 ? [...tools][0] : undefined;
  }

  /** Remember a patch's files from `item/started` / `patchUpdated` until `item/completed`. */
  private trackFileChanges(method: string, params: unknown): void {
    const record = objectOf(params);
    const item = objectOf(record?.item);
    let itemId: string | undefined;
    let changes: unknown;
    if ((method === "item/started" || method === "item/completed") && item?.type === "fileChange") {
      itemId = typeof item.id === "string" ? item.id : undefined;
      if (method === "item/completed") {
        if (itemId) this.fileChanges.delete(itemId);
        return;
      }
      changes = item.changes;
    } else if (method === "item/fileChange/patchUpdated") {
      itemId = typeof record?.itemId === "string" ? record.itemId : undefined;
      changes = record?.changes;
    } else return;
    const summary = summarizeFileChanges(changes);
    if (!itemId || !summary) return;
    this.fileChanges.delete(itemId);
    this.fileChanges.set(itemId, summary);
    for (const oldest of this.fileChanges.keys()) {
      if (this.fileChanges.size <= MAX_TRACKED_FILE_CHANGES) break;
      this.fileChanges.delete(oldest);
    }
  }

  private emitEvent(
    event: StreamEvent,
    sink: ((event: StreamEvent) => void) | undefined = this.activeTurn?.onEvent ??
      this.hooks.onEvent,
  ): void {
    try {
      sink?.(event);
    } catch (error) {
      this.log("runtime.event_handler_failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  /**
   * Codex's native-tool approvals. CodeShell Host Tools never arrive here —
   * they come in over the MCP bridge and are authorized by `ToolExecutor`, which
   * is precisely how the same operation avoids being approved twice.
   *
   * Default is `decline`: an unanswered or unknown approval must not become an
   * implicit yes.
   */
  private async onServerRequest(method: string, params: unknown): Promise<unknown> {
    const starting = this.activeTurn;
    if (
      starting?.deferred &&
      (method.includes("requestApproval") || method === "item/tool/requestUserInput")
    ) {
      // readline can dispatch several lines synchronously. Let send() consume
      // an already received turn/start answer before the following request.
      // Never wait for a future answer: the server may need our reply first.
      await Promise.resolve();
      if (
        this.activeTurn !== starting ||
        !starting.id ||
        starting.completed ||
        this.client.isClosed
      ) {
        if (method === "item/tool/requestUserInput") return { answers: {} };
        if (method === "item/permissions/requestApproval")
          return permissionsResponse(params, "decline");
        return { decision: "decline" };
      }
    }
    // Codex asks for approval of OUR OWN MCP server's tools through
    // `mcpServer/elicitation/request`, NOT through `item/permissions/requestApproval`.
    // Measured: leaving it unhandled makes the app-server log
    // `unhandled: mcpServer/elicitation/request` and the model report the tool call
    // as "rejected" — so the reverse channel silently never fires. The distinguishing
    // marker is `_meta.codex_approval_kind === "mcp_tool_call"`.
    if (method === "mcpServer/elicitation/request") {
      return this.answerMcpElicitation(params);
    }
    if (method === "item/tool/requestUserInput") {
      const owner = this.activeTurn;
      const input = objectOf(params);
      const current = () =>
        this.activeTurn === owner &&
        !owner?.completed &&
        !this.client.isClosed &&
        (input?.threadId === undefined || input.threadId === this.threadId) &&
        (input?.turnId === undefined || (!!owner?.id && input.turnId === owner.id));
      if (!current() || !this.hooks.onUserInput) return { answers: {} };
      const result = await this.hooks.onUserInput({ method, params });
      return current() ? result : { answers: {} };
    }
    if (!method.includes("requestApproval")) {
      // Some other server request (user input, …). Leave unhandled so the client
      // answers method-not-found rather than inventing consent.
      return undefined;
    }
    const itemId = objectOf(params)?.itemId;
    const tracked =
      method === "item/fileChange/requestApproval" && typeof itemId === "string"
        ? this.fileChanges.get(itemId)
        : undefined;
    const decision =
      !this.options.disableNativeTools && this.hooks.onNativeApproval
        ? await this.hooks.onNativeApproval({
            method,
            params,
            ...(tracked ? { fileChanges: tracked.files, fileChangeCount: tracked.total } : {}),
          })
        : "decline";
    this.log("runtime.native_approval", { method, decision });
    if (method === "item/permissions/requestApproval") return permissionsResponse(params, decision);
    return { decision };
  }

  /**
   * Accept an approval elicitation for CodeShell's own MCP server, and only that.
   *
   * This is the §10.3/§11.4 "no double approval" rule in practice: the call is
   * about to reach `SessionToolHost` → `ToolExecutor`, which applies the exposure
   * allowlist, the permission rules and the approval backend. Asking the user here
   * as well would prompt twice for one operation; declining here would make
   * CodeShell tools permanently unreachable.
   *
   * A declared Host MCP server (`hostMcpServers`) is the opposite case: its tools
   * do NOT pass through `ToolExecutor`, so this elicitation is the only approval
   * the call gets. It is put to `onHostMcpApproval` and declined without one.
   *
   * Everything else is declined. An elicitation from a THIRD-PARTY MCP server, or
   * one whose kind we do not recognise, is not ours to consent to — and a blanket
   * accept here would hand the runtime a yes for any server it can name.
   */
  private async answerMcpElicitation(params: unknown): Promise<unknown> {
    const record = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
    const meta =
      record._meta && typeof record._meta === "object"
        ? (record._meta as Record<string, unknown>)
        : {};
    const kind =
      typeof meta.codex_approval_kind === "string" ? meta.codex_approval_kind : undefined;
    const server = typeof record.serverName === "string" ? record.serverName : undefined;
    const expected = this.options.bridgeServerName ?? "codeshell_tools";
    let ours = Boolean(this.options.bridge) && kind === "mcp_tool_call" && server === expected;
    if (kind === "mcp_tool_call" && server !== undefined && !ours) {
      const declared = this.hostMcpServers.some((host) => host.name === server);
      const ask = declared ? this.hooks.onHostMcpApproval : this.hooks.onForeignMcpApproval;
      const toolName = this.approvalToolName(meta, server);
      const args = objectOf(meta.tool_params);
      try {
        ours =
          (await ask?.({
            serverName: server,
            ...(toolName ? { toolName } : {}),
            ...(args ? { args } : {}),
            ...(typeof record.message === "string" ? { message: record.message } : {}),
          })) === true;
      } catch {
        ours = false;
      }
    }

    this.log("runtime.mcp_elicitation", {
      kind,
      serverName: server,
      decision: ours ? "accept" : "decline",
    });
    // `content`/`_meta` null: no form input, and no session-level persistence —
    // each call is authorized on its own merits by ToolExecutor.
    return { action: ours ? "accept" : "decline", content: null, _meta: null };
  }
}
