/**
 * Mobile remote wire-protocol DTOs (pairing / rooms / attachments / CC rooms).
 * Moved here from @cjhyy/code-shell-server so that client packages (web) can
 * consume the protocol contract without depending on the server implementation
 * package — this file must stay pure types (no runtime code).
 */
import type { PermissionMode as CorePermissionMode } from "../types.js";
export type * from "./mobile-history-view-types.js";

/** Permission modes supported by the mobile remote wire protocol. */
export type MobileRemotePermissionMode = Extract<
  CorePermissionMode,
  "default" | "acceptEdits" | "bypassPermissions"
>;

type PermissionMode = MobileRemotePermissionMode;

export interface TrustedDevice {
  id: string;
  name: string;
  secretHash: string;
  pushRevision?: string;
  pushOptedIn?: boolean;
  pushSubscription?: { handle: string; expiresAt: number };
  createdAt: number;
  lastSeenAt?: number;
  revokedAt?: number;
}

export interface TrustedDevicePublic {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt?: number;
  revokedAt?: number;
}

export interface PairingToken {
  value: string;
  expiresAt: number;
}

/** Where a remembered permission grant applies (mirrors desktop approve). */
export type ApprovalScope = "once" | "session" | "project";
/** Path breadth for a remembered grant (path-scoped tools only). */
export type ApprovalPathScope = "file" | "dir" | "tool";
/** Mirror of core DiscoveredSession (mobile-remote can't import core). */
export interface CcDiscoveredSession {
  sessionId: string;
  /** External CLI's authoritative cwd. Older hosts may omit it. */
  cwd?: string;
  firstMessage: string;
  /** The transcript's mtime: the list's order. Moves on CLI bookkeeping writes too. */
  lastModified: number;
  /** Claude Code: when the last message was written. Show this as the activity time. */
  lastMessageAt?: number;
  /** Omitted when bounded discovery cannot establish the full message count. */
  messageCount?: number;
}

/** Mirror of core HistoryMessage. */
export interface CcHistoryMessage {
  role: "user" | "assistant";
  text: string;
  tools?: {
    /** Transcript tool_use id, so a live result after the snapshot seals the card. */
    id?: string;
    name: string;
    summary: string;
    args?: Record<string, unknown>;
    /** Present once the transcript holds the matching tool_result. */
    result?: string;
    isError?: boolean;
  }[];
  ts?: number;
}

/** Mirror of cc-room ApprovalDecision. `answer` carries the user's
 *  AskUserQuestion choice (string; multiSelect joins labels with ", "). */
export type CcApprovalDecision =
  | {
      behavior: "allow";
      updatedInput?: unknown;
      answer?: string;
      /** AskUserQuestion with several questions: answer text keyed by question text. */
      answers?: Record<string, string>;
    }
  | { behavior: "deny"; message: string };

export interface MobilePermissionModeSnapshotEntry {
  sessionId: string;
  mode: PermissionMode;
}

export interface MobileProjectMeta {
  id?: string;
  path: string;
  name: string;
  addedAt?: number;
  pinned?: boolean;
  /** Host canonical-key comparison policy; never inferred from the browser OS.
   * Older Hosts omit this, so unknown POSIX paths must remain case-sensitive. */
  pathCaseSensitive?: boolean;
  roots?: Array<{ id: string; path: string; name: string; role: "primary" | "secondary" }>;
  primaryRootId?: string;
}

export type MobileImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface MobileImageBase {
  clientId: string;
  name: string;
  mime: MobileImageMime;
  size: number;
}

export type MobileImageAttachment =
  | (MobileImageBase & { transport: "inline"; dataUrl: string })
  | (MobileImageBase & { transport: "upload"; uploadId: string });

export interface MobileAttachmentSummary extends Omit<MobileImageBase, "mime"> {
  mime: string;
}

/** Inline payloads are legacy raster images. Other files use device-bound upload tickets. */
export type MobileAttachment =
  | (MobileImageBase & { transport: "inline"; dataUrl: string })
  | (MobileAttachmentSummary & { transport: "upload"; uploadId: string });

export interface BrowserActivityPage {
  title: string;
  url: string;
  /** JPEG, available only to the owning desktop or a paired viewer. */
  thumbnail?: string;
}

/** Opaque revisions bind Host discovery to the selected viewer and workspace. */
export type MobileComposerTarget =
  | { kind: "work"; id: string }
  | { kind: "claude-code" | "codex"; id: string; sessionId: string };
export type MobileComposerApproval = {
  current: PermissionMode;
  revision: string;
  options: Array<{
    value: PermissionMode;
    label: string;
    description: string;
    risk: "normal" | "elevated" | "high";
  }>;
};
export type MobileCommandIntent = { name: string; revision: string };
/** Only the authenticated, selected work session can issue an input revision. */
export type MobileGoalInput = { revision: string } & (
  | { action: "create" }
  | { action: "continue" | "replace"; expectedGoalId: string; expectedRevision: number }
);
export type MobileTurnModel = {
  id: string;
  revision: string;
  effort: import("../llm/capabilities/types.js").ReasoningEffort;
};
export type MobileComposerCatalog = {
  goalInput?: {
    runtime: "native" | "external";
    revision: string;
    current: { objective: string; goalId: string; revision: number; paused: boolean } | null;
  };
  models?: Array<
    Pick<MobileTurnModel, "id" | "revision"> & {
      label: string;
      efforts: MobileTurnModel["effort"][];
      /** Only an explicit setting on the session's verified connection. */
      sessionEffort?: MobileTurnModel["effort"];
    }
  >;
  target: MobileComposerTarget;
  approval?: MobileComposerApproval;
  commands?: Array<{
    command: string;
    name: string;
    description: string;
    source: string;
    revision: string;
  }>;
};

export type MobileClientEvent =
  | {
      type: "composer.setMode";
      requestId: string;
      target: MobileComposerTarget;
      revision: string;
      mode: PermissionMode;
      confirmed?: true;
    }
  | { type: "composer.read"; requestId: string; target: MobileComposerTarget }
  | {
      type: "session.v2.read";
      requestId: string;
      method: import("./session-v2.js").MobileSessionReadMethod;
      params: Record<string, unknown>;
    }
  | {
      type: "push.set";
      requestId: string;
      refresh?: true;
      registration: { platform: "ios" | "android"; token: string } | null;
    }
  | { type: "auth.device"; deviceId: string; secretHash: string }
  | { type: "pair.complete"; token: string; name: string; secretHash: string }
  | {
      type: "chat.send";
      /** Explicit external-runtime selection, scoped to this submission. */
      modelKey?: string;
      /** Configured text connection, resolved by the Host for this Session only. */
      nativeConnectionId?: string;
      /** Observation source label only; no storage or workspace authority. */
      modelTraceSource?: string;
      /** The permission choice displayed when this submission was made. */
      permissionMode?: PermissionMode;
      text: string;
      sessionId?: string;
      clientMessageId?: string;
      attachments?: MobileAttachment[];
      /** turnQueue capability: admit behind the current turn in the Host FIFO. */
      queue?: true;
    }
  | {
      type: "attachment.upload.begin";
      roomInput?: { roomId: string; sessionId?: string; inputId: string };
      clientId: string;
      name: string;
      mime: string;
      size: number;
    }
  | {
      type: "session.select";
      sessionId: string;
      recoveryId?: string;
      /** Opt in to scoped, actionable external Goal consent for this selection. */
      goalConsentId?: string;
    }
  | { type: "session.recovery.cancel" }
  | {
      type: "session.historyView";
      sessionId: string;
      recoveryId: string;
      requestId: string;
      before?: string;
    }
  | {
      type: "session.historyDetail";
      sessionId: string;
      recoveryId: string;
      requestId: string;
      ref: string;
      cursor?: string;
    }
  | {
      type: "session.browserActivity";
      sessionId: string;
      recoveryId: string;
      requestId: string;
      ids: string[];
    }
  | { type: "session.outputRecovery.plan"; sessionId: string; requestId: string }
  | {
      type: "session.outputRecovery.apply";
      sessionId: string;
      requestId: string;
      planId: string;
      acceptHistoricalGap: true;
    }
  | ({
      type: "session.legacyBase";
      sessionId: string;
      recoveryId: string;
      requestId: string;
    } & ({ throughEventId: string; cursor?: never } | { cursor: string; throughEventId?: never }))
  | {
      type: "session.outputJournal";
      sessionId: string;
      recoveryId: string;
      requestId: string;
      after?: string;
      through?: string;
      /** Opt-in token-dense pages; the existing 1 MiB byte bound still applies. */
      maxFrames?: number;
      /** historyView capability: capture the actual Main snapshot before freezing a suffix. */
      frozenSnapshot?: true;
    }
  | {
      type: "session.create";
      inheritDesktopPermission?: true;
      /** Explicit fresh-session intent, including the initial default. */
      permissionMode?: PermissionMode;
      /** Optional browser request correlation; echoed with the creation acknowledgement. */
      clientRequestId?: string;
      /** Stable V2 project identity. null explicitly selects the no-repo workspace. */
      projectId?: string | null;
      /** Stable V2 root identity. Omit to use the project's current primary root. */
      rootId?: string;
      /** Legacy client compatibility only; Main validates it against mounted roots. */
      cwd?: string | null;
      name?: string;
    }
  | { type: "run.stop"; sessionId?: string }
  // Approval — full desktop parity: deny reason, AskUser answer, remembered
  // scope (once/session/project) + path scope (file/dir/tool).
  | {
      type: "approval.respond";
      approvalId: string;
      decision: "approve" | "reject";
      sessionId?: string;
      connectionId?: string;
      generation?: number;
      reason?: string;
      answer?: string;
      scope?: ApprovalScope;
      pathScope?: ApprovalPathScope;
    }
  // Keep a model question open past its auto-resolve deadline (一直等).
  | {
      type: "approval.keepWaiting";
      approvalId: string;
      sessionId?: string;
      connectionId?: string;
      generation?: number;
    }
  // ── Sessions: see every desktop session, open its history, drive it ──────
  | {
      type: "session.list";
      legacyOnly?: true;
      requestId?: string;
      cursor?: string;
      /** Listing filter only: selected project roots, including descendant workspaces. */
      cwds?: string[];
    }
  | { type: "session.history"; sessionId: string }
  // ── Subagents (read-only; Desktop's subagent panel data) ─────────────────
  /** Direct children of a Session the device may read; one bounded page. */
  | { type: "session.subagents"; requestId: string; sessionId: string; cursor?: string }
  /** One child's folded transcript; `parentSessionId` scopes the authority. */
  | {
      type: "session.subagentTranscript";
      requestId: string;
      parentSessionId: string;
      sessionId: string;
    }
  | ({
      type: "session.subagentControl";
      requestId: string;
      parentSessionId: string;
      sessionId: string;
      attempt: string;
    } & ({ action: "stop" } | { action: "guide"; prompt: string }))
  | {
      type: "session.sync";
      sessionId: string;
      sinceSeq?: number;
      /** Main lifetime paired with sinceSeq; omitted by legacy clients. */
      epoch?: string;
    }
  // ── Capability controls ──────────────────────────────────────────────────
  | { type: "permission.setMode"; sessionId?: string; mode: PermissionMode }
  | { type: "model.set"; model: string }
  | { type: "runtime.models"; sessionId?: string; requestId?: string }
  | {
      type: "goal.extend";
      requestId?: string;
      sessionId: string;
      addTurns?: number;
      addTokenBudget?: number;
      addTimeBudgetMs?: number;
      addStopBlocks?: number;
    }
  | { type: "goal.get"; sessionId: string; requestId: string }
  | {
      type: "goal.consent.reply";
      sessionId: string;
      selectionId: string;
      requestId: string;
      goalId: string;
      revision: number;
      decision: "agree" | "disagree";
    }
  | {
      type: "goal.update";
      sessionId: string;
      requestId: string;
      paused: false;
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      type: "goal.clear";
      sessionId: string;
      requestId?: string;
      expectedGoalId?: string;
      expectedRevision?: number;
    }
  // ── Rooms (resident external-agent sessions) ──────────────────────────
  | { type: "room.list"; includePendingApprovals?: boolean }
  | { type: "ccRoom.inspectApproval"; roomId: string; requestId: string; readId: string }
  | { type: "room.projects" }
  | {
      type: "room.create";
      name?: string;
      cwd: string;
      kind?: "claude-code" | "codex";
      permissionMode?: "default" | "acceptEdits" | "bypassPermissions";
      /** Client correlation id (roomCreate capability), echoed on this
       * create's room.opened / room.error. Never an authorization input. */
      requestId?: string;
    }
  | { type: "room.open"; roomId: string }
  | { type: "room.close"; roomId: string }
  | {
      /** Read-only ownership probe. A receipt lookup never submits the supplied intent. */
      type: "room.check";
      requestId: string;
      roomId: string;
      sessionId?: string;
      input?: { clientMessageId: string; text: string; attachments?: MobileAttachment[] };
    }
  | {
      type: "room.send";
      expectedSessionId?: string;
      roomId: string;
      text: string;
      clientMessageId?: string;
      attachments?: MobileAttachment[];
      /** turnQueue capability: admit behind the current turn in the Host FIFO. */
      queue?: true;
    }
  | {
      type: "room.history";
      roomId: string;
      sinceSeq?: number;
      page?: boolean;
      cursor?: string;
      limit?: number;
      requestId?: string;
    }
  /** One bounded chunk of a room tool result referenced by a message's `detail`. */
  | {
      type: "room.itemDetail";
      roomId: string;
      detailId: string;
      toolId: string;
      /** `text`, or the index of a file's diff in `detail.files`. */
      part: "text" | number;
      /** UTF-8 byte offset from a previous chunk's `nextOffset`; 0 to start. */
      offset?: number;
      requestId: string;
    }
  // ── CC Room (external claude CLI / codex sessions, per-project) ───────
  //   `kind` selects which CLI to probe/list/open/read (defaults to
  //   "claude-code" when absent, so older phone clients keep working).
  | { type: "ccRoom.probe"; force?: boolean; kind?: "claude-code" | "codex" }
  | { type: "ccRoom.listSessions"; cwd: string; kind?: "claude-code" | "codex"; all?: boolean }
  | {
      type: "ccRoom.openSession";
      /** Required for model changes: bind the exact already-open room. */
      roomId?: string;
      /** Omitted preserves the selection; null restores the CLI default.
       * When present, changes only the model and preserves the Host's current mode. */
      modelKey?: string | null;
      sessionId: string;
      cwd: string;
      /** Omitted: the Host keeps the room's current mode, or for a session no
       * room holds yet, the mode the CLI itself last ran it in. */
      mode?: PermissionMode;
      kind?: "claude-code" | "codex";
      /** Client correlation id, echoed on ccRoom.opened / room.error and on a
       * Host mode-approval card for this open. Never an authorization input. */
      requestId?: string;
      /** Open for viewing: never starts or restarts the CLI. A dormant room
       * stays "idle" until the first send / mode or model switch / takeover. */
      view?: boolean;
      /** Subscribe this viewer to the transcript in the same round trip:
       * ccRoom.opened then carries `transcript` (no ccRoom.subscribeTranscript). */
      transcriptLimit?: number;
    }
  | {
      type: "ccRoom.subscribeTranscript";
      roomId: string;
      sessionId: string;
      cwd: string;
      limit: number;
      kind?: "claude-code" | "codex";
    }
  | { type: "ccRoom.unsubscribeTranscript"; roomId: string }
  | {
      type: "ccRoom.readHistory";
      cwd: string;
      sessionId: string;
      limit: number;
      kind?: "claude-code" | "codex";
      /** Page backwards: messages before this index of the parsed transcript
       * (a previous reply's startIndex). Omitted reads the latest messages. */
      before?: number;
    }
  | {
      /** Take over an observe-only CLI session (the Desktop "继续对话 / 接管"
       * action): the Host starts its own process in the default mode. Replied
       * with ccRoom.opened or room.error, both echoing requestId. */
      type: "ccRoom.takeOver";
      roomId: string;
      sessionId: string;
      cwd: string;
      kind: "claude-code" | "codex";
      requestId: string;
    }
  | {
      type: "ccRoom.respondApproval";
      roomId: string;
      requestId: string;
      decision: CcApprovalDecision;
    }
  // ── Shared Desktop terminals (off until the Desktop owner allows it) ──
  | { type: "terminal.list" }
  | {
      type: "terminal.open";
      requestId: string;
      /** Attach to this running terminal; omit to start a new one. */
      terminalId?: string;
      /** New terminals start in this project's primary root (Desktop home when omitted). */
      projectId?: string;
      cols: number;
      rows: number;
    }
  | {
      type: "terminal.input";
      terminalId: string;
      data: string;
      /** xterm's automatic answer to a terminal query, not a keystroke. */
      reply?: true;
    }
  | { type: "terminal.resize"; terminalId: string; cols: number; rows: number }
  | { type: "terminal.detach"; terminalId: string }
  | { type: "terminal.kill"; terminalId: string }
  // ── Host-owned pending turn queue (turnQueue capability) ──────────────
  | { type: "queue.sync"; target: MobileTurnQueueTarget }
  | { type: "queue.cancel"; target: MobileTurnQueueTarget; entryId: string }
  | { type: "queue.clear"; target: MobileTurnQueueTarget }
  | { type: "queue.resume"; target: MobileTurnQueueTarget }
  | { type: "queue.retry"; target: MobileTurnQueueTarget; entryId: string };

/** The exact conversation a queued turn belongs to; never the viewer's current selection. */
export type MobileTurnQueueTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "room"; roomId: string };

/**
 * queued: waiting behind the current turn. dispatching: handed to the original
 * submit path, awaiting admission. waiting: the submitting device must be
 * online (and, for Sessions, selected on it) before the turn may run. failed:
 * rejected before execution, retryable. uncertain: admission was not
 * confirmed; it is never retried automatically.
 */
export type MobileTurnQueueEntryStatus =
  | "queued"
  | "dispatching"
  | "waiting"
  | "failed"
  | "draft"
  | "uncertain";

export interface MobileTurnQueueEntry {
  id: string;
  clientMessageId: string;
  text: string;
  attachments: MobileAttachmentSummary[];
  status: MobileTurnQueueEntryStatus;
  message?: string;
  createdAt: number;
  /** True only for recipients on the submitting device. */
  ownDevice: boolean;
  /** Configuration snapshot captured when the turn was queued. */
  permissionMode?: PermissionMode;
  modelKey?: string;
  nativeConnectionId?: string;
}

export interface MobileTurnQueueState {
  target: MobileTurnQueueTarget;
  /** Host process lifetime; a different value means a restarted Host. */
  epoch: string;
  revision: number;
  /** stopped: the user stopped the current turn. failed/uncertain: the head did not run. */
  paused?: "stopped" | "failed" | "uncertain";
  entries: MobileTurnQueueEntry[];
}

/** Atomic transcript backlog + live subscription of one CLI room view. */
export interface CcTranscriptSnapshot {
  active: boolean;
  messages: CcHistoryMessage[];
  hasMore: boolean;
  totalCount: number;
  /** Transcript index of messages[0] (pages back via ccRoom.readHistory.before). */
  startIndex?: number;
  roomCursor: number;
  /** Host notices, refused turns and verified attachment rows, in room sequence order. */
  roomActivity?: {
    seq: number;
    ts: number;
    from: "user" | "system";
    type: "text" | "error" | "status";
    text?: string;
    summary?: string;
    reason?: "thread_occupied";
    attachments?: Array<
      import("./mobile-history-view-types.js").MobileHistoryAttachment & { path: string }
    >;
  }[];
}

export type MobileServerEvent =
  | {
      type: "session.v2.notification";
      method: "session-v2/session/upserted" | "session-v2/session/removed" | "host/streamResync";
      params: Record<string, unknown>;
    }
  | { type: "composer.result"; requestId: string; catalog: MobileComposerCatalog; error?: string }
  | ({
      type: "session.v2.reply";
      requestId: string;
    } & import("./session-v2.js").MobileSessionReadReply)
  | { type: "push.state"; requestId: string; state: "enabled" | "disabled" | "failed" }
  | {
      type: "session.historyView";
      sessionId: string;
      recoveryId: string;
      requestId: string;
      result: import("./mobile-history-view-types.js").MobileHistoryViewResult;
    }
  | {
      type: "session.historyDetail";
      sessionId: string;
      recoveryId: string;
      requestId: string;
      result: import("./mobile-history-view-types.js").MobileHistoryDetailResult;
    }
  | {
      type: "session.browserActivity";
      sessionId: string;
      recoveryId: string;
      requestId: string;
      page: BrowserActivityPage | null;
    }
  | {
      type: "auth.ok";
      host?: { environmentId: string; name: string };
      /** Durable session service identity, offered only by the authenticated Host. */
      sessionReadHostId?: string;
      workAttachmentUploads?: 1;
      workFilePreview?: 1;
      device: TrustedDevicePublic;
      capabilities?: {
        fileAttachments?: 1;
        composer?: 1;
        roomRecovery?: 1;
        nativeModelSelection?: 1;
        ccRoomModelSelection?: 1;
        mobilePush?: { enabled: boolean };
        outputJournal?: 1;
        legacyBasePages?: 1;
        outputJournalPageFrames?: 2048;
        historyView?: 1;
        browserActivity?: 1;
        turnQueue?: 1;
        goalControls?: 1;
        externalGoalConsent?: 1;
        /** room.create echoes requestId on its room.opened / room.error. */
        roomCreate?: 1;
      };
    }
  | { type: "auth.failed"; message: string }
  | ({ type: "queue.state" } & MobileTurnQueueState)
  | {
      /** Admitted to the Host FIFO; it has not run yet. */
      type: "chat.queued";
      target: MobileTurnQueueTarget;
      clientMessageId: string;
      entryId: string;
      position: number;
    }
  | {
      type: "queue.error";
      target: MobileTurnQueueTarget;
      entryId?: string;
      clientMessageId?: string;
      message: string;
    }
  | {
      type: "pair.ok";
      device: TrustedDevicePublic;
      capabilities?: {
        fileAttachments?: 1;
        composer?: 1;
        roomRecovery?: 1;
        nativeModelSelection?: 1;
        ccRoomModelSelection?: 1;
        mobilePush?: { enabled: boolean };
        outputJournal?: 1;
        legacyBasePages?: 1;
        outputJournalPageFrames?: 2048;
        historyView?: 1;
        browserActivity?: 1;
        turnQueue?: 1;
        goalControls?: 1;
        externalGoalConsent?: 1;
        /** room.create echoes requestId on its room.opened / room.error. */
        roomCreate?: 1;
      };
    }
  | { type: "pair.failed"; message: string }
  | {
      type: "chat.accepted";
      modelKey?: string;
      nativeConnectionId?: string;
      clientRequestId?: string;
      sessionId?: string;
      cwd?: string | null;
      projectId?: string | null;
      rootId?: string;
      clientMessageId?: string;
      attachments?: MobileAttachmentSummary[];
    }
  | {
      type: "room.checked";
      requestId: string;
      roomId: string;
      sessionId?: string;
      writer: "occupied" | "busy" | "clear" | "unknown";
      diagnostic?: string;
      clientMessageId?: string;
      delivery?: "accepted" | "unknown";
    }
  | { type: "room.accepted"; roomId: string; clientMessageId: string }
  | {
      /** Admission was not confirmed; retry the same intent with this ID. */
      type: "chat.uncertain";
      sessionId: string;
      clientMessageId: string;
      message: string;
    }
  | {
      type: "attachment.upload.ready";
      clientId: string;
      uploadId: string;
      putUrl: string;
      expiresAt: number;
    }
  | { type: "attachment.upload.failed"; clientId: string; message: string }
  | {
      type: "approval.request";
      approvalId: string;
      title: string;
      risk: "low" | "medium" | "high";
      body: string;
    }
  | {
      type: "approval.resolved";
      approvalId: string;
      sessionId?: string;
      connectionId?: string;
      generation?: number;
      approved?: boolean;
      answer?: string;
    }
  | {
      type: "error";
      message: string;
      clientMessageId?: string;
      clientRequestId?: string;
      approvalId?: string;
      /** A failed 一直等: the question is unchanged, unlike a lost `approvalId` decision. */
      keepWaitingApprovalId?: string;
    }
  | {
      type: "session.outputRecovery.plan";
      sessionId: string;
      requestId: string;
      result: import("./output-history-recovery-types.js").OutputHistoryRecoveryPlan;
    }
  | {
      type: "session.outputRecovery.apply";
      sessionId: string;
      requestId: string;
      result: import("./output-history-recovery-types.js").OutputHistoryRecoveryResult;
    }
  | {
      type: "session.recovery.ready";
      sessionId: string;
      recoveryId: string;
      ok: boolean;
      /** This producer requires its actual journal; unavailable is pending, never legacy success. */ journalRequired?: boolean;
    }
  | {
      type: "session.outputJournal";
      sessionId: string;
      recoveryId: string;
      requestId: string;
      page: import("../session/output-journal.js").OutputJournalPage;
      /** A valid selection temporarily exceeded the bounded read slots; retry this request. */
      busy?: true;
      /** Main's display-only projection after validating the exact raw cutover anchor. */
      legacyBase?: { throughEventId: string; events: Record<string, unknown>[] };
      legacyBaseComplete?: boolean;
      snapshot?: import("./mobile-history-view-types.js").MobileOutputSnapshot;
    }
  | ({
      type: "session.legacyBase";
      sessionId: string;
      recoveryId: string;
      requestId: string;
    } & (
      | { ok: false; reason: "busy" | "incomplete" }
      | ({
          ok: true;
          throughEventId: string;
          /** Starting offset in the host's whole-transcript projection. */
          index: number;
          events: Record<string, unknown>[];
        } & ({ complete: true; next?: never } | { complete: false; next: string }))
    ))
  // ── Sessions ──────────────────────────────────────────────────────────
  | {
      type: "session.list.ok";
      sessions: MobileSessionMeta[];
      activeSessionId?: string;
      requestId?: string;
      nextCursor?: string | null;
      /**
       * Every session still waiting for a person, on or off this page, so a
       * client can also clear the badge on rows it loaded earlier. Older hosts
       * omit it.
       */
      awaitingApprovalSessionIds?: string[];
    }
  | { type: "session.history.ok"; sessionId: string; events: unknown[] }
  | {
      type: "session.subagents.ok";
      requestId: string;
      sessionId: string;
      agents: MobileSubagentSummary[];
      nextCursor?: string;
      /** Set instead of data when the Host refused or failed the read. */
      error?: string;
    }
  | {
      type: "session.subagentTranscript.ok";
      requestId: string;
      parentSessionId: string;
      sessionId: string;
      control?: MobileSubagentControl;
      /** Same envelopes as session.history.ok. */
      events: unknown[];
      error?: string;
    }
  | {
      type: "session.subagentControl.ok";
      requestId: string;
      parentSessionId: string;
      sessionId: string;
      status: "stopping" | "queued" | "stale" | "unknown";
    }
  | {
      type: "session.snapshot";
      sessionId: string;
      entries: Array<{ seq: number; event: unknown }>;
      nextSeq: number;
      outputCursor?: string;
      historicalGap?: true;
      /** Main lifetime in which these sequence numbers are valid. */
      epoch?: string;
    }
  | {
      type: "session.stream";
      sessionId: string;
      seq: number;
      event: unknown;
      /** Main lifetime in which seq is valid; omitted by legacy servers. */
      epoch?: string;
    }
  // ── Capability controls ──────────────────────────────────────────────────
  | { type: "permission.mode"; sessionId?: string; mode: PermissionMode }
  | { type: "model.current"; model: string; available?: string[] }
  | {
      type: "runtime.models.ok";
      requestId?: string;
      nativeCatalog?: { sessionId: string; connections: Array<{ id: string; label: string }> };
      models: Array<{
        key: string;
        label: string;
        provider: string;
        kind: "claude-code" | "codex";
        maxContextTokens: number;
      }>;
      message?: string;
    }
  | {
      type: "goal.consent.state";
      sessionId: string;
      selectionId: string;
      consent: { requestId: string; goalId: string; revision: number; text: string } | null;
    }
  | {
      type: "goal.consent.result";
      sessionId: string;
      selectionId: string;
      requestId: string;
      ok: boolean;
      /** Proof of Host acceptance for the selected reply, scoped by the enclosing Session. */
      receipt?: { operationId: string; turnId: string; delivery: "delivered" | "unknown" };
    }
  | { type: "goal.extended"; sessionId: string; requestId?: string; ok: boolean; message?: string }
  | {
      type: "goal.cleared";
      sessionId: string;
      requestId?: string;
      ok: boolean;
      cleared?: boolean;
      message?: string;
    }
  | {
      type: "goal.state" | "goal.updated";
      unsupported?: boolean;
      sessionId: string;
      requestId: string;
      ok: boolean;
      goal?: { objective: string; goalId: string; revision: number; paused: boolean } | null;
      message?: string;
    }
  // ── Rooms ─────────────────────────────────────────────────────────────
  | { type: "room.list.ok"; rooms: RoomPublic[] }
  | { type: "room.projects.ok"; projects: MobileProjectMeta[] }
  | {
      type: "room.opened";
      roomId: string;
      status: "running" | "missing" | "observing";
      permissionMode?: "default" | "acceptEdits" | "bypassPermissions";
      /** The room.create requestId this room answers (roomCreate capability). */
      requestId?: string;
    }
  | { type: "room.message"; roomId: string; msg: unknown }
  | {
      type: "room.history.ok";
      roomId: string;
      messages: unknown[];
      latestSeq: number;
      page?: { snapshotId: string; throughSeq: number; nextCursor?: string; complete: boolean };
      requestId?: string;
    }
  | {
      type: "room.itemDetail.ok";
      roomId: string;
      requestId: string;
      detailId: string;
      part: "text" | number;
      offset: number;
      /** Absent on the last chunk. */
      nextOffset?: number;
      /** Stored body size; `originalBytes > bytes` means it was kept truncated. */
      bytes: number;
      originalBytes: number;
      text: string;
    }
  | { type: "room.closed"; roomId: string }
  | { type: "room.recovery"; roomId: string; message: string }
  | {
      type: "room.error";
      reason?: "writer_occupied";
      diagnostic?: string;
      sessionId?: string;
      delivery?: "rejected" | "unknown";
      roomId?: string;
      message: string;
      clientMessageId?: string;
      requestId?: string;
      /** ccRoom.respondApproval failed: the approval request it answered. */
      approvalRequestId?: string;
      /** The CLI already accepted this input; it must not be retried as rejected. */
      uncertain?: true;
    }
  | { type: "ccRoom.approvalRequest"; roomId: string; req: MobileRoomApprovalRequest }
  | {
      type: "ccRoom.inspectedApproval";
      roomId: string;
      requestId: string;
      readId: string;
      req?: MobileRoomApprovalRequest;
    }
  | {
      type: "ccRoom.probe.ok";
      available: boolean;
      command?: string;
      version?: string;
      reason?: "not-found" | "not-executable";
      kind: "claude-code" | "codex";
    }
  | {
      type: "ccRoom.listSessions.ok";
      cwd: string;
      sessions: CcDiscoveredSession[];
      kind: "claude-code" | "codex";
      total?: number;
      all?: boolean;
    }
  | {
      type: "ccRoom.opened";
      roomId: string;
      sessionId: string;
      /** "idle": a view-only open of a room with no CLI process (yet). */
      status: "running" | "missing" | "observing" | "idle";
      /** Mode the room's CLI runs in (a spawn-time argument); omitted by older hosts. */
      permissionMode?: "default" | "acceptEdits" | "bypassPermissions";
      /** Host-applied selection; null means CLI default, absent on older hosts. */
      modelKey?: string | null;
      /** Echo of ccRoom.openSession.requestId. */
      requestId?: string;
      /** True when the process was (re)started under a new mode. */
      changed?: boolean;
      /** The ccRoom.transcriptSubscribed snapshot, when the open asked for
       * `transcriptLimit` and the subscription succeeded. */
      transcript?: CcTranscriptSnapshot;
    }
  | ({
      type: "ccRoom.transcriptSubscribed";
      roomId: string;
      sessionId: string;
    } & CcTranscriptSnapshot)
  | {
      type: "ccRoom.readHistory.ok";
      sessionId: string;
      messages: CcHistoryMessage[];
      hasMore: boolean;
      totalCount: number;
      /** Index of messages[0] in the parsed transcript; absent on older Hosts. */
      startIndex?: number;
      /** Echo of a paged request's `before`. */
      before?: number;
    }
  | {
      type: "ccRoom.approvalResolved";
      roomId: string;
      requestId: string;
      decision: CcApprovalDecision;
    }
  | { type: "terminal.list.ok"; enabled: boolean; terminals: MobileTerminalInfo[] }
  | { type: "terminal.opened"; requestId: string; terminal: MobileTerminalInfo; replay: string }
  | { type: "terminal.data"; terminalId: string; data: string }
  | { type: "terminal.exit"; terminalId: string; exitCode: number; signal?: number }
  | {
      type: "terminal.error";
      requestId?: string;
      terminalId?: string;
      code: "disabled" | "not_found" | "failed";
      message: string;
    };

/** One live child attempt; consumed by a stop or direction. */
export interface MobileSubagentControl {
  attempt: string;
  canGuide: boolean;
}

/** A child Session (subagent) as Desktop's subagent list shows it. */
export interface MobileSubagentSummary {
  sessionId: string;
  title: string;
  /** Durable status; absent when the child never recorded one. */
  status?: "active" | "paused" | "completed" | "failed" | "cancelled";
  updatedAt?: number;
}

/** One Desktop terminal as a remote viewer sees it; the same shell, not a copy. */
export interface MobileTerminalInfo {
  id: string;
  title: string;
  cwd: string;
  pid: number;
  startedAt: number;
  /** Opened from a Desktop window or from a remote viewer. */
  origin: "desktop" | "remote";
  cols: number;
  rows: number;
}

interface MobileRoomApprovalRequest {
  requestId: string;
  toolName: string;
  displayName?: string;
  input: unknown;
  description?: string;
  /** Set only on Host-generated cards (never on CLI tool approvals). */
  purpose?: "room-permission-mode";
  /** Binding of a Host room permission-mode card, for display/correlation. */
  modeChange?: {
    sessionId: string;
    kind: "claude-code" | "codex";
    cwd: string;
    fromMode?: PermissionMode;
    toMode: PermissionMode;
    /** Echo of the requesting view's ccRoom.openSession requestId. */
    openRequestId?: string;
  };
  /** AskUserQuestion only: parsed prompt + option labels for a choice card.
   * `questions` lists every question when the request asks more than one. */
  askUser?: {
    question: string;
    header?: string;
    options: string[];
    multiSelect: boolean;
    questions?: Array<{
      question: string;
      header?: string;
      options: string[];
      multiSelect: boolean;
    }>;
  };
}

export interface RoomPublic {
  id: string;
  name: string;
  cwd: string;
  kind: "claude-code" | "codex";
  permissionMode: "default" | "acceptEdits" | "bypassPermissions";
  /** Explicit CLI model override; null/absent uses the CLI default. */
  modelKey?: string | null;
  createdAt: number;
  lastActiveAt: number;
  open: boolean;
  /** True when the room is bound for transcript observation and cannot send. */
  observing: boolean;
  /** IDs of unresolved CLI approvals at catalog time. Omitted by older Hosts and unsolicited lists. */
  pendingApprovalIds?: string[];
  /** External CLI session/thread id bound to the room, when there is one. */
  sessionId?: string;
}

/** A desktop session the phone can see + drive (from listDiskSessions). */
export interface MobileSessionMeta {
  projectId?: string;
  activity?: NonNullable<import("./session-v2.js").MobileActivity["sessions"]>[number];
  /** The full approval is replayed by the Host on session selection. */
  awaitingApproval?: boolean;
  /** Durable activity clock. Legacy sessions can supply only their creation time. */
  lastActivityAt?: number;
  createdAt?: number;
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  origin: "desktop" | "automation";
  model?: string;
  provider?: string;
  /** One-line text of the newest user/assistant message. Omitted by older Hosts and on read failure. */
  preview?: string;
}
