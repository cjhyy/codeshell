/**
 * Browser-safe Session contracts shared by clients, Hosts and capability packages.
 *
 * Pure codecs and selection rules for persisted Session fields: no Node, DOM,
 * Electron or process state. Renderers may import this entry at runtime, so
 * every module below must keep bundling for browsers.
 */
export * from "./session/session-model-key.js";
export * from "./session/external-runtime-models.js";
export * from "./session/execution-selection.js";
export * from "./session/goal-questions.js";
export * from "./session/client-session-id.js";
export { isPermissionMode, type PermissionMode } from "./permission-mode.js";
export { removesHistory } from "./session/item-fold/presentation.js";
export { invalidLimitSetting } from "./settings/limit-schema.js";
export * from "./session/digital-human-team.js";
export * from "./session/digital-human-team-briefing.js";
export * from "./session/team-mentions.js";
export { browserHandoff } from "./session/item-fold/browser.js";
