import { Engine, type EngineConfig, type EngineHookConfig } from "../engine/engine.js";
import type { ClientDefaults, LLMConfig, StreamCallback } from "../types.js";
import type { AgentPresetName } from "../preset/index.js";
import { createInProcessClient } from "../protocol/helpers.js";
import type { ApprovalBackend } from "../tool-system/permission.js";
import type { AgentModule } from "../composition/types.js";

export interface EngineRunnerConfig {
  llm: LLMConfig;
  /** Cross-model runtime knobs (temperature/timeout/imageDetail). */
  clientDefaults?: ClientDefaults;
  maxTurns?: number;
  maxContextTokens?: number;
  sessionStorageDir?: string;
  /** Which settings the run's Engine reads. Unset, only the project's. */
  settingsScope?: EngineConfig["settingsScope"];
  permissionMode?: EngineConfig["permissionMode"];
  enabledBuiltinTools?: string[];
  disabledBuiltinTools?: string[];
  /** AgentModules installed into each Engine this runner builds. */
  modules?: readonly AgentModule[];
  customSystemPrompt?: string;
  appendSystemPrompt?: string;
  mcpServers?: EngineConfig["mcpServers"];
  hooks?: EngineHookConfig[];
  approvalBackend: ApprovalBackend;
}

/** One headless task in the cloud workspace, optionally seeded with a handoff. */
export class EngineRunner {
  constructor(private readonly config: EngineRunnerConfig) {}

  async execute(
    run: { objective: string; preset: AgentPresetName; cwd: string; sessionId?: string },
    context: {
      onStream?: StreamCallback;
      signal?: AbortSignal;
      engineConfigOverrides?: Pick<EngineConfig, "settingsScope" | "projectTrusted" | "isSubAgent">;
    },
  ) {
    const engine = new Engine({
      ...this.config,
      cwd: run.cwd,
      maxTurns: this.config.maxTurns ?? 30,
      maxContextTokens: this.config.maxContextTokens ?? 200_000,
      permissionMode: this.config.permissionMode ?? "acceptEdits",
      preset: run.preset,
      ...context.engineConfigOverrides,
      headless: true,
    });
    const { client, close } = createInProcessClient(engine, { onStream: context.onStream });
    const onAbort = () => {
      client.cancel().catch(() => {
        // best-effort — server may already have torn down
      });
    };
    if (context.signal) {
      if (context.signal.aborted) {
        onAbort();
      } else {
        context.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      const result = await client.run(run.objective, {
        cwd: run.cwd,
        sessionId: run.sessionId,
      });
      return {
        result: {
          text: result.text,
          reason: result.reason,
          sessionId: result.sessionId,
          turnCount: result.turnCount,
        },
      };
    } finally {
      if (context.signal) {
        context.signal.removeEventListener("abort", onAbort);
      }
      await close();
    }
  }
}
