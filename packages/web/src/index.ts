/**
 * @cjhyy/code-shell-web — the browser-side logic layer of the CodeShell web
 * client (extracted from packages/desktop src/mobile). Zero Electron, zero
 * preload-bridge globals, zero @cjhyy/code-shell-core runtime imports:
 * everything here runs in a plain browser (localStorage/WebSocket/navigator).
 * Protocol types come from @cjhyy/code-shell-core (type-only, erased).
 *
 * The package also contains the complete web/app SPA, built to dist-app for
 * Server hosting. Desktop's mobile entry reuses web/app/DesktopApp; this root
 * entry remains the reusable browser logic and component surface.
 */

// ── Hooks: remote-app state machine + reconnecting socket ───────────────────
export {
  useRemoteApp,
  type CcCliKind,
  type PendingApproval,
  type RemoteApp,
  type RemoteAppOptions,
  type MobileSessionCreateTarget,
} from "./hooks/useRemoteApp.js";
export {
  useRemoteSocket,
  type ConnStatus,
  type ResyncReason,
  type RemoteSocket,
  type RemoteSocketHandlers,
} from "./hooks/useRemoteSocket.js";
export * from "./hooks/remoteAppSync.js";

// ── Stream folding (shared with the desktop renderer's CC room view) ────────
export * from "./lib/streamReducer.js";
export * from "./lib/transcriptReplay.js";
export * from "./lib/outputJournalRecovery.js";
export * from "./lib/outputCoverage.js";
export * from "./lib/messageMappers.js";

// ── Pure helpers ─────────────────────────────────────────────────────────────
export * from "./lib/riskClassify.js";
export * from "./lib/format.js";
export * from "./lib/storage.js";
export * from "./lib/pairing.js";
export * from "./lib/deviceCredential.js";
export * from "./lib/mobileAttachments.js";
export * from "./lib/uiLanguage.js";
export * from "./link-authorization.js";
export * from "./link-authorization-view.js";
export * from "./model-trace-api.js";

// ── i18n: mobile namespace dict + zh-fallback translate ─────────────────────
export { mobile } from "./i18n/mobile.js";
export {
  translate,
  t,
  webMessages,
  type WebTranslationKey,
  type WebTranslateParams,
} from "./i18n/translate.js";

export { isEnvironmentDescriptor, projectReferenceKey } from "./lib/environment.js";
export type { EnvironmentDescriptor, ProjectReference } from "./lib/environment.js";

export { ExecutionLifecycleHistory } from "./components/ExecutionLifecycleHistory.js";
export { ModelTraceExplorer } from "./components/ModelTraceExplorer.js";
export {
  OutputHistoryRecovery,
  OutputHistoryRecoveryExit,
} from "./components/OutputHistoryRecovery.js";

export * from "./account/features.js";

export { normalizeCloudDisplayName, normalizeCloudUsername } from "./account/profile.js";

export { readBrowserTakeover } from "./lib/browser-takeover.js";
export {
  detectMention,
  filterMentionSkills,
  type MentionRange,
  type MentionSkillSearchItem,
} from "./lib/composer-mention.js";
export {
  browserActivityNeedsAttention,
  browserActivitySummary,
  isBrowserActivityTool,
  settleBrowserDownload,
  type BrowserActivityPage,
} from "./lib/browser-activity.js";
export { useBrowserActivityPage } from "./hooks/useBrowserActivityPage.js";
