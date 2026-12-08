import { randomUUID } from "node:crypto";
import type { MobileApprovalAccess } from "../../shared/pending-approvals.js";
import {
  recordQuietly,
  type ApprovalLogDecision,
  type ApprovalLogVia,
} from "../../shared/approval-log.js";
import { readMobileSnapshot } from "./read-snapshot.js";
import {
  buildSessionHistory,
  dispatchMobileChatTurn,
  type ClaimedMobileUpload,
  type MobileClientEvent,
  type MobileServerEvent,
  type MobileUploadService,
  type PermissionMode,
  type RemoteHostManager,
  type RoomManager,
  type RoomMeta,
  type RoomPublic,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { WorkerFrameMeta } from "@cjhyy/code-shell-server/worker";
import { openGoalControlAdmission } from "../goal-control-admission.js";
import { transcriptUserDisplay } from "@cjhyy/code-shell-web";
import { listDiskSessions } from "@cjhyy/code-shell-server/storage";
import type { AgentBridge } from "../agent-bridge.js";
import type { ApprovalBridge } from "../cc-room/approval-bridge.js";
import {
  mobileRoomModeRequesterKey,
  type RoomModeAuthority,
} from "../cc-room/room-mode-authority.js";
import type { TranscriptSubscriptionManager } from "../cc-room/transcript-subscriptions.js";
import { getSessionTranscript } from "../transcript-reader.js";
import { SessionManager } from "@cjhyy/code-shell-core";
import { handleCcRoomEvent } from "./handle-cc-room-event.js";
import {
  handleSubagentCommand,
  isSubagentEvent,
  type SubagentCommandDeps,
} from "./subagent-commands.js";
import type { MobileExternalRuntimeCommands } from "./external-runtime-commands.js";
import {
  parseExternalRuntimeModelKey,
  type ExternalRuntimeModelEntry,
} from "../../shared/external-runtime-models.js";
import type { mobileNewSessionAuthority } from "./output-recovery-authority.js";
import type { MobileOutputRecovery } from "./output-recovery.js";
import { handleRoomEvent } from "./handle-room-event.js";
import {
  handleOutputHistoryRecoveryCommand,
  type MobileOutputHistoryService,
} from "./output-history-commands.js";
import { captureMobileHistoryWrite, submitMobileHistoryWrite } from "./output-history-chat.js";
import {
  answerMobileModelCatalog,
  persistMobileNativeModel,
  prepareMobileNativeModel,
} from "./native-model.js";
import type { MobileNativeSubmissions } from "./native-submissions.js";
import { captureMobileRunAdmission, cancelMobileRunAdmissions } from "./run-admission.js";

/**
 * The remote host tags authenticated events with both the device id and a
 * per-socket viewer id. Device state/replies remain shared per phone, while
 * transcript ownership follows the exact tab that subscribed.
 */
export type AuthenticatedMobileClientEvent = MobileClientEvent & {
  deviceId?: string;
  viewerId?: string;
};

/**
 * Per-device mobile state. Each connected phone/tablet drives its OWN session
 * selection, so two devices never clobber each other (a shared global made
 * device B's "select session 2" overwrite device A). Keyed by trusted-device
 * id. The agent OUTPUT stream is still broadcast to all devices (each
 * front-end filters to its bound session — so switching to another session and
 * pulling its history shows the latest), but per-device REPLIES
 * (chat.accepted / permission.mode / session.*) go only to that device.
 */
export interface MobileDeviceState {
  /** Lazily-minted fallback session id for this device's fresh chats. */
  sessionId?: string;
  /** The session this device explicitly selected (overrides everything). */
  selectedSessionId?: string;
  /** Invalidates outstanding Host reads even if a phone returns to the same Session. */
  selectionRevision?: number;
  /** The cwd bound to the selected or freshly-created mobile session. */
  selectedCwd?: string | null;
  /** Stable V2 authority for a freshly-created mobile Session. */
  selectedProjectId?: string | null;
  selectedRootId?: string;
  /** Preset chosen before this device has a concrete session; promoted later. */
  permissionMode?: PermissionMode;
}

/** Narrow facade over the orchestrator state used by the three domain handlers. */
export interface OrchestratorCtx {
  /** Mimi's own Session: the phone may view it but never run, stop or reconfigure it. */
  isMimiSession?(sessionId: string): boolean;
  readColdGoal?(
    sessionId: string,
  ): Promise<
    import("../../shared/goal-recovery.js").GoalRecoveryOperations["goals/read"]["result"]
  >;
  readCcRoom: import("../../shared/cc-room-reads.js").ReadCcRoom;
  listDiskSessions?: typeof listDiskSessions;
  outputRecovery?: MobileOutputRecovery;
  externalCommands?: MobileExternalRuntimeCommands;
  nativeSubmissions?: MobileNativeSubmissions;
  prepareNativeModel?: typeof prepareMobileNativeModel;
  persistNativeModel?: typeof persistMobileNativeModel;
  externalRuntimeModels?: () => Promise<ExternalRuntimeModelEntry[]>;
  outputHistoryRecovery?: MobileOutputHistoryService;
  newSessionAuthority?: typeof mobileNewSessionAuthority;
  remote: RemoteHostManager;
  uploads: MobileUploadService;
  roomManager?: RoomManager;
  roomHistory?: import("../../shared/room-history.js").RoomHistoryAccess;
  approvalBridge?: Pick<ApprovalBridge, "respond" | "pendingRequests" | "pendingToolIdsByRoom">;
  pendingApprovals: Pick<MobileApprovalAccess, "find" | "pendingSessions">;
  /** Desktop's local log of people's decisions. Recording never changes a decision. */
  approvalLog?: {
    record(decision: ApprovalLogDecision): unknown;
    /** The paired phone's name, when known. */
    deviceName(deviceId: string): string | undefined;
    /** A decision that could not be recorded is only logged. */
    failed(error: unknown): void;
  };
  transcriptSubscriptions?: TranscriptSubscriptionManager;
  getBridge: () => AgentBridge | null;
  mobileSessionCwds: Map<string, string | null>;
  mobilePermissionModes: Map<string, PermissionMode>;
  deviceState: (deviceId: string) => MobileDeviceState;
  ensureMobileSessionId: (state: MobileDeviceState) => string;
  lookupDiskSessionCwd: (sessionId: string) => Promise<string | null | undefined>;
  effectiveMobileRunCwd: (state: MobileDeviceState) => string;
  resolveMobileProjectRoot: (
    projectId: string,
    rootId?: string,
  ) => { projectId: string; rootId: string; cwd: string };
  validateMobileSessionCwd: (cwd: string) => Promise<boolean>;
  resolveSessionWorkspaceRoot: (sessionId: string, fallbackCwd: string) => Promise<string>;
  sendMobilePermissionMode: (deviceId: string | undefined, sessionId: string) => void;
  sendSelectedMobilePermissionModes: () => void;
  replayPendingMobileApprovals: (
    sessionId: string,
    deviceId?: string,
    viewerId?: string,
  ) => void | Promise<void>;
  /** Mirrors Host-accepted phone choices onto the Desktop Session's composer. */
  broadcastDesktopSessionSettings: (params: {
    sessionId: string;
    permissionMode?: PermissionMode;
    modelKey?: string;
  }) => void;
  broadcastMobileSession: (meta: {
    sessionId: string;
    cwd: string;
    title: string;
    prompt: string;
    clientMessageId?: string;
    permissionMode?: PermissionMode;
  }) => void;
  broadcastApprovalResolved: (params: {
    requestId: string;
    sessionId?: string;
    connectionId?: string;
    generation?: number;
    approved?: boolean;
    answer?: string;
  }) => void;
  roomToPublic: (room: RoomMeta) => RoomPublic;
  /** Host authority for external CLI room permission modes. */
  roomModes?: RoomModeAuthority;
  /** Publish a room's authoritative mode/status to every phone and window. */
  broadcastRoomState?: (roomId: string) => void;
  /** Desktop's linked-session project gate, required for a remote take-over. */
  requireLinkedSessionPath?: (cwd: unknown) => Promise<string>;
  /** Throws unless a device may read this top-level Session (remote Session authority). */
  sessionReadAuthority?: (sessionId: string) => Promise<unknown>;
  /** Subagent reads (tests inject; Desktop uses the disk Session store). */
  subagents?: SubagentCommandDeps;
  /**
   * Set only for a Host-queued turn: its admission authority and Stop fence.
   * Asserted synchronously immediately before the input is physically handed
   * to a worker, runtime or CLI (and before a room/runtime is started); a throw
   * means nothing was submitted. Ordinary sends leave it unset.
   */
  beforePhysicalSubmit?: () => void;
  roomMatchesTranscript: (
    roomId: string,
    cwd: string,
    sessionId: string,
    kind: "claude-code" | "codex",
  ) => boolean;
  sendProjectList: (deviceId?: string) => Promise<void>;
  settleMobileUploadClaims: (
    deviceId: string,
    claims: ClaimedMobileUpload[],
    action: "release" | "finalize",
  ) => Promise<void>;
}

/**
 * Inject a JSON-RPC request into the worker and resolve with its ACTUAL
 * response (result on success, or failure on a JSON-RPC error / timeout). The
 * worker's reply flows back through subscribeOutbound (the same lines mirrored
 * to mobile), so we correlate by request id rather than fabricating success — a
 * rejected goal.extend must NOT be reported to the phone as ok.
 */
/**
 * A control op (goal.extend/clear) is a near-instant worker state
 * change, so a short budget keeps the phone responsive on a bad input.
 *
 * `agent/run` is categorically different: it drives an ENTIRE turn — tool
 * calls, delegation, model inference. Sharing the control-op budget meant a
 * perfectly healthy Mimi turn was declared dead after 5s and surfaced to the
 * user as "Mimi Pet 处理失败：worker did not respond" while the worker was
 * still working. Match agent-bridge's own 120s request budget instead.
 */
const CONTROL_OP_TIMEOUT_MS = 10_000;
const AGENT_RUN_TIMEOUT_MS = 120_000;

export function agentRunTimeoutMs(method: string): number {
  return method === "agent/run" ? AGENT_RUN_TIMEOUT_MS : CONTROL_OP_TIMEOUT_MS;
}

/** A worker reply; a rejection keeps the error's structured data. */
type WorkerReply =
  | { ok: true; result: unknown }
  | { ok: false; message: string; code?: number; data?: unknown };

/** The kernel's error data when it holds no pending decision for the request. */
function workerHoldsNoSuchRequest(reply: WorkerReply): boolean {
  return !reply.ok && (reply.data as { failure?: unknown } | undefined)?.failure === "not_pending";
}

const STALE_APPROVAL_MESSAGE =
  "This confirmation has expired, was already handled, or belongs to another session.";

/** The phone a decision came from, named when known. A failed lookup is only reported. */
function phoneVia(
  log: OrchestratorCtx["approvalLog"],
  deviceId: string | undefined,
): ApprovalLogVia {
  let device: string | undefined;
  try {
    device = log && deviceId ? log.deviceName(deviceId) : undefined;
  } catch (error) {
    try {
      log?.failed(error);
    } catch {
      // Still a phone, just unnamed.
    }
  }
  return device ? { kind: "phone", device } : { kind: "phone" };
}

/** Keeps a decision the kernel accepted from a phone, without throwing into or delaying it. */
function logPhoneDecision(
  log: OrchestratorCtx["approvalLog"],
  deviceId: string | undefined,
  accepted: Pick<ApprovalLogDecision, "sessionId" | "requestId" | "decision">,
): void {
  if (!log) return;
  recordQuietly(
    (entry: ApprovalLogDecision) => log.record(entry),
    (): ApprovalLogDecision => ({ ...accepted, at: Date.now(), via: phoneVia(log, deviceId) }),
    (error) => log.failed(error),
  );
}

// Monotonic suffix so two requests for the same method in the same millisecond
// get distinct ids (Date.now() alone collides under concurrency → reply串台).
let mobileRequestSeq = 0;
export function injectAndAwaitResult(
  b: AgentBridge,
  method: string,
  params: Record<string, unknown>,
  meta: WorkerFrameMeta,
  timeoutMs: number = agentRunTimeoutMs(method),
  assertGoalAuthority?: () => void,
): Promise<WorkerReply> {
  const id = `mobile-${method.replace(/\W+/g, "-")}-${Date.now()}-${mobileRequestSeq++}`;
  const admission =
    assertGoalAuthority && typeof params.sessionId === "string"
      ? openGoalControlAdmission(
          b,
          {
            requestId: id,
            method,
            sessionId: params.sessionId,
            assertCurrent: assertGoalAuthority,
          },
          timeoutMs,
        )
      : undefined;
  const payload = admission
    ? { ...params, goalControlMethod: method, goalControlAdmission: admission.ticket }
    : params;
  const wireMethod = admission ? "agent/admittedGoalControl" : method;
  return new Promise((resolveResult) => {
    let settled = false;
    const done = (v: WorkerReply): void => {
      if (settled) return;
      settled = true;
      admission?.close();
      clearTimeout(timer);
      unsub();
      resolveResult(v);
    };
    const unsub = b.subscribeOutbound((line) => {
      try {
        const m = JSON.parse(line) as {
          id?: string;
          result?: unknown;
          error?: { message?: string; code?: number; data?: unknown };
        };
        if (m.id !== id) return;
        if (m.error)
          done({
            ok: false,
            message: m.error.message ?? "worker rejected the request",
            code: m.error.code,
            data: m.error.data,
          });
        else done({ ok: true, result: m.result });
      } catch {
        /* not JSON / not ours */
      }
    });
    // Fallback: if the worker never answers (dead/slow), report failure rather
    // than hanging — the phone keeps showing its prior state.
    const timer = setTimeout(
      () =>
        done({
          ok: false,
          message:
            admission && !admission.close()
              ? "目标操作在主机接受前已超时，未执行。"
              : method.startsWith("agent/goal")
                ? "目标操作结果未确认，主机可能仍在处理；请刷新状态后再操作。"
                : "worker did not respond",
        }),
      timeoutMs,
    );
    try {
      b.injectWorkerMessage(
        JSON.stringify({ jsonrpc: "2.0", id, method: wireMethod, params: payload }),
        meta,
      );
    } catch (error) {
      done({ ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  });
}

export async function resolveMobileSessionCreateCwd(
  requested: string | null | undefined,
  isAllowed: (cwd: string) => Promise<boolean>,
): Promise<string | null> {
  if (requested == null) return null;
  if (!(await isAllowed(requested))) {
    throw new Error("session cwd is not a mounted project root or no-repo workspace");
  }
  return requested;
}

export interface MobileSessionCreateResolution {
  cwd: string | null;
  projectId?: string | null;
  rootId?: string;
}

export async function resolveMobileSessionCreateTarget(
  event: Extract<MobileClientEvent, { type: "session.create" }>,
  deps: {
    resolveProjectRoot: (
      projectId: string,
      rootId?: string,
    ) => { projectId: string; rootId: string; cwd: string };
    isLegacyCwdAllowed: (cwd: string) => Promise<boolean>;
  },
): Promise<MobileSessionCreateResolution> {
  if (Object.prototype.hasOwnProperty.call(event, "projectId")) {
    if (event.projectId === null) {
      if (event.rootId !== undefined) throw new Error("no-repo session cannot specify rootId");
      return { projectId: null, cwd: null };
    }
    if (!event.projectId) throw new Error("session projectId is required");
    return deps.resolveProjectRoot(event.projectId, event.rootId);
  }
  if (event.rootId !== undefined) throw new Error("session rootId requires projectId");
  const cwd = await resolveMobileSessionCreateCwd(event.cwd, deps.isLegacyCwdAllowed);
  return { cwd };
}

function isPersistedMimiSession(sessionId: string): boolean {
  try {
    return new SessionManager().readSessionState(sessionId)?.kind === "pet";
  } catch {
    return false;
  }
}

/**
 * Route an authenticated mobile client event into the SAME run/permission
 * path the renderer uses, via AgentBridge.injectWorkerMessage.
 */
export async function handleClientEvent(
  ctx: OrchestratorCtx,
  event: AuthenticatedMobileClientEvent,
): Promise<void> {
  if (
    event.type === "session.outputRecovery.plan" ||
    event.type === "session.outputRecovery.apply"
  ) {
    await handleOutputHistoryRecoveryCommand(
      { remote: ctx.remote, service: ctx.outputHistoryRecovery },
      event,
    );
    return;
  }
  // Navigating elsewhere retires this tab's pending CLI permission-mode card
  // (a newer ccRoom.openSession supersedes it inside the authority). Rooms
  // that already run are never stopped by this.
  if (
    event.viewerId &&
    (event.type === "session.select" ||
      event.type === "session.create" ||
      event.type === "room.open" ||
      event.type === "room.create" ||
      event.type === "ccRoom.unsubscribeTranscript")
  )
    ctx.roomModes?.cancelRequester(mobileRoomModeRequesterKey(event.viewerId));
  const commandSelection = ctx.externalCommands?.observe(event);
  if (ctx.outputRecovery) {
    const recovery = ctx.outputRecovery.handle(event);
    if ((event.type === "session.select" && event.recoveryId) || event.type === "session.history") {
      // A later selection/create/room transition can revoke this grant while
      // authority awaits. It must not write the retired device selection back.
      if (!(await recovery)) return;
    } else if (
      event.type === "session.outputJournal" ||
      event.type === "session.legacyBase" ||
      event.type === "session.historyView" ||
      event.type === "session.historyDetail" ||
      event.type === "session.browserActivity"
    )
      await recovery;
    else void recovery;
  }
  if (
    event.type === "session.outputJournal" ||
    event.type === "session.legacyBase" ||
    event.type === "session.historyView" ||
    event.type === "session.historyDetail" ||
    event.type === "session.browserActivity" ||
    event.type === "session.recovery.cancel"
  )
    return;
  if (event.type === "attachment.upload.begin") {
    const deviceId = event.deviceId;
    if (!deviceId) return;
    try {
      const ticket = ctx.uploads.begin(deviceId, {
        clientId: event.clientId,
        name: event.name,
        mime: event.mime,
        size: event.size,
      });
      ctx.remote.sendToDevice(deviceId, { type: "attachment.upload.ready", ...ticket });
    } catch (error) {
      ctx.remote.sendToDevice(deviceId, {
        type: "attachment.upload.failed",
        clientId: event.clientId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  if (event.type === "runtime.models") {
    if (
      !event.viewerId ||
      !event.deviceId ||
      !ctx.remote.hasAuthenticatedViewer(event.viewerId, event.deviceId)
    )
      return;
    await answerMobileModelCatalog(ctx, {
      ...event,
      viewerId: event.viewerId,
      deviceId: event.deviceId,
    });
    return;
  }
  // ── Child transcripts and controls for the currently selected native Session ──
  if (isSubagentEvent(event)) {
    const viewerId = event.viewerId;
    await handleSubagentCommand(
      ctx.subagents ?? defaultSubagentDeps(ctx, event.viewerId, event.deviceId),
      event,
      (reply) =>
        viewerId
          ? ctx.remote.sendToViewer(viewerId, reply)
          : event.deviceId
            ? ctx.remote.sendToDevice(event.deviceId, reply)
            : undefined,
    );
    return;
  }
  // ── CC Room (external claude CLI sessions) — checked first so "ccRoom.*"
  // never gets misrouted by the "room." prefix check below ───────────────
  if (event.type.startsWith("ccRoom.")) {
    const { roomManager, approvalBridge, transcriptSubscriptions } = ctx;
    if (!roomManager || !approvalBridge || !transcriptSubscriptions)
      throw Error("Room services unavailable");
    await handleCcRoomEvent(
      { ...ctx, roomManager, approvalBridge, transcriptSubscriptions },
      event,
    );
    return;
  }
  // ── Rooms (independent of the chat worker bridge) ─────────────────────
  if (event.type.startsWith("room.")) {
    if (!ctx.roomManager) throw Error("Room services unavailable");
    await handleRoomEvent({ ...ctx, roomManager: ctx.roomManager }, event);
    return;
  }
  const bridge = ctx.getBridge();
  if (!bridge) return;
  const runContext = bridge.getLastRunContext();
  // Per-device state: the remote host tags every authenticated event with the
  // device id (see onClientEvent wiring). Replies that are device-specific go
  // back to ONLY that device via sendToDevice; the agent output stream is
  // still broadcast (each front-end filters to its bound session).
  const deviceId = event.deviceId;
  const st = deviceId ? ctx.deviceState(deviceId) : {};
  const reply = (e: MobileServerEvent): void => {
    if (deviceId) ctx.remote.sendToDevice(deviceId, e);
    else ctx.remote.broadcast(e);
  };
  // A recent run can be a hidden task, an archived chat or a deleted Session.
  // Only a catalog-visible disk Session is a default, independently of the
  // current sidebar page/project filter. Explicit selections retain authority
  // through their existing selection/recovery path.
  const usesDefaultSession =
    event.type === "session.list" ||
    event.type === "chat.send" ||
    event.type === "approval.respond" ||
    event.type === "approval.keepWaiting" ||
    event.type === "run.stop" ||
    (ctx.externalCommands && ["model.set"].includes(event.type));
  const explicitSessionId = "sessionId" in event ? event.sessionId : undefined;
  let implicitSessionId: string | undefined;
  if (
    usesDefaultSession &&
    explicitSessionId === undefined &&
    st.selectedSessionId === undefined &&
    runContext.sessionId
  ) {
    const selection = { ...st };
    implicitSessionId = await (ctx.listDiskSessions ?? listDiskSessions)({
      limit: 1,
      sessionId: runContext.sessionId,
    })
      .then(({ sessions }) => sessions[0]?.id)
      .catch(() => undefined);
    // Do not combine the old implicit target with a workspace selected while
    // the disk lookup awaited, or silently retarget the submitted action.
    if (
      event.type !== "session.list" &&
      (st.sessionId !== selection.sessionId ||
        st.selectedSessionId !== selection.selectedSessionId ||
        st.selectedCwd !== selection.selectedCwd ||
        st.selectedProjectId !== selection.selectedProjectId ||
        st.selectedRootId !== selection.selectedRootId ||
        st.permissionMode !== selection.permissionMode)
    ) {
      reply({
        type: "error",
        message: "会话选择已改变，请确认当前会话后重试。",
        ...(event.type === "chat.send" && event.clientMessageId
          ? { clientMessageId: event.clientMessageId }
          : {}),
      });
      return;
    }
  }
  const resolveSessionId = (explicit?: string): string =>
    explicit ?? st.selectedSessionId ?? implicitSessionId ?? ctx.ensureMobileSessionId(st);
  // Mimi's Session is display-only here; her entrance is the Mimi page
  // (/api/v1/mobile-workbench/mimi). Goal and subagent commands already need
  // a command authority, which refuses her Session.
  if (
    event.type === "chat.send" ||
    event.type === "run.stop" ||
    event.type === "permission.setMode"
  ) {
    const target = explicitSessionId ?? st.selectedSessionId ?? implicitSessionId;
    if (target && (ctx.isMimiSession ?? isPersistedMimiSession)(target)) {
      reply({
        type: "error",
        message: "Mimi 的会话只能查看，请在 Mimi 页给她发消息。",
        ...(event.type === "chat.send" && event.clientMessageId
          ? { clientMessageId: event.clientMessageId }
          : {}),
      });
      return;
    }
  }
  if (event.type === "session.select") {
    await commandSelection;
    st.selectionRevision = (st.selectionRevision ?? 0) + 1;
    st.selectedSessionId = event.sessionId;
    st.selectedProjectId = undefined;
    st.selectedRootId = undefined;
    const cwd = await ctx.lookupDiskSessionCwd(event.sessionId);
    if (cwd !== undefined) st.selectedCwd = cwd;
    if (deviceId) ctx.sendMobilePermissionMode(deviceId, event.sessionId);
    else {
      reply({
        type: "permission.mode",
        sessionId: event.sessionId,
        mode: ctx.mobilePermissionModes.get(event.sessionId) ?? "default",
      });
    }
    await ctx.replayPendingMobileApprovals(event.sessionId, deviceId, event.viewerId);
    await ctx.externalCommands?.replayApprovals(event.viewerId, deviceId, event.sessionId);
    return;
  }
  if (event.type === "session.create") {
    let selection: MobileSessionCreateResolution;
    let nextState: MobileDeviceState;
    try {
      selection = await resolveMobileSessionCreateTarget(event, {
        resolveProjectRoot: ctx.resolveMobileProjectRoot,
        isLegacyCwdAllowed: ctx.validateMobileSessionCwd,
      });
      const sessionId = `mobile-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      nextState = {
        ...st,
        permissionMode: event.permissionMode ?? st.permissionMode ?? "default",
        sessionId,
        selectedSessionId: sessionId,
        selectionRevision: (st.selectionRevision ?? 0) + 1,
        selectedCwd: selection.cwd,
        selectedProjectId: selection.projectId,
        selectedRootId: selection.rootId,
      };
      // Publish the device selection only after its fresh command authority is valid.
      if (ctx.newSessionAuthority)
        ctx.externalCommands?.created(
          event.viewerId,
          deviceId,
          sessionId,
          ctx.newSessionAuthority(
            ctx.effectiveMobileRunCwd(nextState),
            selection.projectId,
            selection.rootId,
          ),
        );
    } catch (error) {
      reply({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
        ...(event.clientRequestId ? { clientRequestId: event.clientRequestId } : {}),
      });
      return;
    }
    // Mint a fresh session for THIS device and make it its active selection.
    Object.assign(st, nextState);
    const sessionId = nextState.sessionId!;
    ctx.mobileSessionCwds.set(sessionId, st.selectedCwd ?? null);
    ctx.mobilePermissionModes.set(sessionId, st.permissionMode!);
    ctx.broadcastDesktopSessionSettings({ sessionId, permissionMode: st.permissionMode! });
    reply({
      type: "chat.accepted",
      ...(event.clientRequestId ? { clientRequestId: event.clientRequestId } : {}),
      sessionId,
      cwd: st.selectedCwd,
      ...(selection.projectId !== undefined ? { projectId: selection.projectId } : {}),
      ...(selection.rootId ? { rootId: selection.rootId } : {}),
    });
    if (deviceId) ctx.sendMobilePermissionMode(deviceId, sessionId);
    else {
      reply({
        type: "permission.mode",
        sessionId,
        mode: ctx.mobilePermissionModes.get(sessionId) ?? "default",
      });
    }
    return;
  }
  if (event.type === "chat.send") {
    const sessionId = resolveSessionId(event.sessionId);
    const admission = captureMobileRunAdmission(ctx.remote, sessionId);
    // One fence for everything not yet physically submitted. A Host-queued turn
    // checks its queue admission first, so a Stop is reported as "paused for
    // resume" (requeue) rather than as this direct send's rejection.
    const assertSubmissionCurrent = (): void => {
      ctx.beforePhysicalSubmit?.();
      admission.assertCurrent();
    };
    try {
      let assertHistoryCurrent: () => void;
      try {
        assertHistoryCurrent = captureMobileHistoryWrite(sessionId);
      } catch {
        reply({
          type: "error",
          message: "会话正在恢复，请完成历史核对后重新发送。",
          ...(event.clientMessageId ? { clientMessageId: event.clientMessageId } : {}),
        });
        return;
      }
      const requestedRuntime = event.modelKey ? parseExternalRuntimeModelKey(event.modelKey) : null;
      if ((event.modelKey && !requestedRuntime) || (event.modelKey && event.nativeConnectionId)) {
        reply({
          type: "error",
          message: "请选择有效的外部运行时模型。",
          clientMessageId: event.clientMessageId,
        });
        return;
      }
      // Capture once: preparing the producer awaits I/O and can overlap an older
      // Desktop permission snapshot. The actual turn must use the phone's choice.
      const permissionMode =
        event.permissionMode ??
        ctx.mobilePermissionModes.get(sessionId) ??
        st.permissionMode ??
        "default";
      let external =
        !!requestedRuntime ||
        (ctx.externalCommands?.isExternal(sessionId, event.viewerId, sessionId === st.sessionId) ??
          false);
      if (external && event.nativeConnectionId && !requestedRuntime && ctx.externalCommands) {
        // Same as Desktop: leaving Codex / Claude Code keeps the Session.
        const connectionId = event.nativeConnectionId;
        try {
          await ctx.externalCommands.leaveExternal(
            event.viewerId,
            deviceId,
            sessionId,
            (cwd, assertCurrent) =>
              (ctx.persistNativeModel ?? persistMobileNativeModel)(
                sessionId,
                connectionId,
                cwd,
                assertCurrent,
              ),
          );
          external = false;
        } catch (error) {
          reply({
            type: "error",
            message: error instanceof Error ? error.message : "未能切换到原生模型。",
            clientMessageId: event.clientMessageId,
          });
          return;
        }
      }
      let nativeSubmission: Awaited<ReturnType<MobileNativeSubmissions["begin"]>> | undefined;
      let nativeTarget: ReturnType<typeof prepareMobileNativeModel> | undefined;
      if (
        event.nativeConnectionId ||
        ctx.nativeSubmissions?.has(sessionId, event.clientMessageId)
      ) {
        try {
          if (external || !ctx.nativeSubmissions)
            throw new Error("请新建原生会话后选择文字模型，不可更改外部运行时会话的类型。");
          nativeSubmission = await ctx.nativeSubmissions.begin(
            event.viewerId,
            deviceId,
            sessionId,
            event,
            permissionMode,
          );
          if (nativeSubmission.cached) {
            const cached = nativeSubmission.cached;
            if (cached.ok)
              reply({
                type: "chat.accepted",
                sessionId,
                cwd: cached.cwd,
                clientMessageId: cached.clientMessageId,
                attachments: cached.summaries,
                nativeConnectionId: event.nativeConnectionId,
              });
            else if (cached.uncertain)
              reply({
                type: "chat.uncertain",
                sessionId,
                clientMessageId: cached.clientMessageId,
                message: cached.message,
              });
            return;
          }
          nativeTarget = (ctx.prepareNativeModel ?? prepareMobileNativeModel)(
            sessionId,
            event.nativeConnectionId!,
            nativeSubmission.authority,
          );
        } catch (error) {
          nativeSubmission?.reject?.();
          reply({
            type: "error",
            message: error instanceof Error ? error.message : "无法确认会话模型选择。",
            clientMessageId: event.clientMessageId,
          });
          return;
        }
      }
      let externalTarget: Awaited<ReturnType<MobileExternalRuntimeCommands["prepare"]>> | undefined;
      if (external) {
        try {
          externalTarget = await ctx.externalCommands!.prepare(
            event.viewerId,
            deviceId,
            sessionId,
            {
              modelKey: event.modelKey,
              permissionMode,
              assertSubmissionCurrent,
            },
          );
        } catch (error) {
          if (event.viewerId)
            ctx.remote.sendToViewer(event.viewerId, {
              type: "error",
              message:
                error instanceof Error
                  ? error.message
                  : "无法启动桌面的外部运行时。请重新选择会话。",
              ...(event.clientMessageId ? { clientMessageId: event.clientMessageId } : {}),
            });
          return;
        }
      }
      const fallbackCwd = nativeTarget?.cwd ?? externalTarget?.cwd ?? ctx.effectiveMobileRunCwd(st);
      ctx.mobilePermissionModes.set(sessionId, permissionMode);
      ctx.broadcastDesktopSessionSettings({ sessionId, permissionMode });
      const text = typeof event.text === "string" ? event.text.trim() : "";
      const runId = `mobile-run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      const dispatched = await dispatchMobileChatTurn({
        deviceId: deviceId ?? "",
        sessionId,
        fallbackCwd,
        ...(!nativeTarget && typeof st.selectedProjectId === "string"
          ? { projectId: st.selectedProjectId }
          : {}),
        ...(!nativeTarget && st.selectedRootId ? { rootId: st.selectedRootId } : {}),
        text,
        attachments: event.attachments,
        clientMessageId: event.clientMessageId,
        modelTraceSource: event.modelTraceSource,
        ...(nativeTarget
          ? {
              configuredModel: nativeTarget.configuredModel,
              workspaceProfile: nativeTarget.workspaceProfile,
              ...(nativeTarget.projectId ? { projectId: nativeTarget.projectId } : {}),
              ...(nativeTarget.rootId ? { rootId: nativeTarget.rootId } : {}),
            }
          : {}),
        permissionMode,
        runId,
        bridge,
        meta: { origin: "mobile", producer: "mobile-chat" },
        uploads: ctx.uploads,
        resolveWorkspace: nativeTarget
          ? async () => nativeTarget!.cwd
          : externalTarget
            ? async () => externalTarget!.cwd
            : ctx.resolveSessionWorkspaceRoot,
        submit: (request) => {
          try {
            // The final authority/Stop check; the worker injection below is
            // synchronous, so nothing can change in between.
            assertSubmissionCurrent();
            if (
              nativeTarget &&
              (ctx.getBridge() !== bridge || bridge.isSessionRunning?.(sessionId))
            )
              throw new Error("请等待当前任务完成后再使用所选模型发送。");
            nativeTarget?.assertCurrent();
          } catch (error) {
            return Promise.resolve({
              ok: false as const,
              message: error instanceof Error ? error.message : "会话模型选择已改变。",
            });
          }
          return submitMobileHistoryWrite(
            assertHistoryCurrent,
            bridge,
            { origin: "mobile", producer: "mobile-chat", mirrorMobileChat: true },
            request,
            externalTarget?.submit,
          );
        },
      });
      const chatReply =
        external && event.viewerId
          ? (e: MobileServerEvent) => ctx.remote.sendToViewer(event.viewerId!, e)
          : reply;
      if (!dispatched.ok) {
        nativeSubmission?.settle?.(dispatched);
        if (dispatched.uncertain) {
          // Older clients ignore this additive event and keep waiting for their
          // existing acknowledgement timeout. A correlated
          // generic error would incorrectly tell them the run was rejected.
          chatReply({
            type: "chat.uncertain",
            sessionId,
            clientMessageId: dispatched.clientMessageId,
            message: dispatched.message,
          });
          return;
        }
        chatReply({
          type: "error",
          message: dispatched.message,
          ...(event.clientMessageId ? { clientMessageId: event.clientMessageId } : {}),
        });
        return;
      }
      ctx.mobileSessionCwds.set(sessionId, dispatched.cwd);
      // The phone's model choice is a next-turn intent until the Host accepts the
      // turn on it. Mirror it before the announcement so Desktop adopts it even
      // for a Session it has not placed yet.
      const acceptedModelKey = externalTarget?.modelKey ?? nativeTarget?.nativeConnectionId;
      if (acceptedModelKey)
        ctx.broadcastDesktopSessionSettings({ sessionId, modelKey: acceptedModelKey });
      const title =
        text ||
        dispatched.metas
          .map((item) => item.originalName)
          .filter(Boolean)
          .join("、")
          .slice(0, 160) ||
        "附件";
      ctx.broadcastMobileSession({
        sessionId,
        cwd: dispatched.cwd,
        title,
        prompt: text,
        clientMessageId: dispatched.clientMessageId,
        permissionMode,
      });
      if (!external && event.viewerId && deviceId)
        await ctx.externalCommands?.observe({
          type: "session.select",
          sessionId,
          viewerId: event.viewerId,
          deviceId,
        });
      let acceptedStamp: string | undefined;
      if (nativeSubmission && event.viewerId && deviceId) {
        try {
          acceptedStamp = ctx.externalCommands?.captureSelectedAuthority(
            event.viewerId,
            deviceId,
            sessionId,
          ).stamp;
        } catch {
          /* A changed selection cannot reuse this receipt on its new authority. */
        }
        nativeSubmission.settle?.(dispatched, acceptedStamp);
      }
      // External acceptance belongs only to the authenticated submitting tab.
      chatReply({
        type: "chat.accepted",
        sessionId,
        cwd: dispatched.cwd,
        clientMessageId: dispatched.clientMessageId,
        attachments: dispatched.summaries,
        ...(externalTarget?.modelKey ? { modelKey: externalTarget.modelKey } : {}),
        ...(nativeTarget ? { nativeConnectionId: nativeTarget.nativeConnectionId } : {}),
      });
      return;
    } finally {
      admission.release();
    }
  }
  if (
    ["model.set"].includes(event.type) &&
    ctx.externalCommands?.isExternal(resolveSessionId(explicitSessionId), event.viewerId)
  ) {
    if (event.viewerId)
      ctx.remote.sendToViewer(event.viewerId, {
        type: "error",
        message: "External approval/model/Goal controls require the Desktop owner",
      });
    return;
  }
  if (event.type === "approval.respond") {
    const selectedSessionId = resolveSessionId(event.sessionId);
    if (ctx.externalCommands?.isExternal(selectedSessionId, event.viewerId)) {
      try {
        const settled = await ctx.externalCommands.respondApproval(
          event.viewerId,
          deviceId,
          selectedSessionId,
          event.approvalId,
          {
            approved: event.decision === "approve",
            ...(event.reason !== undefined ? { reason: event.reason } : {}),
            ...(event.answer !== undefined ? { answer: event.answer } : {}),
            ...(event.scope ? { scope: event.scope } : {}),
            ...(event.pathScope ? { pathScope: event.pathScope } : {}),
          },
          phoneVia(ctx.approvalLog, deviceId),
        );
        if (!settled) throw new Error("审批已结束，或不属于当前会话。");
      } catch (error) {
        if (event.viewerId)
          ctx.remote.sendToViewer(event.viewerId, {
            type: "error",
            approvalId: event.approvalId,
            message: error instanceof Error ? error.message : "审批未提交。",
          });
      }
      return;
    }
    const sessionId = selectedSessionId;
    const pending = await ctx.pendingApprovals.find(sessionId, event.approvalId);
    if (event.viewerId && deviceId && !ctx.remote.hasAuthenticatedViewer(event.viewerId, deviceId))
      return;
    if (
      !pending ||
      (event.connectionId !== undefined && event.connectionId !== pending.connectionId) ||
      (event.generation !== undefined && event.generation !== pending.generation)
    ) {
      reply({ type: "error", approvalId: event.approvalId, message: STALE_APPROVAL_MESSAGE });
      return;
    }
    // Build the same ApprovalResult branch the renderer's preload assembles:
    // approve carries optional answer (AskUser) + remembered scope/pathScope;
    // reject carries an optional reason. Decisions still go through the core
    // permission engine — the remote host never bypasses it (design §6).
    let decision: Record<string, unknown>;
    if (event.decision === "approve") {
      const branch: Record<string, unknown> = { approved: true };
      if (event.answer !== undefined) branch.answer = event.answer;
      if (event.scope && event.scope !== "once") {
        branch.always = true;
        branch.scope = event.scope;
        if (event.pathScope && event.pathScope !== "tool") branch.pathScope = event.pathScope;
      }
      decision = branch;
    } else {
      decision = { approved: false, reason: event.reason };
    }
    const route = {
      sessionId,
      requestId: event.approvalId,
      ...(pending.connectionId !== undefined ? { connectionId: pending.connectionId } : {}),
      ...(pending.generation !== undefined ? { generation: pending.generation } : {}),
    };
    const result = await injectAndAwaitResult(
      bridge,
      "agent/approve",
      { ...route, decision },
      { origin: "mobile", producer: "mobile-approval" },
    );
    if (workerHoldsNoSuchRequest(result)) {
      // Our copy outlived the worker's request: retire it on every surface so
      // no phone or window keeps a card nobody can answer.
      await ctx.broadcastApprovalResolved(route);
      reply({ type: "error", approvalId: event.approvalId, message: STALE_APPROVAL_MESSAGE });
      return;
    }
    if (!result.ok) {
      reply({ type: "error", approvalId: event.approvalId, message: result.message });
      return;
    }
    logPhoneDecision(ctx.approvalLog, deviceId, {
      sessionId,
      requestId: event.approvalId,
      decision,
    });
    await ctx.broadcastApprovalResolved({
      ...route,
      approved: event.decision === "approve",
      ...(event.decision === "approve" && event.answer !== undefined
        ? { answer: event.answer }
        : {}),
    });
    return;
  }
  if (event.type === "approval.keepWaiting") {
    const sessionId = resolveSessionId(event.sessionId);
    const pending = ctx.externalCommands?.isExternal(sessionId, event.viewerId)
      ? undefined
      : await ctx.pendingApprovals.find(sessionId, event.approvalId);
    if (event.viewerId && deviceId && !ctx.remote.hasAuthenticatedViewer(event.viewerId, deviceId))
      return;
    if (
      !pending ||
      (event.connectionId !== undefined && event.connectionId !== pending.connectionId) ||
      (event.generation !== undefined && event.generation !== pending.generation)
    ) {
      reply({
        type: "error",
        keepWaitingApprovalId: event.approvalId,
        message: "This question has closed, was already handled, or cannot be kept open.",
      });
      return;
    }
    // Core republishes the same request without a deadline; every surface updates.
    const result = await injectAndAwaitResult(
      bridge,
      "agent/approvalKeepWaiting",
      {
        sessionId,
        requestId: event.approvalId,
        ...(pending.connectionId !== undefined ? { connectionId: pending.connectionId } : {}),
        ...(pending.generation !== undefined ? { generation: pending.generation } : {}),
      },
      { origin: "mobile", producer: "mobile-keep-waiting" },
    );
    if (!result.ok)
      reply({ type: "error", keepWaitingApprovalId: event.approvalId, message: result.message });
    return;
  }
  if (event.type === "run.stop") {
    const sessionId = resolveSessionId(event.sessionId);
    cancelMobileRunAdmissions(ctx.remote, sessionId);
    if (ctx.externalCommands?.isExternal(sessionId, event.viewerId)) {
      try {
        await ctx.externalCommands.stop(event.viewerId, deviceId, sessionId);
      } catch {
        if (event.viewerId)
          ctx.remote.sendToViewer(event.viewerId, {
            type: "error",
            message: "External cancel authority unavailable",
          });
      }
      return;
    }
    bridge.injectWorkerMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: `mobile-cancel-${Date.now()}`,
        method: "agent/cancel",
        params: { sessionId },
      }),
      { origin: "mobile", producer: "mobile-run-stop" },
    );
    return;
  }
  if (event.type === "session.list") {
    // Filter before paging so busy projects cannot hide another project's history.
    const { sessions, nextCursor } = await (ctx.listDiskSessions ?? listDiskSessions)({
      limit: 100,
      orderBy: "activity",
      cursor: event.cursor,
      cwds: event.cwds,
    });
    // Every waiting session, not just this page's: the phone also clears the
    // badge on rows it loaded before.
    const awaitingApprovalSessionIds = await ctx.pendingApprovals?.pendingSessions?.();
    const awaitingApproval = new Set(awaitingApprovalSessionIds);
    for (const s of sessions) ctx.mobileSessionCwds.set(s.id, s.cwd || null);
    const activeSessionId = st.selectedSessionId ?? implicitSessionId;
    const replyPage = (page: MobileServerEvent) =>
      event.viewerId ? ctx.remote.sendToViewer(event.viewerId, page) : reply(page);
    replyPage({
      type: "session.list.ok",
      ...(event.requestId ? { requestId: event.requestId } : {}),
      nextCursor,
      sessions: sessions.flatMap((s) =>
        s.parentSessionId || s.origin === "subagent"
          ? []
          : [
              {
                id: s.id,
                title: s.title,
                cwd: s.cwd,
                updatedAt: s.updatedAt,
                lastActivityAt: s.updatedAt,
                createdAt: s.createdAt,
                origin: s.origin,
                ...(awaitingApproval.has(s.id) ? { awaitingApproval: true } : {}),
                ...(s.model ? { model: s.model } : {}),
                ...(s.provider ? { provider: s.provider } : {}),
              },
            ],
      ),
      activeSessionId,
      ...(awaitingApprovalSessionIds ? { awaitingApprovalSessionIds } : {}),
    });
    if (activeSessionId) {
      if (deviceId) ctx.sendMobilePermissionMode(deviceId, activeSessionId);
      else {
        reply({
          type: "permission.mode",
          sessionId: activeSessionId,
          mode: ctx.mobilePermissionModes.get(activeSessionId) ?? "default",
        });
      }
    }
    return;
  }
  if (event.type === "session.history") {
    if (ctx.externalCommands?.isExternal(event.sessionId, event.viewerId)) {
      if (event.viewerId)
        ctx.remote.sendToViewer(event.viewerId, {
          type: "error",
          message: "External history requires the selected paged output recovery",
        });
      return;
    }
    try {
      const events = await buildSessionHistory(
        event.sessionId,
        getSessionTranscript,
        transcriptUserDisplay,
      );
      reply({ type: "session.history.ok", sessionId: event.sessionId, events });
    } catch (err) {
      reply({
        type: "error",
        message: `读取会话历史失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return;
  }
  if (event.type === "session.sync") {
    // External output is sent only through the selected per-socket authority;
    // negotiated peers already receive its head on their bounded journal pages.
    if (ctx.externalCommands?.isExternal(event.sessionId, event.viewerId)) return;
    const selectionRevision = st.selectionRevision;
    const ownerRevision = bridge.sessionPanelOwnerRevision?.(event.sessionId);
    const current = () =>
      ctx.getBridge() === bridge &&
      st.selectionRevision === selectionRevision &&
      (!deviceId || ctx.deviceState(deviceId) === st) &&
      !ctx.externalCommands?.isExternal(event.sessionId, event.viewerId) &&
      bridge.sessionPanelOwnerRevision?.(event.sessionId) === ownerRevision &&
      (!event.viewerId || !deviceId || ctx.remote.hasAuthenticatedViewer(event.viewerId, deviceId));
    let snapshot = await readMobileSnapshot(
      bridge,
      event.sessionId,
      typeof event.sinceSeq === "number" ? event.sinceSeq : 0,
    );
    // A cursor from an earlier Main lifetime cannot filter this process's log.
    // Legacy peers omit epochs and retain the original incremental contract.
    if (event.epoch && snapshot.epoch && event.epoch !== snapshot.epoch) {
      if (!current()) return;
      snapshot = await readMobileSnapshot(bridge, event.sessionId, 0);
    }
    if (!current()) return;
    reply({
      type: "session.snapshot",
      sessionId: event.sessionId,
      entries: snapshot.events,
      nextSeq: snapshot.nextSeq,
      ...(snapshot.outputCursor ? { outputCursor: snapshot.outputCursor } : {}),
      ...(snapshot.epoch ? { epoch: snapshot.epoch } : {}),
      ...(snapshot.historicalGap ? { historicalGap: true } : {}),
    });
    await ctx.replayPendingMobileApprovals(event.sessionId, deviceId, event.viewerId);
    return;
  }
  if (event.type === "permission.setMode") {
    st.permissionMode = event.mode;
    const sessionId = event.sessionId ?? st.selectedSessionId;
    if (sessionId) {
      ctx.mobilePermissionModes.set(sessionId, event.mode);
      ctx.sendSelectedMobilePermissionModes();
      ctx.broadcastDesktopSessionSettings({ sessionId, permissionMode: event.mode });
    } else {
      // No session is bound yet; keep this as the preset for the next mobile
      // session this device creates, then promote it into the session map.
      st.permissionMode = event.mode;
      reply({ type: "permission.mode", mode: event.mode });
    }
    return;
  }
  if (event.type === "model.set") {
    // Legacy and unused: no shipped client sends it, and its session-less
    // agent/configure rewrote the GLOBAL default model (settings.defaults.text)
    // for every Desktop session. The phone now picks a model per turn via
    // chat.send's modelKey/nativeConnectionId, so refuse instead of mutating.
    reply({ type: "error", message: "请在对话的模型选择器中选择模型。" });
    return;
  }
  if (
    event.type === "goal.clear" ||
    event.type === "goal.get" ||
    event.type === "goal.update" ||
    event.type === "goal.extend"
  ) {
    const responseType =
      event.type === "goal.extend"
        ? "goal.extended"
        : event.type === "goal.clear"
          ? "goal.cleared"
          : event.type === "goal.get"
            ? "goal.state"
            : "goal.updated";
    try {
      if (!ctx.externalCommands) throw new Error("Native Session authority unavailable");
      if (
        event.type === "goal.get" &&
        ctx.externalCommands.isExternal(event.sessionId, event.viewerId)
      ) {
        reply({
          type: "goal.state",
          sessionId: event.sessionId,
          requestId: event.requestId,
          ok: false,
          unsupported: true,
          message: "External Goal controls require the Desktop owner",
        });
        return;
      }
      const authority = await ctx.externalCommands.authorizeNative(
        event.viewerId,
        deviceId,
        event.sessionId,
      );
      const method =
        event.type === "goal.extend"
          ? "agent/goalExtend"
          : event.type === "goal.get"
            ? "agent/goalGet"
            : event.type === "goal.update"
              ? "agent/goalUpdate"
              : event.expectedGoalId
                ? "agent/goalDelete"
                : "agent/goalClear";
      const {
        type: _type,
        deviceId: _device,
        viewerId: _viewer,
        requestId: _request,
        ...params
      } = event;
      authority.assertCurrent();
      const cold =
        event.type === "goal.get" && ctx.readColdGoal && !bridge.hasLiveWorker()
          ? await ctx.readColdGoal(event.sessionId)
          : undefined;
      authority.assertCurrent();
      if (cold?.external) throw Error("External Goal controls require the Desktop owner");
      const res = cold
        ? { ok: true as const, result: cold.goal }
        : await injectAndAwaitResult(
            bridge,
            method,
            params,
            { origin: "mobile", producer: "mobile-goal-control" },
            undefined,
            event.type === "goal.get" ? undefined : authority.assertCurrent,
          );
      authority.assertCurrent();
      if (!res.ok) throw new Error(res.message);
      const value = res.result as {
        updated?: boolean;
        cleared?: boolean;
        deleted?: boolean;
        goal?: string | null;
        goalId?: string;
        revision?: number;
        paused?: boolean;
      };
      if (event.type === "goal.update" && !value.updated)
        throw new Error("Goal changed; refresh and retry");
      if (event.type === "goal.clear" && event.expectedGoalId && !value.deleted)
        throw new Error("Goal changed; refresh and retry");
      if (event.type === "goal.extend") {
        reply({
          type: "goal.extended",
          sessionId: event.sessionId,
          requestId: event.requestId,
          ok: true,
        });
      } else if (event.type === "goal.clear") {
        reply({
          type: "goal.cleared",
          sessionId: event.sessionId,
          requestId: event.requestId,
          ok: true,
          cleared: value.cleared ?? value.deleted,
        });
      } else {
        reply({
          type: responseType as "goal.state" | "goal.updated",
          sessionId: event.sessionId,
          requestId: event.requestId,
          ok: true,
          goal:
            typeof value.goal === "string" && value.goalId && value.revision
              ? {
                  objective: value.goal,
                  goalId: value.goalId,
                  revision: value.revision,
                  paused: value.paused === true,
                }
              : null,
        });
      }
    } catch (error) {
      reply({
        type: responseType,
        sessionId: event.sessionId,
        requestId: event.requestId,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      } as MobileServerEvent);
    }
    return;
  }
}

/** Desktop's own subagent data: the same reads its subagent panel uses. */
function defaultSubagentDeps(
  ctx: OrchestratorCtx,
  viewer?: string,
  device?: string,
): SubagentCommandDeps {
  return {
    control: async (root, parent, child, action, assertLineage) => {
      const bridge = ctx.getBridge();
      if (
        !viewer ||
        !device ||
        !ctx.remote.hasAuthenticatedViewer(viewer, device) ||
        !bridge?.hasLiveWorker() ||
        !ctx.externalCommands
      )
        return { status: "stale" };
      const authority = await ctx.externalCommands.authorizeNative(viewer, device, root);
      const assertCurrent = () => {
        authority.assertCurrent();
        if (ctx.getBridge() !== bridge || !ctx.remote.hasAuthenticatedViewer(viewer, device))
          throw new Error("Device disconnected");
        assertLineage();
      };
      assertCurrent();
      const outcome = await bridge
        .requestWorker(
          "agent/subagentControl",
          {
            sessionId: parent,
            childSessionId: child,
            ...action,
          },
          8000,
          {
            failFast: true,
            settleOnExit: true,
            meta: { origin: "mobile", producer: "mobile-subagent" },
          },
        )
        .catch(() => undefined);
      // The worker may have consumed the command before the connection was lost.
      if (!outcome?.ok) return { status: "unknown" };
      try {
        assertCurrent();
      } catch {
        return { status: "unknown" };
      }
      return outcome.result as Awaited<ReturnType<NonNullable<SubagentCommandDeps["control"]>>>;
    },
    authorizeSession: async (sessionId) => {
      if (!ctx.sessionReadAuthority) throw new Error("Session authority unavailable");
      return ctx.sessionReadAuthority(sessionId);
    },
    parentOf: (sessionId) => {
      const state = new SessionManager().readSessionState(sessionId);
      return state ? state.parentSessionId || undefined : null;
    },
    listChildren: (parentSessionId, cursor, limit) =>
      listDiskSessions({ parentSessionId, cursor, limit }),
    readTranscript: (sessionId) =>
      buildSessionHistory(sessionId, getSessionTranscript, transcriptUserDisplay),
  };
}
