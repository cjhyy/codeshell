import { observeSubagentControls } from "../protocol/subagent-control.js";
import { observeSessionBackground } from "./session-live-background.js";
import { childOperationLedger } from "../operations/child-ledger.js";
import { observeBackgroundWorkChange } from "../runtime/background-work-lifecycle.js";
import { createDesktopOperationBatchAuthorityClient } from "../operations/desktop-batch-authority-client.js";
/**
 * agent-server-stdio — Electron worker entry point.
 *
 * Bootstraps EngineRuntime + ChatSessionManager and exposes AgentServer
 * over a newline-delimited JSON stdio transport so Electron's main process
 * (or any other parent that spawns this file as a child process) can drive
 * multi-session agent runs through the standard protocol.
 *
 * Bootstrap approach (bootstrap-then-extract / approach a):
 *   1. Construct a single "seed" Engine without a runtime.  Engine's
 *      constructor calls populateModelPoolFromSettings() which reads
 *      settings.json, registers model entries and provider catalog, and
 *      resolves the active model — exactly the initialization work we need.
 *   2. Extract the fully-populated modelPool and toolRegistry from the seed
 *      engine, plus construct SettingsManager, MCPManager, CostTracker.
 *   3. Wrap those shared resources in an EngineRuntime.
 *   4. Pass the runtime to ChatSessionManager's engineFactory so every
 *      session engine shares the pool (same active model, same tool set).
 *   5. Discard the seed engine — it will never run a task.
 *
 * Why this over pure "factor-out-builders" (approach b):
 *   Engine.populateModelPoolFromSettings() is a 60-line private method that
 *   reads settings, resolves the active key, builds the ProviderCatalog, and
 *   reloads cached context windows. Extracting it as a standalone helper
 *   would require making several private fields and imports public. The seed
 *   engine pattern reuses the existing, tested code with zero API changes.
 *
 * Clients (Electron renderer, TUI) must not change. As long as the
 * transport is stdio NDJSON and the protocol surface is unchanged, this
 * bootstrap is invisible to them.
 */

import { join } from "node:path";
import { observeSessionIndexWrites } from "./session-index-notifications.js";
import { startWorkerPerfSampler, WORKER_PERF_SAMPLE_METHOD } from "./worker-perf-sampler.js";
import { createManagedDocumentParserResolver } from "../sources/documents/runtime.js";
import { existsSync, readdirSync } from "node:fs";
import { Engine } from "../engine/engine.js";
import { EngineRuntime } from "../engine/runtime.js";
import { ChatSessionManager } from "../protocol/chat-session-manager.js";
import { assertSafeSessionId, SessionManager, sessionsRoot } from "../session/session-manager.js";
import { validateSettings, type ValidatedSettings } from "../settings/schema.js";
import { AgentServer } from "../protocol/server.js";
import { StdioTransport } from "../protocol/transport.js";
import { createGoalControlClaimClient } from "../protocol/goal-control-admission.js";
import { createPluginHostAuthority } from "../plugin-runtime/host-authority.js";
import { createNotification, Methods } from "../protocol/types.js";
import { WORK_ORDER_NOTIFICATION, WORKER_EPOCH_ENV } from "../session/work-order.js";
import { setCronChangedSink, setCronCreateAuthority } from "../tool-system/builtin/cron.js";
import { setModelCatalogChangedSink } from "../tool-system/builtin/edit-model-catalog.js";
import { setCapabilityChangedSink } from "../tool-system/builtin/install-capability.js";
import { noRepoDir, SettingsManager } from "../settings/manager.js";
import { isProjectTrusted, setProjectTrustResolver } from "../settings/project-trust.js";
import { personalizationFrom } from "../settings/personalization.js";
import { MCPManager } from "../tool-system/mcp-manager.js";
import { mergePluginMcpServers } from "../plugins/installer/loadPluginMcp.js";
import {
  recoverInterruptedUpdates,
  removeOldPluginVersions,
} from "../plugins/installer/maintenance.js";
import { computeEffectiveDisabledLists } from "../capability-control/disabled-lists.js";
import { CostTracker } from "../cost-tracker.js";
import { installGracefulShutdown } from "./graceful-shutdown.js";
import { backgroundShellManager } from "../runtime/background-shell.js";
import { logger } from "../logging/logger.js";
import { cronScheduler } from "../automation/scheduler.js";
import { CronStore, defaultCronStorePath } from "../automation/store.js";
import { resolveLLMConfigForTag } from "../engine/resolve-llm-config.js";
import { createIpcCredentialAccess, setDefaultCredentialAccess } from "../credentials/access.js";
import { createDesktopMcpUrlOpener, setMcpUrlOpener } from "../tool-system/mcp-url-opener.js";
import {
  createIpcModelRequestSigner,
  setDefaultModelRequestSigner,
} from "../model-request-boundary/access.js";
import { createDesktopAutomationAuthorityClient } from "../automation/desktop-authority-client.js";
import { compileComposition } from "../composition/compiler.js";
import type { AgentModule } from "../composition/types.js";
import {
  createNativePluginSessions,
  nativePluginsRequested,
  startWorkerNativePlugins,
} from "../plugin-runtime/worker-integration.js";
import { resolveSessionAgentConfig, resolveSessionCwd } from "./stdio-session-config.js";
import { hasWorkspaceHostBridge } from "./stdio-host-config.js";
import { configureModelTracing } from "../model-traces/index.js";
import { MEMORY_CLOSURE_IDLE_MS } from "../services/memory-closure.js";
import { registerOpenRouterCatalogCache } from "../utils/openrouter-sync.js";
import { codeShellHome } from "../utils/paths.js";
import { skipCurrentDirectoryForPrograms } from "../utils/exec.js";

skipCurrentDirectoryForPrograms();
/**
 * Load AgentModules from CODE_SHELL_CAPABILITY_MODULES: comma-separated
 * "specifier#exportName" entries (exportName defaults to createModule).
 * Fail loud — a silently skipped module used to surface much later as an
 * unexplained missing tool or "unknown behavior profile: pet".
 */
async function loadConfiguredAgentModules(): Promise<AgentModule[]> {
  const specs = (process.env.CODE_SHELL_CAPABILITY_MODULES ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const modules: AgentModule[] = [];

  for (const spec of specs) {
    const [moduleId, exportName = "createModule"] = spec.split("#", 2);
    if (!moduleId) continue;
    const loaded = (await import(moduleId)) as Record<string, unknown>;
    const factory = loaded[exportName];
    if (typeof factory !== "function") {
      throw new Error(
        `CODE_SHELL_CAPABILITY_MODULES: export ${exportName} of ${moduleId} is not an AgentModule factory`,
      );
    }
    modules.push((factory as () => AgentModule)());
  }
  return modules;
}

// ─── Read base config from environment / settings ─────────────────

const cwd = process.env.AGENT_CWD ?? process.cwd();
// Capture the parent Host capabilities and distribution paths before project settings/env load.
const operationBatchEnabled = process.env.CODE_SHELL_OPERATION_BATCH_ACCESS === "host";
const operationLedger =
  process.env.CODE_SHELL_PRIVATE_LEDGER === "host" ? childOperationLedger() : undefined;
const workspaceBridgeEnabled = hasWorkspaceHostBridge(process.env);
// Trust no project until that Host's module supplies the user's decisions. A
// worker started for one untrusted project gets none.
if (workspaceBridgeEnabled || process.env.CODE_SHELL_UNTRUSTED_PROJECT === "1")
  setProjectTrustResolver(() => false);
let operationBatchClient: ReturnType<typeof createDesktopOperationBatchAuthorityClient> | undefined;
const documentRuntimeRoot = process.env.CODE_SHELL_DOCUMENT_RUNTIME_ROOT;
const documentParserExecutable = documentRuntimeRoot
  ? createManagedDocumentParserResolver(documentRuntimeRoot)
  : undefined;
recoverInterruptedUpdates();
void removeOldPluginVersions();
// Start serving protocol methods with the host modules. Session Engines wait for
// the approved declarations on their first open and capture one immutable generation.
const hostModules = await loadConfiguredAgentModules();
let pluginHost: ReturnType<typeof createPluginHostAuthority> | undefined;
const nativePlugins = nativePluginsRequested()
  ? await startWorkerNativePlugins({
      hostKind: "desktop",
      modules: hostModules,
      deferInitial: true,
      callHost: (input, signal) =>
        pluginHost?.send(input, signal) ?? Promise.reject(new Error("NOT_SUPPORTED")),
    })
  : undefined;
const composition =
  nativePlugins?.currentComposition() ?? compileComposition({ modules: hostModules });

// Injectable data root (identity dimension foundations, Task 3). Server
// Phase 2 per-user workers spawn this entry with CODE_SHELL_DATA_ROOT set to
// the user's isolated data root; session persistence (engine session store,
// the disk goal/wakeup readers) and cron persistence then live under it.
// Unset (every existing host today) keeps the default `~/.code-shell` layout
// byte-for-byte.
const dataRoot = process.env.CODE_SHELL_DATA_ROOT?.trim() || undefined;
const dataSessionsDir = dataRoot ? join(dataRoot, "sessions") : undefined;
const notificationSessionsDir = dataSessionsDir ?? sessionsRoot();
configureModelTracing({
  storageDir: join(notificationSessionsDir, ".model-traces"),
  source: "stdio-worker",
});

const notificationPersistence = {
  fileForSession(sessionId: string): string | null {
    try {
      assertSafeSessionId(sessionId);
      return join(notificationSessionsDir, sessionId, "pending-notifications.json");
    } catch {
      return null;
    }
  },
  listSessionIds(): string[] {
    try {
      return readdirSync(notificationSessionsDir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            existsSync(join(notificationSessionsDir, entry.name, "pending-notifications.json")),
        )
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  },
};

// Load settings once to derive llm config for the seed engine.
// Desktop is a host application: read the full disk hierarchy (incl. the
// user's ~/.code-shell). The SDK default 'project' would skip user config.
const settingsManager = new SettingsManager(cwd, "full");
const bootTrusted = isProjectTrusted(cwd);
// Bootstrap load must NOT crash the worker on a schema-invalid (but JSON-valid)
// settings file: a hand-edited settings.json with e.g. `permissions.defaultMode:
// "ask"` or `env.FOO: 123` makes SettingsSchema.parse throw a ZodError at module
// top level, which the desktop/mobile host sees as "connection lost" / a
// nonzero-exit worker. Fall back to schema defaults and print a readable,
// truncated reason so the user can fix the file (freshSettings() applies the
// same best-effort contract per session once the worker is up).
let settings: ValidatedSettings;
try {
  settings = settingsManager.get();
} catch (err) {
  const reason = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
  console.error(`[agent-server] settings.json 校验失败,已回退到默认配置(请修正后重启):\n${reason}`);
  settings = validateSettings({});
}

// LLMConfig is pure model identity now — only the bare identity fields go here.
// temperature/imageDetail/timeout/retryMaxAttempts are ClientDefaults, derived
// inside Engine.populateModelPoolFromSettings (temperature is a ClientDefaults
// knob; imageDetail from settings.images.detail).
const seedLlm = resolveLLMConfigForTag(
  settings,
  "text",
  (settings as { defaults?: { text?: string } }).defaults?.text,
);
if (!seedLlm) {
  console.error(
    `[agent-server] 没有可用的文本模型连接(defaults.text=${
      (settings as { defaults?: { text?: string } }).defaults?.text ?? "未设置"
    })。` + `请在「连接」页添加并填写凭证。`,
  );
  process.exit(1);
}
const llmConfig = seedLlm;

// ─── Step 1: seed engine — populates model pool from settings ─────

const seedEngine = new Engine({
  llm: llmConfig,
  cwd,
  preset: settings.agent.preset ?? settings.profile?.preset,
  enabledBuiltinTools: settings.agent.enabledBuiltinTools,
  disabledBuiltinTools: settings.agent.disabledBuiltinTools,
  builtinToolHost: "desktop",
  composition,
  settingsScope: "full",
  // No runtime — Engine.populateModelPoolFromSettings() runs in ctor.
});

// ─── Step 2: extract shared resources ────────────────────────────

const modelPool = seedEngine.getModelPool();
const toolRegistry = seedEngine.getRuntimeToolRegistry();

// Capture the seed engine's resolved llmConfig + clientDefaults
// (post-populateModelPoolFromSettings). Session engines inherit defaults so
// the temperature ClientDefault / images.detail apply uniformly without each
// factory call re-reading settings.
const resolvedLlmConfig = seedEngine.getConfig().llm;
const resolvedClientDefaults = seedEngine.getConfig().clientDefaults;
await seedEngine.dispose();

// Reuse the same SettingsManager instance for the runtime instead of constructing
// a fresh one — avoids duplication and keeps the pattern cleaner.
const sharedSettings = settingsManager;

// MCPManager: not connected to any servers at bootstrap time.
// Individual session engines will connect to mcpServers from their config.
// This instance satisfies the EngineRuntime type requirement; it is a
// no-op holder until an engineFactory caller opts to attach servers.
// TODO(future) — currently a top-level placeholder. Future work: aggregate
// MCP server connections across sessions instead of each session creating
// its own MCPManager via Engine.run lazy init.
const mcpPool = new MCPManager(toolRegistry);

// CostTracker: shared across all sessions for aggregate tracking.
const costTracker = new CostTracker();

// ─── Step 3: build the shared EngineRuntime ───────────────────────

const runtime = new EngineRuntime({
  modelPool,
  toolRegistry,
  settings: sharedSettings,
  mcpPool,
  costTracker,
  usageSessionsRoot: dataSessionsDir ?? sessionsRoot(),
  // This process outlives its sessions, so memories wait for a work segment to end.
  memoryClosureIdleMs: MEMORY_CLOSURE_IDLE_MS,
});

// ─── Step 4: ChatSessionManager ──────────────────────────────────

// Re-read settings from disk on each new session so edits the user makes in
// the settings UI take effect on the NEXT session without restarting the
// worker (the `settings` bootstrap snapshot above is read once at process
// start and would otherwise pin every session to the launch-time values).
// This is the "pull on session creation" tier — mirrors how Codex's new
// threads call load_with_overrides() per start. (Hot-reloading ALREADY-RUNNING
// sessions is a separate, heavier push mechanism, intentionally out of scope.)
// Best-effort: if a freshly-edited settings.json is malformed, fall back to the
// last-known-good bootstrap snapshot rather than failing to create a session.
function freshSettings(sessionCwd = cwd, projectTrusted?: boolean): typeof settings {
  const trusted = isProjectTrusted(cwd, projectTrusted);
  // A project read must never fall back to a different project's settings, nor
  // to its own from under another trust decision.
  if (sessionCwd !== cwd || trusted !== bootTrusted || trusted !== isProjectTrusted(cwd))
    return sessionSettings(sessionCwd, projectTrusted).load();
  try {
    return settingsManager.load();
  } catch {
    return settings;
  }
}

/** Honours the run's own trust decision. Runs without a project state `false`
 * too, but their directory holds the user's settings, MCP servers included. */
function sessionSettings(sessionCwd: string, projectTrusted?: boolean): SettingsManager {
  const stated = sessionCwd === noRepoDir() ? undefined : projectTrusted;
  return new SettingsManager(sessionCwd, "full", stated);
}

const residentPluginEngines = new Set<Engine>();
const chatManager = new ChatSessionManager({
  runtime,
  ...(nativePlugins
    ? {
        beforeSession: () => nativePlugins.beforeSession(),
        onResidentEngine(engine: Engine, attached: boolean) {
          if (attached) residentPluginEngines.add(engine);
          else if (residentPluginEngines.delete(engine)) nativePlugins.collectRetired();
        },
        isEngineOutdated: (engine: Engine) =>
          engine.getComposition() !== nativePlugins.currentComposition(),
      }
    : {}),
  sessionStorageDir: dataSessionsDir,
  // resolvedLlmConfig is the bootstrap-time snapshot. Explicit global model
  // changes can move modelPool.activeKey ahead of it, so newly-created
  // sessions re-resolve from the pool each time the factory fires. A
  // per-session configure intentionally does NOT move that shared key; this
  // keeps one Session's selected model from leaking into the next Session.
  // Fall back to the snapshot only when the pool can't resolve (no active key
  // — shouldn't happen in practice).
  engineFactory: (slice) => {
    // Effective cwd for THIS session: explicit slice.cwd → that project; absent
    // → the no-repo sandbox (NOT the worker's stale boot cwd). See
    // resolveSessionCwd for the full rationale.
    const sessionCwd = resolveSessionCwd(slice);
    // Read settings for THIS session's cwd, not the worker's boot cwd. A single
    // worker serves many projects; the boot-cwd `freshSettings()` snapshot pins
    // every session to the first project's project-layer settings, so project
    // `mcpServers` / `agent.*` / permissions from the boot project would leak
    // into (and shadow) other projects' sessions. A per-session SettingsManager
    // still reads the full hierarchy (user ~/.code-shell + THIS project's
    // .code-shell), keeping user-global settings while picking up the correct
    // project overlay. A failed project read cannot inherit another project's
    // bootstrap snapshot.
    const sessionSettingsManager = sessionSettings(sessionCwd, slice.projectTrusted);
    const live = freshSettings(sessionCwd, slice.projectTrusted);
    // Fold project capabilityOverrides over the global disabledPlugins before
    // the MCP merge — a plugin force-enabled in 能力总览 (project "on") must
    // contribute its MCP servers even while globally disabled, and vice versa.
    // Raw `live.disabledPlugins` alone ignored the project layer.
    const { disabledPlugins } = computeEffectiveDisabledLists(sessionSettingsManager, sessionCwd);
    return new Engine({
      llm: runtime.modelPool.resolveLLMConfig() ?? resolvedLlmConfig,
      // Inherit the seed engine's resolved clientDefaults so every session
      // engine sees the user's temperature/imageDetail without each factory
      // call re-running populateModelPoolFromSettings.
      clientDefaults: resolvedClientDefaults,
      // sessionCwd resolves slice.cwd → no-repo sandbox (never the stale boot
      // cwd). The slice.cwd spread below is now redundant with this but kept
      // for clarity / explicitness.
      cwd: sessionCwd,
      workspaceContext: slice.workspaceContext,
      runtime,
      // This stdio worker exists only to serve the desktop app, so every
      // session it creates is a desktop-origin session.
      origin: "desktop",
      builtinToolHost: "desktop",
      documentParserExecutable,
      operationLedger,
      ...(operationBatchEnabled
        ? {
            operationBatchAuthority: (input, options) => {
              if (!operationBatchClient) throw new Error("Native batch authority unavailable");
              return operationBatchClient.request(input, options);
            },
          }
        : {}),
      composition: nativePlugins?.currentComposition() ?? composition,
      // Inherit full scope so spawned subagents read user config too.
      settingsScope: "full",
      // MCP servers from settings — the worker reads the full disk
      // hierarchy at bootstrap (incl. ~/.code-shell). Without this the
      // factory-built session Engine has config.mcpServers === undefined,
      // so Engine.run()'s connectAll() guard never fires and no MCP server
      // (stdio OR url) is ever connected. The shared runtime.mcpPool means
      // the first session to connect populates connections for the worker.
      // Plugin-provided MCP servers (mcp-servers.json in installed plugins)
      // are merged in here so the model can actually call them.
      mcpServers: mergePluginMcpServers(
        live.mcpServers ?? {},
        disabledPlugins,
        live.mcpServerOverrides ?? {},
      ),
      // Per-session overrides from the protocol request; fall back to
      // settings.agent.* so the user's 个性化 settings actually apply
      // (previously slice arrived with only permissionMode+cwd, so these
      // were always undefined — the 自定义指令 box never took effect).
      // `live` is re-read from disk per session, so settings edits take effect
      // on the next session without a worker restart.
      permissionMode: slice.permissionMode,
      // Workspace trust for this project (asserted by desktop main's
      // trust-store, threaded via RunParams). When false, core withholds the
      // project's own .code-shell settings.
      projectTrusted: slice.projectTrusted,
      ...resolveSessionAgentConfig(slice, live),
      // Personalization + instruction compat come from disk settings only
      // (not per-request protocol overrides), so they read straight from
      // `live` here rather than through the slice. Shared helper keeps the
      // three fields wired identically across desktop / TUI / TCP.
      ...personalizationFrom(live.agent),
      maxTurns: slice.maxTurns,
      maxContextTokens: slice.maxContextTokens,
      // Session persistence root: an identity-derived manager passes an
      // explicit per-identity dir through the slice; otherwise the worker's
      // injected data root (CODE_SHELL_DATA_ROOT) applies; otherwise
      // undefined keeps the engine's default sessions root (today's path).
      sessionStorageDir: slice.sessionStorageDir ?? dataSessionsDir,
      // cwd already set to sessionCwd above (slice.cwd → no-repo fallback).
    });
  },
  maxSessions: 16,
  idleTtlMs: 30 * 60 * 1000,
  ...(dataRoot ? { dataRoot } : {}),
});
chatManager.startIdleSweeper();
// A plugin switched off for a project stops receiving that project's calls.
nativePlugins?.bindSessions(
  createNativePluginSessions({
    session(sessionId) {
      const engine = chatManager.get(sessionId)?.engine;
      return engine
        ? {
            cwd: engine.getConfig().cwd,
            disabledPlugins: () => engine.getEffectiveDisabledLists().disabledPlugins,
            durable: () => {
              const state = engine.getSessionManager().readSessionState(sessionId);
              return Boolean(state && !state.ephemeral);
            },
          }
        : undefined;
    },
    userDisabledPlugins: () =>
      computeEffectiveDisabledLists(settingsManager, undefined).disabledPlugins,
  }),
  {
    resident: () => Array.from(residentPluginEngines, (engine) => engine.getComposition()),
    changed: () => chatManager.sweepIdle(),
  },
);

// ─── Cron persistence ────────────────────────────────────────────
// The agent's CronCreate/Delete tools operate on the shared cronScheduler
// singleton. In the desktop host this worker is a SEPARATE process from the
// Electron main process that owns the live scheduler, so the only way a
// chat-created job reaches the automation UI is through the shared on-disk
// store (~/.code-shell/cron.json). Give this process's scheduler that store so
// CronCreate persists; loadJobs() so the agent can list/modify existing jobs.
// Execution is DISABLED here — this worker must not run scheduled jobs (the
// main process owns execution); persistence is its only cron role. Without
// this, loadJobs()/CronCreate would arm timers in this process too, double-
// running jobs and corrupting run stats.
cronScheduler.setStore(new CronStore(defaultCronStorePath(dataRoot)));
cronScheduler.setExecutionEnabled(false);
try {
  cronScheduler.loadJobs();
} catch (error) {
  // The cron tools read the file again on every call and report this themselves.
  logger.warn("cron.load_failed", { error: String(error) });
}

// ─── Step 5: AgentServer over stdio ──────────────────────────────

// Pricing and limits for OpenRouter models beyond the bundled snapshot: reads
// the disk cache now; the network refresh waits for a real OpenRouter request.
registerOpenRouterCatalogCache(join(codeShellHome(), "cache", "openrouter-models.json"));

const stdioTransport = new StdioTransport(process.stdin, process.stdout);
const goalControlClaims = createGoalControlClaimClient(stdioTransport);
if (nativePlugins) pluginHost = createPluginHostAuthority(stdioTransport);
// Set for the one worker that runs a Host's Sessions, not for one started for a single task.
const runsHostSessions = process.env.CODE_SHELL_NOTIFY_SESSION_INDEX === "1";
if (runsHostSessions) {
  observeSubagentControls((value) =>
    stdioTransport.send(createNotification("host/sessionSubagents", value)),
  );
  observeSessionBackground((value) =>
    stdioTransport.send(createNotification("host/sessionBackground", value)),
  );
  observeBackgroundWorkChange((change) =>
    stdioTransport.send(createNotification("host/backgroundWorkChanged", { ...change })),
  );
  observeSessionIndexWrites(notificationSessionsDir, (ids) =>
    stdioTransport.send(createNotification("host/sessionIndexChanged", { ids })),
  );
  // Desktop developer mode: Main consumes these and records them only while it is on.
  startWorkerPerfSampler((sample) =>
    stdioTransport.send(createNotification(WORKER_PERF_SAMPLE_METHOD, { ...sample })),
  );
}
if (operationBatchEnabled) {
  operationBatchClient = createDesktopOperationBatchAuthorityClient(stdioTransport);
  stdioTransport.send(createNotification("desktop/operationBatch", { phase: "ready", version: 1 }));
}
// Headless hosts explicitly use the local store. Electron remains the default
// and keeps credential resolution in its safeStorage-owning main process.
if (process.env.CODE_SHELL_CREDENTIAL_ACCESS !== "local") {
  setDefaultCredentialAccess(createIpcCredentialAccess(stdioTransport));
  setMcpUrlOpener(createDesktopMcpUrlOpener(stdioTransport));
}
// Desktop pins Host custody even if a shell inherited the headless credential
// override. Local credential selection must never downgrade request key custody.
const requestSigner =
  process.env.CODE_SHELL_MODEL_REQUEST_SIGNING === "host" ||
  process.env.CODE_SHELL_CREDENTIAL_ACCESS !== "local"
    ? createIpcModelRequestSigner(stdioTransport)
    : undefined;
if (requestSigner) setDefaultModelRequestSigner(requestSigner);
setCronCreateAuthority(createDesktopAutomationAuthorityClient(stdioTransport));

// Cron jobs are persisted by this worker but only main arms/executes their
// timers (this worker keeps setExecutionEnabled(false) above). When an AI tool
// creates/deletes a cron job here, notify main over stdio so it reloads the
// store and (re)arms its scheduler — otherwise AI-created jobs never fire.
setCronChangedSink(() => {
  stdioTransport.send(createNotification("agent/cronChanged", {}));
});

// Catalog and model-connection tools write in this worker process, while the
// mounted settings/connection pages live in the desktop renderer. Notify them
// immediately after a successful write instead of relying on a later
// turn_complete event.
setModelCatalogChangedSink(() => {
  stdioTransport.send(createNotification(Methods.SettingsChanged, {}));
});

// Conversational Plugin/Skill/MCP installs happen inside this worker. Tell the
// mounted Desktop renderer to refresh catalogs and push a fresh settings patch
// back to all live sessions, matching installs initiated from Extensions.
setCapabilityChangedSink(() => {
  stdioTransport.send(createNotification(Methods.SettingsChanged, {}));
});

// Disk-only active-goal reader for agent/goalGet. In worker mode there is no
// legacyEngine, and reopening a session after restart doesn't create a live
// ChatSession (that only happens on a send), so chatManager.get() misses. This
// reads the same ~/.code-shell/sessions/<id>/state.json every Engine writes, so
// the goal block re-surfaces on load ("goal 还在但页面不显示" fix).
const goalDiskReader = new SessionManager(
  dataSessionsDir,
  composition.engine.sessionWorkspaces[0]?.value,
);

const workerEpoch = process.env[WORKER_EPOCH_ENV];
const agentServer = new AgentServer({
  chatManager,
  transport: stdioTransport,
  claimGoalControl: goalControlClaims.claim,
  composition,
  backgroundRunAdmission: process.env.CODE_SHELL_BACKGROUND_ADMISSION === "1",
  onTeamSessionCreated:
    runsHostSessions && (workspaceBridgeEnabled || process.env.CODE_SHELL_HUB_TEAM_SESSIONS === "1") &&
    process.env.CODE_SHELL_BACKGROUND_ADMISSION === "1"
      ? (receipt) => stdioTransport.send(createNotification("host/teamSessionCreated", receipt))
      : undefined,
  // Only a Host that keeps the team record names this process. A standalone
  // terminal has none, so its team leads cannot dispatch.
  workOrders:
    runsHostSessions && workerEpoch
      ? {
          epoch: workerEpoch,
          notify: (message) => stdioTransport.send(createNotification(WORK_ORDER_NOTIFICATION, message)),
        }
      : undefined,
  workspaceBridge: workspaceBridgeEnabled,
  panelBridge: true,
  // Cold background-wakeup rehydrate must read the same sessions store the
  // engines write when the data root is relocated (undefined → default root).
  sessionDiskRoot: dataSessionsDir,
  notificationPersistence,
  ownsBackgroundWakeups: runsHostSessions,
  // Config hot-reload (layer 2) reads disk through the SAME closure the
  // engineFactory uses for new sessions, so a reloaded running session and a
  // newly-created session converge on identical disk config (no divergence).
  settingsReader: freshSettings,
  // Installing, approving, revoking or switching a plugin off all end in a
  // settings reload from the host.
  ...(nativePlugins ? { onSettingsReload: () => nativePlugins.refresh() } : {}),
  readActiveGoalFromDisk: (sessionId) => goalDiskReader.readActiveGoal(sessionId),
  updateActiveGoalOnDisk: (sessionId, patch) =>
    goalDiskReader.updateActiveGoal(sessionId, patch)?.goal,
  clearActiveGoalOnDisk: (sessionId, expected) =>
    goalDiskReader.clearActiveGoal(sessionId, expected),
});

// Clean up on termination signals. Without this, SIGTERM (parent kill),
// SIGINT (Ctrl+C), or SIGHUP would drop the process without closing sessions,
// clearing the idle sweeper, or terminating child MCP/tool processes.
// AgentServer.close() awaits session teardown and background-shell reaping.
installGracefulShutdown(
  {
    async close() {
      // Release outstanding Main roundtrips before awaiting active Engine runs.
      requestSigner?.dispose?.();
      goalControlClaims.dispose();
      pluginHost?.close();
      try {
        await agentServer.close();
      } finally {
        try {
          // After the sessions, so their last hooks still reach the plugins.
          await nativePlugins?.close();
        } finally {
          await runtime.close();
        }
      }
    },
  },
  { parentInput: process.stdin },
);

// Reap orphaned background shells left by a previously-crashed worker
// (design §难点1): a worker crash detaches its `npm run dev` children, which
// keep holding ports. Scanning pidfiles on boot lists still-alive groups as
// `orphaned` (so ListShells/KillShell can clean them) and deletes stale ones.
// Whoever takes a shell over ends it on exit, so a worker that will soon be gone
// must not: any other worker only takes over what belongs to a Session it opens.
if (runsHostSessions) {
  try {
    const orphans = backgroundShellManager.reapOrphansFromPidfiles();
    if (orphans.length > 0) {
      logger.info("bg_shell.orphans_found", { count: orphans.length });
    }
  } catch {
    /* best-effort — never block worker startup on this */
  }
}

// Keep the process alive — readline in StdioTransport holds the event loop.
// Parent close / stdin EOF goes through the shutdown handler even if a module
// still owns timers or in-flight HTTP requests.
