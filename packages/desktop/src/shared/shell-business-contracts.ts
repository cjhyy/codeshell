import type { CookieFileOperations } from "./cookie-files.js";
import type { AgentDefinitionChanges } from "./agent-definitions.js";
import type { GoalRecoveryOperations } from "./goal-recovery.js";
import type {
  MimiReplyOperations,
  MimiAttentionOperations,
  MimiProjectionOperations,
  MimiRecordOperations,
  MimiSegmentOperations,
  MimiFollowUpOperations,
} from "@cjhyy/code-shell-pet/host";
import type { MimiChatOperations } from "@cjhyy/code-shell-pet/browser";
import type { ProjectMigrationOperations } from "./project-migration.js";
import type { GitOperations } from "./git-operations.js";
import type { LabFileOperations } from "./optimization-lab-project.js";
import type { PendingApprovalOperations } from "./pending-approvals.js";
import type { ApprovalLogOperations } from "./approval-log.js";
import type { MarketplaceOperations, PluginPackageOperations } from "./plugin-library.js";
import type { ProfileLibraryOperations } from "./profile-library.js";
import type { ConfiguredMcpProbe } from "./configured-mcp-probe.js";
import type { SkillOperations } from "./skill-operations.js";
import type { WechatLoginOperations } from "./wechat-login.js";
import type { NativeCcRoomReads } from "./cc-room-reads.js";
import type { MediaProtocolOperations } from "./media-protocol-operations.js";
import type { AttachmentOperations } from "./attachment-operations.js";
import type { SessionAttachmentSaveOperations } from "./session-attachment-save.js";
import type { ActivityOperations } from "./activity-history-contracts.js";
import type { PrivateMemoryReads, MemoryOperations } from "./memory-contracts.js";
import type { CronCommand } from "../host/automation/commands.js";
import type {
  ExternalRuntimeModelEntry,
  ExternalRuntimeModelKind,
} from "@cjhyy/code-shell-core/browser/session";
import type { DesktopHostIdentity } from "./desktop-host-protocol.js";
import type { CatalogEdits } from "./catalog-edits.js";
import type { ProjectRegistryOperations } from "./project-registry-operations.js";
import type { RendererConfigurationTarget } from "./renderer-configuration.js";

type Operation<F extends (...args: any[]) => Promise<unknown>> = {
  input: Parameters<F>[0];
  result: Awaited<ReturnType<F>>;
};

/** Private calls from authenticated Electron adapters. These methods are never
 * registered on a renderer port or exposed by the window preload. */
export interface ShellBusinessOperations
  extends
    CookieFileOperations,
    AgentDefinitionChanges,
    MimiAttentionOperations,
    GoalRecoveryOperations,
    ProjectMigrationOperations,
    MimiReplyOperations,
    MimiChatOperations,
    MimiProjectionOperations,
    MimiFollowUpOperations,
    MimiRecordOperations,
    MimiSegmentOperations,
    MarketplaceOperations,
    PluginPackageOperations,
    GitOperations,
    PendingApprovalOperations,
    LabFileOperations,
    ConfiguredMcpProbe,
    SkillOperations,
    MediaProtocolOperations,
    AttachmentOperations,
    SessionAttachmentSaveOperations,
    WechatLoginOperations,
    ActivityOperations,
    NativeCcRoomReads,
    MemoryOperations,
    PrivateMemoryReads,
    ProjectRegistryOperations,
    CatalogEdits,
    ProfileLibraryOperations {
  "session/mobileQueueHeads": {
    input: undefined;
    result: import("@cjhyy/code-shell-host/session-v2").DispatchHead[];
  };
  "session/mobileQueueDispatch": {
    input: {
      head: import("@cjhyy/code-shell-host/session-v2").DispatchHead;
      action: import("@cjhyy/code-shell-core/session-v2").SessionV3Params<"session-v2/sessions/queue">["action"];
    };
    result: import("@cjhyy/code-shell-core/session-v2").SessionV3Result<"session-v2/sessions/queue">;
  };
  "session/queueBoundInput": {
    input: import("@cjhyy/code-shell-pet/host").BoundSessionInput;
    result: string | void;
  };
  /** One message from inside the product. It settles when its turn ends. */
  "session/runHostInput": {
    input: import("../main/desktop-host/bound-session-inputs.js").HostSessionInput;
    result: import("../main/desktop-host/bound-session-inputs.js").HostInputOutcome;
  };
  "session/queueHostInput": {
    input: import("../main/desktop-host/bound-session-inputs.js").HostSessionInput;
    /** `waits`: what holds the kept message. `refused`: it was not kept, for this reason. */
    result: { waits?: string; refused?: string };
  };
  "session/withdrawHostInput": {
    input: { sessionId: string; clientMessageId: string };
    result: boolean;
  };
  "session/admitRun": {
    input: import("../main/desktop-host/session-run-admission.js").RunAdmissionRequest;
    result: import("@cjhyy/code-shell-host/session-v2").RunAdmission;
  };
  "session/runtimeCapabilities": {
    input: { model: string | null; cwd?: string };
    result: import("@cjhyy/code-shell-core/session-v2").SessionRuntimeCapabilities | null;
  };
  "session/confirmPermission": {
    input: {
      sessionId: string;
      admission: import("@cjhyy/code-shell-host/session-v2").RunAdmission;
      mode: import("@cjhyy/code-shell-core").MobileRemotePermissionMode;
    };
    result: void;
  };
  "session/assertRunAdmission": {
    input: {
      request: import("../main/desktop-host/session-run-admission.js").RunAdmissionRequest;
      admission: import("@cjhyy/code-shell-host/session-v2").RunAdmission;
    };
    result: void;
  };
  "session/workOrder": {
    input: { sessionId: string; request: unknown };
    result: Awaited<
      ReturnType<import("@cjhyy/code-shell-host/session-v2").TeamWorkOrders["decide"]>
    >;
  };
  "session/teamWake": {
    input: { sessionId: string; args: unknown };
    result: { team?: import("@cjhyy/code-shell-core/session-v2").TeamWake };
  };
  "session/archiveState": {
    input: string;
    result: ReturnType<
      import("@cjhyy/code-shell-host/session-v2").SessionV2Directory["archiveState"]
    >;
  };
  "mobile/sessionV2Host": { input: undefined; result: string };
  "mobile/directorySnapshot": {
    input: { deviceId: string; viewerId: string; projectId?: string };
    result: import("@cjhyy/code-shell-host/session-v2").DirectorySnapshot;
  };
  "mobile/dropSessionView": {
    input: { deviceId: string; viewerId: string; key: string };
    result: void;
  };
  "mobile/sessionV2Read": {
    input: {
      deviceId: string;
      viewerId?: string;
      sessionVersion?: 3;
      push?: boolean;
      sessionPush?: boolean;
      view?: { parentId: string; key: string };
      method: import("@cjhyy/code-shell-core/session-v2").MobileHostReadMethod;
      params: unknown;
      draft?: import("../main/desktop-host/session-v2-methods.js").MobileDraftRoot;
    };
    result: import("@cjhyy/code-shell-core/session-v2").MobileSessionReadReply;
  };
  "mobile/sessionV2Reserve": {
    input: {
      dispatchToken?: string;
      deviceId: string;
      params: unknown;
      draft?: import("../main/desktop-host/session-v2-methods.js").MobileDraftRoot;
    };
    result: import("../main/desktop-host/session-v2-methods.js").MobileInputAdmission;
  };
  "mobile/sessionV2Renew": { input: string; result: boolean };
  "mobile/sessionV2Reject": {
    input: [import("@cjhyy/code-shell-core/session-v2").SessionInputKey, string, string];
    result: void;
  };
  "mobile/sessionAttachmentV3": {
    input: {
      deviceId: string;
      params: import("@cjhyy/code-shell-core/session-v2").SessionAttachmentParamsV3;
    };
    result: import("@cjhyy/code-shell-host/session-v2").SessionAttachmentRead;
  };
  "approvalLog/append": ApprovalLogOperations["approvalLog/append"];
  "approvalLog/list": ApprovalLogOperations["approvalLog/list"];
  "approvalLog/importLegacy": ApprovalLogOperations["approvalLog/importLegacy"];
  "approvalLog/recordDecision": ApprovalLogOperations["approvalLog/recordDecision"];
  "sources/addLinkedFiles": {
    input: import("./linked-file-sources.js").LinkedFileCommit;
    result: { sourceIds: string[] };
  };
  "files/turnHistory": {
    input: { sessionId: string; action: "state" | "undo" | "redo" };
    result:
      | import("../main/file-history-service.js").TurnUndoState
      | import("../main/file-history-service.js").TurnUndoResult[];
  };
  "focus/log": {
    input: import("@cjhyy/code-shell-pet/browser").FocusLogCall;
    result: import("@cjhyy/code-shell-pet/browser").FocusLogReply;
  };
  "focus/digests": {
    input: import("@cjhyy/code-shell-pet/browser").FocusDigestRequest;
    result: import("@cjhyy/code-shell-pet/browser").FocusDigests;
  };
  "sessions/archive": { input: { sessionId: string; archivedAt?: number }; result: void };
  "sessions/deletionReview": {
    input: { sessionId: string };
    result: { count: number; revision?: string };
  };
  "sessions/deleteFiles": { input: { sessionId: string; revision?: string }; result: void };
  /** Main, after a Quick Chat fork it owns succeeded: register it hidden for v3 reads. */
  "sessions/quickChatRunning": { input: { sessionId: string }; result: boolean };
  "startup/workspaces": { input: Record<string, never>; result: string[] };
  "startup/settingsSchema": { input: Record<string, never>; result: void };
  "startup/quickChats": { input: Record<string, never>; result: string[] };
  "startup/cleanupAttachments": { input: { sessionId?: string }; result: void };
  "terminal/command": { input: import("./pty.js").NativeTerminalCommand; result: unknown };
  "mimi/proactiveState": {
    input: import("@cjhyy/code-shell-pet/host").MimiProactiveCommand;
    result: import("@cjhyy/code-shell-pet/host").MimiProactiveReply;
  };
  "mimi/conversationRoutes": {
    input: import("@cjhyy/code-shell-pet/host").MimiRouteCall;
    result: import("@cjhyy/code-shell-pet/host").MimiRouteReply;
  };
  "mimi/noticeLedger": {
    input: import("@cjhyy/code-shell-pet/host").NoticeLedgerCall;
    result: import("@cjhyy/code-shell-pet/host").NoticeLedgerReply;
  };
  "mimi/ruleScheduler": { input: "prepare" | "start" | "reconcile" | "stop"; result: void };
  "mimi/rules": {
    input: import("@cjhyy/code-shell-pet/host").MimiRuleCall;
    result: import("@cjhyy/code-shell-pet/host").MimiRuleReply;
  };
  "mimi/tasks": { input: import("@cjhyy/code-shell-pet/host").MimiTaskCommand; result: unknown };
  "mobile/externalSessionPage": {
    input: import("@cjhyy/code-shell-pet/browser").ExternalSessionPageRequest;
    result: import("@cjhyy/code-shell-pet/browser").ExternalSessionPage;
  };
  "mimi/recentSessions": Operation<
    import("../main/activity-history-worker-client.js").ActivityHistoryWorker["mimiRecentSessions"]
  >;
  "automation/command": { input: CronCommand; result: unknown };
  "external-runtime/session": {
    input: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalRuntimeRpc;
    result: import("@cjhyy/code-shell-capability-coding/external-runtimes/host").ExternalRuntimeReply;
  };
  "external-runtime/goal": ShellBusinessOperations["external-runtime/session"];
  "external-runtime/available": {
    input: { searchPath: string };
    result: ExternalRuntimeModelKind[];
  };
  "external-runtime/settings": {
    input: import("./runtime-settings.js").RuntimeSettingsRequest;
    result: import("./runtime-settings.js").RuntimeSettingsSnapshot;
  };
  "external-runtime/models": {
    input: {
      searchPath: string;
      refresh?: boolean;
      includeLocal?: boolean;
      modelKey?: string;
      workspaceCwd?: string;
      discoverInWorkspace?: boolean;
      presentationOnly?: boolean;
    };
    result: ExternalRuntimeModelEntry[];
  };
  "panels/taskModels": {
    input: { cwd: string; trustedAtDispatch: boolean };
    result: import("@cjhyy/code-shell-server/panels").PanelAgentTaskModelCatalog;
  };
  "transcripts/mobileInput": {
    input: { sessionId: string; clientMessageId: string; sentAt: number; contentStamp: string };
    result: "delivered" | "absent" | "unknown";
  };
  "transcripts/retryInput": {
    input: { sessionId: string; messageId: string };
    result: Awaited<
      ReturnType<import("@cjhyy/code-shell-pet/host").NoticeActionControlsDeps["retryInput"]>
    >;
  };
  "transcripts/context": {
    input: { sessionId: string; kind: "handoff" | "lastUserMessageId" };
    result: string | undefined;
  };
  "operations/ledger": {
    input: { action: string; caller: DesktopHostIdentity; payload: Record<string, unknown> };
    result: unknown;
  };
  "trust/set": { input: { path: string; level: "trusted" | "untrusted" }; result: void };
  "trust/readProjection": { input: string; result: "trusted" | "untrusted" | "unknown" };
  "settings/patch": {
    input: ({ scope: "user" } | { scope: "project"; target: RendererConfigurationTarget }) & {
      patch: Record<string, unknown>;
    };
    result: void;
  };

  "session/workbenchDirectory": {
    input: { projectId?: string; sessionId?: string };
    result: {
      rows: import("@cjhyy/code-shell-core/session-v2").SessionDirectoryEntry[];
      brief?: string;
    };
  };
}

export type CallShellBusiness = <K extends keyof ShellBusinessOperations>(
  method: K,
  input: ShellBusinessOperations[K]["input"],
  signal?: AbortSignal,
) => Promise<ShellBusinessOperations[K]["result"]>;
