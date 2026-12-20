import type { AccountFeaturesApi } from "../shared/account-features.js";
import type { CloudAccountApi } from "../shared/cloud-account.js";
import type { AccountDeviceApi } from "../shared/account-device.js";
import type { DiskSessionListOptions, SessionOutputRecoveryApi } from "./session-transcript-api.js";
import type { ModelTraceApi } from "./model-trace-api.js";
import type { GoalControlApi } from "./goal-control-api";
import type { CcRoomModeApi } from "./cc-room-mode-types";
import type { MobileSessionAnnouncement } from "./mobile-session-announcement.js";
import type { ApprovalSubmission } from "./approval-submission.js";
import type { CloudEnvironmentApi } from "../shared/cloud-environment.js";
import type { CloudWorkbenchApi } from "../shared/cloud-management.js";
import type {
  ApprovalResolvedEnvelope,
  MobileRemoteApi,
  MobileSessionSettingsEnvelope,
} from "../shared/mobile-remote.js";
export type {
  ApprovalResolvedEnvelope,
  MobilePermissionMode,
  MobilePermissionModeSnapshotEntry,
  MobileSessionSettingsEnvelope,
} from "../shared/mobile-remote.js";
/**
 * Renderer-visible types for window.codeshell. Imports `type`-only from
 * core; nothing at runtime crosses the boundary (the lint rule that bans
 * core imports in renderer source explicitly allows `import type`).
 */

import type {
  StreamEvent,
  GoalConfig,
  CapabilityDescriptor,
  EffectiveSourceAccess,
  SessionWorkspace,
  SessionForkLineage,
  SourceDefinition,
  SourceResourceMeta,
  SourceScope,
  WorkspaceSourceBinding,
  WorkspaceProfile,
  GitPanelAppDiscovery,
  GitPanelAppSourceInput,
  LocalPanelAppSourceInput,
  PanelAppSourceInput,
  PanelAppPreview,
  PanelAppUpdateCheck,
  MobileServerEvent,
  RunResult,
  NativePluginReview,
  PluginApprovalSummary,
} from "@cjhyy/code-shell-core";
import type { NativePluginRuntimeView } from "../shared/native-plugins.js";
import type { NativePluginsApi } from "./native-plugins-api";
export type { NativePluginReview, NativePluginRuntimeView, PluginApprovalSummary };
import type {
  ApprovalRequest,
  ReasoningControl,
  LocalPluginPreview,
  PluginHookDiagnostic,
  PluginHookDiagnostics,
  ManagedRuntimeDescriptor,
  ResolvedManagedRuntime,
} from "@cjhyy/code-shell-core/internal";
import type {
  CCAvailability,
  DiscoveredSession,
} from "@cjhyy/code-shell-capability-coding/orchestration";
import type { TaskInboxApi } from "./task-inbox-api";
import type { QuotaApi } from "./quota-api";
import type { PendingNoticesApi } from "./pending-notices-api";
import type {
  AutomationPermissionLevel,
  AutomationSummary,
  CreateAutomationInput,
  UpdateAutomationInput,
} from "./automation-types";
export type {
  AutomationPermissionLevel,
  AutomationSummary,
  CreateAutomationInput,
  UpdateAutomationInput,
} from "./automation-types";
import type { ProfilePluginExportApi } from "../shared/profile-plugin-export";
import type { ProfileMemoryPromotionApi } from "../shared/profile-memory-promotion";
import type { OptimizationLabApi } from "./optimization-lab-api";
import type { ComputerUseSettingsApi } from "../shared/computer-use";
import type { PetApi } from "./pet-api";
import type {
  StreamEventEnvelope,
  SessionSnapshot,
  RawTranscriptEvent,
} from "./session-stream-types";
export type {
  StreamEventEnvelope,
  SnapshotEntry,
  SessionSnapshot,
  RawTranscriptEvent,
} from "./session-stream-types";
import type { SessionCatalogApi } from "../shared/session-catalog";
import type { ApprovalLogApi } from "./approval-log-api";
import type {
  PanelAppBindInput,
  PanelAppBindingState,
  PanelAppDescriptor,
  PanelAppExtensionSummary,
  PanelAppHostContext,
  PanelAppAgentToolInvocation,
  PanelAppWindowTarget,
  PreparedPanelApp,
} from "../shared/panel-apps";
import type { AgentPanelHostRequest, AgentPanelHostResponse } from "../shared/agent-panels";
import type { ExpandedPluginCommand, PluginCommandDescriptor } from "../shared/plugin-commands";
import type { PluginMediaAvailability, PluginMediaDto } from "../shared/plugin-media";
import type { MediaPreviewRequest, MediaPreviewResult } from "../shared/media-preview";
import type { InstalledThemePack, ThemeImportKind, ThemePickPreview } from "../shared/theme-packs";
import type { RendererConfigurationTarget } from "../shared/renderer-configuration";
import type { ExternalRuntimeModelEntry } from "../shared/external-runtime-models";
import type { ProjectAuthorityApi } from "./project-authority-types";
import type { ProjectPanelVersionApi } from "./project-panel-version-types";
import type {
  DigitalHumanProfileExportResult,
  DigitalHumanProfileImportCommitInput,
  DigitalHumanProfileImportCommitResult,
  DigitalHumanProfileImportPickResult,
} from "../shared/digital-human-profile-transfer";
import type { DigitalHumanTeam } from "../shared/digital-human-team";
export type {
  PanelAppBindInput,
  PanelAppBindingState,
  PanelAppDescriptor,
  PanelAppExtensionSummary,
  PanelAppHostContext,
  PreparedPanelApp,
};
export type {
  GitPanelAppDiscovery,
  GitPanelAppSourceInput,
  LocalPanelAppSourceInput,
  PanelAppSourceInput,
  PanelAppPreview,
  PanelAppUpdateCheck,
};
export type { ExpandedPluginCommand, PluginCommandDescriptor };
export type { RendererConfigurationTarget };
export type {
  LocalProject,
  LocalProjectRoot,
  FileContent,
  LocalFilePreview,
  FsEntry,
  ProjectCwdResolution,
  ProjectResolveSource,
  SessionWorkspaceAuthority,
  WorkspaceReleaseResult,
} from "./project-authority-types";
export type { PluginMediaAvailability, PluginMediaDto };
export type {
  ReviewGitCommit,
  ReviewGitDiffRequest,
  ReviewGitDiffResult,
  ReviewGitStatusResult,
  ReviewRepositoryError,
  ReviewRepositoryIdentity,
} from "../shared/review";
export type {
  DigitalHumanProfileExportResult,
  DigitalHumanProfileImportCommitInput,
  DigitalHumanProfileImportCommitResult,
  DigitalHumanProfileImportPickResult,
  DigitalHumanProfileImportPreview,
} from "../shared/digital-human-profile-transfer";

export interface BrowserRuntimeHandoffStatus {
  granted: boolean;
  sessionId: string;
  guestId?: number;
  url?: string;
  title?: string;
  grantedAt?: number;
  expiresAt?: number;
}

export type {
  PetApi,
  PetChatEvent,
  PetDelegationReceipt,
  PetDelegationReceiptGroup,
  PetAttentionEvent,
  PetAttentionSnapshot,
  PetDispatchCommand,
  PetDispatchResult,
  PetExternalSessionLocator,
  PetPendingDecision,
  PetNavigationTarget,
  PetOpenSessionRequest,
  PetOpenSessionResult,
  PetProjectionEvent,
  PetProjectionSnapshot,
  PetSessionProjection,
  PetWorkerState,
  PetPeek,
  PetWidgetPosition,
  PetWorkInboxSnapshot,
  PetWorkInboxUpdate,
  PetLongTask,
  PetLongTaskControlAction,
  PetLongTaskControlRequest,
  PetLongTaskControlResult,
  PetLongTaskSnapshot,
  PetMemoryEntry,
  PetJournalEntry,
  PetSegmentMessage,
  PetLatestSessionResult,
  PetSessionSummaryRow,
} from "./pet-api";

export type { SessionWorkspace, SessionForkLineage };
export type { LocalPluginPreview, PluginHookDiagnostic };

/** Kept local so desktop typechecking does not depend on a prebuilt core dist. */
export interface ContextTransferStreamEvent {
  type: "context_transfer";
  summary: string;
  sourceSessionId: string;
  fromEventId: string;
  toEventId: string;
  sourceEventCount: number;
  estimatedTokens: number;
}

export type RendererStreamEvent = StreamEvent | ContextTransferStreamEvent;

export interface FullForkSessionParams {
  sourceSessionId: string;
  targetSessionId?: string;
  mode: "full";
  forkKind?: "side";
  throughEventId?: string;
  quickChatClaimId?: string;
}

/** A summary of the whole source that its own main model already wrote; no model runs. */
export interface SummaryForkSessionParams {
  sourceSessionId: string;
  targetSessionId?: string;
  mode: "summary";
  summary: string;
}

/** Copy hand-picked source ranges; no model runs. */
export interface SelectionForkSessionParams {
  sourceSessionId: string;
  targetSessionId?: string;
  mode: "selection";
  ranges: Array<{ fromEventId: string; toEventId: string }>;
  includeToolHistory?: boolean;
}

export type ForkSessionParams =
  | FullForkSessionParams
  | SummaryForkSessionParams
  | SelectionForkSessionParams;

export interface FullForkSessionResult {
  sessionId: string;
  mode: "full";
  forkedFrom: SessionForkLineage;
  workspace: SessionWorkspace;
  copiedEventCount: number;
  titleSuggestion?: string;
}

export interface SummaryForkSessionResult {
  sessionId: string;
  mode: "summary";
  summary: string;
  sourceRange: { fromEventId: string; toEventId: string };
  estimatedTokens: number;
  forkedFrom: SessionForkLineage;
  workspace: SessionWorkspace;
  titleSuggestion?: string;
}

export interface SelectionForkSessionResult {
  sessionId: string;
  mode: "selection";
  forkedFrom: SessionForkLineage;
  workspace: SessionWorkspace;
  copiedEventCount: number;
  titleSuggestion?: string;
}

export type ForkSessionResult =
  | FullForkSessionResult
  | SummaryForkSessionResult
  | SelectionForkSessionResult;

/** One step in replaying a persisted transcript into renderer state. */
export type FoldItem =
  | { kind: "stream"; event: RendererStreamEvent; timestamp?: number }
  | {
      kind: "user";
      text: string;
      /** Empty internal run anchor; its system prompt must never become a user bubble. */
      injected?: boolean;
      steerId?: string;
      clientMessageId?: string;
      /** Persisted user-event identity, independent of the loaded history window. */
      sourceEventId?: string;
      /** Image blocks of raw model-facing text (no displayText) whose envelope clients hide. */
      images?: number;
      /** Paths an external-runtime turn attached, split from its model-facing text. */
      attachments?: import("../shared/pet-chat-attachments").PetChatAttachment[];
      timestamp?: number;
    }
  // User interrupted this turn (Stop). Rebuilt from the core transcript's
  // `turn_stopped` event so resume restores the "你停止了本轮" marker; without
  // it the interrupted turn folds behind the process-card header on reload.
  | { kind: "turn_stopped"; timestamp?: number };

export interface SessionTranscriptPage {
  items: FoldItem[];
  loadedBytes: number;
  hasMore: boolean;
}

/**
 * The wire envelope the agent server sends for tool approvals. The
 * outer requestId is what the renderer echoes back via approve();
 * the inner request carries what the user actually needs to see.
 */
/** One background shell surfaced to the dock panel (TODO 3.2). */
export interface BackgroundShellInfo {
  shellDelivery?: import("../shared/review").ShellDeliverySelector;
  shellId: string;
  sessionId: string;
  command: string;
  cwd: string;
  status: "starting" | "running" | "exited" | "killed" | "orphaned";
  startedAt: number;
  exitedAt?: number;
  exitCode: number | null;
  signal: string | null;
  detectedPort?: number;
  /** Total bytes written so far (monotonic). Shown as live progress for
   *  long jobs like downloads. May be absent from older core builds. */
  totalBytes?: number;
}

export interface BackgroundWorkSourceSession {
  sessionId: string;
  shortId: string;
  title?: string;
  current: boolean;
}

export interface BackgroundJobProgress {
  lastActivityAt: number;
  eventCount: number;
  phase?: "starting" | "thinking" | "tool" | "responding";
  summary?: string;
  recentEvents?: Array<{ at: number; summary: string }>;
  /** Operations refused by the worker's permission mode or by the user. */
  permissionDenials?: number;
  /** Operations the worker's own sandbox refused without asking anyone. */
  sandboxBlocked?: number;
  /** Commands the worker ran that ended failed, for whatever reason. */
  failedCommands?: number;
  /** Since when the worker has waited on an approval in its parent session. */
  awaitingApprovalSince?: number;
  /** The host stopped the worker because it could not proceed. */
  blocked?: "permission";
}

type BackgroundWorkWithSource<T> = T & { sourceSession: BackgroundWorkSourceSession };

/** One unified background-work row for the background panel. Discriminated by
 *  `kind`; mirrors core BackgroundWorkEntry (shells + sub-agents + jobs). */
export type BackgroundWorkInfo =
  | BackgroundWorkWithSource<{ kind: "shell"; shell: BackgroundShellInfo }>
  | BackgroundWorkWithSource<{
      kind: "subagent";
      agentId: string;
      name?: string;
      agentType?: string;
      description: string;
      status: "running" | "completed" | "failed" | "cancelled";
      startedAt: number;
      finishedAt?: number;
    }>
  | BackgroundWorkWithSource<{
      kind: "job";
      jobId: string;
      description: string;
      status: "running" | "cancelling" | "completed" | "failed" | "cancelled" | "unknown";
      /** With status "unknown": a live process elsewhere owns it, or its owner
       *  exited while the external CLI is still running. */
      unknownReason?: "other-process" | "orphaned-process";
      progress?: BackgroundJobProgress;
      canCancel?: boolean;
      startedAt: number;
      finishedAt?: number;
      /** Result summary / error, once finished. */
      finalText?: string;
      /** Files an external agent (DriveAgent) changed, parsed from its transcript. */
      changedFiles?: string[];
      jobKind?: "drive-agent" | "video" | "job";
      externalSessionId?: string;
      cli?: "claude" | "codex";
      cwd?: string;
      projectId?: string;
      isolation?: "current" | "worktree" | "none";
      worktreePath?: string;
      worktreeBranch?: string;
      worktreeBaseRef?: string;
      hasWorktreeDelivery?: true;
      worktreeCleanup?: "auto" | "keep" | "detach" | "discard";
      worktreeLifecycle?: "running" | "kept" | "detached" | "discarded" | "cleanup-failed";
    }>;

export type WorktreeCleanupSkippedEvent = {
  root: string;
  skipped: Array<{
    path: string;
    branch: string;
    reason:
      | "dirty"
      | "unmerged_commits"
      | "base_unknown"
      | "inspect_failed"
      | "remove_failed"
      | "branch_delete_failed";
    detail?: string;
  }>;
};

export type PtyStartResult = { ok: true; pid: number } | { ok: false; detail: string };

/** A plugin-provided hook surfaced to the settings 钩子 page. Mirrors
 *  core's PluginHookEntry (renderer can't import core). */
export interface PluginHookEntry {
  missingFiles?: string[];
  installKey: string;
  plugin: string;
  event: string;
  rawEvent: string;
  command: string;
  matcher?: string;
  disabled: boolean;
  /** Explicit execution trust. Only approved hooks run; approval covers the plugin as installed. */
  approval: "approved" | "pending" | "none";
  /** Stable per-hook identity (`plugin:RawEvent:command`) — the record key
   *  written to `capabilityOverrides.pluginHooks` to toggle just this hook. */
  key: string;
}

export interface PluginHookApprovalResult {
  installKey: string;
  plugin: string;
  status: PluginHookEntry["approval"];
  changed: boolean;
}

export interface PluginHookReviewCommand {
  rawEvent: string;
  matcher?: string;
  command: string;
  commandDigest: string;
  commandTruncated?: boolean;
  async?: boolean;
  timeoutMs?: number;
}

export interface PluginHookReviewDiffItem {
  change: "added" | "removed" | "changed" | "unchanged";
  current?: PluginHookReviewCommand;
  previous?: PluginHookReviewCommand;
}

export interface PluginHookReview {
  installKey: string;
  plugin: string;
  status: PluginHookEntry["approval"];
  baselineAvailable: boolean;
  items: PluginHookReviewDiffItem[];
  error?: string;
}

export type PluginMcpApprovalState = "approved" | "pending" | "none";

export interface PluginMcpTrustEntry {
  installKey: string;
  plugin: string;
  serverNames: string[];
  status: PluginMcpApprovalState;
}

export interface PluginMcpApprovalResult extends PluginMcpTrustEntry {
  changed: boolean;
}

export interface ApprovalRequestEnvelope {
  /** External approvals outlive native worker exits; omitted means the Core worker. */
  source?: "external-runtime";
  /** Owning chat session — renderer routes the modal to the right tab. */
  sessionId?: string;
  requestId: string;
  /** Absolute deadline supplied by the owning runtime; hydration must not extend it. */
  expiresAt?: number;
  request: ApprovalRequest;
}

export interface RpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export type AgentStatusEvent = { status: "ready" | "shutting_down" | string };

/**
 * Per-path outcome of an undoFiles batch. Mirrors the shape declared
 * in main/desktop-services.ts. `action` records what we tried to do
 * (restore via git, remove from disk, or skip because the path was
 * rejected); `ok=false` carries the underlying error message.
 */
export interface UndoFilesResult {
  path: string;
  ok: boolean;
  action: "restore" | "remove" | "skip";
  error?: string;
}

/** State of the latest turn's snapshot-based undo (files:turnUndoState). */
export interface TurnUndoState {
  /** The latest turn has live snapshots and can be undone. */
  undoable: boolean;
  /** The latest turn was undone and can be re-applied. */
  redoable: boolean;
  /** Files the undo/redo would touch (for the card label). */
  fileCount: number;
}

/** Per-file outcome of a turn-level undo/redo (files:undoTurn / files:redoTurn). */
export interface TurnUndoResult {
  filePath: string;
  ok: boolean;
}

export type MemoryLevel = "user" | "project" | "profile";
export type MemoryScope = "user" | "dream" | "pending";
export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface RendererMemoryEntry {
  name: string;
  description: string;
  type: MemoryType;
  fileName: string;
  scope: MemoryScope;
  level: MemoryLevel;
  /** 固定/置顶 — exempt from maxAge injection filtering, sorts first. */
  pinned?: boolean;
  id?: string;
  /** Provenance: "manual" user/UI, "auto" extractor, "dream" dream consolidation. */
  origin?: "auto" | "manual" | "dream";
  /** Recall lifecycle — how many times read, when last read, when created.
   *  Surfaced in the settings panel; drives recall-based TTL in core. */
  useCount?: number;
  updateCount?: number;
  createdAt?: string;
  updatedAt?: string;
  lastUsedAt?: string;
  usageCount?: number;
  lastUsed?: string;
  created?: string;
  originProject?: string;
  originProjects?: string[];
  promotionReason?: string;
  promotionStatus?: "pending" | "rejected";
}

export interface RendererMemoryEntryFull extends RendererMemoryEntry {
  content: string;
}

export interface SaveMemoryInput {
  level: MemoryLevel;
  scope: MemoryScope;
  name: string;
  description: string;
  type: MemoryType;
  content: string;
  cwd?: string;
  profileName?: string;
  pinned?: boolean;
  id?: string;
  origin?: "auto" | "manual" | "dream";
}

/** Terminal events identify exactly which in-flight Sessions lost their worker.
 * An empty sessionIds list owns nothing; omitted lists come from older bridges. */
export type AgentLifecycleEvent =
  | { type: "exited"; code: number | null; sessionIds?: string[] }
  | { type: "restarted" }
  | { type: "gave_up"; sessionIds?: string[] };

export type Unsubscribe = () => void;

export interface GitStatusEntry {
  code: string;
  path: string;
}

export interface GitStatus {
  branch: string | null;
  entries: GitStatusEntry[];
  clean: boolean;
}

export interface GitBranches {
  isRepo: boolean;
  current: string | null;
  branches: string[];
}

/** One recent commit for the review panel's 提交 submenu. */
export interface GitCommit {
  hash: string;
  shortHash: string;
  subject: string;
  relativeDate: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  head: string | null;
  current: boolean;
}

export interface SessionWorkspaceWorktreeInfo {
  path: string;
  branch: string;
  head: string;
  isMain?: boolean;
  isManaged?: boolean;
  diff?: WorktreeDiffSummary;
  occupiedBySessionIds?: string[];
  occupiedByOtherSession?: boolean;
}

export interface WorktreeDiffSummary {
  baseRef?: string;
  changedFiles: number;
  aheadCommits: number;
  hasUncommittedChanges: boolean;
}

export interface SessionWorkspaceList {
  current: SessionWorkspace;
  mainRoot: string;
  worktrees: SessionWorkspaceWorktreeInfo[];
}

export interface WorkspaceProfileSummary {
  name: string;
  label: string;
  description: string | undefined;
  basePreset: string;
  plugins: string[];
  skills: string[];
  mcp: string[];
  agents: string[];
  mainInstruction: string | undefined;
  requires?: WorkspaceProfile["requires"];
  sourceAccess?: WorkspaceProfile["sourceAccess"];
  active: boolean;
  portableMemory: boolean;
  exclusiveCapabilities: boolean;
  version: string | undefined;
  runtime?: WorkspaceProfile["runtime"];
  runtimeHint?: WorkspaceProfile["runtimeHint"];
  permissionCeiling?: WorkspaceProfile["permissionCeiling"];
}

export interface CreatedWorktree {
  path: string;
  name: string;
  branch: string;
  originalBranch: string | null;
}

export interface InstalledSkill {
  name: string;
  targetDir: string;
  filePath: string;
}

/** A stored credential (token/link/oauth/cookie) as edited in the renderer. */
export interface CredentialView {
  id: string;
  type: "token" | "link" | "cookie" | "oauth";
  label: string;
  secret?: string;
  exposeAsEnv?: string;
  /** 逐条「AI 可自动取用」开关(取 cookie 文件走 HTTP,免审批门)。 */
  autoUseByAI?: boolean;
  /** 逐条「AI 可自动注入浏览器」开关(把 cookie 灌进内置浏览器,免审批门)。 */
  autoInjectByAI?: boolean;
  /** link: appUrl; oauth: provider/client hints; cookie: 拓取平台与主域 + 切换策略。 */
  meta?: {
    appUrl?: string;
    platform?: string;
    domain?: string;
    scope?: "domain" | "all";
    switchMode?: "clear" | "merge";
    autoRefreshFromBrowser?: boolean;
    recordSchemaVersion?: 2;
    linkRecipeId?: import("@cjhyy/code-shell-link").LinkRecipeId;
    linkProvider?: string;
    linkConnectionMethod?: string;
    linkExecutionRuntime?: "local" | "server";
    linkAuthSource?:
      | "manual-token"
      | "github-cli"
      | "cli-session"
      | "browser-oauth"
      | "mcp-oauth"
      | "remote-link";
    linkExecutionBackend?: "http-token" | "cli" | "remote" | "mcp";
    agentExposable?: boolean;
    linkAccountId?: string;
    linkAccountLabel?: string;
    linkResourceLabels?: string[];
    linkCapabilityIds?: string[];
    linkLastVerifiedAt?: string;
    oauthProvider?: string;
    mcpServerName?: string;
    mcpServerUrl?: string;
    issuer?: string;
    resource?: string;
    authUrl?: string;
    tokenEndpoint?: string;
    clientId?: string;
    scopes?: string[];
    lastRefreshAt?: string;
    revocationEndpoint?: string;
    lastRefreshFailedAt?: string;
    lastRefreshErrorCode?: "invalid_grant" | "network" | "server_error" | "invalid_response";
  };
}
/** Masked credential returned to the renderer — never carries the secret value. */
export interface MaskedCredentialView extends Omit<CredentialView, "secret"> {
  storeScope?: "user" | "project";
  hasSecret: boolean;
  secretHint?: string;
  cookieExpiry?: {
    nextExpiryAt?: string;
    persistentCount: number;
    sessionCount: number;
    expiredCount: number;
  };
  oauthStatus?: {
    state: "valid" | "expired" | "missing" | "invalid";
    expiresAt?: string;
    expiresInMs?: number;
    hasRefreshToken?: boolean;
    tokenEndpoint?: string;
    clientId?: string;
    scope?: string;
    scopes?: string[];
    error?: string;
  };
}

export interface LocalLinkValidationView {
  providerId: string;
  identity: {
    externalAccountId: string;
    label: string;
    detail?: string;
    resourceLabels?: string[];
  };
  capabilityIds: string[];
  verifiedAt: string;
}

export interface LocalLinkProviderView {
  id: string;
  displayName: string;
  category: "developer" | "communication" | "work" | "design";
  description: { zh: string; en: string };
  brandText: string;
  icon: "github" | "figma" | "notes" | "conversation";
  accent: "neutral" | "orange" | "rose" | "violet" | "fuchsia" | "indigo" | "red" | "amber";
  featured?: boolean;
  tokenLabel: string;
  tokenPlaceholder: string;
  connectionMethods: Array<{
    id: string;
    displayName: { zh: string; en: string };
    executionRuntime: "local" | "server";
    secretLocation: "device" | "server";
    authKind: "token" | "oauth";
    availability: "available" | "coming-soon";
    oauthProfileId?: string;
    tokenLabel?: string;
    tokenPlaceholder?: string;
    authGuide?: {
      title: { zh: string; en: string };
      summary: { zh: string; en: string };
      createCredentialUrl: string;
      docsUrl: string;
      permissions: Array<{
        id: string;
        label: string;
        level: "required" | "optional";
        description?: { zh: string; en: string };
      }>;
      steps: Array<{ zh: string; en: string }>;
      note?: { zh: string; en: string };
    };
    quickAuth?: {
      kind: "cli-session";
      command: string;
      displayName: { zh: string; en: string };
      summary: { zh: string; en: string };
      installUrl: string;
      privacyNote: { zh: string; en: string };
    };
    browserAuth?: {
      kind: "browser-oauth";
      flow: "device-code" | "authorization-code-pkce";
      displayName: { zh: string; en: string };
      summary: { zh: string; en: string };
      docsUrl: string;
      privacyNote: { zh: string; en: string };
    };
  }>;
  actionIds: string[];
  actions: Array<{
    id: string;
    title: string;
    description: string;
    risk: "discovery" | "read" | "write";
  }>;
}

export interface CliLinkStatusView {
  providerId: string;
  command: string;
  installed: boolean;
  authenticated: boolean;
  account?: string;
  /** Stable provider identity, separate from the mutable account display name. */
  accountId?: string;
  message?: string;
}

export interface ManagedCliInstallStatusView {
  providerId: string;
  supported: boolean;
  managedPath?: string;
  managedInstalled: boolean;
}

export interface ManagedCliInstallResultView {
  providerId: string;
  command: "gh" | "glab";
  version: string;
  executablePath: string;
  source: "official-release";
  checksumVerified: true;
}

export interface BrowserLinkAuthStatusView {
  providerId: string;
  configured: boolean;
  flow: "device-code";
  configurationCode?: "client_id_missing";
}

export interface BrowserLinkAuthPromptView {
  attemptId: string;
  providerId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: string;
  codeCopied: boolean;
}

export type McpOAuthLoginInput =
  | { source: "catalog"; profileId: string; credentialId?: string }
  | {
      source: "mcp";
      serverName: string;
      serverUrl: string;
      credentialId?: string;
      clientId?: string;
      authorizationEndpoint?: string;
      tokenEndpoint?: string;
      scopes?: string[];
    };

export interface McpOAuthActionResult {
  credential: MaskedCredentialView;
  warning?: "remote_revoke_failed";
}

export type MarketplaceSource = { source: "github"; repo: string } | { source: "git"; url: string };

export type MarketplaceFormat = "claude-code" | "codex" | "universal";

export type PluginInstallJobStatus = "queued" | "installing" | "installed" | "failed";

export interface PluginInstallJob extends PluginHookDiagnostics {
  id: string;
  pluginName: string;
  marketplaceName: string;
  status: PluginInstallJobStatus;
  requestedAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
}

export interface RecommendedMarketplace {
  id: string;
  name: string;
  description?: string;
  reason?: string;
  homepage?: string;
  source: MarketplaceSource;
  format?: MarketplaceFormat;
  official?: boolean;
  sort?: number;
  added?: boolean;
  pluginCount?: number;
}

export interface RecommendedMarketplaceList {
  source: "remote" | "cache" | "builtin";
  url?: string;
  error?: string;
  items: RecommendedMarketplace[];
}

export type InputAttachmentKind = "image" | "file" | "directory";

export type InputAttachmentOrigin =
  | "paste"
  | "os-drop"
  | "file-panel"
  | "picker"
  | "mention"
  | "generated"
  | "mobile"
  | "tool";

export interface InputAttachmentMeta {
  id: string;
  sessionId: string;
  kind: InputAttachmentKind;
  origin: InputAttachmentOrigin;
  path: string;
  absPath: string;
  relPath?: string;
  mime?: string;
  size: number;
  sha256: string;
  originalName?: string;
  createdAt: number;
  sourcePath?: string;
  width?: number;
  height?: number;
  vision?: {
    include: boolean;
    mediaPath?: string;
    detail?: "low" | "standard" | "high";
  };
  directory?: {
    treePath?: string;
    truncated?: boolean;
    entryCount?: number;
  };
}

export type ImGatewayChannel =
  | "telegram"
  | "discord"
  | "slack"
  | "lark"
  | "dingtalk"
  | "wecom"
  | "wechat"
  | "matrix"
  | "mattermost"
  | "line"
  | "whatsapp"
  | "teams";

export type ImGatewayAttachmentKind = "image" | "file" | "audio" | "video";

export interface ImGatewayChannelCapabilities {
  inbound: {
    text: true;
    attachments: readonly ImGatewayAttachmentKind[];
  };
  outbound: {
    text: true;
    /** Missing only when a newer renderer is attached to an older main process. */
    proactive?: boolean;
    /** Whether sending works while the Gateway polling loop is stopped. */
    direct?: boolean;
    maxTextLength?: number;
    button: "native" | "link";
    attachments: readonly ImGatewayAttachmentKind[];
    maxAttachments?: number;
    maxAttachmentBytes?: number;
  };
}

export interface ImGatewayChannelStatus {
  channel: ImGatewayChannel;
  /** Always supplied by current Gateway builds; optional for an older running main process. */
  capabilities?: ImGatewayChannelCapabilities;
  enabled: boolean;
  state: "disabled" | "needs-config" | "ready" | "starting" | "running" | "retrying";
  attempts?: number;
  error?: string;
  /** Dynamic readiness for context-bound proactive delivery (currently WeChat). */
  proactiveReady?: boolean;
  proactiveReason?: "awaiting-inbound-context";
}

export interface ImGatewayActivity {
  id: string;
  requestId: string;
  channel: ImGatewayChannel;
  direction: "inbound" | "outbound";
  status: "received" | "accepted" | "failed";
  target: string;
  senderId?: string;
  text: string;
  attachmentCount?: number;
  createdAt: number;
}

export interface ImGatewayStatus {
  running: boolean;
  configPath: string;
  configExists: boolean;
  channels: ImGatewayChannel[];
  channelStatuses: ImGatewayChannelStatus[];
  recentActivity: ImGatewayActivity[];
  wechatConnected: boolean;
  startedAt?: number;
  error?: string;
}

export interface DingTalkSetup {
  enabled: boolean;
  clientId: string;
  hasClientSecret: boolean;
  secretStorage: "missing" | "environment" | "secure" | "legacy-config";
  allowedConversationIds: string[];
  allowedUserIds: string[];
}

export interface DingTalkSetupInput {
  enabled: boolean;
  clientId: string;
  clientSecret?: string;
  allowedConversationIds: string[];
  allowedUserIds: string[];
}

export interface DingTalkDiscoveredUser {
  id: string;
  name?: string;
}

export interface DingTalkDiscoveredConversation {
  conversationId: string;
  title?: string;
  conversationType?: string;
  users: DingTalkDiscoveredUser[];
  lastMessagePreview: string;
  discoveredAt: number;
}

export type ImGatewayUiEvent =
  | { type: "status-changed"; status: ImGatewayStatus }
  | { type: "wechat-qr"; loginId: string; url: string }
  | { type: "wechat-status"; loginId: string; status: string }
  | { type: "wechat-verification-required"; loginId: string }
  | {
      type: "dingtalk-discovery-state";
      discoveryId: string;
      state: "connecting" | "listening" | "stopped" | "error";
      error?: string;
    }
  | {
      type: "dingtalk-conversation-discovered";
      discoveryId: string;
      conversation: DingTalkDiscoveredConversation;
    };

export type DesktopHostStatus = "connecting" | "ready" | "reconnecting" | "unavailable";

export interface CodeshellApi
  extends
    GoalControlApi,
    SessionOutputRecoveryApi,
    ProjectAuthorityApi,
    ProjectPanelVersionApi,
    ProfilePluginExportApi,
    ProfileMemoryPromotionApi,
    NativePluginsApi {
  sessionV3?: import("../shared/session-transport.js").DesktopSessionBridge;
  sessionV2?: Pick<
    import("@cjhyy/code-shell-web/session-v2").SessionV2Reader,
    | "initialize"
    | "listProjects"
    | "listSessions"
    | "readOutput"
    | "readItem"
    | "output"
    | "resolveSession"
    | "submitInput"
    | "getInputReceipt"
  >;
  /** Workbench only. Subscribers receive the current connection state immediately. */
  onDesktopHostStatus?(listener: (status: DesktopHostStatus) => void): () => void;
  /** Main-owned sidebar catalogue and transcript checkpoints. Optional for older hosts. */
  sessionCatalog?: SessionCatalogApi;
  /** The Host's log of decisions people made; workbench only, no IPC fallback. */
  approvalLog: ApprovalLogApi;
  /** Read-only bounded Pet projection. */
  pet: PetApi;
  taskInbox: TaskInboxApi;
  operationResolution: ReturnType<
    typeof import("./operation-resolution-api").createOperationResolutionApi
  >;
  operationBatch: ReturnType<typeof import("./operation-batch-api").createOperationBatchApi>;
  optimizationLab: OptimizationLabApi;
  computerUse: ComputerUseSettingsApi;
  /** Main-process platform (`process.platform`), used for window chrome layout. */
  platform: string;
  /** This window owns the native caption-button overlay (main Windows windows only). */
  hasWindowTitleBarOverlay: boolean;
  /** Absolute local path for a File explicitly selected or dropped by the user. */
  getPathForFile(file: File): string;
  /** Forward a structured log line to ~/.code-shell/logs/desktop-*.log via main. */
  log(msg: string, data?: Record<string, unknown>): void;
  run(
    prompt: string,
    opts?: {
      cwd?: string;
      projectId?: string;
      effort?: string;
      disableGoal?: boolean;
      sessionId?: string;
      /** Main-only browser routing metadata; AgentBridge strips before worker. */
      bucket?: string;
      browserPartition?: string;
      permissionMode?: "plan" | "default" | "acceptEdits" | "auto" | "bypassPermissions";
      /** Model pool key to apply before this turn starts. */
      model?: string;
      /** Stable submit-intent id used for transcript/UI idempotency. */
      clientMessageId?: string;
      /** Main-process ownership generation for a process-local Quick Chat. */
      quickChatClaimId?: string;
      attachments?: InputAttachmentMeta[];
      planMode?: boolean;
      behaviorMode?: "quickChatRestricted";
      /** Bind this Session to a workspace profile/digital human. */
      workspaceProfile?: string;
      /** Three-state choice; wins over workspaceProfile when present. */
      profileChoice?: import("@cjhyy/code-shell-core").SessionState["profileChoice"];
      /** Standing brief injected as system context. */
      sessionBrief?: string;
      /** Closed same-project Session choices available to SendMessageToSession. */
      sessionMessageTargets?: Array<{
        sessionId: string;
        title: string;
        workspaceRoot: string;
        workspaceProfile?: string;
      }>;
      /**
       * Goal mode: when set, the engine runs loop-until-done — on each
       * natural completion a GoalStopHook judges whether this goal is met
       * and, if not, re-prompts the model to continue (bounded by a
       * consecutive-block cap + maxTurns). Orthogonal to permissionMode.
       */
      goal?: string;
    },
  ): Promise<RunResult>;
  /** Cancel a session's running turn. sessionId optional for legacy callers.
   *  `keepGoal` interrupts an external runtime without pausing its Goal (the
   *  interrupt-and-send path); a plain Stop pauses it. */
  cancel(sessionId?: string, options?: { keepGoal?: boolean }): Promise<RpcResponse | undefined>;
  /** Steer an in-flight run: queue a user message spliced at the next turn-loop
   *  step (不打断, for 引导). `id` is a stable handle echoed back on the
   *  steer_injected event and used to revoke via unsteer. Waits for the next
   *  run if none is active. */
  steer(
    sessionId: string,
    text: string,
    id?: string,
    clientMessageId?: string,
    attachments?: InputAttachmentMeta[],
  ): Promise<RpcResponse>;
  /** Revoke a still-pending steer entry by id (撤回). The response data carries
   *  `{ removed }` — false if the loop already consumed it. */
  unsteer(sessionId: string, id: string): Promise<RpcResponse>;
  /** Background-shell dock panel (TODO 3.2). */
  listBackgroundShells(sessionId: string): Promise<{ shells: BackgroundShellInfo[] }>;
  backgroundShellOutput(
    sessionId: string,
    shellId: string,
  ): Promise<{ header: string; text: string }>;
  killBackgroundShell(sessionId: string, shellId: string): Promise<{ ok: boolean }>;
  /** Unified background-work listing for the panel: shells + sub-agents + jobs. */
  listBackgroundWork(
    sessionId: string,
    opts?: { scope?: "session" | "all" },
  ): Promise<{
    items: BackgroundWorkInfo[];
    shellDeliveries?: import("../shared/review").ShellDeliverySummary[];
  }>;
  cancelBackgroundJob(
    sessionId: string,
    jobId: string,
    expectedStartedAt: number,
  ): Promise<{ cancelled: boolean }>;
  /** Resolve a task no live process reports; it is recorded as interrupted. */
  markBackgroundJobInterrupted(
    sessionId: string,
    jobId: string,
    expectedStartedAt: number,
  ): Promise<{ marked: boolean }>;
  /**
   * A person's own decision. Only this form carries `manual`, which lets the
   * Host and Main keep it in the approval log; answers nobody gave by hand
   * (full access, a closed Quick Chat) use the positional forms below.
   */
  approve(submission: ApprovalSubmission): Promise<RpcResponse>;
  /**
   * Multi-session form. The dual-arg legacy form is also supported at runtime.
   * `scope` (once/session/project) on an approve threads to the engine's
   * ApprovalResult so the grant can be remembered for the session or project.
   */
  approve(
    sessionId: string,
    requestId: string,
    decision: "approve" | "deny",
    reason?: string,
    answer?: string,
    scope?: "once" | "session" | "project",
    pathScope?: "file" | "dir" | "tool",
  ): Promise<RpcResponse>;
  /** Legacy approve form — single-engine callers (kept for backward compat). */
  approve(
    requestId: string,
    decision: "approve" | "deny",
    reason?: string,
    answer?: string,
    scope?: "once" | "session" | "project",
    pathScope?: "file" | "dir" | "tool",
  ): Promise<RpcResponse>;
  /** Drop a pending question's auto-continue deadline so it waits for an answer. */
  keepWaitingForQuestion(sessionId: string, requestId: string): Promise<RpcResponse>;
  /** Destroy a chat session and free its resources. */
  closeSession(sessionId: string): Promise<RpcResponse>;
  /**
   * Notify the agent worker of a configuration change.
   * Supports: { model?: string; reloadModels?: boolean; reloadSettings?: boolean }.
   * The worker applies model switches immediately — no restart needed.
   * `reloadSettings` hot-pushes disk-default config (preset / system prompts /
   * personalization / mcpServers) + settings hooks onto already-running
   * sessions; applied at the next turn boundary, in-flight turns untouched.
   */
  configure(params: {
    /**
     * When present, the configure targets ONE session's engine (per-session
     * model/permission/plan switch) instead of the worker-global default.
     * Routed to ChatSession.requestModelSwitch / setPermissionMode in
     * server.ts handleConfigure.
     */
    sessionId?: string;
    model?: string;
    permissionMode?: string;
    planMode?: boolean;
    reloadModels?: boolean;
    reloadSettings?: boolean;
  }): Promise<RpcResponse>;
  onStreamEvent(cb: (env: StreamEventEnvelope) => void): Unsubscribe;
  /**
   * The Desktop Host withheld output from this window while it lagged behind;
   * these sessions must reload from their snapshot and journal.
   */
  onStreamResync?(cb: (sessionIds: string[]) => void): Unsubscribe;
  /**
   * Live automation session announcement. Fires once when an in-main
   * automation run emits session_started, carrying the engine sessionId plus
   * the job cwd + display title so the renderer can place the live run in the
   * correct project sidebar group (stream events carry no cwd).
   */
  onAutomationSession(
    cb: (meta: {
      sessionId: string;
      cwd: string;
      title: string;
      prompt: string;
      cronJobId: string;
      clientMessageId?: string;
    }) => void,
  ): Unsubscribe;
  /**
   * Mobile remote session announcement. Fires when a paired phone starts a
   * CodeShell run so the desktop renderer can place the session under the
   * correct project before stream events arrive.
   */
  onMobileSession(cb: (meta: MobileSessionAnnouncement) => void): Unsubscribe;
  /** A normal Work Session created and started directly by Mimi's main-process host. */
  onPetDelegationSession(
    cb: (meta: {
      sessionId: string;
      cwd: string;
      title: string;
      prompt: string;
      clientMessageId: string;
    }) => void,
  ): Unsubscribe;
  /** Current native worker approvals, for recovery after a renderer reload. */
  getPendingApprovals(): Promise<ApprovalRequestEnvelope[]>;
  onApprovalRequest(cb: (env: ApprovalRequestEnvelope) => void): Unsubscribe;
  onApprovalResolved(cb: (env: ApprovalResolvedEnvelope) => void): Unsubscribe;
  onMobileSessionSettings(cb: (env: MobileSessionSettingsEnvelope) => void): Unsubscribe;
  onStatus(cb: (evt: AgentStatusEvent) => void): Unsubscribe;
  onAgentLifecycle(cb: (evt: AgentLifecycleEvent) => void): Unsubscribe;
  onWorktreeCleanupSkipped(cb: (evt: WorktreeCleanupSkippedEvent) => void): Unsubscribe;
  pickSkillDir(): Promise<{ path: string; name: string } | null>;
  pickGitBinary(): Promise<string | null>;

  /**
   * Push Electron-local Git prefs (branch prefix, auto-cleanup) to
   * main. The renderer is the source of truth (localStorage); main
   * keeps an in-memory copy so the periodic worktree-cleanup task and
   * default branch prefix have something to consult.
   */
  setGitPrefs(prefs: {
    branchPrefix: string;
    autoDeleteWorktrees: boolean;
    autoDeleteWorktreesGraceMins: number;
  }): Promise<void>;
  // ── Terminal (pty) — interactive shell panel ──────────────────────────
  /** Token unique to this window's renderer process (for window-unique ids). */
  windowToken: string;
  /** Start (or reattach) the pty for sessionId. */
  ptyRemoteList(cwd?: string): Promise<import("../shared/pty.js").SharedTerminalEntry[]>;
  ptyRemoteAttach(
    opts: import("../shared/pty.js").TerminalCommands["pty/remoteAttach"]["input"],
  ): Promise<import("../shared/pty.js").TerminalCommands["pty/remoteAttach"]["result"]>;
  ptyRemoteDetach(sessionId: string): Promise<void>;
  onPtyRemoteCatalogChanged(cb: () => void): () => void;
  ptyStart(opts: import("../shared/pty.js").PtyStartRequest): Promise<PtyStartResult>;
  /** Send user keystrokes to the shell. */
  ptyWrite(sessionId: string, data: string, reply?: boolean): Promise<void>;
  /** Tell the shell the viewport changed. */
  ptyResize(sessionId: string, cols: number, rows: number): Promise<void>;
  /** Terminate the shell (and delete its saved text when `historyKey` is given), or with `probe` only report a running foreground program. */
  ptyKill(
    sessionId: string,
    opts?: { historyKey?: string; probe?: boolean },
  ): Promise<{ busy: string | null }>;
  /** Subscribe to shell output. Returns an unsubscribe fn. */
  /** `replay` marks scrollback re-sent on remount; queries in it are stale. */
  onPtyData(cb: (msg: { sessionId: string; data: string; replay?: boolean }) => void): () => void;
  /** Subscribe to shell exit. Returns an unsubscribe fn. */
  onPtyExit(
    cb: (msg: { sessionId: string; exitCode: number; signal?: number }) => void,
  ): () => void;
  /** How many remote (phone/browser) viewers share a terminal right now. */
  onPtyRemoteViewers(cb: (msg: { sessionId: string; count: number }) => void): () => void;

  // ── Filesystem — file-browser panel ───────────────────────────────────
  // ── Credentials module ────────────────────────────────────────────────
  mcpOAuth: {
    login(input: McpOAuthLoginInput): Promise<McpOAuthActionResult>;
    refresh(credentialId: string): Promise<McpOAuthActionResult>;
    logout(credentialId: string): Promise<{ removed: true; remoteRevoked: boolean }>;
  };
  links: {
    authorizationStart(
      cwd: string,
      requestId: string,
      input: import("@cjhyy/code-shell-link").LinkConnectionInput,
      authModeId: string,
    ): Promise<import("@cjhyy/code-shell-link").LinkAuthorization>;
    authorizationGet(
      cwd: string,
      id: string,
    ): Promise<import("@cjhyy/code-shell-link").LinkAuthorization>;
    authorizationRespond(
      cwd: string,
      id: string,
      response: import("@cjhyy/code-shell-link").LinkAuthorizationResponse,
    ): Promise<import("@cjhyy/code-shell-link").LinkAuthorization>;
    authorizationCancel(cwd: string, id: string): Promise<void>;
    authorizationOpen(cwd: string, id: string): Promise<boolean>;
    remoteSnapshot(
      cwd: string,
      forceCatalog?: boolean,
    ): Promise<import("@cjhyy/code-shell-link").LinkSnapshot>;
    remoteStart(
      cwd: string,
      requestId: string,
      input: import("@cjhyy/code-shell-link").LinkConnectionInput,
    ): Promise<import("@cjhyy/code-shell-link").LinkAuthorization>;
    remoteCancel(cwd: string, requestId: string): Promise<boolean>;
    remoteRename(
      cwd: string,
      id: string,
      label: string,
      revision: string,
    ): Promise<import("@cjhyy/code-shell-link").MaskedLinkConnection>;
    remoteDisconnect(cwd: string, id: string, revision: string): Promise<void>;
    cleanupLegacy(): Promise<
      { cancelled: true } | { removed: number; changed: number; remoteCleanupPending: number }
    >;
    listLocalProviders(): Promise<LocalLinkProviderView[]>;
    cliStatus(providerId: string, cwd?: string): Promise<CliLinkStatusView>;
    cliInstallStatus(providerId: string): Promise<ManagedCliInstallStatusView>;
    installCli(providerId: string): Promise<ManagedCliInstallResultView>;
    browserAuthStatus(providerId: string): Promise<BrowserLinkAuthStatusView>;
    startBrowserAuth(providerId: string): Promise<BrowserLinkAuthPromptView>;
    completeBrowserAuth(input: {
      attemptId: string;
      cwd: string;
      providerId: string;
      methodId: string;
      label: string;
      existingId?: string;
    }): Promise<LocalLinkValidationView>;
    cancelBrowserAuth(attemptId: string): Promise<boolean>;
    connectCli(input: {
      cwd: string;
      providerId: string;
      methodId: string;
      label: string;
      existingId?: string;
      loginIfNeeded: boolean;
    }): Promise<LocalLinkValidationView>;
    connectLocal(input: {
      cwd: string;
      providerId: string;
      methodId: string;
      label: string;
      token: string;
      existingId?: string;
    }): Promise<LocalLinkValidationView>;
  };
  credentials: {
    list(cwd: string): Promise<MaskedCredentialView[]>;
    save(cwd: string, scope: "user" | "project", cred: CredentialView): Promise<void>;
    remove(cwd: string, scope: "user" | "project", id: string): Promise<void>;
    /** 只改元数据(label/autoUseByAI/meta),保留 secret —— 编辑/AI 开关用。 */
    patchMeta(
      cwd: string,
      scope: "user" | "project",
      id: string,
      fields: {
        label?: string;
        exposeAsEnv?: string;
        autoUseByAI?: boolean;
        autoInjectByAI?: boolean;
        meta?: {
          appUrl?: string;
          platform?: string;
          domain?: string;
          scope?: "domain" | "all";
          switchMode?: "clear" | "merge";
          autoRefreshFromBrowser?: boolean;
          recordSchemaVersion?: 2;
          linkRecipeId?: import("@cjhyy/code-shell-link").LinkRecipeId;
          linkProvider?: string;
          linkConnectionMethod?: string;
          linkExecutionRuntime?: "local" | "server";
          linkAuthSource?:
            | "manual-token"
            | "github-cli"
            | "cli-session"
            | "browser-oauth"
            | "mcp-oauth"
            | "remote-link";
          linkExecutionBackend?: "http-token" | "cli" | "remote" | "mcp";
          agentExposable?: boolean;
          linkAccountId?: string;
          linkAccountLabel?: string;
          linkResourceLabels?: string[];
          linkCapabilityIds?: string[];
          linkLastVerifiedAt?: string;
          oauthProvider?: string;
          mcpServerName?: string;
          mcpServerUrl?: string;
          issuer?: string;
          resource?: string;
          authUrl?: string;
          tokenEndpoint?: string;
          clientId?: string;
          scopes?: string[];
          lastRefreshAt?: string;
          revocationEndpoint?: string;
          lastRefreshFailedAt?: string;
          lastRefreshErrorCode?: "invalid_grant" | "network" | "server_error" | "invalid_response";
        };
      },
    ): Promise<void>;
    cookieDomains(bucket?: string): Promise<string[]>;
    cookiePreview(domain: string, bucket?: string): Promise<{ count: number }>;
    /** 按域拓取 cookie jar(组装成 cookie 凭证存库用)。 */
    captureCookieJar(domain: string, bucket?: string): Promise<{ jar: unknown[]; count: number }>;
    /** 全量拓取当前 chat session 浏览器分区所有 cookie(按域抓不全的站用)。 */
    captureAllCookies(bucket?: string): Promise<{ jar: unknown[]; count: number }>;
    /** 全量拓取所有当前活着的内置浏览器面板 session,去重合并。 */
    captureAllCookiesAllSessions(): Promise<{ jar: unknown[]; count: number }>;
    /** 切换账号:把某 cookie 凭证导回浏览器覆盖当前登录态。 */
    restoreCookieToBrowser(cwd: string, id: string, bucket?: string): Promise<{ count: number }>;
    /** 独立窗口登录抓 cookie(登 Google/YouTube 用)。fullCapture=全量模式。 */
    loginCapture(req: { url: string; platform?: string; fullCapture?: boolean }): Promise<
      | {
          ok: true;
          jar: unknown[];
          domain: string;
          suggestedLabel?: string;
          loginCheck: { ok: boolean; missing?: string[] };
        }
      | { ok: false; cancelled?: boolean; error?: string }
    >;
  };

  // ── Browser popout window ─────────────────────────────────────────────
  /** Probe common localhost dev-server ports via real TCP connect in main;
   *  returns the open ports (ascending). */
  /**
   * External Agent Runtimes (Codex / Claude Code), selected from the ordinary
   * model dropdown as `codex/gpt-5.6-sol` — see shared/external-runtime-models.ts.
   */
  runtimeSettings: import("../shared/runtime-settings.js").RuntimeSettingsApi;
  externalRuntime: Readonly<{
    onCatalogChanged?: (callback: () => void) => () => void;
    workspaceVersion: import("../shared/workspace-runtime-version.js").WorkspaceVersionApi;
    /** Runtime kinds whose binary is installed; empty when the flag is off. */
    available(): Promise<string[]>;
    /** Discovered models, cached across windows; bundled choices are the fallback. */
    models(
      refresh?: boolean,
      target?: RendererConfigurationTarget,
      presentationOnly?: true,
    ): Promise<ExternalRuntimeModelEntry[]>;
    modelInfo(
      modelKey: string,
      target?: RendererConfigurationTarget,
    ): Promise<ExternalRuntimeModelEntry | undefined>;
    start(payload: {
      sessionId: string;
      cwd: string;
      modelKey: string;
      permissionMode?: string;
      planMode?: boolean;
      hasGoal?: boolean;
      initialContext?: string;
      developerInstructions?: string;
      workspaceProfile?: string;
      profileChoice?: import("@cjhyy/code-shell-core").SessionState["profileChoice"];
    }): Promise<{
      kind: string;
      runtimeSessionId: string | null;
      tools: string[];
      submissionTarget?: string;
      profileSwitch?: "changed" | "legacy";
    }>;
    send(payload: {
      projectId?: string | null;
      sessionId: string;
      text: string;
      submissionTarget?: string;
      goal?: string | GoalConfig;
      disableGoal?: boolean;
      goalReplyKey?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
    }): Promise<{ ok: boolean; reason?: string; text?: string; streamed?: boolean; code?: string }>;
    interrupt(sessionId: string): Promise<void>;
    /** End the running Goal run after its current provider turn, without
     *  pausing it, so queued chat input is sent next. False when none runs. */
    yieldGoal(sessionId: string): Promise<boolean>;
    answerRunningGoal(
      sessionId: string,
      key: string,
      answer: string,
      clientMessageId?: string,
    ): Promise<boolean>;
    stop(sessionId: string): Promise<void>;
    /** Main started or stopped a runtime for a session. Returns unsubscribe. */
    onSessionState(cb: (payload: { sessionId: string; active: boolean }) => void): () => void;
    // No onEvent: translated events are delivered through `onStreamEvent`,
    // the same subscription the native path uses.
  }>;
  probeLocalhostPorts(ports?: number[]): Promise<number[]>;
  /** Open the standalone browser window, optionally at an initial URL. */
  openBrowserPopout(initialUrl?: string, sourceGuestId?: number): Promise<void>;
  /** Open or focus a separate view of an already-bound installed Panel tab. */
  openPanelAppWindow(target: PanelAppWindowTarget): Promise<void>;
  /** From a popout: send an element-pick anchor back to the parent window. */
  sendBrowserAnchor(anchor: unknown): void;
  /** In the parent: receive anchors forwarded from a popout. Returns unsubscribe. */
  onBrowserAnchorFromPopout(cb: (anchor: unknown) => void): () => void;
  // ── Browser-anchor hub(圈选统一:状态下行、操作上行)──────────────────
  /** Main window → hub: push the active session's browser anchors on change. */
  syncBrowserAnchors(anchors: unknown[]): void;
  /** Popout: subscribe to the broadcast anchor state. Returns unsubscribe. */
  onBrowserAnchorsState(cb: (anchors: unknown[]) => void): () => void;
  /** A page link wanted a new window; main routes it here to open as a new tab. */
  onBrowserPanelPointer(
    cb: (pointer: import("../shared/browser-panel-pointer.js").BrowserPanelPointer) => void,
  ): () => void;
  onBrowserOpenTab(cb: (payload: { url: string; bucket?: string }) => void): () => void;
  /** A rendered local .html preview followed a web link (payload names the preview URL). */
  onHtmlPreviewOpenUrl?(cb: (payload: { preview: string; url: string }) => void): () => void;
  /** Cookie 账号切换后,main 广播此事件让浏览器面板重载当前 tab。 */
  onBrowserReload(cb: (payload: { bucket?: string }) => void): () => void;
  registerBrowserSessionBucket(payload: {
    sessionId: string;
    bucket: string;
    partition?: string;
  }): void;
  /** Register a panel tab. `active: false` is a tab the user is not viewing. */
  registerBrowserGuest(payload: {
    guestId: number;
    bucket: string;
    partition: string;
    engineSessionId?: string | null;
    active?: boolean;
  }): void;
  revokeBuiltInBrowserFromRuntime(sessionId: string): Promise<BrowserRuntimeHandoffStatus>;
  browserActivityTitle(sessionId: string, ids: string[]): Promise<string | null>;
  browserActivity(
    sessionId: string,
    ids: string[],
  ): Promise<import("@cjhyy/code-shell-core").BrowserActivityPage | null>;
  browserTakeover(
    sessionId: string,
    id: string,
    action: "status" | "open" | "return" | "cancel",
  ): Promise<import("@cjhyy/code-shell-core").BrowserTakeoverReceipt | null>;
  getBuiltInBrowserRuntimeHandoff(sessionId: string): Promise<BrowserRuntimeHandoffStatus>;
  /** From a popout: ask the owner (main window) to remove an anchor by id. */
  sendBrowserAnchorRemove(anchorId: string): void;
  /** From a popout: ask the owner to update an anchor's comment. */
  sendBrowserAnchorUpdate(update: { id: string; comment: string }): void;
  /** In the parent: receive a popout's update request. Returns unsubscribe. */
  onBrowserAnchorUpdateFromPopout(cb: (update: unknown) => void): () => void;
  /** In the parent: receive a popout's remove request. Returns unsubscribe. */
  onBrowserAnchorRemoveFromPopout(cb: (anchorId: unknown) => void): () => void;

  /** Open a cloud workbench in a browser-only native window, isolated from local projects. */
  cloudAccount: CloudAccountApi;
  accountFeatures: AccountFeaturesApi;
  accountPreferences: import("../shared/account-preferences.js").DesktopPreferenceApi;
  accountDevices: AccountDeviceApi;
  cloudEnvironment: CloudEnvironmentApi;
  openCloudWorkbench: CloudWorkbenchApi;
  openExternal(url: string): Promise<void>;
  revealInFinder(path: string, cwd?: string): Promise<void>;
  /**
   * Open a file with the system default app. Relative paths resolve
   * against `cwd` (defaults to the worker cwd if omitted). A trailing
   * `:line[:col]` suffix is tolerated and stripped before opening.
   * Returns the resolved absolute path; throws if Electron rejects
   * the open (uncommon — usually the file just doesn't exist, in
   * which case we reveal the parent in Finder instead).
   */
  openPath(path: string, cwd?: string, requireFile?: boolean): Promise<string>;
  /**
   * Open a path in an external editor (Cursor / VS Code by default; override
   * with the `CODE_SHELL_EDITOR` env var). A trailing `:line[:col]` suffix is
   * honored via the editor's `--goto` flag. Returns the editor command that
   * launched; rejects if no editor is found on PATH (caller falls back to the
   * OS "open").
   */
  openInEditor(path: string, cwd?: string): Promise<string>;
  /**
   * Read an image file (absolute path) as a base64 `data:` URL so the
   * renderer can display it without `file://` (blocked by webSecurity/CSP).
   * Returns null if the path isn't an absolute image file or read fails.
   */
  readImageDataUrl(
    absPath: string,
    context?: { cwd?: string; sessionId?: string },
  ): Promise<string | null>;
  getMediaPreview(input: MediaPreviewRequest): Promise<MediaPreviewResult | null>;
  releaseMediaPreview(url: string): Promise<void>;
  stageAttachmentImageDataUrl(payload: {
    cwd: string;
    sessionId: string;
    name?: string;
    mime?: string;
    dataUrl: string;
    origin: InputAttachmentOrigin;
    quickChatClaimId?: string;
  }): Promise<InputAttachmentMeta>;
  cleanupAttachments(payload: {
    cwd: string;
    sessionId?: string;
    now?: number;
  }): Promise<{ removed: string[]; sessionsRemoved: string[] }>;
  inspectAttachments(payload: { cwd: string; sessionId?: string }): Promise<InputAttachmentMeta[]>;
  markAttachmentsSent(payload: {
    cwd: string;
    sessionId: string;
    attachments: InputAttachmentMeta[];
    quickChatClaimId?: string;
  }): Promise<{ ok: true }>;
  /**
   * Save an image (`data:` URL) to a user-chosen location via a native save
   * dialog. Used by the Lightbox / attachment "download" action. Returns the
   * saved absolute path, or null if the user cancelled.
   */
  saveImage(src: string, opts?: { name?: string; mime?: string }): Promise<string | null>;
  sessionAttachmentSave: import("../shared/session-attachment-save.js").SessionAttachmentSaveBridge;
  /**
   * Revert working-tree edits to the given relative paths. Tracked
   * files are restored from HEAD; untracked files are deleted from
   * disk. Returns a per-path result so the UI can show partial
   * failures rather than aborting the batch.
   */
  undoFiles(cwd: string, paths: string[]): Promise<UndoFilesResult[]>;
  /**
   * Turn-level undo/redo via core FileHistory snapshots (keyed by engine
   * sessionId, not cwd). Always acts on the latest turn internally. Used by the
   * latest Files-Changed card: undo reverts the turn's edits to pre-turn state
   * (and deletes files it created); redo re-applies them.
   */
  turnUndoState(sessionId: string): Promise<TurnUndoState>;
  undoTurn(sessionId: string): Promise<TurnUndoResult[]>;
  redoTurn(sessionId: string): Promise<TurnUndoResult[]>;
  /**
   * List memory entries. `cwd` is required for level="project".
   * level="user" returns entries from ~/.code-shell/memory/<scope>;
   * level="project" scopes under the given cwd's project memory dir.
   */
  listMemory(
    level: MemoryLevel,
    scope: MemoryScope,
    cwd?: string,
    profileName?: string,
  ): Promise<RendererMemoryEntry[]>;
  /** Read one memory entry's full content. Returns null if not found. */
  readMemory(
    level: MemoryLevel,
    scope: MemoryScope,
    name: string,
    cwd?: string,
    profileName?: string,
  ): Promise<RendererMemoryEntryFull | null>;
  /** Create or overwrite a memory entry. Returns the file slug. */
  saveMemory(input: SaveMemoryInput): Promise<string>;
  /** Soft-delete a memory entry. Returns true on success, false if missing. */
  deleteMemory(
    level: MemoryLevel,
    scope: MemoryScope,
    name: string,
    cwd?: string,
    profileName?: string,
  ): Promise<boolean>;
  /** 审批门: list global memories auto-extracted as "global" awaiting approval
   *  (full content included so the panel shows it inline). */
  listPendingMemory(): Promise<RendererMemoryEntryFull[]>;
  /** Approve a pending memory → moves it into the global dream store (injected).
   *  Returns the new filename, or null if not found. */
  approvePendingMemory(name: string): Promise<string | null>;
  /** Demote a pending memory → falls back to its source project's user store
   *  (not promoted to global, but kept). Returns the new filename or null. */
  demotePendingMemory(name: string): Promise<string | null>;
  /** Reject a pending memory → mark source rejected, then soft-delete pending. */
  rejectPendingMemory(name: string): Promise<boolean>;
  /** Promote a project-level user memory to the global user store (manual ↑).
   *  Returns the new global filename, or null if not found. */
  promoteMemoryToGlobal(cwd: string, name: string): Promise<string | null>;
  /**
   * Run one manual dream consolidation pass over the `dream` scope at the
   * given level (project requires cwd). Runs an LLM in the main process; the
   * promise resolves when consolidation finishes. `summary` is the LLM's
   * one-paragraph description of what it changed.
   */
  runDream(
    level: Exclude<MemoryLevel, "profile">,
    cwd?: string,
  ): Promise<{ ran: boolean; summary: string }>;
  // Phase 5 — settings / sessions / logs.
  /**
   * Authoritative no-repo conversation cwd (~/.code-shell/no-repo) resolved by
   * main. The renderer is a thin client and must use this rather than
   * recomputing homedir(), so the cwd it writes capabilityOverrides to matches
   * the worker's runtime cwd byte-for-byte.
   */
  noRepoCwd(): Promise<string>;
  getSettings(scope: "user"): Promise<Record<string, unknown> | null>;
  getConfigurationSettings(
    target: RendererConfigurationTarget,
  ): Promise<Record<string, unknown> | null>;
  updateSettings(scope: "user", patch: Record<string, unknown>): Promise<void>;
  updateConfigurationSettings(
    target: RendererConfigurationTarget,
    patch: Record<string, unknown>,
  ): Promise<void>;
  listSessions(): Promise<DesktopSessionSummary[]>;
  modelTraces: ModelTraceApi;
  setSessionArchived(id: string, archived: boolean): Promise<void>;
  deleteSession(id: string): Promise<void>;
  claimQuickChatSession(id: string, claimId: string): Promise<void>;
  isQuickChatClaimActive(id: string, claimId: string): Promise<boolean>;
  cleanupQuickChatSession(
    id: string,
    claimId: string,
  ): Promise<{ deleted: boolean; deferred?: boolean }>;
  forkSession(params: ForkSessionParams): Promise<ForkSessionResult>;
  listSessionTitles(): Promise<Record<string, string>>;
  renameSession(id: string, title: string): Promise<void>;
  tailLog(bucket: "ui-ink" | "engine" | "desktop", lines?: number): Promise<string[]>;
  /** Session receipts are opt-in; automation migration consumes legacy managed runs only. */
  getUsageSummary(
    query?: import("@cjhyy/code-shell-core").UsageQuery,
  ): Promise<import("@cjhyy/code-shell-core").UsageSummary>;
  listRuns(options?: { includeSessions?: boolean }): Promise<RunSummary[]>;
  getRun(runId: string): Promise<RunDetail | null>;
  getSessionTranscript(sessionId: string): Promise<FoldItem[]>;
  getSessionOutputJournal?(
    sessionId: string,
    options?: import("@cjhyy/code-shell-core/internal").OutputJournalOptions,
  ): Promise<
    import("@cjhyy/code-shell-core/internal").OutputJournalPage & {
      legacyBaseComplete?: boolean;
      legacyBaseItems?: FoldItem[];
    }
  >;
  getSessionTranscriptPage?(
    sessionId: string,
    options?: { maxBytes?: number },
  ): Promise<SessionTranscriptPage>;
  listDiskSessions(opts?: DiskSessionListOptions): Promise<{
    sessions: Array<{
      id: string;
      engineSessionId: string;
      cwd: string;
      title: string;
      model?: string;
      provider?: string;
      modelConnectionId?: string;
      updatedAt: number;
      clientMessageId?: string;
      origin: "desktop" | "automation" | "subagent";
      parentSessionId?: string;
      status?: "active" | "paused" | "completed" | "failed" | "cancelled";
      workspaceProfile?: string;
    }>;
    nextCursor: string | null;
  }>;
  subscribeSession(sessionId: string, sinceSeq?: number): Promise<SessionSnapshot>;
  getSessionRawEvents(sessionId: string, sinceId?: string): Promise<RawTranscriptEvent[]>;
  deleteRun(runId: string): Promise<void>;
  listAutomations(): Promise<AutomationSummary[]>;
  getAutomation(id: string): Promise<AutomationSummary | null>;
  createAutomation(input: CreateAutomationInput): Promise<AutomationSummary>;
  updateAutomation(id: string, patch: UpdateAutomationInput): Promise<AutomationSummary | null>;
  deleteAutomation(id: string): Promise<boolean>;
  pauseAutomation(id: string): Promise<boolean>;
  resumeAutomation(id: string): Promise<boolean>;
  runAutomationNow(id: string): Promise<boolean>;
  /** Abort the in-flight run of cron job `id`, if any. Returns false when no
   *  run is in flight. Used by session delete to stop a still-running run. */
  cancelAutomationRun(id: string): Promise<boolean>;
  listSkills(
    target: RendererConfigurationTarget | null,
    opts?: { includeDisabled?: boolean },
  ): Promise<SkillSummary[]>;
  listPlugins(target: RendererConfigurationTarget | null): Promise<PluginSummary[]>;
  getPluginMedia(installKey: string, includeScreenshots?: boolean): Promise<PluginMediaDto | null>;
  listPluginCommands(target: RendererConfigurationTarget): Promise<PluginCommandDescriptor[]>;
  expandPluginCommand(
    target: RendererConfigurationTarget,
    name: string,
    rawArguments: string,
  ): Promise<ExpandedPluginCommand>;
  onPluginCommandsChanged(cb: () => void): () => void;
  listPanelApps(cwd: string, locale: string): Promise<PanelAppDescriptor[]>;
  listPanelAppExtensions(cwd: string, locale: string): Promise<PanelAppExtensionSummary[]>;
  getPanelAppBindings(cwd: string): Promise<PanelAppBindingState[]>;
  /** Bindings per project in request order; `null` for a project that could not be read. */
  getPanelAppBindingsForProjects?(
    projectPaths: string[],
  ): Promise<Array<PanelAppBindingState[] | null>>;
  setPanelAppProjectBinding(
    cwd: string,
    id: string,
    bound: boolean,
    expectedRevision: string,
  ): Promise<import("../shared/panel-apps").PanelAppBindingResult>;
  /**
   * Descriptors for every app bound by any of `projectPaths`, plus which of
   * those projects bind each app. Panel buckets are per project, so the dock
   * needs the union rather than one project's filtered view.
   */
  listPanelAppsForProjects(
    projectPaths: string[],
    locale: string,
  ): Promise<{
    descriptors: PanelAppDescriptor[];
    boundProjectPathsByAppId: Record<string, string[]>;
  }>;
  preparePanelApp(id: string, projectPath: string): Promise<PreparedPanelApp>;
  bindPanelApp(input: PanelAppBindInput): Promise<boolean>;
  invokePanelAppAgentTool(input: PanelAppAgentToolInvocation): Promise<unknown>;
  onPanelAppsChanged(cb: () => void): () => void;
  onAgentPanelRequest(cb: (request: AgentPanelHostRequest) => void): () => void;
  respondAgentPanelRequest(response: AgentPanelHostResponse): void;
  /** Full content inventory for one installed plugin (详情页). */
  getPluginDetail(installKey: string): Promise<PluginDetail | null>;
  createAutomationFromPluginTemplate(
    installKey: string,
    templateId: string,
    expectedRevision: string,
    cwd?: string,
  ): Promise<AutomationSummary>;
  /**
   * Unified capability view (builtin tools + MCP servers + skills + plugins)
   * via the core CapabilityService. Never throws — returns [] on error.
   */
  listCapabilities(target: RendererConfigurationTarget | null): Promise<CapabilityDescriptor[]>;
  /**
   * Toggle one capability on/off. scope:"user" (default) routes to the global
   * settings key; scope:"project" writes a tri-state capabilityOverrides entry
   * for `cwd` (on/off only — use setCapabilityOverride for "inherit").
   */
  setCapabilityEnabled(
    target: RendererConfigurationTarget | null,
    id: string,
    on: boolean,
    opts?: { scope?: "user" | "project" },
  ): Promise<void>;
  /**
   * Write a project tri-state override (继承/开/关). "inherit" deletes the
   * override key so the capability falls back to the global baseline.
   */
  setCapabilityOverride(
    target: RendererConfigurationTarget,
    id: string,
    state: "inherit" | "on" | "off",
  ): Promise<void>;
  listSourceCatalog(): Promise<SourceDefinition[]>;
  sourceCollections: import("../shared/source-collections").SourceCollectionApi;
  linkedFileSources: import("../shared/linked-file-sources").LinkedFileSourceApi;
  saveSourceCatalog(definition: SourceDefinition): Promise<void>;
  deleteSourceCatalog(id: string): Promise<void>;
  projectSourceAccess(projectId: string): Promise<{
    bindings: WorkspaceSourceBinding[];
    access: EffectiveSourceAccess[];
    uploads: SourceResourceMeta[];
  }>;
  bindProjectSource(projectId: string, binding: WorkspaceSourceBinding): Promise<void>;
  unbindProjectSource(projectId: string, sourceId: string): Promise<void>;
  listSourceScopes(sourceId: string): Promise<SourceScope[]>;
  pickAndUploadProjectSources(projectId: string): Promise<string[]>;
  deleteProjectUpload(projectId: string, name: string): Promise<void>;
  listProfiles(target: RendererConfigurationTarget | null): Promise<
    Array<{
      name: string;
      label: string;
      description: string | undefined;
      basePreset: string;
      plugins: string[];
      skills: string[];
      mcp: string[];
      agents: string[];
      mainInstruction: string | undefined;
      requires?: WorkspaceProfile["requires"];
      sourceAccess?: WorkspaceProfile["sourceAccess"];
      active: boolean;
      portableMemory: boolean;
      exclusiveCapabilities: boolean;
      version: string | undefined;
      runtime?: WorkspaceProfile["runtime"];
      runtimeHint?: WorkspaceProfile["runtimeHint"];
      permissionCeiling?: WorkspaceProfile["permissionCeiling"];
    }>
  >;
  activateProfile(target: RendererConfigurationTarget, name: string): Promise<void>;
  deactivateProfile(target: RendererConfigurationTarget): Promise<void>;
  previewProfileSwitch(
    target: RendererConfigurationTarget,
    name: string | null,
  ): Promise<import("../shared/profile-switch").ProfileSwitchPreview>;
  adoptProfileSwitch(
    target: RendererConfigurationTarget,
    name: string | null,
    expectedRevision: string,
  ): Promise<import("../shared/profile-switch").ProfileSwitchAdoptResult>;
  /** Rebind a project Session to another digital human. */
  setSessionWorkspaceProfile(
    sessionId: string,
    profileName: string,
  ): Promise<{ persisted: boolean }>;
  /** Persist one Session's three-state choice; never changes the project default. */
  setSessionProfileChoice(
    sessionId: string,
    choice: NonNullable<import("@cjhyy/code-shell-core").SessionState["profileChoice"]>,
  ): Promise<{ persisted: boolean }>;
  listProfileCatalog(): Promise<
    Array<{
      name: string;
      label: string;
      description?: string;
      basePreset: string;
      plugins: string[];
      skills: string[];
      mcp: string[];
      agents: string[];
      mainInstruction?: string;
      requires?: WorkspaceProfile["requires"];
      sourceAccess?: WorkspaceProfile["sourceAccess"];
      portableMemory: boolean;
      exclusiveCapabilities: boolean;
      version?: string;
      category: "product" | "design" | "engineering" | "quality";
      tags: string[];
      samplePrompts: string[];
      installed: boolean;
      /** Present when the entry came from a registered digital-human repo. */
      sourceRepo?: string;
    }>
  >;
  /** Registered digital-human repos, with how many humans each currently offers. */
  listProfileRepos(): Promise<
    Array<{
      repo: string;
      addedAt: number;
      count: number;
      errors: string[];
      cloned: boolean;
    }>
  >;
  /** Clones (or refreshes) a digital-human repo — network + disk write. */
  addProfileRepo(
    repo: string,
  ): Promise<
    | { ok: true; entry: { repo: string; addedAt: number; count: number; errors: string[] } }
    | { ok: false; error: string }
  >;
  removeProfileRepo(repo: string): Promise<void>;
  /**
   * Write the named digital humans into a chosen directory as a publishable
   * repo (humans.json + humans/<name>/profile.json + README) so it can be
   * pushed to GitHub and installed by others via `owner/repo`.
   */
  exportProfileRepo(names: string[]): Promise<{ canceled: true } | { ok: true; written: string[] }>;
  installCatalogProfile(name: string): Promise<void>;
  /**
   * Unbind every reference (Sessions, teams, project default) and then delete.
   * Sessions themselves are preserved. Call only after explicit confirmation.
   */
  forceDeleteProfile(
    name: string,
    target: RendererConfigurationTarget | null,
  ): Promise<{
    unboundSessions: string[];
    updatedTeams: string[];
    removedTeams: string[];
    clearedProjectDefault: boolean;
  }>;
  /** Read-only: why this digital human can or cannot be deleted. Deletes nothing. */
  previewProfileDeletion(
    name: string,
    target: RendererConfigurationTarget | null,
  ): Promise<{
    name: string;
    canDelete: boolean;
    blockingTeams: string[];
    /** Named so the dialog can tell the user WHICH conversations to unbind. */
    blockingSessions: Array<{ id: string; title?: string; workspace?: string }>;
    isActiveProjectDefault: boolean;
  }>;
  /** Read-only: what activating this digital human would install. Installs nothing. */
  previewProfileRequirements(
    name: string,
    target: RendererConfigurationTarget,
  ): Promise<{
    profileName: string;
    needsInstall: boolean;
    willRun: string[];
    warnings: string[];
    blockers: string[];
  }>;
  /** Runs `npx skills add` — call only after the user confirmed the preview. */
  installProfileRequirements(
    name: string,
    target: RendererConfigurationTarget,
  ): Promise<{ ok: boolean; errors: string[] }>;
  /** Saves the definition and refreshes its active-project capability snapshot. */
  saveProfile(profile: WorkspaceProfile, target: RendererConfigurationTarget | null): Promise<void>;
  pickProfileDefinitionImport(): Promise<DigitalHumanProfileImportPickResult>;
  importReviewedProfileDefinition(
    input: DigitalHumanProfileImportCommitInput,
    target: RendererConfigurationTarget | null,
  ): Promise<DigitalHumanProfileImportCommitResult>;
  exportProfileDefinition(name: string): Promise<DigitalHumanProfileExportResult>;
  deleteProfile(
    name: string,
    options?: {
      target?: RendererConfigurationTarget | null;
      clearActiveProject?: boolean;
    },
  ): Promise<void>;
  listDigitalHumanTeams(): Promise<DigitalHumanTeam[]>;
  saveDigitalHumanTeam(team: DigitalHumanTeam): Promise<DigitalHumanTeam>;
  deleteDigitalHumanTeam(id: string): Promise<void>;
  /** Force context compaction for a live engine session. */
  compactSession(
    sessionId: string,
  ): Promise<{ type: "compact"; data: { before: number; after: number; strategy: string } }>;
  readRunPermissionProfile(
    sessionId: string,
  ): Promise<import("@cjhyy/code-shell-core").RunPermissionProfile | null>;
  uninstallPlugin(
    pluginName: string,
    marketplaceName: string,
  ): Promise<{ ok: boolean; removedFromManifest: boolean; removedFromDisk: boolean }>;
  /** Uninstall a local / direct-GitHub plugin (no marketplace) by bare name. */
  uninstallLocalPlugin(name: string): Promise<void>;
  /** Update one exact installed plugin from its local or marketplace source. */
  updatePlugin(
    installKey: string,
  ): Promise<{ updated: boolean; reason: string } & PluginHookDiagnostics>;
  /** Check if a remote plugin has a newer commit upstream (network; never throws). */
  checkPluginUpdate(name: string): Promise<{
    name: string;
    updateAvailable: boolean;
    currentCommit?: string;
    latestCommit?: string;
    reason?: string;
  }>;
  /** Installed theme packs (pet sprites + colors + wallpaper) as renderer packs. */
  listInstalledThemes(): Promise<InstalledThemePack[]>;
  /** Pick a ZIP (default) or extracted directory and validate it before installation. */
  pickAndPreviewTheme(kind?: ThemeImportKind): Promise<ThemePickPreview>;
  /** Install a previewed theme pack, keyed by its review token. */
  installTheme(input: { path: string; reviewToken: string }): Promise<InstalledThemePack>;
  /** Remove an installed theme pack by id. */
  uninstallTheme(id: string): Promise<{ ok: true }>;
  /** Subscribe to theme install/uninstall changes; returns an unsubscribe fn. */
  onThemesChanged(listener: () => void): () => void;
  /**
   * Is a usable git binary available (on PATH, or the configured `git.path`)?
   * Marketplace install needs git; the UI uses this to prompt up front.
   */
  checkGit(): Promise<{ available: boolean; path?: string; installUrl?: string; message?: string }>;
  /**
   * Voice input (听写): transcribe recorded audio → text. Resolves the
   * configured (or OpenAI-fallback) STT provider in main. `error:"no-audio-provider"`
   * when none is configured.
   */
  transcribeAudio(payload: {
    cwd: string;
    audio: ArrayBuffer;
    mimeType?: string;
    provider?: string;
    language?: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /** Whether a transcription provider is resolvable (drives mic-button enablement). */
  sttAvailable(cwd: string): Promise<{ available: boolean }>;
  /** What voice input will actually use now (configured / fallback / none),
   *  key masked. Lets the UI show the active or fallback transcribe config. */
  sttDescribe(cwd: string): Promise<{
    source: "connection" | "fallback" | "none";
    model?: string;
    baseUrl?: string;
    maskedKey?: string;
    reusedCredentialId?: string;
    reusedCredentialCatalogId?: string;
  }>;
  /** Ensure OS-level microphone access (macOS TCC prompt). True on other OSes. */
  ensureMicAccess(): Promise<{ granted: boolean }>;
  /** List known plugin marketplaces (never throws — returns [] on read error). */
  listMarketplaces(): Promise<
    Array<{
      name: string;
      source: MarketplaceSource;
      installLocation: string;
      lastUpdated: string;
      pluginCount: number;
      format: MarketplaceFormat;
    }>
  >;
  /** Load one marketplace's manifest (flattened owner/author). Null if missing. */
  loadMarketplace(name: string): Promise<{
    name: string;
    description?: string;
    owner?: string;
    plugins: Array<{
      name: string;
      description?: string;
      author?: string;
      category?: string;
      homepage?: string;
      /** Declared in the manifest when present — often absent (CC has no version convention). */
      version?: string;
    }>;
  } | null>;
  /** Load the curated/recommended marketplace list (remote → cache → builtin fallback). */
  listRecommendedMarketplaces(): Promise<RecommendedMarketplaceList>;
  /** Parse a github repo / git url string and add it as a marketplace. */
  addMarketplace(input: string): Promise<{ ok: boolean; name?: string; error?: string }>;
  /** Add one marketplace by id/name from the recommended list. */
  addRecommendedMarketplace(id: string): Promise<{ ok: boolean; name?: string; error?: string }>;
  /** Remove a marketplace by name. Returns true if it existed. */
  removeMarketplace(name: string): Promise<boolean>;
  /** Re-pull a known marketplace from its source (git fetch + reset). */
  refreshMarketplace(name: string): Promise<{ ok: boolean; error?: string }>;
  /** Current marketplace plugin install jobs, including queued/running/failed items. */
  listPluginInstallJobs(): Promise<PluginInstallJob[]>;
  /** Subscribe to install-job changes emitted by main. */
  onPluginInstallJobsChanged(cb: (jobs: PluginInstallJob[]) => void): () => void;
  /** Install a plugin from a marketplace. */
  installPlugin(
    pluginName: string,
    marketplaceName: string,
  ): Promise<{ ok: boolean; job?: PluginInstallJob; error?: string }>;
  /** Retry a failed marketplace plugin install job. */
  retryPluginInstallJob(
    id: string,
  ): Promise<{ ok: boolean; job?: PluginInstallJob; error?: string }>;
  /** Open a native picker for a local plugin source (a directory or a .zip). */
  pickPluginSource(
    kind: "dir" | "zip",
  ): Promise<{ kind: "dir" | "zip"; path: string; name: string } | null>;
  /** Validate and summarize a local plugin without mutating installed state. */
  previewLocalPlugin(input: {
    kind: "dir" | "zip";
    path: string;
  }): Promise<{ ok: true; preview: LocalPluginPreview } | { ok: false; error: string }>;
  /**
   * Install a previously reviewed local plugin. Main re-previews and requires
   * the same reviewToken before any installed-state mutation.
   */
  installLocalPlugin(input: {
    kind: "dir" | "zip";
    path: string;
    reviewToken: string;
    overwrite?: boolean;
  }): Promise<
    | ({ ok: true; name: string } & PluginHookDiagnostics)
    | { ok: false; alreadyInstalled: true; name: string }
    | { ok: false; previewChanged: true; error: string }
    | { ok: false; error?: string }
  >;
  /** Open a native picker for an independent Desktop Panel App package. */
  pickPanelAppSource(
    kind: "dir" | "zip",
  ): Promise<{ kind: "dir" | "zip"; path: string; name: string } | null>;
  /** Validate a Panel App with the dedicated Panel App package rules. */
  previewLocalPanelApp(
    input: PanelAppSourceInput,
    cwd: string,
  ): Promise<
    | {
        ok: true;
        preview: PanelAppPreview;
        installedVersion?: string;
        installedPermissions?: PanelAppPreview["permissions"];
      }
    | { ok: false; error: string }
  >;
  /** Discover every installable Panel App in a public GitHub repository. */
  discoverGitPanelApps(
    input: GitPanelAppSourceInput,
  ): Promise<{ ok: true; discovery: GitPanelAppDiscovery } | { ok: false; error: string }>;
  /** Read-only version discovery; does not review or install a package. */
  checkPanelAppUpdate(
    id: string,
    force: boolean | undefined,
    cwd: string,
  ): Promise<PanelAppUpdateCheck>;
  /** Revalidate the original folder, archive, or GitHub source for an installed Panel App. */
  previewPanelAppUpdate(
    id: string,
    cwd: string,
    expectedRevision: string,
  ): Promise<
    | {
        ok: true;
        preview: PanelAppPreview;
        installedVersion?: string;
        installedPermissions?: PanelAppPreview["permissions"];
      }
    | { ok: false; error: string }
  >;
  /** Install a reviewed Panel App into the independent Panel App registry. */
  installLocalPanelApp(input: {
    cwd: string;
    source: PanelAppSourceInput;
    reviewToken: string;
    overwrite?: boolean;
  }): Promise<
    | { ok: true; id: string; packageDigest: string }
    | { ok: false; alreadyInstalled?: true; previewChanged?: true; error: string }
  >;
  /** Apply an explicitly reviewed update from the app's remembered source. */
  installPanelAppUpdate(
    input: import("../shared/panel-apps").PanelAppUpdateInput,
  ): Promise<import("../shared/panel-apps").PanelAppUpdateResult>;
  /** Remove one independently installed Panel App. */
  uninstallPanelApp(
    id: string,
    cwd?: string,
  ): Promise<import("../shared/panel-apps").PanelAppUninstallResult>;
  /** Bounded full-text search over on-disk session transcripts (session switcher). */
  searchSessionContent(query: string): Promise<SessionContentSearchResult>;
  readSkillBody(target: RendererConfigurationTarget | null, filePath: string): Promise<string>;
  installLocalSkill(
    sourceDir: string,
    scope: "user" | "project",
    target: RendererConfigurationTarget | null,
    name?: string,
  ): Promise<InstalledSkill>;
  uninstallSkill(input: {
    scope: "user" | "project";
    target?: RendererConfigurationTarget;
    skillName: string;
  }): Promise<void>;
  /**
   * Check if a GitHub-sourced skill has a newer commit upstream (network;
   * never throws). Locally-installed skills resolve to updateAvailable:false.
   */
  checkSkillUpdate(
    target: RendererConfigurationTarget | null,
    filePath: string,
  ): Promise<{
    filePath: string;
    updateAvailable: boolean;
    currentCommit?: string;
    latestCommit?: string;
    reason?: string;
  }>;
  /**
   * One-click re-download + atomic replace of a GitHub-sourced skill (the
   * manual "update" button). Rejects on failure (UI alerts); a failed update
   * keeps the old version on disk.
   */
  updateSkill(
    target: RendererConfigurationTarget | null,
    filePath: string,
  ): Promise<{ updated: boolean; reason: string }>;
  listAgents(target: RendererConfigurationTarget | null): Promise<AgentSummary[]>;
  readAgentBody(target: RendererConfigurationTarget | null, filePath: string): Promise<string>;
  saveAgent(
    def: AgentDefinitionInput,
    opts?: {
      scope?: "user" | "project";
      target?: RendererConfigurationTarget;
    },
  ): Promise<AgentSummary>;
  deleteAgent(
    name: string,
    opts?: {
      scope?: "user" | "project";
      target?: RendererConfigurationTarget;
    },
  ): Promise<void>;
  inspectGithubSkill(url: string, existingNames?: string[]): Promise<GithubRepoInspection>;
  installFromGithub(input: GithubSkillInstallInput): Promise<InstalledSkill>;
  probeMcpServers(
    configs: McpServerProbeInput[],
    force?: boolean,
    target?: RendererConfigurationTarget | null,
    scope?: "user" | "project",
  ): Promise<McpProbeResult[]>;
  listMergedMcpServers(
    base: Record<string, unknown>,
    disabledPlugins?: string[],
    /** Main resolves this identity before folding project capabilityOverrides. */
    target?: RendererConfigurationTarget | null,
  ): Promise<
    Record<
      string,
      Omit<McpServerProbeInput, "transport"> & {
        transport?: McpServerProbeInput["transport"] | "inprocess";
        source?: "settings" | "plugin";
        editable?: boolean;
      }
    >
  >;
  /** Read-only list of plugin-provided hooks (for the settings 钩子 page). */
  listPluginHooks(disabledPlugins?: string[]): Promise<PluginHookEntry[]>;
  approvePluginHooks(installKey: string): Promise<PluginHookApprovalResult[]>;
  revokePluginHooks(installKey: string): Promise<PluginHookApprovalResult[]>;
  listPluginMcpTrust(): Promise<PluginMcpTrustEntry[]>;
  approvePluginMcp(installKey: string): Promise<PluginMcpApprovalResult[]>;
  revokePluginMcp(installKey: string): Promise<PluginMcpApprovalResult[]>;
  invalidateMcpProbeCache(name?: string): Promise<void>;
  probeSearch(input: SearchProbeInput): Promise<SearchProbeResult>;
  probeImage(input: ImageProbeInput): Promise<ImageProbeResult>;
  getModelCatalog(): Promise<CatalogEntry[]>;
  saveCatalogEntry: (
    entry: unknown,
  ) => Promise<{ ok: boolean; action?: "added" | "updated"; error?: string; backup?: string }>;
  deleteCatalogEntry: (
    id: string,
  ) => Promise<{ ok: boolean; removed: boolean; error?: string; backup?: string }>;
  getCatalogOrigins: () => Promise<Record<string, "builtin" | "user" | "user-override-of-builtin">>;
  resolveModelMeta(
    models: Array<{
      key: string;
      model?: string;
      providerKey?: string;
      maxContextTokens?: number | null;
    }>,
    providers: Array<{ key?: string; kind?: string; baseUrl?: string; apiKey?: string }>,
  ): Promise<
    Array<{
      key: string;
      maxContextTokens: number;
      maxCompletionTokens?: number;
      source: "settings" | "openrouter-api" | "hardcoded" | "fallback";
      supportsVision: boolean;
    }>
  >;
  /**
   * Describe which reasoning/thinking control a (provider kind, model) pair
   * should render. Pure core lookup (reasoningControlFor) bridged via main —
   * the renderer never imports core at runtime.
   */
  reasoningControl(kind: string, model: string): Promise<ReasoningControl>;
  listModels(
    provider: {
      key?: string;
      kind?: string;
      baseUrl?: string;
      apiKey?: string;
      modelsPath?: string;
    },
    refresh?: boolean,
  ): Promise<{
    fetchedAt: string;
    providerKey: string;
    models: Array<{ id: string; contextLength: number; maxOutputTokens: number }>;
    error?: string;
    fromCache?: boolean;
  }>;

  // Phase 6 — native polish & security.
  getTrust(path: string): Promise<"trusted" | "untrusted" | "unknown">;
  setTrust(path: string, level: "trusted" | "untrusted"): Promise<void>;
  getTrustRisks(path: string): Promise<{
    permissionRules: number;
    envKeys: string[];
    hooks: number;
    mcpServers: string[];
    setupScripts: boolean;
  }>;
  recents(): Promise<{ path: string; name: string; lastOpenedAt: number }[]>;
  notify(opts: { title: string; body?: string; subtitle?: string }): Promise<void>;
  isWindowFullscreen(): Promise<boolean>;
  getWindowZoomFactor(): number;
  setWindowTitleBarOverlay(
    appearance: import("../shared/window-titlebar").WindowTitleBarOverlay,
  ): Promise<void>;
  onWindowFullscreenChange(cb: (state: { fullscreen: boolean }) => void): Unsubscribe;
  setBadgeCount(count: number): Promise<void>;
  onMenuEvent(cb: (event: string, payload?: unknown) => void): Unsubscribe;
  onNotificationFallback(
    cb: (notice: import("../shared/notification-fallback").NotificationFallback) => void,
  ): Unsubscribe;
  onNotificationOpenSession(cb: (sessionId: string) => void): Unsubscribe;
  newWindow(): Promise<void>;
  /** The running app version (from Electron `app.getVersion()`). */
  getAppVersion(): Promise<string>;
  /** Developer mode (hidden; triple-click the version in Settings) and its perf instrumentation. */
  perfDebug: {
    request(
      request: { op: "state" } | { op: "setEnabled"; enabled: boolean },
    ): Promise<import("../shared/perf-debug").PerfDebugState>;
    request(request: { op: "snapshot" }): Promise<import("../shared/perf-debug").PerfSnapshot>;
    request(
      request: { op: "startTrace" } | { op: "stopTrace" },
    ): Promise<import("../shared/perf-debug").PerfTraceResult>;
    request(request: import("../shared/perf-debug").PerfDebugRequest): Promise<unknown>;
    onChanged(cb: (state: import("../shared/perf-debug").PerfDebugState) => void): Unsubscribe;
  };
  /** Application-owned runtimes; discovery does not install, run, or authorize code. */
  managedRuntimes: {
    list(): Promise<ManagedRuntimeDescriptor[]>;
    resolve(id: string): Promise<ResolvedManagedRuntime | null>;
  };
  checkForUpdate(): Promise<void>;
  downloadUpdate(): Promise<void>;
  installUpdate(): Promise<void>;
  getUpdaterStatus(): Promise<UpdaterStatus>;
  onUpdaterStatus(cb: (status: UpdaterStatus) => void): Unsubscribe;

  /** Standalone multi-channel chat package, managed by this Desktop process. */
  imGateway: {
    status(): Promise<ImGatewayStatus>;
    start(): Promise<ImGatewayStatus>;
    stop(): Promise<ImGatewayStatus>;
    ensureConfig(): Promise<string>;
    getDingTalkSetup(): Promise<DingTalkSetup>;
    saveDingTalkSetup(input: DingTalkSetupInput): Promise<DingTalkSetup>;
    startDingTalkDiscovery(): Promise<{ discoveryId: string }>;
    stopDingTalkDiscovery(): Promise<boolean>;
    loginWechat(): Promise<{ accountId: string; configPath: string }>;
    cancelWechatLogin(): Promise<boolean>;
    submitWechatVerification(input: { loginId: string; code: string }): Promise<boolean>;
    onEvent(cb: (event: ImGatewayUiEvent) => void): Unsubscribe;
  };

  /**
   * Mobile Web Remote — Electron-hosted LAN HTTP/WebSocket controller for a
   * trusted phone. Off by default; `start` binds to localhost/LAN and returns
   * a one-time pairing URL. Public relay uses a separate desktop registration and the same phone authorization.
   */
  mobileRemote: MobileRemoteApi;

  /**
   * Rooms — resident Claude Code (stream-json) sessions, dual-ended with the
   * phone: desktop and phone drive the SAME RoomManager / process /
   * messages.jsonl, so context is shared.
   */
  rooms: {
    list(): Promise<RoomPublic[]>;
    projects(): Promise<MobileProjectMeta[]>;
    create(input: {
      name?: string;
      cwd: string;
      kind?: "claude-code" | "codex";
      permissionMode?: "default" | "acceptEdits" | "bypassPermissions";
    }): Promise<RoomPublic>;
    open(roomId: string): Promise<{ status: "running" | "missing" | "observing" }>;
    close(roomId: string): Promise<void>;
    send(roomId: string, text: string): Promise<boolean>;
    history(roomId: string, sinceSeq?: number): Promise<RoomMessageWire[]>;
    onMessage(cb: (env: { roomId: string; msg: RoomMessageWire }) => void): Unsubscribe;
  };

  /**
   * CC rooms — orchestration of the external `claude` CLI (probe availability,
   * discover its on-disk sessions, list/delete CC-backed scheduled tasks).
   */
  ccRoom: CcRoomModeApi & {
    probe(force?: boolean): Promise<CCAvailability>;
    codexProbe(force?: boolean): Promise<CCAvailability>;
    /** Bounded by default (recent 2 weeks AND ≤20); pass all=true to fetch every
     *  session (the "load more" path). `total` is the full unbounded count. */
    listSessions(
      cwd: string,
      all?: boolean,
    ): Promise<{ sessions: DiscoveredSession[]; total: number }>;
    listCodexSessions(
      cwd: string,
      all?: boolean,
    ): Promise<{ sessions: DiscoveredSession[]; total: number }>;
    openLinkedSession(
      externalSessionId: string,
      cwd: string,
      kind: "claude-code" | "codex",
      source?: { jobId: string; sourceSessionId: string },
    ): Promise<{
      roomId: string;
      status: "observing" | "running";
      mode: "default" | "acceptEdits" | "bypassPermissions";
      cwd: string;
    }>;
    takeOverLinkedSession(
      roomId: string,
      externalSessionId: string,
      cwd: string,
      kind: "claude-code" | "codex",
    ): Promise<{
      roomId: string;
      status: "running";
      mode: "default" | "acceptEdits" | "bypassPermissions";
      cwd: string;
    }>;
    send(roomId: string, text: string): Promise<boolean>;
    respondApproval(roomId: string, requestId: string, decision: unknown): Promise<boolean>;
    roomHistory(roomId: string, sinceSeq?: number): Promise<unknown[]>;
    roomHistoryPage(
      roomId: string,
      request: { sinceSeq?: number; cursor?: string; limit?: number },
    ): Promise<{
      snapshotId: string;
      throughSeq: number;
      messages: unknown[];
      nextCursor?: string;
      complete: boolean;
    }>;
    readHistory(
      cwd: string,
      sessionId: string,
      limit: number,
    ): Promise<{
      messages: {
        role: "user" | "assistant";
        text: string;
        tools?: { name: string; summary: string; args?: Record<string, unknown> }[];
      }[];
      hasMore: boolean;
      totalCount: number;
    }>;
    readCodexHistory(
      cwd: string,
      threadId: string,
      limit: number,
    ): Promise<{
      messages: {
        role: "user" | "assistant";
        text: string;
        tools?: { name: string; summary: string; args?: Record<string, unknown> }[];
      }[];
      hasMore: boolean;
      totalCount: number;
    }>;
    /** Atomically load the initial external-CLI transcript snapshot and start
     * tailing new JSONL lines into the room.message push stream. */
    subscribeTranscript(
      roomId: string,
      cwd: string,
      sessionId: string,
      kind: "claude-code" | "codex",
      limit: number,
    ): Promise<{
      active: boolean;
      messages: Extract<MobileServerEvent, { type: "ccRoom.transcriptSubscribed" }>["messages"];
      hasMore: boolean;
      totalCount: number;
      roomCursor: number;
      roomActivity?: Extract<
        MobileServerEvent,
        { type: "ccRoom.transcriptSubscribed" }
      >["roomActivity"];
      /** CLI approvals the room is still waiting on (a remounted view missed their push). */
      approvals?: Array<Extract<MobileServerEvent, { type: "ccRoom.approvalRequest" }>["req"]>;
    }>;
    unsubscribeTranscript(roomId: string): Promise<void>;
    closeSession(roomId: string): Promise<void>;
    onTranscriptRecovery(cb: (event: { roomId: string; message: string }) => void): () => void;
    onTranscriptResumed?(cb: (roomId: string) => void): () => void;
    onRoomMessage(cb: (env: { roomId: string; msg: unknown }) => void): () => void;
    onApprovalRequest(
      cb: (req: {
        roomId: string;
        requestId: string;
        toolName: string;
        displayName?: string;
        input: unknown;
        description?: string;
        askUser?: Extract<MobileServerEvent, { type: "ccRoom.approvalRequest" }>["req"]["askUser"];
      }) => void,
    ): () => void;
    onApprovalResolved(
      cb: (p: { roomId: string; requestId: string; decision: unknown }) => void,
    ): () => void;
  };

  /** Local provider discovery and explicit, provider-specific quota queries. */
  quota: QuotaApi;

  /** Read-only lists of requests handled where they live (browser handoffs, Panel confirmations). */
  pendingNotices?: PendingNoticesApi;
}

export interface MobileProjectMeta {
  path: string;
  name: string;
  addedAt?: number;
  pinned?: boolean;
}

export interface RoomPublic {
  id: string;
  name: string;
  cwd: string;
  kind: "claude-code" | "codex";
  permissionMode: "default" | "acceptEdits" | "bypassPermissions";
  modelKey?: string | null;
  createdAt: number;
  lastActiveAt: number;
  open: boolean;
  observing: boolean;
}

export interface RoomMessageWire {
  seq: number;
  ts: number;
  from: "user" | "agent" | "system";
  type: string;
  text?: string;
  tool?: string;
  summary?: string;
  reason?: string;
  isError?: boolean;
  /** claude tool_use id (toolu_…) — pairs a tool_result to its start so the UI
   *  seals the right card even when tools run in parallel. */
  toolId?: string;
  /** Full structured tool_use input (e.g. a sub-agent's `prompt`) on `tool`
   *  messages — what the tool card expands to. Absent on legacy messages. */
  args?: Record<string, unknown>;
}

export type UpdaterStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available"; version: string }
  | {
      kind: "manual-required";
      version: string;
      url: string;
      message: string;
      reason: "mac-signature" | "mac-readonly-volume";
    }
  | { kind: "not-available"; version: string }
  | { kind: "downloading"; percent: number; transferred: number; total: number }
  | { kind: "downloaded"; version: string }
  | { kind: "installing"; version: string }
  | { kind: "error"; message: string; reason?: "github-unreachable" };

export interface DesktopSessionSummary {
  id: string;
  file: string;
  title?: string;
  size: number;
  createdAt: number;
  updatedAt: number;
}

export interface GithubUrlInfo {
  owner: string;
  repo: string;
  ref?: string;
  subpath?: string;
}

export interface GithubDetectedSkill {
  name: string;
  description: string;
  pathInRepo: string;
  dirInRepo: string;
  alreadyInstalled?: boolean;
}

export interface GithubRepoInspection {
  /** Opaque, short-lived proof that this exact preview came from main. */
  reviewToken: string;
  url: GithubUrlInfo;
  defaultBranch: string;
  skills: GithubDetectedSkill[];
  isPlugin: boolean;
  totalDetected: number;
  warning?: string;
}

export interface GithubSkillInstallInput {
  inspection: GithubRepoInspection;
  selected: GithubDetectedSkill;
  scope: "user" | "project";
  target?: RendererConfigurationTarget;
  installName?: string;
}

export interface SearchProbeInput {
  provider: "serper" | "tavily" | "searxng";
  apiKey?: string;
  baseUrl?: string;
}

export interface SearchProbeResult {
  status: "ok" | "error" | "unconfigured";
  sampleTitles?: string[];
  errorMessage?: string;
  errorDetail?: string;
  lastProbedAt: string;
}

export interface ImageProbeInput {
  /** Adapter selector — "openai" | "google" | … */
  kind: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

/** How a param lands on the request body (mirror of core WireSpec). */
export interface WireSpec {
  field: string;
}

/** One generic declarative param (mirror of core ParamSpec). */
export interface ParamSpec {
  name: string;
  label?: string;
  control: "enum" | "number" | "toggle" | "text";
  options?: string[];
  min?: number;
  max?: number;
  default?: string | number | boolean;
  doc?: string;
  wire?: WireSpec;
}

/** A known model under an entry (mirror of core ModelPreset). */
export interface ModelPreset {
  value: string;
  label?: string;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  params?: ParamSpec[];
}

/** Model catalog template (mirror of core CatalogEntry). */
export interface CatalogEntry {
  id: string;
  tag: "text" | "image" | "video" | "audio" | "speech";
  adapterKind: string;
  protocol?: "openai-compat" | "openai-responses" | "anthropic-style";
  shape?: "generic-sync" | "fal-queue";
  displayName: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel?: string;
  needsKey?: boolean;
  modelPresetsMode?: "replace" | "merge";
  modelPresets?: ModelPreset[];
  signupUrl?: string;
  test?: boolean;
  paramsDoc?: string;
}

export interface ImageProbeResult {
  status: "ok" | "error" | "unconfigured";
  /** data:image/png;base64,… preview of the generated probe image when ok. */
  previewDataUrl?: string;
  errorMessage?: string;
  errorDetail?: string;
  lastProbedAt: string;
}

export interface McpServerProbeInput {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: "stdio" | "streamable-http" | "sse";
  headers?: Record<string, string>;
  /** (stdio) NAMES of env vars forwarded from the parent process. */
  envVars?: string[];
  /** (HTTP) NAME of an env var sent as `Authorization: Bearer <value>`. */
  bearerTokenEnvVar?: string;
  /** (HTTP) header-name → env-var-NAME map, values read at connect time. */
  envHeaders?: Record<string, string>;
  /** (HTTP) id of a stored token/link/oauth credential used as Bearer auth. */
  credentialRef?: string;
}

export interface McpProbedTool {
  name: string;
  description?: string;
}

export interface McpProbeResult {
  name: string;
  transport: "stdio" | "streamable-http" | "sse";
  status: "ok" | "error" | "probing" | "unknown";
  lastProbedAt?: string;
  toolCount?: number;
  tools?: McpProbedTool[];
  errorMessage?: string;
  errorDetail?: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  source: "project" | "user" | "plugin" | "panel-app";
  filePath: string;
  /** Installed and currently available after settings overrides. */
  enabled: boolean;
}

export interface FileSearchHit {
  /** Path relative to cwd, forward-slash separated. */
  path: string;
  /** Basename of the file or directory. */
  name: string;
  kind: "file" | "dir";
  size?: number;
  mime?: string;
}

export interface ProjectFileSearchHit extends FileSearchHit {
  rootId: string;
}

/** One transcript content-search match. Structural mirror of the pet
 *  disclosure layer's SessionSearchMatch (no pet/main import). */
export interface SessionContentSearchMatch {
  sessionId: string;
  title: string;
  cwd: string | null;
  updatedAt: number;
  snippets: { text: string; turnNumber: number }[];
}

/** Result of `searchSessionContent`; mirrors disclosure's SessionSearchResult. */
export interface SessionContentSearchResult {
  matches: SessionContentSearchMatch[];
  scannedSessions: number;
  truncated: boolean;
}

export interface AgentSummary {
  name: string;
  description: string;
  model?: string;
  maxTurns?: number;
  tools?: string[];
  systemPrompt: string;
  source: "project" | "user" | "plugin";
  override: boolean;
  /** Sources this def shadows (e.g. ["user"] when a project agent wins). */
  shadowedSources?: Array<"project" | "user" | "plugin">;
  filePath: string;
}

export interface AgentDefinitionInput {
  name: string;
  description: string;
  model?: string;
  maxTurns?: number;
  tools?: string[];
  systemPrompt: string;
}

export interface PluginSummary {
  /** Display name (without the `@marketplace` suffix). */
  name: string;
  /** Author-provided marketplace/install surface name. */
  displayName: string;
  /** Full install key from installed-plugins.json (e.g. "superpowers@official"). */
  installKey: string;
  /** Marketplace source — null for direct git / GitHub installs without marketplace. */
  marketplace: string | null;
  /** Core-validated source; absent/unknown origins cannot be uninstalled. */
  installationKind: "marketplace" | "direct" | "unknown";
  /** Source line shown under the plugin name. */
  sourceLabel: string;
  /** Plugin install path (truncated display elsewhere). */
  installPath: string;
  installedAt: string;
  version: string;
  /** Number of skills this plugin contributes. */
  skillCount: number;
  /** Optional plugin description if `plugin.json` provides one. */
  description?: string;
  longDescription?: string;
  developerName?: string;
  category?: string;
  capabilities?: string[];
  websiteURL?: string;
  privacyPolicyURL?: string;
  termsOfServiceURL?: string;
  defaultPrompt?: string[];
  brandColor?: string;
  mediaAvailability: PluginMediaAvailability;
}

/** Full inventory for the plugin detail view (plugins:detail). */
export interface PluginDetail extends PluginSummary {
  mcpTrust?: PluginMcpTrustEntry;
  /** Present for a plugin with a native entry (`.codeshell-plugin/plugin.json`, schemaVersion 2). */
  native?: NativePluginReview;
  content: {
    skills: { name: string; description?: string }[];
    commands: string[];
    agents: string[];
    hooks: PluginHookEntry[];
    hookDiagnostics?: PluginHookDiagnostic[];
    hookReview?: PluginHookReview;
    mcpServers: string[];
    automationTemplates: Array<{
      id: string;
      revision: string;
      title: { default: string; en?: string; "zh-CN"?: string };
      description?: string;
      schedule: string;
      prompt: string;
      timezone?: string;
      permissionLevel: AutomationPermissionLevel;
      workspace: "current" | "none";
    }>;
    panels?: Array<{
      id: string;
      title: { default: string; en?: string; "zh-CN"?: string };
      entry: string;
      icon: string;
      placement: "right-dock";
      singleton: boolean;
      permissions: string[];
    }>;
  };
}

export interface RunSummary {
  runId: string;
  objective: string;
  preset?: string;
  cwd: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  sessionId: string | null;
  error: string | null;
  summary: string | null;
  source?: string;
  cronJobName?: string;
}

export interface RunDetail extends RunSummary {
  prompt: string | null;
  model: string | null;
  provider: string | null;
  durationMs: number | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  } | null;
  attemptCount: number;
  latestCheckpointId: string | null;
  latestApprovalId: string | null;
  tags: string[];
  metadata: Record<string, unknown>;
  events: Array<{
    eventId: string;
    type: string;
    timestamp: number;
    data: Record<string, unknown>;
  }>;
  checkpoints: Array<{
    checkpointId: string;
    createdAt: number;
    phase: string;
    summary: string;
    nextAction: string | null;
  }>;
  artifacts: string[];
}

declare global {
  interface Window {
    codeshell: CodeshellApi;
    codeshellPanel?: Readonly<{
      getContext(): Promise<PanelAppHostContext>;
      call(method: string, params?: unknown): Promise<unknown>;
      registerTool(
        name: string,
        handler: (args: Record<string, unknown>) => unknown | Promise<unknown>,
      ): () => void;
      on(
        event: "context.changed" | "process.output" | "process.exit" | "agent.task.changed",
        listener: (payload: unknown) => void,
      ): () => void;
    }>;
  }
}

export {};
