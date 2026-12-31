import { visible, terminalText } from "../../utils/terminal-text.js";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
/**
 * `run` command — headless single-prompt execution.
 *
 * Uses the same Engine → local Host → Session Client pipeline,
 * but with a headless renderer instead of Ink UI.
 */

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Engine, HeadlessApprovalBackend } from "@cjhyy/code-shell-core";
import { mergePluginMcpServers } from "@cjhyy/code-shell-core";
import { EngineRuntime } from "@cjhyy/code-shell-core";
import { ChatSessionManager } from "@cjhyy/code-shell-core";
import { connectLocalSession } from "@cjhyy/code-shell-session-client";
import { openLocalSession } from "@cjhyy/code-shell-host/session-v2";
import { MCPManager } from "@cjhyy/code-shell-core";
import { SettingsManager } from "@cjhyy/code-shell-core";
import { personalizationFrom } from "@cjhyy/code-shell-core";
import { resolveLLMConfigForTag } from "@cjhyy/code-shell-core";
import { costTracker } from "@cjhyy/code-shell-core";
import { createRenderer, type OutputFormat } from "../output/renderer.js";
import { applyProjectTrust, resumedElsewhere } from "../project-trust.js";
import type { LLMConfig } from "@cjhyy/code-shell-core";
import type { AgentPresetName } from "@cjhyy/code-shell-core";
import { defaultSandboxConfig, type SandboxConfig } from "@cjhyy/code-shell-core/internal";
import { configureModelTracing } from "@cjhyy/code-shell-core/internal";
import {
  buildNotificationMessage,
  buildNotificationSummary,
} from "@cjhyy/code-shell-core/internal";
import {
  drainBackgroundNotifications,
  hasRunningBackgroundWork,
  waitForServices,
} from "./drain-notifications.js";
import { terminalPermissionMode } from "../terminal-permission.js";
import { resolveMaxContextTokens } from "./max-context-tokens.js";
import { applyRunLlmOverrides, hasConnectionOverride, type EffortLevel } from "./run-llm-config.js";
import { createTerminalComposition } from "./terminal-composition.js";

export interface RunOptions {
  task: string;
  effort?: EffortLevel;
  model?: string;
  provider?: string;
  preset?: AgentPresetName;
  baseUrl?: string;
  output?: OutputFormat;
  permissionMode?: string;
  resume?: string;
  apiKey?: string;
  maxTurns?: number;
  /** Write the final assistant message to this file (codex `-o`). */
  outputLastMessage?: string;
  /**
   * Wait for in-flight background agents to finish before draining their
   * completion notifications into the output. Default true.
   */
  waitBackgroundAgents?: boolean;
  /** Max ms to wait for background work (see waitBackgroundAgents). Default 5 minutes. */
  backgroundWaitMs?: number;
  modelTimeBudgetMs?: number;
  attemptTimeoutMs?: number;
  serviceGraceMs?: number;
  servicePort?: number;
  /** Use the project's own settings in this run whatever was decided about it. */
  trustProject?: boolean;
}

/**
 * Write the final assistant message to a file (codex `-o`). Best-effort:
 * a write failure is logged but never throws, so it can't change the run's
 * exit code. Exported for testing.
 */
export function writeLastMessage(file: string, text: string): void {
  try {
    writeFileSync(file, text, "utf-8");
  } catch (err) {
    console.error(`Warning: failed to write --output-last-message file: ${visible((err as Error).message)}`);
  }
}

export async function runCommand(options: RunOptions): Promise<void> {
  const parent = process.ppid;
  if (
    (options.serviceGraceMs === undefined) !== (options.servicePort === undefined) ||
    (options.servicePort !== undefined &&
      (!Number.isInteger(options.servicePort) ||
        options.servicePort < 1 ||
        options.servicePort > 65535))
  ) {
    console.error("Specify --service-grace-ms together with --service-port (1–65535).");
    process.exitCode = 2;
    return;
  }
  const launchCwd = process.cwd();
  applyProjectTrust(launchCwd, options.trustProject);
  // Locate the saved Session in the launcher's store. Only then select the
  // workspace whose trusted settings, tools and model pool the run will use.
  const launcher = new SettingsManager(launchCwd, "full");
  const sessionStorageDir = launcher.get().session.storageDir;
  const resumed = resumedElsewhere(options.resume, sessionStorageDir);
  if (resumed) applyProjectTrust(resumed, options.trustProject);
  const cwd = resumed ?? launchCwd;
  const settingsManager = resumed ? new SettingsManager(cwd, "full") : launcher;
  const settings = settingsManager.get();
  configureModelTracing({
    storageDir: join(sessionStorageDir ?? sessionsRoot(), ".model-traces"),
    source: "tui",
  });

  // Resolve the text model from the unified catalog
  // (modelConnections[]/credentials[]/defaults). The seed Engine re-resolves
  // from the same catalog, so this is the bootstrap config + the pre-Engine
  // bail-out gate.
  const resolved = resolveLLMConfigForTag(settings, "text", (settings as any).defaults?.text);
  if (!resolved && !options.apiKey) {
    console.error(
      "Error: 没有可用的文本模型连接。请在「连接」页添加,或用 --api-key/--model 指定。",
    );
    process.exitCode = 1;
    return;
  }
  // CLI flag overrides still apply on top of a resolved connection, so
  // `--model X` / `--provider X` / `--base-url X` / `--api-key X` work even
  // when a catalog connection resolves.
  const llmConfig: LLMConfig = resolved
    ? applyRunLlmOverrides(resolved, options)
    : {
        provider: options.provider === "openrouter" ? "openai" : (options.provider ?? "openai"),
        ...(options.provider === "openrouter" ? { providerKind: "openrouter" as const } : {}),
        model: options.model ?? "anthropic/claude-opus-4-6",
        apiKey: options.apiKey!,
        baseUrl: options.baseUrl ?? "https://openrouter.ai/api/v1",
        maxTokens: 8192,
      };
  // temperature is a ClientDefaults knob now; the seed Engine derives it from
  // the unified catalog and session engines inherit it from the seed's
  // resolved config — no explicit pass needed here.

  const sandboxConfig = mergeSandboxConfig(settings.sandbox, "auto");
  const maxContextTokens = resolveMaxContextTokens(llmConfig, settings.context.maxTokens);
  const composition = createTerminalComposition();

  // ── Shared config passed into every session engine ─────────────
  const sharedCfg = {
    composition,
    preset: options.preset ?? settings.agent.preset,
    enabledBuiltinTools: settings.agent.enabledBuiltinTools,
    disabledBuiltinTools: settings.agent.disabledBuiltinTools,
    permissionMode: terminalPermissionMode(settingsManager.configuredPermissionMode() ?? "acceptEdits"),
    customSystemPrompt: settings.agent.customSystemPrompt,
    appendSystemPrompt: settings.agent.appendSystemPrompt,
    // Personalization + instruction compat (shared helper → no per-host drift).
    ...personalizationFrom(settings.agent),
    maxTurns: options.maxTurns ?? 30,
    maxContextTokens,
    sessionStorageDir,
    mcpServers: mergePluginMcpServers(
      settings.mcpServers ?? {},
      (settings as { disabledPlugins?: string[] }).disabledPlugins ?? [],
      settings.mcpServerOverrides ?? {},
    ),
    // The local server has a connection even without an interactive UI.
    // No one can answer its prompts in a one-shot invocation.
    approvalBackend: new HeadlessApprovalBackend("deny-all"),
    headless: true,
    sandbox: sandboxConfig,
    // Host terminal entrypoint: read the full disk hierarchy (managed + user
    // ~/.code-shell + project + local). The SDK default is 'project', which
    // would skip the user's personal config — not what a CLI invocation wants.
    settingsScope: "full" as const,
  };

  // 1. Seed engine — populates model pool + tool registry via
  //    populateModelPoolFromSettings() in ctor. Discarded after extraction.
  const seedEngine = new Engine({
    llm: llmConfig,
    cwd,
    composition,
    headless: true,
    settingsScope: "full",
  });

  // 2. Extract shared resources
  const modelPool = seedEngine.getModelPool();
  const toolRegistry = seedEngine.getRuntimeToolRegistry();
  // The seed re-resolves the catalog default in its constructor; re-apply the
  // explicit flags so the session engines run what the user asked for.
  const resolvedLlmConfig = applyRunLlmOverrides(seedEngine.getConfig().llm, options);
  // Cross-model knobs (temperature/imageDetail) the seed engine derived from
  // settings — inherited by every session engine so they don't each re-read.
  const resolvedClientDefaults = {
    ...seedEngine.getConfig().clientDefaults,
    ...(options.attemptTimeoutMs ? { attemptTimeoutMs: options.attemptTimeoutMs } : {}),
    ...(options.modelTimeBudgetMs
      ? { modelDeadlineAt: Date.now() + options.modelTimeBudgetMs }
      : {}),
  };
  // Reuse the SettingsManager already constructed above (settingsManager).
  // MCPManager: no-op holder for EngineRuntime; per-session engines connect
  // via mcpServers in sharedCfg.
  // TODO(future): aggregate MCP connections at the runtime level.
  const mcpPool = new MCPManager(toolRegistry);
  // CostTracker: fresh instance for this invocation.
  const runCostTracker = costTracker;

  // 3. Build the shared EngineRuntime (reuse settingsManager from above)
  const runtime = new EngineRuntime({
    modelPool,
    toolRegistry,
    settings: settingsManager,
    mcpPool,
    costTracker: runCostTracker,
    usageSessionsRoot: sessionStorageDir ?? sessionsRoot(),
  });

  // 4. ChatSessionManager — one session per `run` invocation (UUID)
  const chatManager = new ChatSessionManager({
    runtime,
    sessionStorageDir,
    engineFactory: (slice) =>
      new Engine({
        llm: resolvedLlmConfig,
        clientDefaults: resolvedClientDefaults,
        cwd,
        runtime,
        origin: "tui",
        overrideSessionModel: slice.overrideSessionModel,
        ...sharedCfg,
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
      }),
    maxSessions: 1, // one-shot run; exactly one session per invocation
    idleTtlMs: 30 * 60 * 1000,
  });
  chatManager.startIdleSweeper();

  // 5. Bind the terminal to its own Host and Session Client
  const { shutdown, port } = openLocalSession({
    chatManager,
    sessionCwd: () => cwd,
    initialPermissionMode: options.permissionMode
      ? terminalPermissionMode(options.permissionMode)
      : undefined,
    initialModelOverride: hasConnectionOverride(options),
  });
  const client = connectLocalSession(port);

  // Unique sessionId per run invocation; use --resume if provided.
  const runSessionId = options.resume ?? `run-${randomUUID()}`;

  const outputFormat = options.output ?? (settings.output.format as OutputFormat) ?? "text";
  const renderer = createRenderer(outputFormat);

  // Wire renderer to stream events from client
  client.onStreamEvent((envelope) => renderer.onEvent(envelope.event));

  let exitCode: number;
  try {
    await client.selectSession!(runSessionId);
    const startedAfter = Date.now();
    const turn = client.submitInput({ task: options.task, sessionId: runSessionId });
    const result = await turn.completion;

    renderer.onComplete(result.text, result.reason, {
      sessionId: result.sessionId,
      turnCount: result.turnCount,
    });

    // ── Background-work completions (Phase 1, headless tail) ─────────
    // Headless has no idle loop to drain the notification queue, so do it
    // here — BEFORE closing the server/client, or a background agent that
    // finishes late loses its result. This includes both native Agent children
    // and notification-backed jobs such as DriveAgent. The five-minute default
    // covers the latter's foreground-to-background handoff; callers that need
    // an immediate one-shot result can pass --no-wait-background-agents.
    const wait = options.waitBackgroundAgents ?? true;
    const notifications = await drainBackgroundNotifications(runSessionId, {
      wait,
      timeoutMs: options.backgroundWaitMs ?? 5 * 60_000,
    });
    if (notifications.length > 0) {
      // Human-facing summary on stderr (stdout stays the main result / JSON).
      process.stderr.write("\n" + terminalText(buildNotificationSummary(notifications)) + "\n");
    }
    if (wait && hasRunningBackgroundWork(runSessionId)) {
      // Waited out the timeout with agents still running — say so explicitly
      // rather than exiting as if everything completed.
      process.stderr.write(
        "\n⏱  background work still running at timeout — some results are still pending.\n",
      );
    }

    // codex `-o`: persist the final assistant message to a file so CI scripts
    // can read it without parsing stdout. Fold in any background results so
    // the file is a complete record. Best-effort — a write failure must not
    // change the run's exit code.
    if (options.outputLastMessage) {
      const body =
        notifications.length > 0
          ? `${result.text ?? ""}\n\n${buildNotificationMessage(notifications)}`
          : (result.text ?? "");
      writeLastMessage(options.outputLastMessage, body);
    }

    exitCode = result.reason === "completed" ? 0 : 1;
    // An external host can consume the result while this CLI still owns the
    // service. No process is detached from normal session teardown.
    if (options.serviceGraceMs && options.servicePort && exitCode === 0) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      try {
        const announced = await waitForServices(runSessionId, options.serviceGraceMs, {
          port: options.servicePort,
          startedAfter,
          connected: () => parent > 1 && process.ppid === parent,
          signal: controller.signal,
          notify: (id) =>
            process.stderr.write(
              "code-shell: service grace started " +
                JSON.stringify({ shellId: id, port: options.servicePort }) +
                "\n",
            ),
        });
        if (!announced) {
          process.stderr.write("code-shell: no unique running service for handoff\n");
          exitCode = 1;
        }
        if (controller.signal.aborted) exitCode = 130;
      } finally {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
      }
    }
  } finally {
    // Tear down in correct order: server first (aborts in-flight run, emits
    // shutdown notification through still-open transport), then client.
    try {
      await shutdown();
    } finally {
      try {
        client.close();
      } finally {
        try {
          await runtime.close();
        } finally {
          await seedEngine.dispose();
        }
      }
    }
  }
  process.exitCode = exitCode;
}

/**
 * Build the sandbox config Engine sees. Users only need to set the parts
 * they care about; missing fields fall back to defaults that include the
 * sensitive-path deny list. `defaultMode` is the headless-vs-REPL default.
 */
function mergeSandboxConfig(
  user:
    | { mode?: string; writableRoots?: string[]; deniedReads?: string[]; network?: string }
    | undefined,
  defaultMode: SandboxConfig["mode"],
): SandboxConfig {
  const base = defaultSandboxConfig(defaultMode);
  if (!user) return base;
  return {
    mode: (user.mode as SandboxConfig["mode"]) ?? base.mode,
    writableRoots: user.writableRoots ?? base.writableRoots,
    deniedReads: user.deniedReads ?? base.deniedReads,
    network: (user.network as SandboxConfig["network"]) ?? base.network,
  };
}
