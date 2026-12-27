import type { Engine } from "../engine/engine.js";
import { sessionPermissions } from "../session/run-permission-profile.js";
import { redactLlmConfig } from "./redact.js";

/** Data of the `config` query response for one resolved engine. */
export function configQueryData(engine: Engine, sessionId?: string) {
  const config = engine.getConfig();
  // Without a configured permission, the one the Session has of its own.
  const permissionMode =
    config.permissionMode ?? sessionPermissions(engine.getSessionManager?.(), sessionId).own;
  return {
    permissionMode,
    planMode: permissionMode === "plan",
    preset: config.preset,
    model: config.llm.model,
    cwd: config.cwd,
    // Session data root this engine writes (incl. file history), so a
    // client-side /undo reads the same store. Absent = default root.
    sessionStorageDir: config.sessionStorageDir,
    maxContextTokens: config.maxContextTokens,
    // apiKey is redacted at this boundary: clients only get
    // hasApiKey + optional apiKeyPreview. See protocol/redact.ts.
    llm: redactLlmConfig(config.llm),
    // Resolved feature flags (defaults merged with settings overlay)
    // so the /features command can list current state.
    featureFlags: engine.getFeatureFlags(),
    // Effective permission rules so /permissions can list them (TODO 5.1).
    permissionRules: engine.getPermissionRules(permissionMode),
  };
}
