import type React from "react";
import type { MobileProjectMeta, MobileTurnQueueState } from "@cjhyy/code-shell-core";
import type { ChatState } from "../src/lib/streamReducer.js";
import type { AuthSession, UploadedFile } from "./auth.js";
import type { HubConfiguration } from "./configuration.js";
import type { ComposerDraft } from "./drafts.js";
import type { ConnectionState, SessionSummary } from "./protocol.js";
import type { RemoteTerminalChannel } from "../src/hooks/remoteTerminalChannel.js";
import type { HubSessionFeed } from "./hub-session/types.js";

export interface ConversationLink {
  key: string;
  title: string;
  source: string;
  updated: number;
  open: () => void;
}

export interface WorkbenchNavigation {
  closeSidebar?: () => void;
  /** Supply the destination when an action replaces the current workspace. */
  guard: (action: () => void, targetWorkspace?: string | null) => void;
  conversation: (action: () => void, targetWorkspace?: string | null) => void;
  /** Leaving the account/document also discards conversation drafts. */
  leaveWorkspace: (action: () => void) => void;
}

export interface HistoryDetail {
  text?: string;
  args?: Record<string, unknown>;
  result?: string;
  reasoning?: string;
}
export type HistoryDetailLoader = (reference: string) => Promise<HistoryDetail>;

/** Host adapters supply existing transport state; the browser workbench owns
 * navigation, focus, message rendering and the composer for every host. */
export interface WorkbenchController {
  bots?: import("../src/hooks/useBotChats.js").BotChats;
  startBot?: import("../src/hooks/useBotChats.js").BotStartAction;
  host: "hub" | "desktop" | "legacy" | "cloud-chat";
  /** Shared Desktop terminals; only a Desktop host offers them. */
  terminal?: RemoteTerminalChannel;
  workspaceApi: boolean;
  connection: ConnectionState;
  /** Presentation only; connection remains the authority for enabling actions. */
  connectionMessage?: string;
  /** Skip the backoff wait after a drop; offered only while the link is closed. */
  retryConnection?: () => void;
  session?: AuthSession;
  activeId: string;
  /** Canonical protocol session, never a draft or CLI-room display bucket. */
  panelSessionId: string | undefined;
  chat: ChatState;
  /** A Host Session v3 view. When present the transcript renders only these
   * turns and items; `chat.items` is not consulted for this conversation. */
  sessionFeed?: HubSessionFeed;
  sessions: SessionSummary[];
  relatedConversations?: ConversationLink[];
  /** Authorized navigation catalog; independent of the execution workspace.
   * `sessions` remains scoped for Panel association and management actions. */
  navigationSessions?: SessionSummary[];
  navigationSessionsLoading?: boolean;
  navigationSessionsHasMore?: boolean;
  loadMoreNavigationSessions?: () => void;
  workspaceCwd: string | null;
  workspaceName: string;
  workspaceKey: string;
  /** Existing Host project navigation, when the adapter supports direct selection. */
  projects?: readonly MobileProjectMeta[];
  selectedProjectId?: string;
  selectProject?: (id: string) => void;
  /** Start a fresh conversation in a project (id or path); null = no project. */
  newSessionIn?: (projectIdOrCwd: string | null) => void;
  title: string;
  configuration: HubConfiguration | null;
  configurationVersion: number;
  sessionsVersion: number;
  draft: string;
  files: UploadedFile[];
  uploading: boolean;
  uploadBusy: boolean;
  hasUnsent: boolean;
  uncertain: boolean;
  running: boolean;
  localDrafts: Array<{ sessionId: string; draft: ComposerDraft; cwd?: string | null }>;
  /** `label` names a conversation whose id is not a native session (a CLI room). */
  approvals: Array<
    import("../src/lib/botChats.js").MemberRequest & {
      id: string;
      asynchronous?: boolean;
      label?: string;
    }
  >;
  approvalCount: (sessionId: string) => number;
  approvalContent: React.ReactNode;
  workerNote?: string | null;
  replayNote?: string | null;
  error: string;
  clearError: () => void;
  setDraft: (text: string) => void;
  removeFile: (id: string) => void;
  selectSession: (id: string) => void | Promise<void>;
  newSession: () => void;
  /** Explicit Panel association: resolve only after the Host session is ready.
   * Rejections preserve the caller's previous Panel association. */
  selectPanelSession?: (id: string) => Promise<string>;
  /** Hosts without an empty-session creation protocol leave this unavailable. */
  newPanelSession?: () => Promise<string>;
  /** True only after the current draft has been accepted by the local sender. */
  compaction?: { available: boolean; pending: boolean; message?: string; submit: () => void };
  send: (options?: { modelTraceSource?: string; queue?: boolean; guideRunId?: string }) => boolean;
  stop: () => void;
  addFiles: (files: FileList | null) => void | Promise<void>;
  refreshSessions: () => void | Promise<void>;
  refreshConfiguration: () => void | Promise<void>;
  onAuthLost: () => void;
  /** Browser-safe controls for capabilities owned by the Desktop host. */
  renderSidebar?: (navigation: WorkbenchNavigation) => React.ReactNode;
  chatControls?: React.ReactNode;
  /** Session controls belong beside the input; transcript notices stay above history. */
  composerNotice?: React.ReactNode;
  composerControls?: React.ReactNode;
  modelSelector?: React.ReactNode;
  /** Reads a Host-issued reference in the currently selected history generation. */
  loadBrowserActivity?: (
    ids: string[],
  ) => Promise<import("../src/lib/browser-activity.js").BrowserActivityPage | null>;
  loadHistoryDetail?: HistoryDetailLoader;
  reloadHistory?: () => void;
  historyHasEarlier?: boolean;
  historyLoadingEarlier?: boolean;
  historyEarlierError?: string;
  loadEarlierHistory?: () => Promise<void>;
  goalActions?: React.ReactNode;
  loading?: boolean;
  loadingLabel?: string;
  /** Verified history transfer percentage; completion still belongs to the Host. */
  loadingProgress?: number;
  /** A blocked creation keeps the send gate closed, but must not animate forever. */
  loadingFailed?: boolean;
  /** Temporarily prevent submission while retaining an editable draft. */
  sendBlockedReason?: string;
  readOnly?: boolean;
  readOnlyNote?: string;
  /** Open one subagent of the current conversation (its parent-feed row). */
  openSubagent?: (agentId: string) => void;
  /** Entry to the conversation's subagent list, shown above the transcript. */
  subagentEntry?: React.ReactNode;
  /** An open subagent list/detail; replaces the conversation while shown. */
  subagentView?: React.ReactNode;
  /** An action that ends the read-only state (e.g. taking over a CLI session). */
  readOnlyAction?: React.ReactNode;
  attachmentAccept?: string;
  /** A host without the workspace API (cloud chat) may still accept composer attachments. */
  composerAttachments?: boolean;
  cameraAttachments?: boolean;
  unreadSessionIds?: ReadonlySet<string>;
  showTurnCounts?: boolean;
  accountName?: string;
  logout?: () => void;
  /** Host-owned pending turns. Absent when the Host cannot queue (send stays blocked while busy). */
  turnQueue?: WorkbenchTurnQueue;
  /** Compact conversation facts for the top bar (CLI kind, read-only, …). */
  statusBadges?: Array<{ label: string; tone?: "neutral" | "accent" | "warning" }>;
}

export interface WorkbenchTurnQueue {
  /** True when a message typed now would be queued behind the current turn. */
  canQueue: boolean;
  guideRunId?: string;
  guideQueued?: () => void;
  state?: MobileTurnQueueState;
  online: boolean;
  /** The composer's current permission choice, to label entries queued under another one. */
  currentPermissionMode?: string;
  move?: (id: string, to: number) => void;
  cancel: (entryId: string) => void;
  retry: (entryId: string) => void;
  resume: () => void;
  clear: () => void;
}
