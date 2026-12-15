import { selectedReasoningEffort } from "../llm/reasoning-effort.js";
import type { SessionManager } from "../session/session-manager.js";
import type { EngineConfig, EngineResult } from "../engine/types.js";
import type { EngineRunOptions } from "../engine/run-types.js";
import {
  turnScope,
  type ScopedModelIntent,
  type TurnModelIntent,
} from "../engine/configured-text-model.js";

interface TurnModelRunner {
  getConfig(): Pick<EngineConfig, "llm">;
  getSessionManager(): Pick<SessionManager, "readSessionState">;
  run(task: string, options: EngineRunOptions): Promise<EngineResult>;
  switchModel(key: string, options: { persist: false; effort: string }): void;
  restoreSessionModel(sessionId: string): void;
}

/** The ordinary agent/run.model is sticky. A one-turn input instead uses the
 * checked configured-model admission path, after it reaches the queue head. */
export async function runWithTurnModel(
  engine: TurnModelRunner,
  task: string,
  options: EngineRunOptions & { sessionId: string },
  selection: TurnModelIntent,
) {
  const previous = engine.getConfig().llm;
  const configuredModel: ScopedModelIntent = {
    id: selection.id,
    expectedFingerprint: selection.expectedFingerprint,
    [turnScope]: { effort: selection.effort, activeKey: previous.modelKey },
  };
  try {
    return await engine.run(task, { ...options, configuredModel });
  } finally {
    // Pre-claim failures and idempotent replays already restore the original
    // configuration in Engine.run. A pending configure is applied by the pump
    // *after* this cleanup, so the user's later choice wins.
    if (engine.getConfig().llm !== previous) {
      const effort = selectedReasoningEffort(previous);
      if (
        previous.modelKey &&
        effort &&
        engine.getSessionManager().readSessionState(options.sessionId)?.modelConnectionId ===
          previous.modelKey
      )
        engine.switchModel(previous.modelKey, { persist: false, effort });
      else engine.restoreSessionModel(options.sessionId);
    }
  }
}
