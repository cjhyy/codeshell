import {
  PET_PERSONA_PRESETS,
  readPetPersonaSettings,
  type PetPersonaSettings,
  type PetPersonaId,
  type PetPersonaPreset,
} from "@cjhyy/code-shell-pet/protocol";
import type { DesktopHostClient } from "./desktop-host-client.js";
import type {
  PetLongTask,
  PetLongTaskControlAction,
  PetLongTaskControlRequest,
  PetLongTaskControlResult,
  PetLongTaskSnapshot,
} from "@cjhyy/code-shell-pet";
import type { PetChatAttachment } from "../shared/pet-chat-attachments";
import type {
  MimiBubbleOpenRequest,
  MimiPresencePatch,
  MimiPresenceSnapshot,
} from "../shared/mimi-presence";
import type { MimiCompanionAttention } from "../shared/mimi-companion";
import type {
  PetNoticeRuleUpdate,
  PetNoticeRuleUpdateResult,
  PetNoticesState,
  PetNoticeSystemRule,
  PetNoticeSystemRulePatch,
  PetSessionBellState,
} from "../shared/pet-notices";

export type { PetChatAttachment } from "../shared/pet-chat-attachments";
export type {
  PetNoticeChannel,
  PetNoticeRuleSummary,
  PetNoticeRuleUpdate,
  PetNoticeRuleUpdateResult,
  PetNoticesState,
  PetNoticeSystemRule,
  PetNoticeSystemRulePatch,
  PetNotificationSettingsView,
  PetSessionBellState,
} from "../shared/pet-notices";

export type {
  PetLongTask,
  PetLongTaskControlAction,
  PetLongTaskControlRequest,
  PetLongTaskControlResult,
  PetLongTaskSnapshot,
};

export type PetWorkerState = "active" | "reclaimed" | "disconnected" | "reconciling" | "unknown";

export interface PetDelegationReceipt {
  clientMessageId: string;
  task: string;
  workspacePath: string | null;
  sessionId: string;
  taskId?: string;
  reusedSession: boolean;
}

export interface PetDelegationReceiptGroup {
  originClientMessageId: string;
  delegations: PetDelegationReceipt[];
  createdAt: number;
}

export type PetChatEvent =
  | {
      kind: "user-submitted";
      clientMessageId: string;
      message: string;
      /** Attachments shown in the Mimi chat bubble; bytes remain on disk. */
      attachments?: PetChatAttachment[];
      createdAt: number;
      origin?: {
        channel: string;
        target: string;
        senderId: string;
        messageId?: string;
      };
    }
  | ({ kind: "delegation-started" } & PetDelegationReceiptGroup)
  | {
      kind: "transcript-updated";
      source: "long-task-closure";
      taskId: string;
      createdAt: number;
    }
  | {
      kind: "host-action-completed";
      clientMessageId: string;
      message: string;
      createdAt: number;
      /** The host receipt is the only user-facing truth for this turn. */
      replaceAssistant?: boolean;
      /** Channel shown in the separate delivery-status tip. */
      deliveryChannel?: string;
    };

export type PetSessionRunState = "dormant" | "idle" | "queued" | "running" | "terminal" | "unknown";

/** Complete, fail-closed locator for opening an external CLI transcript. */
export interface PetExternalSessionLocator {
  cli: "codex" | "claude";
  cwd: string;
  sessionId: string;
}

export interface PetSessionProjection {
  agentSessionId: string;
  title?: string;
  workspaceDisplayName?: string;
  runState: PetSessionRunState;
  phase?: "model" | "tool" | "waiting-decision" | "compacting" | "finalizing";
  summary?: string;
  queueDepth: number;
  lastActivityAt: number;
  pendingDecisionCount: number;
  completionKind?: "background_wait" | "goal_control_stop" | "limit_stop";
  runId?: string;
  clientMessageId?: string;
  terminal?: {
    status: "completed" | "failed" | "cancelled";
    at: number;
    runId?: string;
    clientMessageId?: string;
  };
  /** Present on sessions observed from an external CLI (Codex/Claude).
   * `agentSessionId` is the external session id; older/stale projections may
   * lack cwd, in which case renderers must keep the row read-only. */
  external?: { cli: "codex" | "claude"; cwd?: string };
  freshness: {
    source: "disk" | "live-snapshot" | "live-event" | "external-tail";
    observedAt: number;
    workerState: PetWorkerState;
  };
}

export interface PetPendingDecision {
  agentSessionId: string;
  requestId: string;
  routeGeneration?: number;
  workerGeneration: number;
  kind: "tool_approval" | "ask_user";
  title: string;
  toolName?: string;
  riskLevel?: "low" | "medium" | "high";
  createdAt: number;
  expiresAt?: number;
  status: "pending" | "resolved" | "expired" | "cancelled" | "owner-lost";
  terminalAt?: number;
}

/**
 * One topic-segment boundary surfaced to the Mimi chat UI: the client message
 * id of the first turn of a new segment plus the optional carryover brief
 * distilled from the segment that just closed. Rendered as a divider (+ an
 * optional read-only work-memory card) immediately before that message.
 *
 * NOTE: this is only populated once main can map a segment start to a chat
 * message id. The current work-memory store (Task 12) keeps a single active
 * segment keyed by time with no message-id association, so this array is
 * empty in practice; the renderer silently skips unmatched boundaries.
 */
export interface PetWorkMemorySegment {
  boundaryBeforeMessageId: string;
  brief?: string;
}

export interface PetWorkMemoryQuery {
  activeSegmentId: string | null;
  segments: PetWorkMemorySegment[];
}

export interface PetProjectionSnapshot {
  version: number;
  generation: number;
  workerState: PetWorkerState;
  sessions: PetSessionProjection[];
  pending: PetPendingDecision[];
  observedAt: number;
  /** Topic-segment boundaries for the Mimi chat stream (see PetWorkMemorySegment). */
  workMemorySegments?: PetWorkMemorySegment[];
}

export interface PetOpenSessionRequest {
  agentSessionId: string;
  snapshotVersion: number;
  generation: number;
  requestId?: string;
  routeGeneration?: number;
  /** When present, navigation targets the CC Room observer instead of the
   * internal CodeShell session resolver. */
  external?: PetExternalSessionLocator;
}

/** Open the Mimi chat with a draft in its composer. Never sent automatically. */
export interface PetChatPromptRequest {
  prompt: string;
}

export interface PetNavigationTarget {
  uiSessionId: string;
  engineSessionId: string;
  projectPath: string | null;
  title: string;
  updatedAt: number;
  origin: "desktop" | "automation";
  status?: "active" | "paused" | "completed" | "failed" | "cancelled";
}

export type PetOpenSessionResult =
  | { status: "not-found" }
  | { status: "archived"; pendingStatus?: "pending" | "resolved" }
  | {
      status: "ok" | "stale";
      target: PetNavigationTarget;
      pendingStatus?: "pending" | "resolved";
    };

export type PetDispatchCommand =
  | { type: "get_global_status" }
  | { type: "list_pending" }
  | { type: "stop_chat"; clientMessageId?: string }
  | { type: "open_session"; target: PetOpenSessionRequest }
  | {
      type: "chat";
      message: string;
      clientMessageId?: string;
      model?: string;
      preferredProjectPath?: string;
    };

export type PetDispatchResult =
  | {
      ok: false;
      code: "unsupported-in-phase-1" | "invalid-command" | "worker-error";
      message?: string;
    }
  | {
      ok: true;
      type: "global_status";
      version: number;
      generation: number;
      observedAt: number;
      workerState: PetWorkerState;
      petSessionId: string;
      runningCount: number;
      queuedCount: number;
      pendingCount: number;
      sessions: PetSessionProjection[];
      /** Main-held accepted inputs not yet settled; no attachment bytes or credentials. */
      chatInputs?: Array<{
        clientMessageId: string;
        message: string;
        attachments?: PetChatAttachment[];
        createdAt: number;
        pending: boolean;
      }>;
    }
  | { ok: true; type: "pending_list"; pending: PetPendingDecision[] }
  | { ok: true; type: "chat_stopped"; stopped: boolean }
  | { ok: true; type: "open_session"; result: PetOpenSessionResult }
  | {
      ok: true;
      type: "chat";
      petSessionId: string;
      result: unknown;
      contextCleared?: boolean;
      delegation?: PetDelegationReceipt;
      delegations?: PetDelegationReceipt[];
      delegationError?: string;
    };

export interface PetPeek {
  id: string;
  title: string;
  detail: string;
  receiptKeys: string[];
  action:
    | { type: "open_session"; target: PetOpenSessionRequest }
    | { type: "open_pet_pending"; count: number };
}

export interface PetAttentionSnapshot {
  surfaceablePendingCount: number;
}

export type PetAttentionEvent =
  | { kind: "count"; surfaceablePendingCount: number }
  | { kind: "peek"; peek: PetPeek }
  | { kind: "retire"; receiptKeys: string[] };

export interface PetWidgetPosition {
  x: number;
  y: number;
}

export interface PetWorkInboxSnapshot {
  revision: number;
  dismissedIds: string[];
}

export type PetWorkInboxUpdate =
  | { action: "add"; ids: string[] }
  | {
      action: "clear";
    };

/**
 * L2 disclosure payload: the newest assistant text of one work session, read
 * straight from its on-disk transcript (possibly truncated by main).
 */
export interface PetLatestSessionResult {
  text: string;
  truncated: boolean;
  timestamp?: number;
}

/**
 * One closure-reminder row: a very short follow-up line for a completed work
 * session, generated lazily by the aux model and cached. `text` is always
 * non-empty (no-value sessions are dropped upstream). `followUpId` is the same
 * opaque id exposed to Mimi's FollowUps tool, allowing a row action to select
 * the exact item even when titles are duplicated.
 */
export interface PetSessionSummaryRow {
  followUpId: string;
  kind?: "derived-session" | "registered";
  sessionId?: string;
  title: string;
  workspace?: string;
  terminalAt?: number;
  text: string;
  revision?: number;
  /** Next (or last fired) occurrence of a registered follow-up. */
  wakeAt?: number;
  /** 5-field cron of a repeating follow-up, in `timezone`. */
  recurrence?: string;
  /** Mimi's plain-language name of the recurrence ("工作日 09:00"); untrusted text. */
  scheduleLabel?: string;
  timezone?: string;
  intent?: "remind" | "resume";
  wakeState?: "scheduled" | "claimed" | "notified" | "launched" | "failed" | "unknown";
  wakeDetail?: string;
  status?: "open" | "completed" | "dismissed" | "cancelled";
}

/** One durable Mimi memory entry; editable from the UI and from Mimi's Memory tool. */
export interface PetMemoryEntry {
  id: string;
  text: string;
  source: "user" | "mimi" | "auto";
  createdAt: number;
  updatedAt: number;
  /** Present iff auto-extracted: the topic segment the fact was distilled from. */
  segmentId?: string;
}

/** One event-journal entry: a closed Mimi topic segment distilled to title + summary. */
export interface PetJournalEntry {
  id: string;
  segmentId: string;
  title: string;
  summary: string;
  startedAt: number;
  endedAt: number;
  messageCount: number;
  /** Transcript message-index window, for lazily loading the segment's原文. */
  range: { start: number; end: number };
}

/** One原文 turn of a Mimi segment, for the read-only transcript viewer. */
export interface PetSegmentMessage {
  role: "user" | "assistant";
  text: string;
}

interface PetProjectionEventBase {
  version: number;
  generation: number;
  observedAt: number;
}

export type PetProjectionEvent = PetProjectionEventBase &
  (
    | { kind: "session-upsert"; session: PetSessionProjection }
    | { kind: "session-remove"; sessionId: string }
    | { kind: "pending-upsert"; pending: PetPendingDecision }
    | { kind: "pending-remove"; sessionId: string; requestId: string }
    | { kind: "worker-state"; state: PetWorkerState }
    | { kind: "work-memory-segments"; segments: PetWorkMemorySegment[] }
    | { kind: "reset" }
  );

export interface PetPersonaEditorData {
  presets: Readonly<Record<PetPersonaId, PetPersonaPreset>>;
  settings: PetPersonaSettings;
}
export interface PetApi {
  /** Pure preset catalog and normalized persona settings for the settings form. */
  personaEditor?(personaSetting: unknown): PetPersonaEditorData;
  getSnapshot(): Promise<PetProjectionSnapshot>;
  getWorkMemory(): Promise<PetWorkMemoryQuery>;
  onProjectionEvent(listener: (event: PetProjectionEvent) => void): () => void;
  openSession(request: PetOpenSessionRequest): Promise<PetOpenSessionResult>;
  dispatch(command: PetDispatchCommand): Promise<PetDispatchResult>;
  onChatEvent?(listener: (event: PetChatEvent) => void): () => void;
  getAttentionSnapshot(): Promise<PetAttentionSnapshot>;
  onAttentionEvent(listener: (event: PetAttentionEvent) => void): () => void;
  setActiveSession(sessionId: string | null): Promise<{ ok: true }>;
  markAttentionReceipt(keys: string[], state: "seen" | "dismissed"): Promise<{ ok: true }>;
  getDismissedWorkItemIds(): Promise<PetWorkInboxSnapshot>;
  updateDismissedWorkItemIds(update: PetWorkInboxUpdate): Promise<PetWorkInboxSnapshot>;
  onDismissedWorkItemIdsChanged(listener: (snapshot: PetWorkInboxSnapshot) => void): () => void;
  getLongTasks?(): Promise<PetLongTaskSnapshot>;
  controlLongTask?(request: PetLongTaskControlRequest): Promise<PetLongTaskControlResult>;
  clearTerminalLongTasks?(): Promise<PetLongTaskSnapshot>;
  clearLongTask?(taskId: string): Promise<PetLongTaskSnapshot>;
  onLongTasksChanged?(listener: (snapshot: PetLongTaskSnapshot) => void): () => void;
  listMemories?(): Promise<PetMemoryEntry[]>;
  addMemory?(text: string): Promise<PetMemoryEntry>;
  updateMemory?(id: string, text: string): Promise<PetMemoryEntry>;
  removeMemory?(id: string): Promise<PetMemoryEntry>;
  onMemoriesChanged?(listener: (entries: PetMemoryEntry[]) => void): () => void;
  getLatestResult?(sessionId: string): Promise<PetLatestSessionResult | null>;
  getSummaries?(): Promise<PetSessionSummaryRow[]>;
  controlFollowUp?(
    request: import("../shared/pet-follow-up-control.js").PetFollowUpControlRequest,
  ): Promise<unknown>;
  onFollowUpsChanged?(listener: () => void): () => void;
  listJournal?(): Promise<PetJournalEntry[]>;
  onJournalChanged?(listener: (entries: PetJournalEntry[]) => void): () => void;
  getSegmentMessages?(range: { start: number; end: number }): Promise<PetSegmentMessage[]>;
  getMemoryAutoExtract?(): Promise<boolean>;
  setMemoryAutoExtract?(enabled: boolean): Promise<boolean>;
  archiveSession?(sessionId: string): Promise<{ ok: true }>;
  /** Claude Code / Codex sessions, read once per call (no watcher). */
  getRecentSessions?(params: {
    sinceDays: import("../shared/mimi-recent-sessions.js").MimiRecentRange;
  }): Promise<import("../shared/mimi-recent-sessions.js").MimiRecentSessionsSnapshot>;
  /** The last summary generated in this Host, or null. Never calls a model. */
  getRecentSummary?(): Promise<
    import("../shared/mimi-recent-sessions.js").MimiRecentSummary | null
  >;
  /** One background-model call over the rows the user is looking at. */
  generateRecentSummary?(
    rows: import("../shared/mimi-recent-sessions.js").MimiRecentSummaryRow[],
  ): Promise<import("../shared/mimi-recent-sessions.js").MimiRecentSummary | null>;
  /** Bound IM channels, the "every Session" rule and `pet.notifications` (defaults applied). */
  getNoticesState?(): Promise<PetNoticesState>;
  /** `available: false` for Mimi's own, external and unknown Sessions (the bell is hidden there). */
  getSessionBell?(sessionId: string): Promise<PetSessionBellState>;
  setSessionBell?(sessionId: string, on: boolean): Promise<PetSessionBellState>;
  setSystemNoticeRule?(patch: PetNoticeSystemRulePatch): Promise<PetNoticeSystemRule>;
  /** Pause, resume or cancel a rule from `getNoticesState().rules` (same channel as above). */
  updateNoticeRule?(request: PetNoticeRuleUpdate): Promise<PetNoticeRuleUpdateResult>;
  /** Notice rules or notification settings changed. */
  onNoticesChanged?(listener: () => void): () => void;
  getWidgetVisibility(): Promise<boolean>;
  setWidgetVisible(visible: boolean): Promise<{ ok: true }>;
  setWidgetSurface(mode: "collapsed" | "expanded"): Promise<{ ok: true }>;
  /** @deprecated Use setWidgetSurface to choose the widget's content surface. */
  setWidgetExpanded(expanded: boolean): Promise<{ ok: true }>;
  moveWidget(position: PetWidgetPosition): void;
  showWidgetContextMenu?(): void;
  openWidgetOverview(target?: PetOpenSessionRequest): Promise<{ ok: true }>;
  onWidgetOpenOverview(
    listener: (target?: PetOpenSessionRequest | PetChatPromptRequest) => void,
  ): () => void;
  onWidgetVisibilityChanged(listener: (visible: boolean) => void): () => void;
  /** Moving Mimi's bubble: main asks it to open a panel (or close with `null`). */
  onBubbleOpen?(listener: (request: MimiBubbleOpenRequest) => void): () => void;
  /** Moving Mimi's bubble: counts for the badge over the character. */
  reportBubbleAttention?(attention: MimiCompanionAttention): void;
  /** Moving Mimi's bubble: whether the mouse is over its visible content. */
  reportBubbleInteractive?(interactive: boolean): void;
  /** The single Mimi presence (one switch; docked or moving, never both). */
  getPresence?(): Promise<MimiPresenceSnapshot>;
  setPresence?(patch: MimiPresencePatch): Promise<MimiPresenceSnapshot>;
  previewPresence?(): Promise<MimiPresenceSnapshot>;
  retryPresence?(): Promise<MimiPresenceSnapshot>;
  onPresenceChanged?(listener: (snapshot: MimiPresenceSnapshot) => void): () => void;
}

export interface PetIpcRenderer {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
  send(channel: string, payload?: unknown): void;
  on(channel: string, listener: (event: unknown, payload: unknown) => void): unknown;
  removeListener(channel: string, listener: (event: unknown, payload: unknown) => void): unknown;
}

export function createPetApi(
  ipcRenderer: PetIpcRenderer,
  host?: Pick<DesktopHostClient, "readBusiness">,
): PetApi {
  // One rule-mutation channel carries the every-Session patch and listed-rule actions.
  const updateNoticeRule = (payload: PetNoticeSystemRulePatch | PetNoticeRuleUpdate) =>
    ipcRenderer.invoke("pet:notices:update-rule", payload);
  return {
    personaEditor: (personaSetting) => ({
      presets: PET_PERSONA_PRESETS,
      settings: readPetPersonaSettings(personaSetting),
    }),
    getSnapshot: () => {
      const fallback = () => ipcRenderer.invoke("pet:get-snapshot") as Promise<PetProjectionSnapshot>;
      return host ? host.readBusiness("mimi/projection", {}, fallback) : fallback();
    },
    getWorkMemory: () => {
      const fallback = () =>
        ipcRenderer.invoke("pet:get-work-memory") as Promise<PetWorkMemoryQuery>;
      return host ? host.readBusiness("mimi/workMemory", {}, fallback) : fallback();
    },
    openSession: (request) =>
      ipcRenderer.invoke("pet:open-session", request) as Promise<PetOpenSessionResult>,
    dispatch: (command) =>
      ipcRenderer.invoke("pet:dispatch", command) as Promise<PetDispatchResult>,
    onChatEvent: (listener) => {
      const handler = (_event: unknown, payload: unknown): void =>
        listener(payload as PetChatEvent);
      ipcRenderer.on("pet:chat-event", handler);
      return () => ipcRenderer.removeListener("pet:chat-event", handler);
    },
    onProjectionEvent: (listener) => {
      const handler = (_event: unknown, payload: unknown): void =>
        listener(payload as PetProjectionEvent);
      ipcRenderer.on("pet:projection-event", handler);
      return () => ipcRenderer.removeListener("pet:projection-event", handler);
    },
    getAttentionSnapshot: () =>
      ipcRenderer.invoke("pet:get-attention") as Promise<PetAttentionSnapshot>,
    onAttentionEvent: (listener) => {
      const handler = (_event: unknown, payload: unknown): void =>
        listener(payload as PetAttentionEvent);
      ipcRenderer.on("pet:attention-event", handler);
      return () => ipcRenderer.removeListener("pet:attention-event", handler);
    },
    setActiveSession: (sessionId) =>
      ipcRenderer.invoke("pet:set-active-session", sessionId) as Promise<{ ok: true }>,
    markAttentionReceipt: (keys, state) =>
      ipcRenderer.invoke("pet:attention-receipt", { keys, state }) as Promise<{ ok: true }>,
    getDismissedWorkItemIds: () => {
      const fallback = () =>
        ipcRenderer.invoke("pet:work-inbox-dismissed-get") as Promise<PetWorkInboxSnapshot>;
      return host ? host.readBusiness("mimi/workInbox", {}, fallback) : fallback();
    },
    updateDismissedWorkItemIds: (update) =>
      ipcRenderer.invoke(
        "pet:work-inbox-dismissed-update",
        update,
      ) as Promise<PetWorkInboxSnapshot>,
    onDismissedWorkItemIdsChanged: (listener) => {
      const handler = (_event: unknown, payload: unknown): void =>
        listener(payload as PetWorkInboxSnapshot);
      ipcRenderer.on("pet:work-inbox-dismissed-changed", handler);
      return () => ipcRenderer.removeListener("pet:work-inbox-dismissed-changed", handler);
    },
    getLongTasks: () => {
      const fallback=()=>ipcRenderer.invoke("pet:long-tasks-get") as Promise<PetLongTaskSnapshot>;
      return host ? host.readBusiness("mimi/longTasks",{},fallback):fallback();
    },
    controlLongTask: (request) =>
      ipcRenderer.invoke("pet:long-task-control", request) as Promise<PetLongTaskControlResult>,
    clearTerminalLongTasks: () =>
      ipcRenderer.invoke("pet:long-tasks-clear-terminal") as Promise<PetLongTaskSnapshot>,
    clearLongTask: (taskId) =>
      ipcRenderer.invoke("pet:long-task-clear", { taskId }) as Promise<PetLongTaskSnapshot>,
    onLongTasksChanged: (listener) => {
      const handler = (_event: unknown, payload: unknown): void =>
        listener(payload as PetLongTaskSnapshot);
      ipcRenderer.on("pet:long-tasks-changed", handler);
      return () => ipcRenderer.removeListener("pet:long-tasks-changed", handler);
    },
    listMemories: () => {
      const fallback = () => ipcRenderer.invoke("pet:memories-get") as Promise<PetMemoryEntry[]>;
      return host ? host.readBusiness("mimi/memories", {}, fallback) : fallback();
    },
    addMemory: (text) => ipcRenderer.invoke("pet:memory-add", text) as Promise<PetMemoryEntry>,
    updateMemory: (id, text) =>
      ipcRenderer.invoke("pet:memory-update", { id, text }) as Promise<PetMemoryEntry>,
    removeMemory: (id) => ipcRenderer.invoke("pet:memory-remove", id) as Promise<PetMemoryEntry>,
    onMemoriesChanged: (listener) => {
      const handler = (_event: unknown, payload: unknown): void =>
        listener(payload as PetMemoryEntry[]);
      ipcRenderer.on("pet:memories-changed", handler);
      return () => ipcRenderer.removeListener("pet:memories-changed", handler);
    },
    getLatestResult: (sessionId) =>
      ipcRenderer.invoke(
        "pet:session-latest-result",
        sessionId,
      ) as Promise<PetLatestSessionResult | null>,
    getSummaries: () => ipcRenderer.invoke("pet:summaries-get") as Promise<PetSessionSummaryRow[]>,
    controlFollowUp: (request) => ipcRenderer.invoke("pet:follow-up-control", request),
    onFollowUpsChanged: (listener) => {
      const handler = (): void => listener();
      ipcRenderer.on("pet:follow-ups-changed", handler);
      return () => ipcRenderer.removeListener("pet:follow-ups-changed", handler);
    },
    listJournal: () => {
      const fallback = () => ipcRenderer.invoke("pet:journal-get") as Promise<PetJournalEntry[]>;
      return host ? host.readBusiness("mimi/journal", {}, fallback) : fallback();
    },
    onJournalChanged: (listener) => {
      const handler = (_event: unknown, payload: unknown): void =>
        listener(payload as PetJournalEntry[]);
      ipcRenderer.on("pet:journal-changed", handler);
      return () => ipcRenderer.removeListener("pet:journal-changed", handler);
    },
    getSegmentMessages: (range) => {
      const fallback = () =>
        ipcRenderer.invoke("pet:segment-transcript", range) as Promise<PetSegmentMessage[]>;
      return host ? host.readBusiness("mimi/segmentMessages", range, fallback) : fallback();
    },
    getMemoryAutoExtract: () =>
      (ipcRenderer.invoke("pet:prefs-get") as Promise<{ autoExtract: boolean }>).then(
        (prefs) => prefs.autoExtract,
      ),
    setMemoryAutoExtract: (enabled) =>
      ipcRenderer.invoke("pet:prefs-set-auto-extract", enabled) as Promise<boolean>,
    archiveSession: (sessionId) =>
      ipcRenderer.invoke("pet:session-archive", sessionId) as Promise<{ ok: true }>,
    getRecentSessions: (params) =>
      host
        ? host.readBusiness("mimi/recentSessions", params)
        : Promise.reject(new Error("Desktop Host unavailable")),
    getRecentSummary: () =>
      host
        ? host.readBusiness("mimi/recentSummary", { generate: false })
        : Promise.reject(new Error("Desktop Host unavailable")),
    generateRecentSummary: (rows) =>
      host
        ? host.readBusiness("mimi/recentSummary", { generate: true, rows })
        : Promise.reject(new Error("Desktop Host unavailable")),
    getNoticesState: () => ipcRenderer.invoke("pet:notices:get-state") as Promise<PetNoticesState>,
    getSessionBell: (sessionId) =>
      ipcRenderer.invoke("pet:notices:session-bell", sessionId) as Promise<PetSessionBellState>,
    setSessionBell: (sessionId, on) =>
      ipcRenderer.invoke("pet:notices:set-session-bell", {
        sessionId,
        on,
      }) as Promise<PetSessionBellState>,
    setSystemNoticeRule: (patch) => updateNoticeRule(patch) as Promise<PetNoticeSystemRule>,
    updateNoticeRule: (request) => updateNoticeRule(request) as Promise<PetNoticeRuleUpdateResult>,
    onNoticesChanged: (listener) => {
      const handler = (): void => listener();
      ipcRenderer.on("pet:notices:changed", handler);
      return () => ipcRenderer.removeListener("pet:notices:changed", handler);
    },
    getWidgetVisibility: () => ipcRenderer.invoke("pet:widget-visible-get") as Promise<boolean>,
    setWidgetVisible: (visible) =>
      ipcRenderer.invoke("pet:widget-visible", visible) as Promise<{ ok: true }>,
    setWidgetSurface: (mode) =>
      ipcRenderer.invoke("pet:widget-surface", mode) as Promise<{ ok: true }>,
    setWidgetExpanded: (expanded) =>
      ipcRenderer.invoke("pet:widget-expanded", expanded) as Promise<{ ok: true }>,
    moveWidget: (position) => ipcRenderer.send("pet:widget-move", position),
    showWidgetContextMenu: () => ipcRenderer.send("pet:widget-context-menu"),
    openWidgetOverview: (target) =>
      ipcRenderer.invoke("pet:widget-open-overview", target) as Promise<{ ok: true }>,
    onWidgetOpenOverview: (listener) => {
      const handler = (_event: unknown, target: unknown): void => {
        const prompt = (target as { prompt?: unknown } | undefined)?.prompt;
        if (typeof prompt === "string") {
          if (prompt.trim()) listener({ prompt: prompt.slice(0, 500) });
          return;
        }
        listener(target as PetOpenSessionRequest | undefined);
      };
      ipcRenderer.on("pet:widget-open-overview", handler);
      return () => ipcRenderer.removeListener("pet:widget-open-overview", handler);
    },
    onBubbleOpen: (listener) => {
      const handler = (_event: unknown, payload: unknown): void => {
        const request = payload as
          | { panel?: unknown; prompt?: unknown; send?: unknown }
          | undefined;
        const panel = request?.panel;
        if (panel !== null && panel !== "chat" && panel !== "activity") return;
        const prompt = typeof request?.prompt === "string" ? request.prompt.slice(0, 500) : "";
        listener({
          panel,
          ...(prompt.trim() ? { prompt, ...(request?.send === true ? { send: true } : {}) } : {}),
        });
      };
      ipcRenderer.on("pet:bubble-open", handler);
      return () => ipcRenderer.removeListener("pet:bubble-open", handler);
    },
    reportBubbleAttention: (attention) => ipcRenderer.send("pet:bubble-attention", attention),
    reportBubbleInteractive: (interactive) =>
      ipcRenderer.send("pet:bubble-interactive", interactive),
    onWidgetVisibilityChanged: (listener) => {
      const handler = (_event: unknown, visible: unknown): void => {
        if (typeof visible === "boolean") listener(visible);
      };
      ipcRenderer.on("pet:widget-visibility-changed", handler);
      return () => ipcRenderer.removeListener("pet:widget-visibility-changed", handler);
    },
    getPresence: () => ipcRenderer.invoke("mimi:presence-get") as Promise<MimiPresenceSnapshot>,
    setPresence: (patch) =>
      ipcRenderer.invoke("mimi:presence-set", patch) as Promise<MimiPresenceSnapshot>,
    previewPresence: () =>
      ipcRenderer.invoke("mimi:presence-preview") as Promise<MimiPresenceSnapshot>,
    retryPresence: () => ipcRenderer.invoke("mimi:presence-retry") as Promise<MimiPresenceSnapshot>,
    onPresenceChanged: (listener) => {
      const handler = (_event: unknown, snapshot: unknown): void => {
        if (
          snapshot &&
          typeof snapshot === "object" &&
          typeof (snapshot as MimiPresenceSnapshot).visible === "boolean"
        )
          listener(snapshot as MimiPresenceSnapshot);
      };
      ipcRenderer.on("mimi:presence-changed", handler);
      return () => ipcRenderer.removeListener("mimi:presence-changed", handler);
    },
  };
}
