import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
/**
 * Interactive REPL mode — uses Ink (React for CLI) for the terminal UI.
 *
 * Wiring: Engine → local Host → Session Client → UI
 */

import chalk from "chalk";
import { Engine } from "@cjhyy/code-shell-core";
import { mergePluginMcpServers } from "@cjhyy/code-shell-core";
import { EngineRuntime } from "@cjhyy/code-shell-core";
import { ChatSessionManager } from "@cjhyy/code-shell-core";
import { SessionManager } from "@cjhyy/code-shell-core";
import { connectLocalSession } from "@cjhyy/code-shell-session-client";
import { openLocalSession } from "@cjhyy/code-shell-host/session-v2";
import { SettingsManager } from "@cjhyy/code-shell-core";
import { personalizationFrom } from "@cjhyy/code-shell-core";
import { MCPManager } from "@cjhyy/code-shell-core";
import { resolveLLMConfigForTag } from "@cjhyy/code-shell-core";
import { costTracker } from "@cjhyy/code-shell-core";
import { defaultSandboxConfig } from "@cjhyy/code-shell-core/internal";
import { configureModelTracing } from "@cjhyy/code-shell-core/internal";
import type { ClientDefaults, LLMConfig } from "@cjhyy/code-shell-core";
import { startInkRepl } from "../../ui/index.js";
import { runInkOnboarding } from "../../ui/onboarding-runner.js";
import { confirmProjectTrust, resumedElsewhere } from "../project-trust.js";
import type { AgentPresetName } from "@cjhyy/code-shell-core";
import { getInteractiveApprovalBackend } from "@cjhyy/code-shell-core/internal";
import {
  cronScheduler,
  CronStore,
  bindCronToEngine,
  type CronRunResult,
} from "@cjhyy/code-shell-core/internal";
import { terminalPermissionMode } from "../terminal-permission.js";
import { resolveMaxContextTokens } from "./max-context-tokens.js";
import { startScheduledTasks, scheduledConnection } from "./scheduled-tasks.js";
import { createTerminalComposition } from "./terminal-composition.js";
import { listTerminalSessions, newTerminalSessionId } from "./terminal-sessions.js";

import { applyRunLlmOverrides, hasConnectionOverride, type EffortLevel } from "./run-llm-config.js";
export type { EffortLevel } from "./run-llm-config.js";

/** One user: the session on screen, the one just left, and a little room for background work. */
const MAX_SESSIONS = 4;

export interface ReplOptions {
  model?: string;
  provider?: string;
  preset?: AgentPresetName;
  baseUrl?: string;
  apiKey?: string;
  permissionMode?: string;
  maxTurns?: number;
  output?: string;
  resume?: string;
  effort?: EffortLevel;
  prefill?: string;
  /** Use the project's own settings this time whatever was decided about it. */
  trustProject?: boolean;
}

function getEffortConfig(level: EffortLevel): { temperature: number; maxTokens: number } {
  switch (level) {
    case "low":
      return { temperature: 0.1, maxTokens: 4096 };
    case "medium":
      return { temperature: 0.3, maxTokens: 8192 };
    case "high":
      return { temperature: 0.5, maxTokens: 16384 };
    case "max":
      return { temperature: 0.7, maxTokens: 32768 };
  }
}

export async function replCommand(options: ReplOptions): Promise<void> {
  const cwd = process.cwd();
  if (!(await confirmProjectTrust(cwd, options.trustProject))) return;

  // The launch directory owns the terminal runtime and scheduled tasks.
  // Host terminal entrypoint reads the full hierarchy (incl. user ~/.code-shell).
  const settingsManager = new SettingsManager(cwd, "full");
  let settings = settingsManager.get();
  const resumed = resumedElsewhere(options.resume, settings.session.storageDir);
  if (resumed && !(await confirmProjectTrust(resumed, options.trustProject))) return;
  // Onboarding and launch flags apply to the project that opens on screen.
  // The launch directory still owns the Session store and scheduled tasks.
  const initialManager = resumed ? new SettingsManager(resumed, "full") : settingsManager;
  let initialSettings = initialManager.get();

  // Resolve API key / auth.
  //
  // Onboarding gate: env vars alone are NOT enough to skip onboarding —
  // a saved unified-catalog config (credentials[]/modelConnections[]) must
  // be present. Otherwise `/logout` looks like a no-op whenever the user
  // has a provider env var set (very common: OPENROUTER_API_KEY,
  // ANTHROPIC_API_KEY). The wizard itself surfaces detected env keys
  // (OnboardingPrompt.detectEnvKeys) so the user can opt-in to using them —
  // not have them silently chosen.
  const hasSavedAuth =
    !!options.apiKey ||
    initialSettings.credentials.some((credential) => credential.apiKey) ||
    initialSettings.modelConnections.length > 0;
  let apiKey = options.apiKey;

  let model = options.model;
  let provider = options.provider;
  let baseUrl = options.baseUrl;

  if (!hasSavedAuth) {
    if (!process.stdin.isTTY) {
      console.error(
        chalk.red(
          "Error: No API key configured and stdin is not a TTY. " +
            "Set --api-key, OPENROUTER_API_KEY, or run interactively to onboard.",
        ),
      );
      process.exit(1);
    }
    const result = await runInkOnboarding();
    if (!result) {
      console.error(chalk.yellow("Onboarding cancelled."));
      process.exit(1);
    }
    apiKey = result.apiKey;
    // Wizard answers override settings/CLI defaults so the new config
    // takes effect immediately without a restart.
    provider = result.provider;
    model = result.model;
    baseUrl = result.baseUrl;
    // Reload settings — the wizard has just persisted the model pool
    // entries, and downstream code (e.g. /model) reads them from settings.
    settings = settingsManager.load();
    initialSettings = resumed ? initialManager.load() : settings;
  }

  configureModelTracing({
    storageDir: join(settings.session.storageDir ?? sessionsRoot(), ".model-traces"),
    source: "tui",
  });

  provider = provider ?? "openai";
  baseUrl = baseUrl ?? "https://openrouter.ai/api/v1";
  const effort: EffortLevel = options.effort ?? "high";
  const effortConfig = getEffortConfig(effort);
  const maxTurns = options.maxTurns ?? 100;

  // Resolve from the unified catalog (modelConnections[]/credentials[]/defaults).
  // The onboarding-wizard fallback covers the just-onboarded case where the
  // resolver hasn't picked up a freshly-written connection yet.
  const resolved = resolveLLMConfigForTag(settings, "text", settings.defaults?.text);
  const initial = resumed
    ? resolveLLMConfigForTag(initialSettings, "text", initialSettings.defaults?.text)
    : resolved;
  const fallback: LLMConfig = {
    provider,
    model: model ?? "anthropic/claude-opus-4-6",
    apiKey,
    baseUrl,
    maxTokens: effortConfig.maxTokens ?? 8192,
  };
  const llmConfig = applyRunLlmOverrides(initial ?? fallback, options);
  model = llmConfig.model;

  // Temperature is a cross-model runtime knob (ClientDefaults), no longer part
  // of LLMConfig. The effort flag's temperature is a CLI override that
  // settings.json doesn't know about, so thread it explicitly into every
  // engine; falls back to 0.3.
  const clientDefaults: ClientDefaults = {
    temperature: effortConfig.temperature ?? 0.3,
  };

  const maxContextTokens = resolveMaxContextTokens(llmConfig, initialSettings.context.maxTokens);
  const composition = createTerminalComposition();
  const cronComposition = createTerminalComposition();

  // ── Shared config passed into every session engine ─────────────
  const sharedCfg = (live: typeof settings, manager = settingsManager, llm = llmConfig) => ({
    clientDefaults,
    preset: options.preset ?? live.agent.preset,
    enabledBuiltinTools: live.agent.enabledBuiltinTools,
    disabledBuiltinTools: live.agent.disabledBuiltinTools,
    composition,
    permissionMode: terminalPermissionMode(manager.configuredPermissionMode() ?? "acceptEdits"),
    customSystemPrompt: live.agent.customSystemPrompt,
    appendSystemPrompt: live.agent.appendSystemPrompt,
    // Personalization + instruction compat (shared helper → no per-host drift).
    // Covers both the main engineFactory and the cron engine (both spread sharedCfg).
    ...personalizationFrom(live.agent),
    maxTurns,
    maxContextTokens: resolveMaxContextTokens(llm, live.context.maxTokens),
    sessionStorageDir: settings.session.storageDir,
    mcpServers: mergePluginMcpServers(
      live.mcpServers ?? {},
      (live as { disabledPlugins?: string[] }).disabledPlugins ?? [],
      live.mcpServerOverrides ?? {},
    ),
    approvalBackend: getInteractiveApprovalBackend(),
    // Host terminal entrypoint: read the full disk hierarchy (incl. user
    // ~/.code-shell). The SDK default 'project' would skip the user's config.
    settingsScope: "full" as const,
  });

  // 1. Seed engine — calls populateModelPoolFromSettings() in ctor so the
  //    model pool and tool registry are fully populated. Discarded after
  //    resource extraction (never runs a task).
  const seedEngine = new Engine({
    llm: resumed ? (resolved ?? fallback) : llmConfig,
    clientDefaults,
    cwd,
    composition,
    settingsScope: "full",
  });

  // 2. Extract shared resources from seed engine
  const modelPool = seedEngine.getModelPool();
  const toolRegistry = seedEngine.getRuntimeToolRegistry();
  const seedLlm = seedEngine.getConfig().llm;
  await seedEngine.dispose();
  // settingsManager was hoisted to the top of replCommand; reused here.
  // MCPManager: no-op holder satisfying EngineRuntime type; individual
  // session engines connect to mcpServers from their config.
  // TODO(future): aggregate MCP connections across sessions at the runtime level.
  const mcpPool = new MCPManager(toolRegistry);
  // CostTracker: fresh shared instance for this process.
  const sessionCostTracker = costTracker;

  // 3. Build the shared EngineRuntime
  const runtime = new EngineRuntime({
    modelPool,
    toolRegistry,
    settings: settingsManager,
    mcpPool,
    costTracker: sessionCostTracker,
    usageSessionsRoot: settings.session.storageDir ?? sessionsRoot(),
  });

  // A new Session (or cron job) must not recover credentials removed by /logout.
  // A key provided directly on the command line can be used without a catalog.
  function currentConnection(live = settingsManager.load(), local = true) {
    if (!local) {
      const target = resolveLLMConfigForTag(live, "text", live.defaults?.text);
      if (!target && !options.apiKey)
        throw Error("Model connection unavailable. Use /login or select a configured model.");
      return { live, llm: applyRunLlmOverrides(target ?? fallback, options) };
    }
    if (options.apiKey) return { live, llm: applyRunLlmOverrides(seedLlm, options) };
    const key = resolved?.modelKey ?? seedLlm.modelKey;
    const llm = resolveLLMConfigForTag(live, "text", key);
    if (!llm || (llm.modelKey && !modelPool.has(llm.modelKey)))
      throw Error("Model connection unavailable. Use /login or select a configured model.");
    return { live, llm: applyRunLlmOverrides(llm, options) };
  }

  // 4. ChatSessionManager
  let keepResident: (id: string) => boolean = () => false;
  const chatManager = new ChatSessionManager({
    runtime,
    sessionStorageDir: settings.session.storageDir,
    engineFactory: (slice) => {
      const local = !slice.cwd || slice.cwd === cwd;
      const manager = local
        ? settingsManager
        : new SettingsManager(slice.cwd!, "full", slice.projectTrusted);
      const { live, llm } = currentConnection(manager.load(), local);
      return new Engine({
        llm,
        cwd,
        // A different project must build its own model pool and tool registry.
        runtime: local ? runtime : undefined,
        origin: "tui",
        projectTrusted: slice.projectTrusted,
        overrideSessionModel: slice.overrideSessionModel,
        ...sharedCfg(live, manager, llm),
        // Per-session overrides from the protocol request take precedence
        ...(slice.permissionMode
          ? { permissionMode: terminalPermissionMode(slice.permissionMode) }
          : {}),
        ...(slice.preset ? { preset: slice.preset } : {}),
        ...(slice.customSystemPrompt !== undefined
          ? { customSystemPrompt: slice.customSystemPrompt }
          : {}),
        ...(slice.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: slice.appendSystemPrompt }
          : {}),
        ...(slice.maxTurns !== undefined ? { maxTurns: slice.maxTurns } : {}),
        ...(slice.maxContextTokens !== undefined
          ? { maxContextTokens: slice.maxContextTokens }
          : {}),
        ...(slice.cwd ? { cwd: slice.cwd } : {}),
      });
    },
    maxSessions: MAX_SESSIONS,
    idleTtlMs: 30 * 60 * 1000,
    // A released session forgets the model and mode picked in it, and one just
    // left may still be saving its title and memories.
    keepResident: (sessionId) => keepResident(sessionId),
  });
  chatManager.startIdleSweeper();

  // Must use the same configured root as every Engine created above; otherwise
  // /resume can display/control a different state.json tree when users override
  // session.storageDir.
  const goalDiskManager = new SessionManager(
    settings.session.storageDir,
    composition.engine.sessionWorkspaces[0]?.value,
  );

  // 6. Wire up the local Host (wraps chatManager, handles protocol)
  const local = openLocalSession({
    chatManager,
    composition,
    settingsReader: (directory = cwd, trusted) =>
      new SettingsManager(directory, "full", trusted).load(),
    readActiveGoalFromDisk: (sessionId) => goalDiskManager.readActiveGoal(sessionId),
    updateActiveGoalOnDisk: (sessionId, patch) =>
      goalDiskManager.updateActiveGoal(sessionId, patch)?.goal,
    clearActiveGoalOnDisk: (sessionId, expected) =>
      goalDiskManager.clearActiveGoal(sessionId, expected),
    listSessions: () => listTerminalSessions(goalDiskManager.getStorageDir()),
    sessionCwd: (id) => goalDiskManager.readSessionMainRoot(id) ?? cwd,
    initialPermissionMode: options.permissionMode
      ? terminalPermissionMode(options.permissionMode)
      : undefined,
    initialModelOverride: hasConnectionOverride(options),
  });

  // 7. Connect the Session Client (UI-side)
  const { shutdown, port } = local;
  keepResident = local.keepResident;
  const client = connectLocalSession(port);
  const sessionId = options.resume ?? newTerminalSessionId();
  const selected = await client.selectSession!(sessionId);

  // ── Cron (B1 + B2) ──────────────────────────────────────────────
  // Give the shared cron singleton a persistence store, restore any jobs
  // saved in a previous run, and wire its executor to a one-shot headless
  // Engine run. Until the sandbox (Phase 4) lands, cron runs read-only:
  // bindCronToEngine hands us permissionMode "default" + a read-only
  // approval backend, which we apply to a fresh Engine per fired job.
  cronScheduler.setStore(new CronStore());
  bindCronToEngine(cronScheduler, async (req): Promise<CronRunResult> => {
    const live = settingsManager.load();
    const selection = scheduledConnection(
      live,
      req.job.modelKey,
      modelPool,
      () => currentConnection(live).llm,
    );
    if ("failure" in selection) return selection.failure;
    const { llm } = selection;
    const cronEngine = new Engine({
      llm,
      cwd,
      runtime,
      ...sharedCfg(live, settingsManager, llm),
      composition: cronComposition,
      // Override the REPL's interactive backend/mode with the read-only
      // contract from cron-runtime — cron is unattended.
      permissionMode: req.permissionMode,
      approvalBackend: req.approvalBackend,
      // Confine writes/shell to the workspace per the job's tier — defense in
      // depth on top of the approval backend (§5.6 #9).
      sandbox: defaultSandboxConfig(req.sandboxMode),
      headless: true,
    });
    // Forward the scheduler's abort signal so CronScheduler.abort(jobId) can
    // actually cancel an in-flight REPL cron run (§5.6 #11).
    try {
      const result = await cronEngine.run(req.prompt, { cwd, signal: req.signal });
      return { text: result.text, reason: result.reason };
    } finally {
      await cronEngine.dispose();
    }
  });

  startScheduledTasks(cronScheduler, cwd);

  // 8. Launch Ink UI with the client
  await startInkRepl({
    client,
    model: selected?.model ?? model,
    effort,
    maxTurns,
    cwd,
    maxContextTokens: selected?.maxContextTokens ?? maxContextTokens,
    sessionId,
    initialCwd: resumed,
    resumed: goalDiskManager.exists(sessionId),
    prefill: options.prefill,
    // TUI quit — tear down sessions and reap any background shells the user
    // started so a detached `npm run dev` doesn't outlive the CLI as an
    // orphan (core design §6). MUST run via onExit (awaited before
    // process.exit(0) inside startInkRepl): any code AFTER this await is
    // unreachable because the REPL exits the process itself.
    onExit: async () => {
      cronScheduler.stopAll();
      try {
        await shutdown();
      } finally {
        try {
          await runtime.close();
        } finally {
          client.close();
        }
      }
    },
  });
}
