import type { ConversationSessionRoute, PetLongTask } from "../index.js";
import type { NoticeChannel, RuleEffect } from "../index.protocol.js";
import type {
  DesktopNotificationInput,
  HostActionHandler,
  PetIpcAttention,
} from "./host-contracts.js";
import type { PetNotificationSettingsView } from "../browser/pet-notices.js";
import type { PetDeliveryResolver } from "./pet-delivery-plan.js";
import type { PetHostActionExecutor } from "./pet-dispatch-service.js";
import type {
  ExternalDecisionSource,
  PetExternalDecisions,
} from "./pet-notice-external-decisions.js";
import type { ExternalNoticeSessionCatalog } from "./pet-notice-external-sessions.js";
import type { ExternalGoalNoticeSource } from "./pet-notice-goal-reconcile.js";
import type {
  PetDecisionNoticeHooks,
  PetNoticeFocusEvents,
  PetNoticePowerEvents,
  PetNoticePresenceTimers,
} from "./pet-notice-decision-hooks.js";
import type { MimiNoticeLedger } from "./mimi-notice-ledger-contract.js";
import type { PetNoticeOutbox, PetNoticeWiringGateway } from "./pet-notice-outlets.js";
import type { PetInboundOrigin } from "./pet-notice-replay.js";
import type { NoticeChatLog } from "./pet-notice-chat.js";
import type { PetNoticeRouter } from "./pet-notice-router.js";
import type { RouteDecision } from "./pet-notice-policy.js";
import type { SessionReportNotifier } from "./pet-notice-session-report.js";
import type { SessionWatchHostDeps } from "./pet-notice-session-watch.js";
import type { PetNotificationSettings } from "./pet-notice-settings.js";
import type { PetTaskClosureNotice } from "./pet-notice-task-closure.js";
import type {
  NoticeOutboxOutcome,
  NoticeRefusalReason,
  NoticeSubmission,
  PetAttentionOptions,
} from "./pet-notice-types.js";
import type { PetRuleAccess } from "./mimi-rules-contract.js";
import type { NoticeRule } from "./pet-rule-store.js";
import type { PetSessionRuleWatcher } from "./pet-session-rule-watcher.js";
import type { SessionOutcome } from "./session-outcome.js";

export interface PresenceDetectorOptions {
  /** Seconds since the last system-wide input. */
  getSystemIdleTimeSec: () => number;
  /** True when a CodeShell window has focus. */
  hasFocusedWindow: () => boolean;
  idleSec?: number;
}

export interface PresenceDetector {
  /** The owner is at this computer and looking at CodeShell. */
  isPresent(): boolean;
}

/** What `wirePetNotices` needs from main: stores' home, projection, gateway, Electron seams. */
export interface PetNoticeWiringDeps {
  judgeImportance?: (notice: NoticeSubmission) => Promise<boolean | undefined>;
  /** Electron `app.getPath("userData")`; stores live under `<userData>/pet/`. */
  userDataDir: string;
  rules: PetRuleAccess;
  ledger: MimiNoticeLedger;
  attention: PetIpcAttention & { start(): void | Promise<void> };
  bridge: { setHostActionHandler(action: string, handler: HostActionHandler): () => void };
  /** The pet projection (PetStateAggregator): attention source and Session facts. */
  projection: PetAttentionOptions["source"];
  longTasks: {
    activeForSession(sessionId: string): PetLongTask | undefined | Promise<PetLongTask | undefined>;
    getSnapshot(): { tasks: readonly PetLongTask[] } | Promise<{ tasks: readonly PetLongTask[] }>;
    /** Tasks changed (an IM-started task may now own where a prompt goes). */
    subscribe?(listener: () => void): () => void;
  };
  /**
   * The worker process is alive. A failed projection snapshot reads as
   * "disconnected" while it may still be running; only a worker that is
   * really gone (or a new one) ends the runs it was driving.
   */
  hasLiveWorker?: () => boolean;
  /**
   * The worker is really gone (see `createWorkerLossDetector`): the Session
   * outcome deriver forgets its in-flight turns, so a new worker's events
   * never inherit an old run's id. `keep` names the Sessions the worker never
   * ran (desktop external runtimes), whose turns stay open.
   */
  onWorkerLost?: (keep: (sessionId: string) => boolean) => void;
  /** Desktop external-runtime Sessions: eligible, titled and busy without the projection. */
  externalSessions?: ExternalNoticeSessionCatalog;
  /** Desktop external runtimes' approval prompts and questions (`ExternalRuntimeApprovals`). */
  externalApprovals?: ExternalDecisionSource;
  /**
   * Persisted Goal state of desktop external-runtime Sessions. With it, a
   * Goal pause or open question whose live notice a restart lost is reported
   * once the stores are loaded, and again whenever `reconcileGoalNotices`
   * names its Session (pet-notice-goal-reconcile.ts).
   */
  externalGoals?: ExternalGoalNoticeSource;
  /**
   * IM conversations that receive a Session's turn replies; resolved lazily
   * (built after this wiring). A done / failed notice for a conversation the
   * reply already reaches is recorded on the desktop and never sent to IM.
   */
  sessionRoutes: () =>
    | { notifyRoutesForSession(sessionId: string): Promise<ConversationSessionRoute[]> }
    | undefined;
  gateway: PetNoticeWiringGateway;
  /** The durable gateway outbox every IM notice is written to (route and owner alike). */
  outbox: PetNoticeOutbox;
  /** Native desktop notification (`DesktopNotifier.notify`); click opens `sessionId`. */
  notifyPhone?(kind: "approval" | "reminder", id: string): void;
  notifyDesktop(input: DesktopNotificationInput): Promise<unknown>;
  /** The user settings object (raw); only `pet.notifications` is read. */
  readSettings(): unknown;
  presence: {
    getSystemIdleTimeSec(): number;
    hasFocusedWindow(): boolean;
    /** Judges from the two probes whether the owner is at this device. */
    createDetector(options: PresenceDetectorOptions): PresenceDetector;
  };
  /** A Session's last message from its user (a failure's `重试` resends it). */
  lastUserMessageId?: (sessionId: string) => Promise<string | undefined>;
  /** Mimi's own Sessions never fire notice rules. */
  isMimiSession?: (sessionId: string) => boolean;
  /**
   * Electron `powerMonitor`: a digest whose timer slept through its moment is
   * sent when the machine wakes or the screen unlocks.
   */
  powerEvents?: PetNoticePowerEvents;
  /** Electron `app`: losing window focus can make the owner away at once. */
  focusEvents?: PetNoticeFocusEvents;
  /** Test seam: the presence watch's timers (idle threshold, focus settling). */
  presenceTimers?: PetNoticePresenceTimers;
  now?: () => number;
  log?: (event: string, data: Record<string, unknown>) => void;
  /** Test seams: the router's IM timeout and the owner's UTC offset. */
  imTimeoutMs?: number;
  timezoneOffsetMin?: (ms: number) => number;
  /** Mimi's chat log: each IM notice is a row there, with its delivery state. */
  chat?: NoticeChatLog;
}

export interface PetNoticeWiring {
  router: PetNoticeRouter;
  ruleStore: PetRuleAccess;
  watcher: PetSessionRuleWatcher;
  ledger: MimiNoticeLedger;
  /**
   * The long tasks as notices, prompts and reports read them. A list that
   * cannot be read owns no Session: what happened there is then told by the
   * rules alone, but it is told.
   */
  longTasks: {
    activeForSession(sessionId: string): Promise<PetLongTask | undefined>;
    getSnapshot(): Promise<{ tasks: readonly PetLongTask[] }>;
  };
  /** The router as pet IPC sees it; also records which Session the owner is viewing. */
  attention: PetIpcAttention & { start(): void | Promise<void> };
  /**
   * Stores loaded. Startup recovery then runs in the background; the
   * router's submit, replay and digest flush wait for it themselves.
   */
  ready: Promise<void>;
  /** One raw Session stream event (a new run closes the Session's open notice items). */
  sessionEvent(sessionId: string, event: unknown): void;
  /** Feed what one Session stream event meant (from `createSessionOutcomeTap`). */
  observeSessionOutcomes(sessionId: string, outcomes: readonly SessionOutcome[]): void;
  /**
   * A desktop external runtime was released: a run it left open will never
   * close, so the reports parked on it go out now (worker loss, for one Session).
   */
  externalRuntimeEnded(sessionId: string): void;
  /**
   * Read a desktop external-runtime Session's persisted Goal again (the
   * Session was opened), or every recent one without an id: a pause or open
   * question nobody was told about is reported, a notice about a Goal that
   * moved on is withdrawn. Idempotent; resolves when the reports are handed
   * over. The wiring runs the pass over every Session itself once its stores
   * are loaded; asking for it while it runs joins that pass.
   */
  reconcileGoalNotices(sessionId?: string): Promise<void>;
  /**
   * Route one notice (a follow-up coming due): resolves with the router's
   * decision, rejects when it could not be routed. Shutdown waits for it.
   */
  submitNotice(notice: NoticeSubmission): Promise<RouteDecision>;
  /**
   * One of Mimi's own messages (SendMessage) to the owner target she picked,
   * delivered like her notices (see `PetNoticeRouter.sendMessage`).
   */
  sendMessage: PetNoticeRouter["sendMessage"];
  /** A Session's ReportToMimi: one `session.report` per conversation its delivery plan names. */
  notifySessionReport: SessionReportNotifier;
  /** The WatchSession host action, over main's catalog and long tasks. */
  sessionWatch(host: SessionWatchHostDeps): PetHostActionExecutor;
  /** A long task reached a terminal state and was not continued: one notice, then spend rules. */
  notifyTaskClosed(task: PetLongTask, closure?: PetTaskClosureNotice): Promise<void>;
  /**
   * Mimi started (or re-drove) a delegated Session: arm its automatic notice
   * rule so blocked prompts and the bell follow it. Never throws.
   */
  armDelegationRule(task: PetLongTask): Promise<void>;
  /**
   * The owner wrote over IM: resend, word for word, what that conversation
   * missed, before Mimi answers. Never throws.
   */
  resendMissed(origin: PetInboundOrigin | undefined): Promise<void>;
  /** Pending decisions: PetImDecisions asks here where a decision's prompt goes. */
  decisions: PetDecisionNoticeHooks;
  /**
   * Desktop external runtimes' pending decisions as IM decisions, merged into
   * PetImDecisions' read and answer by `withExternalDecisions`.
   */
  externalDecisions: PetExternalDecisions;
  /**
   * Who must be told about a Session's outcome: the single source for the
   * rule watcher, the task closure, decision prompts and the bound-Session bridge.
   */
  deliveries: PetDeliveryResolver;
  /** The gateway outbox settled a delivery (`GatewayControlServer.onEventResult`). */
  outboxResult(result: {
    deliveryKey: string;
    outcome: NoticeOutboxOutcome;
    error?: string;
    reason?: NoticeRefusalReason;
  }): Promise<void>;
  /** The gateway outbox finished starting: settle what recovery had to leave for it. */
  outboxReady(): Promise<void>;
  /** Sends parked mid-run reports, then waits for pending rule and notice writes (shutdown). */
  flush(): Promise<void>;
  /** The settings this wiring currently routes with. */
  settings(): PetNotificationSettings;
  /** Fresh `pet.notifications` for the settings form (bypasses the routing cache). */
  settingsView(): PetNotificationSettingsView;
  /** `pet.notifications` was written: drop the routing cache and tell listeners. */
  settingsChanged(): void;
  onSettingsChange(listener: () => void): () => void;
  /** The IM a rule with this channel and target is predicted to use; undefined → desktop. */
  predictIm(channel: NoticeChannel, target: NoticeRule["target"]): RuleEffect["im"];
  /** A top-level work Session (not Mimi's, not a tailed CLI rollout) that rules may watch. */
  isEligibleSession(sessionId: string): boolean;
  /** The work Session's title, for the rule list (undefined when unknown). */
  sessionTitle(sessionId: string): string | undefined;
  /** The owner looked at this Session on the desktop at or after `ms`. */
  wasSessionViewedSince(sessionId: string, ms: number): boolean;
  /**
   * The NotifyMe host action (`PET_RULE_UPSERT_ACTION`) called in-process,
   * for desktop external runtimes; `callerSessionId` is the Host-bound Session.
   */
  upsertRule: HostActionHandler;
  dispose(): void;
}
