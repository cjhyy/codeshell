import { mobileSessionControls } from "./session-runtime.js";
import type { SessionControl, SessionInputKey } from "@cjhyy/code-shell-core/session-v2";
import { answerComposer } from "./composer.js";
import type { AuthenticatedRoomPhoneEvent as AuthenticatedMobileClientEvent } from "../../host/rooms/phone-contracts.js";
import { getTrustCachedSync } from "@cjhyy/code-shell-host/project-trust";
import { randomUUID } from "node:crypto";
import type { MobileApprovalAccess } from "../../shared/pending-approvals.js";
import { logPhoneDecision, phoneVia, type PhoneApprovalLog } from "./approval-log-phone.js";
import {
  desktopDefaultPermission,
  mobileUploadErrorCode,
  type ClaimedMobileUpload,
  type MobileClientEvent,
  type MobileServerEvent,
  type PermissionMode,
  type RemoteHostManager,
  type RoomPublic,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { RoomManager, RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import type { WorkerFrameMeta } from "@cjhyy/code-shell-server/worker";
import { openGoalControlAdmission } from "../goal-control-admission.js";
import { listDiskSessions } from "@cjhyy/code-shell-server/storage";
import type { AgentBridge } from "../agent-bridge.js";
import type { ApprovalBridge } from "../cc-room/approval-bridge.js";
import {
  mobileRoomModeRequesterKey,
  type RoomModeAuthority,
} from "../cc-room/room-mode-authority.js";
import { SessionManager } from "@cjhyy/code-shell-core";
import { handleCcRoomEvent } from "../../host/rooms/phone-cc-events.js";
import {
  handleSubagentCommand,
  isSubagentEvent,
  type SubagentCommandDeps,
} from "./subagent-commands.js";
import type { ExternalRuntimeModelEntry } from "@cjhyy/code-shell-core/browser/session";
import type { mobileNewSessionAuthority } from "./output-recovery-authority.js";
import { handleRoomEvent } from "../../host/rooms/phone-events.js";
import {
  handleOutputHistoryRecoveryCommand,
  type MobileOutputHistoryService,
} from "./output-history-commands.js";
import {
  dispatchSessionInput,
  type SessionInputDispatchContext,
} from "./dispatch-session-input.js";
import { answerMobileModelCatalog } from "./native-model.js";
import { cancelMobileRunAdmissions } from "./run-admission.js";

/**
 * The remote host tags authenticated events with both the device id and a
 * per-socket viewer id. Device state/replies remain shared per phone, while
 * transcript ownership follows the exact tab that subscribed.
 */
export type { AuthenticatedMobileClientEvent };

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
export interface OrchestratorCtx extends SessionInputDispatchContext {
  canChangeComposerMode?(sessionId: string, cwd: string, mainRoot?: string): boolean;
  commitComposerMode?(
    input: import("../../shared/shell-business-contracts.js").ShellBusinessOperations["session/confirmPermission"]["input"],
  ): Promise<void>;
  confirmComposerMode?(sessionId: string, cwd: string, mode: PermissionMode): Promise<boolean>;
  /** Mimi's own Session: the phone may view it but never run, stop or reconfigure it. */
  isMimiSession?(sessionId: string): boolean;
  readColdGoal?(
    sessionId: string,
  ): Promise<
    import("../../shared/goal-recovery.js").GoalRecoveryOperations["goals/read"]["result"]
  >;
  readCcRoom: import("../../shared/cc-room-reads.js").ReadCcRoom;
  listDiskSessions?: typeof listDiskSessions;
  externalRuntimeModels?: () => Promise<ExternalRuntimeModelEntry[]>;
  outputHistoryRecovery?: MobileOutputHistoryService;
  newSessionAuthority?: typeof mobileNewSessionAuthority;
  /** Throws unless none of these inputs arrived and none can arrive any more. */
  settleUnanswered?(deviceId: string, inputs: readonly SessionInputKey[]): Promise<void>;
  remote: RemoteHostManager;
  roomManager?: RoomManager;
  approvalBridge?: Pick<ApprovalBridge, "respond" | "pendingRequests" | "pendingToolIdsByRoom">;
  verifyRelay?: (input: {
    deviceId: string;
    viewerId: string;
    relay: NonNullable<Extract<AuthenticatedMobileClientEvent, { type: "approval.respond" }>["relay"]>;
    sessionId: string;
    requestId: string;
    signal: AbortSignal;
  }) => Promise<boolean>;
  pendingApprovals: Pick<MobileApprovalAccess, "find" | "pendingSessions">;
  /** Desktop's local log of people's decisions. Recording never changes a decision. */
  approvalLog: PhoneApprovalLog;
  deviceState: (deviceId: string) => MobileDeviceState;
  ensureMobileSessionId: (state: MobileDeviceState) => string;
  lookupDiskSessionCwd: (sessionId: string) => Promise<string | null | undefined>;
  effectiveMobileRunCwd: (state: MobileDeviceState) => string;
  resolveMobileProjectRoot: (
    projectId: string,
    rootId?: string,
  ) => { projectId: string; rootId: string; cwd: string };
  validateMobileSessionCwd: (cwd: string) => Promise<boolean>;
  sendMobilePermissionMode: (deviceId: string | undefined, sessionId: string) => void;
  sendSelectedMobilePermissionModes: () => void;
  replayPendingMobileApprovals: (
    sessionId: string,
    deviceId?: string,
    viewerId?: string,
  ) => void | Promise<void>;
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
  sessionReadAuthority?: SubagentCommandDeps["authorizeSession"];
  /** Subagent reads (tests inject; Desktop uses the disk Session store). */
  subagents?: SubagentCommandDeps;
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

const RELAY_REFUSED_MESSAGE =
  "This request cannot be answered from the team lead's chat. Open the member's chat to answer it.";
const STALE_APPROVAL_MESSAGE =
  "This confirmation has expired, was already handled, or belongs to another session.";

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
  if (event.type === "goal.consent.reply") {
    if (event.viewerId && event.deviceId)
      await ctx.externalCommands?.replyGoalConsent(event, event.viewerId, event.deviceId);
    return;
  }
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
      event.type === "session-v2/rooms/open" ||
      event.type === "session-v2/rooms/create")
  )
    ctx.roomModes?.cancelRequester(mobileRoomModeRequesterKey(event.viewerId));
  const commandSelection = ctx.externalCommands?.observe(event);
  if (event.type === "attachment.upload.begin") {
    const deviceId = event.deviceId;
    if (!deviceId) return;
    try {
      const ticket = ctx.uploads.begin(
        deviceId,
        {
          clientId: event.clientId,
          name: event.name,
          mime: event.mime,
          size: event.size,
        },
        event.roomInput,
        event.resumable,
      );
      ctx.remote.sendToDevice(deviceId, { type: "attachment.upload.ready", ...ticket });
    } catch (error) {
      ctx.remote.sendToDevice(deviceId, {
        type: "attachment.upload.failed",
        clientId: event.clientId,
        message: error instanceof Error ? error.message : String(error),
        code: mobileUploadErrorCode(error),
      });
    }
    return;
  }
  if (event.type === "composer.read" || event.type === "composer.setMode") {
    const { viewerId, deviceId } = event;
    if (viewerId && deviceId && ctx.remote.hasAuthenticatedViewer(viewerId, deviceId))
      await answerComposer(
        ctx,
        { ...event, viewerId, deviceId },
        ctx.isMimiSession ?? isPersistedMimiSession,
      );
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
  // ── Child controls for the currently selected native Session ──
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
  // CLI operations use a more specific route within the room protocol.
  if (event.type.startsWith("session-v2/rooms/cli/")) {
    const { roomManager, approvalBridge } = ctx;
    if (!roomManager || !approvalBridge) throw Error("Room services unavailable");
    await handleCcRoomEvent({ ...ctx, roomManager, approvalBridge }, event);
    return;
  }
  // ── Rooms (independent of the chat worker bridge) ─────────────────────
  if (event.type.startsWith("session-v2/rooms/")) {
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
      st.sessionId !== selection.sessionId ||
      st.selectedSessionId !== selection.selectedSessionId ||
      st.selectedCwd !== selection.selectedCwd ||
      st.selectedProjectId !== selection.selectedProjectId ||
      st.selectedRootId !== selection.selectedRootId ||
      st.permissionMode !== selection.permissionMode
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
      if (
        ctx.requireModeReceipt &&
        !event.inheritDesktopPermission &&
        event.permissionMode &&
        event.permissionMode !== "default"
      )
        throw Error("请先创建会话，再确认批准方式。");
      selection = await resolveMobileSessionCreateTarget(event, {
        resolveProjectRoot: ctx.resolveMobileProjectRoot,
        isLegacyCwdAllowed: ctx.validateMobileSessionCwd,
      });
      if (event.unanswered?.length) {
        if (!deviceId || !ctx.settleUnanswered) throw Error("无法确认第一条消息是否已经到达电脑。");
        const { selectionRevision } = st;
        await ctx.settleUnanswered(deviceId, event.unanswered);
        if (st.selectionRevision !== selectionRevision)
          throw Error("会话选择已改变，请确认当前会话后重试。");
      }
      const sessionId = `mobile-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      nextState = {
        ...st,
        permissionMode:
          event.permissionMode ??
          (ctx.requireModeReceipt ? "default" : (st.permissionMode ?? "default")),
        sessionId,
        selectedSessionId: sessionId,
        selectionRevision: (st.selectionRevision ?? 0) + 1,
        selectedCwd: selection.cwd,
        selectedProjectId: selection.projectId,
        selectedRootId: selection.rootId,
      };
      if (event.inheritDesktopPermission) {
        const cwd = ctx.effectiveMobileRunCwd(nextState);
        const mode = desktopDefaultPermission(
          cwd,
          selection.projectId === null || getTrustCachedSync(cwd) === "trusted",
        );
        nextState.permissionMode = mode === "plan" ? "default" : mode;
      }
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
    const viewerId = event.viewerId;
    const { text, attachments, permissionMode, nativeConnectionId, modelKey, modelTraceSource } =
      event;
    const result = await dispatchSessionInput(ctx, {
      sessionId,
      clientMessageId: event.clientMessageId,
      viewerId,
      deviceId,
      input: { text, attachments, permissionMode, nativeConnectionId, modelKey, modelTraceSource },
      selection: {
        fallbackCwd: () => ctx.effectiveMobileRunCwd(st),
        projectId: st.selectedProjectId ?? undefined,
        rootId: st.selectedRootId,
        permissionMode: st.permissionMode,
        freshNative: sessionId === st.sessionId,
      },
      nativeAccepted:
        viewerId && deviceId
          ? () =>
              ctx.externalCommands?.observe({
                type: "session.select",
                sessionId,
                viewerId,
                deviceId,
              })
          : undefined,
    });
    if (result.status === "no_reply") return;
    const send =
      result.external && viewerId
        ? (response: MobileServerEvent) => ctx.remote.sendToViewer(viewerId, response)
        : reply;
    switch (result.status) {
      case "rejected":
        send({ type: "error", message: result.message, clientMessageId: event.clientMessageId });
        break;
      case "unknown":
        send({
          type: "chat.uncertain",
          sessionId,
          clientMessageId: result.clientMessageId,
          message: result.message,
        });
        break;
      case "accepted":
        send({
          type: "chat.accepted",
          sessionId,
          cwd: result.cwd,
          clientMessageId: result.clientMessageId,
          attachments: result.attachments,
          ...(result.modelKey ? { modelKey: result.modelKey } : {}),
          ...(result.nativeConnectionId ? { nativeConnectionId: result.nativeConnectionId } : {}),
        });
        break;
    }
    return;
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
  // The relay never selects a different Session. Fence this exact viewer before
  // reading the worker, then recheck membership and the fence just before use.
  const relayApproval = async (
    command: Extract<AuthenticatedMobileClientEvent, { type: "approval.respond" | "approval.keepWaiting" }>,
  ) => {
    const { viewerId, deviceId, sessionId, relay } = command;
    const commands = ctx.externalCommands;
    if (!viewerId || !deviceId || !sessionId || !relay || !commands || !ctx.verifyRelay ||
        sessionId === relay.sessionId ||
        (command.type === "approval.respond" && (command.pathScope || (command.scope && command.scope !== "once"))))
      return;
    const selection = commands.captureSelectedAuthority(viewerId, deviceId, relay.sessionId);
    if (commands.isExternal(relay.sessionId, viewerId) || commands.isExternal(sessionId)) return;
    const pending = await ctx.pendingApprovals.find(sessionId, command.approvalId);
    if (!pending || pending.connectionId !== command.connectionId || pending.generation !== command.generation)
      return;
    // The request is still open, so a refusal must not tell the phone it has ended.
    if (!await ctx.verifyRelay({ viewerId, deviceId, sessionId, requestId: pending.requestId, relay, signal: selection.signal }).catch(() => false))
      return { refused: true as const };
    return { pending, current: () => {
      try {
        selection.assertCurrent();
        return !commands.isExternal(relay.sessionId, viewerId) && !commands.isExternal(sessionId);
      } catch { return false; }
    }};
  };
  if (event.type === "approval.respond") {
    const selectedSessionId = resolveSessionId(event.sessionId);
    const failed = (status: "stale" | "rejected" | "unknown", message: string) => {
      const error: MobileServerEvent = {
        type: "error", approvalId: event.approvalId, message,
        approvalRoute: {
          sessionId: selectedSessionId, connectionId: event.connectionId,
          generation: event.generation, status,
        },
      };
      if (event.viewerId) ctx.remote.sendToViewer(event.viewerId, error);
      else reply(error);
    };
    if (!event.relay && ctx.externalCommands?.isExternal(selectedSessionId, event.viewerId)) {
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
        if (!settled) failed("stale", "审批已结束，或不属于当前会话。");
      } catch (error) {
        failed("unknown", error instanceof Error ? error.message : "审批未提交。");
      }
      return;
    }
    const sessionId = selectedSessionId;
    const proof = event.relay ? await relayApproval(event).catch(() => undefined) : undefined;
    const relay = proof && !("refused" in proof) ? proof : undefined;
    const pending = event.relay ? relay?.pending : await ctx.pendingApprovals.find(sessionId, event.approvalId);
    if (event.viewerId && deviceId && !ctx.remote.hasAuthenticatedViewer(event.viewerId, deviceId))
      return;
    if (proof && "refused" in proof) {
      failed("rejected", RELAY_REFUSED_MESSAGE);
      return;
    }
    if (
      !pending || (relay && !relay.current()) ||
      (event.connectionId !== undefined && event.connectionId !== pending.connectionId) ||
      (event.generation !== undefined && event.generation !== pending.generation)
    ) {
      failed("stale", STALE_APPROVAL_MESSAGE);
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
      { ...route, decision, decidedOn: "mobile" },
      { origin: "mobile", producer: "mobile-approval" },
    );
    if (workerHoldsNoSuchRequest(result)) {
      // Our copy outlived the worker's request: retire it on every surface so
      // no phone or window keeps a card nobody can answer.
      await ctx.broadcastApprovalResolved(route);
      failed("stale", STALE_APPROVAL_MESSAGE);
      return;
    }
    if (!result.ok) {
      failed(result.code === undefined ? "unknown" : "rejected", result.message);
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
    const proof = event.relay ? await relayApproval(event).catch(() => undefined) : undefined;
    const relay = proof && !("refused" in proof) ? proof : undefined;
    const pending = event.relay ? relay?.pending : ctx.externalCommands?.isExternal(sessionId, event.viewerId)
      ? undefined
      : await ctx.pendingApprovals.find(sessionId, event.approvalId);
    if (event.viewerId && deviceId && !ctx.remote.hasAuthenticatedViewer(event.viewerId, deviceId))
      return;
    if (
      !pending || (relay && !relay.current()) ||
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
    // Scoped stops are fenced by the confirmed worker or runtime stop signal.
    if (event.expectedRunId === undefined) cancelMobileRunAdmissions(ctx.remote, sessionId);
    const status = await mobileSessionControls(
      ctx, bridge, injectAndAwaitResult, sessionId, event.viewerId, deviceId,
    ).stop(event.expectedRunId).catch(() => "rejected" as const);
    if (event.viewerId && event.requestId && event.expectedRunId) {
      ctx.remote.sendToViewer(event.viewerId, {
        type: "run.stopResult", sessionId, expectedRunId: event.expectedRunId,
        requestId: event.requestId, status,
      });
    } else if (event.viewerId && (status === "rejected" || status === "unknown")) {
      ctx.remote.sendToViewer(event.viewerId, {
        type: "error", message: "External cancel authority unavailable",
      });
    }
    return;
  }
  if (event.type === "permission.setMode") {
    const sessionId = event.sessionId ?? st.selectedSessionId;
    if (ctx.requireModeReceipt) {
      // Legacy selectors cannot grant authority or follow a previous selection.
      if (sessionId && st.selectedSessionId === sessionId)
        reply({
          type: "permission.mode",
          sessionId,
          mode: ctx.mobilePermissionModes.get(sessionId) ?? "default",
        });
      return;
    }
    st.permissionMode = event.mode;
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
    let externalRead = false;
    try {
      const controls = mobileSessionControls(ctx, bridge, injectAndAwaitResult,
        event.sessionId, event.viewerId, deviceId);
      externalRead = event.type === "goal.get" && controls.readUnavailable;
      const kind = event.type === "goal.extend" ? "goalExtend"
        : event.type === "goal.get" ? "goalGet"
        : event.type === "goal.update" ? "goalUpdate"
        : event.expectedGoalId ? "goalDelete" : "goalClear";
      const {
        type: _type, deviceId: _device, viewerId: _viewer, requestId: _request,
        sessionId: _id, ...fields
      } = event;
      const value = await controls.run({ ...fields, kind } as SessionControl) as {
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
        // A paired Host can own other runtimes without owning this selection.
        // Background reads must not report that as a failed user action.
        ...(externalRead
          ? { unsupported: true, message: "当前托管会话的目标暂不可用，请在电脑上查看。" }
          : { message: error instanceof Error ? error.message : String(error) }),
      } as MobileServerEvent);
    }
    return;
  }
}

/** Validate the selected root and ancestry before forwarding live commands. */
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
  };
}
