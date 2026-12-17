import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { randomUUID } from "node:crypto";
import type { OwnedOutputHint } from "../shared/output-audiences.js";
import type { MobileApprovalAccess } from "../shared/pending-approvals.js";
import { readMobileSnapshot } from "./mobile-remote/read-snapshot.js";
/**
 * Mobile-remote orchestration — routes authenticated mobile client events
 * (chat / approvals / sessions / rooms / cc-rooms) into the SAME run and
 * permission path the renderer uses, via AgentBridge.injectWorkerMessage.
 * There is no second run loop: chat/approval/cancel become the identical
 * JSON-RPC lines the renderer's preload rpc() would emit, so the core
 * permission engine, goal logic, and snapshots all apply unchanged.
 *
 * Extracted from main/index.ts. The transport primitives (RemoteHostManager,
 * RoomManager, uploads, …) live in @cjhyy/code-shell-server; this glue stays
 * desktop-side because it bridges to the AgentBridge worker, desktop window
 * IPC broadcast, and desktop services (settings, workspaces, transcripts).
 */

import { persistedGoalAttention } from "./external-runtime-goal-attention.js";
import { getPersistedTrustSync, getTrustCachedSync } from "./trust-store.js";
import { Methods, sessionsRoot } from "@cjhyy/code-shell-core";
import type { SessionInputKey } from "@cjhyy/code-shell-core/session-v2";
import { hasUnrestrictedComposerModes } from "./mobile-remote/native-model.js";
import { workProposals } from "./mobile-remote/composer.js";
import { MobilePermissionModes } from "./mobile-remote/permission-modes.js";
import { isRemoteTerminalEvent } from "./mobile-remote/terminal-port.js";
import type { RemoteTerminals } from "./mobile-remote/remote-terminals.js";
import {
  roomInputReceipt,
  roomInputEvidence,
  type RoomManager,
} from "@cjhyy/code-shell-host/external-rooms";
import type { ShellBusinessOperations } from "../shared/shell-business-contracts.js";
import {
  mobileInputContentStamp,
  MobileNativeSubmissions,
} from "./mobile-remote/native-submissions.js";
import { MobileOutputRecovery } from "./mobile-remote/output-recovery.js";
import {
  mobileOutputRecoveryAuthority,
  mobileSessionCommandAuthority,
  mobileNewSessionAuthority,
} from "./mobile-remote/output-recovery-authority.js";
import {
  MobileExternalRuntimeCommands,
  isPersistedExternalRuntime,
  persistedExternalRuntimeModelKey,
  type MobileRuntimeStart,
} from "./mobile-remote/external-runtime-commands.js";
import { ExternalRuntimeMirror, type ExternalRuntimeControl } from "./external-runtime-control.js";
import type {
  ExternalApprovalEvent,
  ExternalRuntimeApprovals,
} from "./external-runtime-approvals.js";
import {
  parseExternalRuntimeModelKey,
  type ExternalRuntimeModelEntry,
} from "../shared/external-runtime-models.js";
import { SessionManager } from "@cjhyy/code-shell-core";
import { requireRendererProjectEntryPath } from "./renderer-project-path.js";
import type { OwnedExternalStreamEntry } from "./owned-external-stream.js";
import {
  type ClaimedMobileUpload,
  type MobileSessionInputFields,
  type MobileProjectMeta,
  type MobileServerEvent,
  type MobileUploadService,
  type PermissionMode,
  type RemoteHostManager,
  type RoomPublic,
} from "@cjhyy/code-shell-server/mobile-remote";
import type { AgentBridge } from "./agent-bridge.js";
import { resolveNoRepoCwd } from "./no-repo-cwd.js";
import type { ApprovalBridge } from "./cc-room/approval-bridge.js";
import type { TranscriptSubscriptionManager } from "./cc-room/transcript-subscriptions.js";
import { dlog } from "./desktop-logger.js";
import {
  handleClientEvent,
  type AuthenticatedMobileClientEvent,
  type MobileDeviceState,
  type OrchestratorCtx,
} from "./mobile-remote/handle-client-event.js";
import { getProjectStore } from "./project-store.js";
import { toMobileProjectMeta } from "./mobile-project-meta.js";
import type {
  OutputHistoryRecoveryAuthorization,
  OutputHistoryRecoveryCaller,
} from "./session-output-history-recovery.js";
import type { MobileOutputHistoryService } from "./mobile-remote/output-history-commands.js";
import {
  MobileTurnQueueHost,
  roomInputAuthority,
  runQueuedDispatch,
  type QueueableMobileSend,
  type QueuedDispatch,
  type QueuedSessionAuthority,
} from "./mobile-remote/turn-queue-host.js";
import { onRunStopRequested } from "./run-stop-signals.js";
import {
  captureMobileRunAdmission,
  fenceMobileRunAdmissionsOnStop,
} from "./mobile-remote/run-admission.js";
import { dispatchSessionInput, type SelectedSessionInput } from "./mobile-remote/dispatch-session-input.js";
import type { TurnQueueDispatchResult } from "@cjhyy/code-shell-server/mobile-remote";
export { toMobileProjectMeta } from "./mobile-project-meta.js";
import { getSessionCwdIndex } from "./session-cwd-index.js";
import { lstatSync, realpathSync } from "node:fs";
import { findMainWorktreeRoot } from "@cjhyy/code-shell-capability-coding/git";
import {
  getSessionWorkspaceForUi,
  getSessionWorkspaceAuthorityForUi,
} from "./session-workspace-service.js";

import {
  canonicalRoomDirectory,
  mobileRoomModeRequesterKey,
  type RoomModeAuthority,
} from "./cc-room/room-mode-authority.js";

export { injectAndAwaitResult } from "./mobile-remote/handle-client-event.js";
export type { AuthenticatedMobileClientEvent } from "./mobile-remote/handle-client-event.js";

import { isRoomPhoneEvent } from "../host/rooms/phone-route.js";
import type { NativeRooms } from "./desktop-host/rooms-client.js";
export interface MobileRemoteOrchestratorDeps {
  readColdGoal?: OrchestratorCtx["readColdGoal"];
  hostedRooms?: Pick<NativeRooms, "phone" | "left" | "cancel">;
  confirmComposerMode?: OrchestratorCtx["confirmComposerMode"];
  readCcRoom?: OrchestratorCtx["readCcRoom"];
  readMobileInput?(
    input: ShellBusinessOperations["transcripts/mobileInput"]["input"],
  ): Promise<ShellBusinessOperations["transcripts/mobileInput"]["result"]>;
  listDiskSessions?: OrchestratorCtx["listDiskSessions"];
  remote: RemoteHostManager;
  registeredSessions?: (ids: string[]) => Promise<string[]>;
  /** The Host's decision of permission and model for each phone turn. */
  admitRun?: import("./run-admission-client.js").AdmitRun;
  uploads: MobileUploadService;
  pendingApprovals: MobileApprovalAccess;
  /** Desktop's local log of the decisions people make on a phone. */
  approvalLog: OrchestratorCtx["approvalLog"];
  roomManager?: RoomManager;
  roomHistory?: OrchestratorCtx["roomHistory"];
  approvalBridge?: Pick<ApprovalBridge, "respond" | "pendingRequests" | "pendingToolIdsByRoom">;
  transcriptSubscriptions?: TranscriptSubscriptionManager;
  /** The agent worker bridge; null until the first window creates it. */
  getBridge: () => AgentBridge | null;
  getExternalRuntimeControl?: () => ExternalRuntimeControl | null;
  /** Synchronous external runtime state; an empty mirror when absent. */
  externalRuntimeMirror?: ExternalRuntimeMirror;
  getExternalRuntimeModels?: () => Promise<ExternalRuntimeModelEntry[]>;
  startMobileRuntime?: (request: MobileRuntimeStart) => Promise<void>;
  getExternalRuntimeApprovals?: () => ExternalRuntimeApprovals | null;
  /** Host authority for external CLI room permission modes. */
  roomModes?: RoomModeAuthority;
  /** Desktop's linked-session project gate (shared with ccRoom.takeOverLinkedSession). */
  requireLinkedSessionPath?: (cwd: unknown) => Promise<string>;
  /** Send an IPC payload to every live desktop window. */
  broadcastToWindows: (channel: string, payload: unknown) => void;
  /** Shared Desktop terminals; absent hosts answer every terminal event as disabled. */
  terminals?: Pick<RemoteTerminals, "handle" | "releaseViewer">;
}

export class MobileRemoteOrchestrator {
  private readonly mobileDeviceStates = new Map<string, MobileDeviceState>();
  private readonly mobileSessionCwds = new Map<string, string | null>();
  private readonly mobilePermissionModes = new MobilePermissionModes();

  private readonly outputRecovery: MobileOutputRecovery;
  private readonly externalCommands: MobileExternalRuntimeCommands;
  private readonly nativeSubmissions: MobileNativeSubmissions;
  private outputHistoryRecoveryService?: MobileOutputHistoryService;
  private readonly turnQueue: MobileTurnQueueHost;
  constructor(private readonly deps: MobileRemoteOrchestratorDeps) {
    const externalMirror = deps.externalRuntimeMirror ?? new ExternalRuntimeMirror();
    this.externalCommands = new MobileExternalRuntimeCommands({
      authenticated: (viewer, device) => deps.remote.hasAuthenticatedViewer(viewer, device),
      authority: mobileSessionCommandAuthority,
      owner: (id) => deps.getBridge()?.panelOwnerWebContentsId(id),
      ownerRevision: (id) => deps.getBridge()?.sessionPanelOwnerRevision(id),
      control: () => deps.getExternalRuntimeControl?.() ?? null,
      mirror: externalMirror,
      isExternal: (id) =>
        externalMirror.hasSession(id) ||
        isPersistedExternalRuntime(new SessionManager().readSessionState(id)),
      exists: (id) => !!new SessionManager().readSessionState(id),
      attachmentPath: requireRendererProjectEntryPath,
      modelKey: (id) => persistedExternalRuntimeModelKey(new SessionManager().readSessionState(id)),
      startRuntime: deps.startMobileRuntime,
      approvals: deps.getExternalRuntimeApprovals,
      isGoalConsentTrusted: (mainRoot) => getTrustCachedSync(mainRoot) === "trusted",
      readGoalAttention: (id) => {
        const state = new SessionManager().readSessionState(id);
        if (isPersistedExternalRuntime(state)) return persistedGoalAttention(state);
      },
      readGoalReply: (id, goal) => {
        const state = new SessionManager().readSessionState(id);
        if (
          !state ||
          !isPersistedExternalRuntime(state) ||
          state.outputRecoveryIncomplete ||
          state.goalLifecycle?.goalId !== goal.goalId ||
          state.goalLifecycle.revision !== goal.revision ||
          !state.runId ||
          (state.externalGoalReply?.runId !== state.runId &&
            state.externalGoalReply?.sourceRunId !== state.runId)
        )
          return;
        return state.externalGoalReply;
      },
      goalConsentEvent: (viewer, event) => deps.remote.sendToViewer(viewer, event),
      approvalEvent: (viewer, event) => {
        if (event.type === "requested")
          deps.remote.sendRawToViewer(
            viewer,
            JSON.stringify({
              jsonrpc: "2.0",
              method: "agent/approvalRequest",
              params: {
                sessionId: event.sessionId,
                requestId: event.requestId,
                request: event.request,
              },
            }),
          );
        else
          deps.remote.sendToViewer(viewer, {
            type: "approval.resolved",
            approvalId: event.requestId,
            sessionId: event.sessionId,
            ...(event.approved !== undefined ? { approved: event.approved } : {}),
            ...(event.answer !== undefined ? { answer: event.answer } : {}),
          });
      },
    });
    externalMirror.subscribe((sessionId) => this.externalCommands.goalConsentChanged(sessionId));
    this.nativeSubmissions = new MobileNativeSubmissions(this.externalCommands);
    this.outputRecovery = new MobileOutputRecovery({
      root: sessionsRoot,
      hasLiveExternalProducer: (id) => externalMirror.hasSession(id),
      journalRequired: (id) =>
        externalMirror.hasSession(id) ||
        isPersistedExternalRuntime(new SessionManager().readSessionState(id)),
      authority: mobileOutputRecoveryAuthority,
      snapshot: (id, sinceSeq = 0) => {
        const bridge = this.deps.getBridge();
        return bridge ? readMobileSnapshot(bridge, id, sinceSeq) : undefined;
      },
      reply: (viewer, event) => this.deps.remote.sendToViewer(viewer, event),
      owner: (id) => this.deps.getBridge()?.panelOwnerWebContentsId(id),
      ownerRevision: (id) => this.deps.getBridge()?.sessionPanelOwnerRevision(id),
      authenticated: (viewer, device) => this.deps.remote.hasAuthenticatedViewer(viewer, device),
    });
    this.turnQueue = new MobileTurnQueueHost({
      remote: deps.remote,
      uploads: deps.uploads,
      releaseReconciled: (session, id) => this.nativeSubmissions.releaseReconciled(session, id),
      inputEvidence: async (entry, sentAt, terminalSeen) => {
        const { event, session } = entry.payload;
        if (event.type === "room.send") {
          if (!deps.roomManager?.getRoom(event.roomId)) return "unknown";
          return roomInputEvidence(
            deps.roomManager,
            event.roomId,
            roomInputReceipt(event, entry.clientMessageId, entry.deviceId),
            terminalSeen,
          );
        }
        if (!event.sessionId || !deps.readMobileInput) return "unknown";
        const authority = await mobileSessionCommandAuthority(event.sessionId);
        if (session?.stamp && authority.stamp !== session.stamp) return "unknown";
        const result = await deps.readMobileInput({
          sessionId: event.sessionId,
          clientMessageId: entry.clientMessageId,
          sentAt,
          contentStamp: mobileInputContentStamp(entry.text, entry.attachments),
        });
        authority.assertCurrent();
        return result;
      },
      isSessionBusy: (id) =>
        !!deps.getBridge()?.isSessionRunning(id) || externalMirror.isRunActive(id),
      isSessionAuthorized: (viewer, device, sessionId) =>
        this.selectedSessionAuthorized(viewer, device, sessionId),
      captureSession: (viewer, device, event) => this.captureQueuedSession(viewer, device, event),
      room: (roomId) => {
        const manager = deps.roomManager;
        if (!manager) return undefined;
        const room = manager.getRoom(roomId);
        const mode = manager.effectiveMode(roomId);
        return room
          ? {
              observing: room.linkedSessionMode === "observe-only",
              mode,
              authority: roomInputAuthority(room, mode),
              busy: manager.isExecutionBusy(roomId),
            }
          : undefined;
      },
      submit: (dispatch) => this.submitQueuedTurn(dispatch),
    });
    // Mode changes are refused while turns submitted under the current mode are
    // pending; an explicit close (any view) pauses them before the signal.
    deps.roomManager?.setHostTurnHooks({
      hasPendingTurns: (roomId) => this.turnQueue.hasPendingTurns({ kind: "room", roomId }),
      beforeClose: (roomId) => this.turnQueue.pauseForStop({ kind: "room", roomId }),
    });
    // Any stop of a Session run (Desktop, phone, task inbox) pauses its pending
    // turns and fences the direct sends still being prepared for it.
    onRunStopRequested((sessionId) => this.turnQueue.pauseForStop({ kind: "session", sessionId }));
    fenceMobileRunAdmissionsOnStop(deps.remote);
    // This command Host owns the FIFO, so it advertises the client capability.
    deps.remote.advertiseTurnQueue?.();
    deps.remote.advertiseGoalControls?.();
    deps.remote.advertiseExternalGoalConsent?.();
  }

  private selectedSessionAuthorized(viewer: string, device: string, sessionId: string): boolean {
    try {
      this.externalCommands.captureSelectedAuthority(viewer, device, sessionId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The authority a Session turn is admitted under: the tab's selection proves
   * it now; the Session/project stamp and the device's project binding are
   * kept so the turn can run later without that tab, and is refused if any of
   * them changed. External runtimes and native connection choices stay bound
   * to a live tab of the same device (the Host does not act for a device).
   */
  private async captureQueuedSession(
    viewer: string,
    device: string,
    event: Extract<QueueableMobileSend, { type: "chat.send" }>,
  ): Promise<QueuedSessionAuthority | undefined> {
    const sessionId = event.sessionId;
    if (!sessionId || !this.selectedSessionAuthorized(viewer, device, sessionId)) return undefined;
    const state = this.mobileDeviceStates.get(device);
    const deviceState: MobileDeviceState = {
      ...(state?.sessionId ? { sessionId: state.sessionId } : {}),
      selectedSessionId: sessionId,
      // A project binding applies only when the device selected this Session.
      ...(state?.selectedSessionId === sessionId
        ? {
            selectedCwd: state.selectedCwd,
            selectedProjectId: state.selectedProjectId,
            ...(state.selectedRootId ? { selectedRootId: state.selectedRootId } : {}),
          }
        : {}),
      ...(state?.permissionMode ? { permissionMode: state.permissionMode } : {}),
    };
    let viewerBound =
      !!event.nativeConnectionId ||
      !!event.modelKey ||
      this.externalCommands.isExternal(sessionId, viewer, sessionId === state?.sessionId);
    let stamp: string | undefined;
    try {
      stamp = (await mobileSessionCommandAuthority(sessionId)).stamp;
    } catch {
      // Not yet a persisted Session: only its live tab may run the turn.
      viewerBound = true;
    }
    if (!this.selectedSessionAuthorized(viewer, device, sessionId)) return undefined;
    return { viewerBound, ...(stamp ? { stamp } : {}), deviceState };
  }

  releaseViewer(viewerId: string): void {
    workProposals(this.deps.remote).revoke(viewerId);
    this.deps.hostedRooms?.left(viewerId);
    this.outputRecovery.revoke(viewerId);
    this.externalCommands.revoke(viewerId, true);
    // A disconnected tab cannot keep a mode-change card alive. A room that is
    // already running legitimately is not touched.
    this.deps.roomModes?.cancelRequester(mobileRoomModeRequesterKey(viewerId));
    this.turnQueue.releaseViewer(viewerId);
    this.deps.terminals?.releaseViewer(viewerId);
  }

  /** Installed once by Main's shared Desktop/mobile history composition. */
  setOutputHistoryRecoveryService(service: MobileOutputHistoryService): void {
    this.outputHistoryRecoveryService = service;
  }

  async authorizeOutputHistoryRecovery(
    sessionId: string,
    caller: Extract<OutputHistoryRecoveryCaller, { kind: "mobile" }>,
  ): Promise<OutputHistoryRecoveryAuthorization> {
    if (caller.kind !== "mobile") throw new Error("Invalid mobile recovery caller");
    const bridge = this.deps.getBridge();
    if (!bridge) throw new Error("Session bridge unavailable");
    const ownerRevision = bridge.sessionPanelOwnerRevision(sessionId);
    const selected = this.externalCommands.captureSelectedAuthority(
      caller.viewerId,
      caller.deviceId,
      sessionId,
    );
    const authority = await mobileSessionCommandAuthority(sessionId);
    const owner = bridge.panelOwnerWebContentsId(sessionId);
    const assertCurrent = () => {
      selected.assertCurrent();
      authority.assertCurrent();
      if (
        this.deps.getBridge() !== bridge ||
        bridge.sessionPanelOwnerRevision(sessionId) !== ownerRevision ||
        bridge.panelOwnerWebContentsId(sessionId) !== owner ||
        selected.owner !== owner ||
        selected.stamp !== authority.stamp
      )
        throw new Error("Session recovery authority changed");
    };
    assertCurrent();
    return {
      key: JSON.stringify([
        "mobile",
        caller.viewerId,
        caller.deviceId,
        selected.key,
        authority.stamp,
        owner,
        ownerRevision,
      ]),
      ownerWebContentsId: owner,
      projectId: authority.projectId ?? null,
      assertCurrent,
    };
  }

  /** Every old tab and approval is retired, not just the confirming caller. */
  async retireOutputHistorySession(sessionId: string): Promise<void> {
    const errors: unknown[] = [];
    const retirements: Array<void | Promise<void>> = [];
    for (const retire of [
      () => this.outputRecovery.revokeSession(sessionId),
      () => this.externalCommands.revokeSession(sessionId),
      () => this.deps.pendingApprovals.forgetSession(sessionId),
    ]) {
      try {
        retirements.push(retire());
      } catch (error) {
        errors.push(error);
      }
    }
    for (const result of await Promise.allSettled(retirements))
      if (result.status === "rejected") errors.push(result.reason);
    if (errors.length) throw new AggregateError(errors, "Session recovery retirement failed");
  }

  mirrorExternalOutputHint(entry: OwnedOutputHint, viewers: ReadonlySet<string>): void {
    this.outputRecovery.mirrorHint(entry, viewers);
    // Cold Goal controls still journal their changes without a live runtime view.
    if (!this.deps.externalRuntimeMirror?.hasSession(entry.sessionId))
      this.externalCommands.goalConsentChanged(entry.sessionId, viewers);
  }

  mirrorOwnedExternalStream(entry: OwnedExternalStreamEntry): void {
    this.outputRecovery.mirrorOwned(entry);
    if (!this.deps.externalRuntimeMirror?.hasSession(entry.sessionId))
      this.externalCommands.goalConsentChanged(entry.sessionId);
  }

  mirrorExternalApproval(event: ExternalApprovalEvent): void {
    void this.externalCommands.mirrorApproval(event);
  }

  // ── Projects ───────────────────────────────────────────────────────────────

  async projectList(): Promise<MobileProjectMeta[]> {
    return (await getProjectStore().list()).map(toMobileProjectMeta);
  }

  /** HTTP settings/files use the same Main-owned project and session authority as chat. */
  async resolveWebWorkspace(
    input: string | undefined,
    deviceId: string,
  ): Promise<string | undefined> {
    const state = this.deviceState(deviceId);
    const cwd = input ?? this.effectiveMobileRunCwd(state);
    const projects = getProjectStore();
    if (projects.isNoRepoCwd(cwd)) return resolveNoRepoCwd();
    const root = projects.resolveExactRootSync(cwd);
    if (root) return root.cwd;
    // A session may use its own worktree, which is not a separately registered
    // project root. Resolve it from persisted authority, never from an HTTP cwd.
    const candidates = new Set([
      state.selectedSessionId,
      state.sessionId,
      ...[...this.mobileSessionCwds.keys()].filter(
        (id) => getSessionCwdIndex().lookupCached(id)?.workspaceRoot === cwd,
      ),
    ]);
    for (const id of candidates) {
      if (!id) continue;
      try {
        const authority = await getSessionWorkspaceAuthorityForUi(id);
        if (
          authority.rootStatus !== "ok" ||
          authority.workspace.root !== cwd ||
          authority.workspace.kind !== "worktree" ||
          authority.workspace.worktree?.createdBy !== "codeshell" ||
          authority.workspace.worktree.path !== cwd
        )
          continue;
        const directory = lstatSync(cwd);
        if (!directory.isDirectory() || directory.isSymbolicLink()) continue;
        const mainRoot = await findMainWorktreeRoot(cwd);
        if (mainRoot && realpathSync(mainRoot) === realpathSync(authority.mainRoot)) return cwd;
      } catch {
        // Deleted/unmounted sessions do not grant filesystem access.
      }
    }
    return undefined;
  }

  async sendProjectList(deviceId?: string): Promise<void> {
    const event: MobileServerEvent = {
      type: "room.projects.ok",
      projects: await this.projectList(),
    };
    if (deviceId) this.deps.remote.sendToDevice(deviceId, event);
    else this.deps.remote.broadcast(event);
  }

  /** Push the Main-owned V2 snapshot to phones after a registry mutation. */
  async broadcastProjects(): Promise<void> {
    const projects = await this.projectList();
    this.deps.remote.broadcast({ type: "room.projects.ok", projects });
  }

  // ── Permission modes ───────────────────────────────────────────────────────

  /** Replace the desktop-pushed permission-mode snapshot and re-announce. */
  updatePermissionModes(entries: unknown): void {
    this.mobilePermissionModes.replaceDesktopSnapshot(entries);
    this.sendSelectedMobilePermissionModes();
  }

  private sendMobilePermissionMode(deviceId: string | undefined, sessionId: string): void {
    const event: MobileServerEvent = {
      type: "permission.mode",
      sessionId,
      mode: this.mobilePermissionModes.get(sessionId) ?? "default",
    };
    if (deviceId) this.deps.remote.sendToDevice(deviceId, event);
    else this.deps.remote.broadcast(event);
  }

  private sendSelectedMobilePermissionModes(): void {
    for (const [deviceId, st] of this.mobileDeviceStates) {
      const sessionId = st.selectedSessionId ?? st.sessionId;
      if (sessionId) this.sendMobilePermissionMode(deviceId, sessionId);
    }
  }

  private broadcastDesktopSessionSettings(params: {
    sessionId: string;
    permissionMode?: PermissionMode;
    modelKey?: string;
  }): void {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "agent/mobileSessionSettings",
      params,
    });
    this.deps.broadcastToWindows("agent:msg", line);
  }

  // ── Approvals ──────────────────────────────────────────────────────────────

  private async replayPendingMobileApprovals(
    sessionId: string,
    deviceId?: string,
    viewerId?: string,
  ): Promise<void> {
    const lines = await this.deps.pendingApprovals.replayLines(sessionId);
    if (viewerId && deviceId && !this.deps.remote.hasAuthenticatedViewer(viewerId, deviceId))
      return;
    for (const line of lines) {
      if (viewerId) this.deps.remote.sendRawToViewer(viewerId, line);
      else if (deviceId) this.deps.remote.sendRawToDevice(deviceId, line);
      else this.deps.remote.broadcastRaw(line);
    }
  }

  async broadcastApprovalResolved(
    params: {
      requestId: string;
      sessionId?: string;
      connectionId?: string;
      generation?: number;
      approved?: boolean;
      answer?: string;
    },
    caller?: { owner: number; signal: AbortSignal },
  ): Promise<void> {
    if (params.connectionId === undefined || params.generation === undefined) {
      const pending = params.sessionId
        ? await this.deps.pendingApprovals.find(params.sessionId, params.requestId)
        : undefined;
      // New workers publish their own fully routed resolution. An old renderer
      // acknowledgement cannot revoke an unrelated or successor worker request.
      if (!pending || pending.connectionId !== undefined || pending.generation !== undefined)
        return;
    }
    caller?.signal.throwIfAborted();
    await this.deps.pendingApprovals.resolve(params.requestId, params, caller);
    caller?.signal.throwIfAborted();
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: Methods.ApprovalResolved,
      params,
    });
    this.deps.broadcastToWindows("agent:msg", line);
    this.deps.remote.broadcast({
      type: "approval.resolved",
      approvalId: params.requestId,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.connectionId !== undefined ? { connectionId: params.connectionId } : {}),
      ...(params.generation !== undefined ? { generation: params.generation } : {}),
      ...(params.approved !== undefined ? { approved: params.approved } : {}),
      ...(params.answer !== undefined ? { answer: params.answer } : {}),
    });
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  private broadcastMobileSession(meta: {
    sessionId: string;
    cwd: string;
    title: string;
    prompt: string;
    clientMessageId?: string;
    permissionMode?: PermissionMode;
  }): void {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "agent/mobileSession",
      params: meta,
    });
    this.deps.broadcastToWindows("agent:msg", line);
  }

  private deviceState(deviceId: string): MobileDeviceState {
    let s = this.mobileDeviceStates.get(deviceId);
    if (!s) {
      s = {};
      this.mobileDeviceStates.set(deviceId, s);
    }
    return s;
  }

  /**
   * A stable session id for the mobile client when it isn't following a
   * specific desktop session. The worker's multi-session path REQUIRES a
   * non-empty sessionId on agent/run (server.ts: "sessionId is required") —
   * sending undefined is exactly the "session id 没有" error. We lazily mint
   * one and reuse it so the phone's turns land in one coherent session. A
   * phone that explicitly selects a session (session.select) overrides this.
   */
  private ensureMobileSessionId(st: MobileDeviceState): string {
    if (!st.sessionId) {
      st.sessionId = `mobile-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    }
    return st.sessionId;
  }

  private async lookupDiskSessionCwd(sessionId: string): Promise<string | null | undefined> {
    const cached = this.mobileSessionCwds.get(sessionId);
    if (cached !== undefined) return cached;
    const entry = await getSessionCwdIndex().lookup(sessionId);
    if (!entry) return undefined;
    const cwd = entry.cwd || null;
    this.mobileSessionCwds.set(sessionId, cwd);
    return cwd;
  }

  private effectiveMobileRunCwd(st: MobileDeviceState): string {
    if (st.selectedCwd === null) return resolveNoRepoCwd();
    return st.selectedCwd || resolveNoRepoCwd();
  }

  // ── Event routing ──────────────────────────────────────────────────────────

  private ctx(): OrchestratorCtx {
    return {
      listDiskSessions: this.deps.listDiskSessions,
      registeredSessions: this.deps.registeredSessions,
      admitRun: this.deps.admitRun,
      readColdGoal: this.deps.readColdGoal,
      remote: this.deps.remote,
      outputRecovery: this.outputRecovery,
      externalCommands: this.externalCommands,
      nativeSubmissions: this.nativeSubmissions,
      externalRuntimeModels: () => this.deps.getExternalRuntimeModels?.() ?? Promise.resolve([]),
      newSessionAuthority: mobileNewSessionAuthority,
      uploads: this.deps.uploads,
      roomManager: this.deps.roomManager,
      roomHistory: this.deps.roomHistory,
      approvalBridge: this.deps.approvalBridge,
      pendingApprovals: this.deps.pendingApprovals,
      approvalLog: this.deps.approvalLog,
      transcriptSubscriptions: this.deps.transcriptSubscriptions,
      getBridge: () => this.deps.getBridge(),
      mobileSessionCwds: this.mobileSessionCwds,
      mobilePermissionModes: this.mobilePermissionModes,
      requireModeReceipt: true,
      confirmComposerMode: this.deps.confirmComposerMode,
      canChangeComposerMode: (id, cwd, mainRoot) =>
        !this.turnQueue.hasPendingTurns({ kind: "session", sessionId: id }) &&
        (getProjectStore().isNoRepoCwd(cwd) ||
          (getTrustCachedSync(mainRoot ?? cwd) === "trusted" &&
            getPersistedTrustSync(mainRoot ?? cwd) === "trusted")) &&
        hasUnrestrictedComposerModes(id, cwd),
      outputHistoryRecovery: this.outputHistoryRecoveryService,
      deviceState: (deviceId) => this.deviceState(deviceId),
      ensureMobileSessionId: (state) => this.ensureMobileSessionId(state),
      lookupDiskSessionCwd: (sessionId) => this.lookupDiskSessionCwd(sessionId),
      effectiveMobileRunCwd: (state) => this.effectiveMobileRunCwd(state),
      resolveMobileProjectRoot: (projectId, rootId) => {
        const resolved = getProjectStore().resolveProjectRootByIdSync(projectId, rootId);
        return {
          projectId: resolved.project.id,
          rootId: resolved.mainRoot.id,
          cwd: resolved.cwd,
        };
      },
      validateMobileSessionCwd: async (cwd) =>
        getProjectStore().isNoRepoCwd(cwd) ||
        getProjectStore().resolveExactRootSync(cwd) !== undefined,
      resolveSessionWorkspaceRoot: (sessionId, fallbackCwd) =>
        getSessionWorkspaceForUi(sessionId, fallbackCwd)
          .then((workspace) => workspace.root)
          .catch(() => fallbackCwd),
      sendMobilePermissionMode: (deviceId, sessionId) =>
        this.sendMobilePermissionMode(deviceId, sessionId),
      sendSelectedMobilePermissionModes: () => this.sendSelectedMobilePermissionModes(),
      replayPendingMobileApprovals: (sessionId, deviceId, viewerId) =>
        this.replayPendingMobileApprovals(sessionId, deviceId, viewerId),
      broadcastDesktopSessionSettings: (params) => this.broadcastDesktopSessionSettings(params),
      broadcastMobileSession: (meta) => this.broadcastMobileSession(meta),
      broadcastApprovalResolved: (params) => this.broadcastApprovalResolved(params),
      roomToPublic: (room) => this.roomToPublic(room),
      ...(this.deps.roomModes ? { roomModes: this.deps.roomModes } : {}),
      readCcRoom:
        this.deps.readCcRoom ?? (() => Promise.reject(new Error("CLI history is unavailable"))),
      requireLinkedSessionPath: this.deps.requireLinkedSessionPath,
      sessionReadAuthority: mobileSessionCommandAuthority,
      broadcastRoomState: (roomId) => this.broadcastRoomState(roomId),
      roomMatchesTranscript: (roomId, cwd, sessionId, kind) =>
        this.roomMatchesTranscript(roomId, cwd, sessionId, kind),
      sendProjectList: (deviceId) => this.sendProjectList(deviceId),
      settleMobileUploadClaims: (deviceId, claims, action) =>
        this.settleMobileUploadClaims(deviceId, claims, action),
    };
  }

  /**
   * Route an authenticated mobile client event into the SAME run/permission
   * path the renderer uses, via AgentBridge.injectWorkerMessage.
   */
  async handleMobileClientEvent(event: AuthenticatedMobileClientEvent): Promise<void> {
    const rooms = this.deps.hostedRooms;
    if (rooms && isRoomPhoneEvent(event)) {
      this.externalCommands.observe(event);
      void this.outputRecovery.handle(event);
      await rooms.phone(event);
      return;
    }
    if (
      rooms &&
      event.viewerId &&
      (event.type === "session.select" || event.type === "session.create")
    )
      rooms.cancel(event.viewerId);
    if (isRemoteTerminalEvent(event)) {
      if (this.deps.terminals) this.deps.terminals.handle(event);
      else if (event.viewerId && event.type !== "terminal.list") {
        this.deps.remote.sendToViewer(event.viewerId, {
          type: "terminal.error",
          code: "disabled",
          message: "这台桌面不支持远程终端。",
        });
      }
      return;
    }
    this.turnQueue.observeViewer(event.viewerId, event.deviceId);
    if (this.turnQueue.control(event) || (await this.turnQueue.submit(event))) return;
    this.turnQueue.before(event);
    await handleClientEvent(this.ctx(), event);
    this.turnQueue.after(event);
  }

  /**
   * Mirror a persisted room message to phones. The same turn boundaries drive
   * room idle detection for the Host-owned pending-turn FIFO.
   */
  broadcastRoomMessage(roomId: string, message: unknown): void {
    this.deps.remote.broadcast({ type: "room.message", roomId, msg: message });
    this.turnQueue.observeRoomMessage(roomId, message);
  }

  freshSessionProject(viewerId: string, deviceId: string, sessionId: string): string | undefined {
    try {
      const selection = this.externalCommands.captureSelectedAuthority(viewerId, deviceId, sessionId);
      if (!selection.minted || (selection.projectId !== null &&
          getPersistedTrustSync(selection.cwd) !== "trusted")) return;
      return selection.projectId === null ? unassignedSessionProject : selection.projectId;
    } catch {
      return;
    }
  }

  captureDirectoryWrite(viewer: string, device: string, id: string) {
    const selection = this.externalCommands.captureSelectedAuthority(viewer, device, id);
    if (selection.fresh && !new SessionManager().readSessionState(id))
      throw Error("Session not registered");
    return selection;
  }

  /** Keep the selected viewer, workspace, trust and Stop fence through Host admission. */
  async captureSessionV2Input(
    viewerId: string,
    deviceId: string,
    { sessionId, projectId }: SessionInputKey,
    lifetime: AbortSignal,
  ): Promise<SelectedSessionInput> {
    lifetime.throwIfAborted();
    const selection = this.externalCommands.captureSelectedAuthority(
      viewerId,
      deviceId,
      sessionId,
    );
    const admission = captureMobileRunAdmission(this.deps.remote, sessionId);
    try {
      const fresh = selection.fresh && !new SessionManager().readSessionState(sessionId);
      const noProject = projectId === unassignedSessionProject;
      const workspace = fresh
        ? mobileNewSessionAuthority(selection.cwd, selection.projectId, selection.rootId ?? undefined)
        : await mobileSessionCommandAuthority(sessionId, true);
      const rootId = workspace.rootId ?? (noProject ? unassignedSessionProject : undefined);
      selection.assertCurrent();
      if ((workspace.projectId ?? unassignedSessionProject) !== projectId || (fresh && !rootId))
        throw new Error("Session project authority changed");
      const stat = fresh && lstatSync(workspace.mainRoot, { bigint: true });
      const draft = stat && rootId ? {
        rootId, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
      } : undefined;
      const assertCurrent: SelectedSessionInput["assertCurrent"] = (options) => {
        lifetime.throwIfAborted();
        admission.assertCurrent();
        workspace.assertCurrent();
        if (
          !noProject && (getTrustCachedSync(workspace.mainRoot) !== "trusted" ||
          getPersistedTrustSync(workspace.mainRoot) !== "trusted")
        )
          throw new Error("Session project is no longer trusted");
        const current = this.externalCommands.captureSelectedAuthority(
          viewerId,
          deviceId,
          sessionId,
        );
        if (current.key !== selection.key)
          throw new Error("Session selection authority changed");
        if (current.stamp !== selection.stamp &&
          !(fresh && !current.fresh && current.cwd === selection.cwd &&
            current.projectId === selection.projectId && current.rootId === selection.rootId))
          throw new Error("Session workspace authority changed");
        if (
          selection.owner !== undefined &&
          current.owner !== selection.owner &&
          !(options?.allowUnownedWindow && current.owner === undefined)
        )
          throw new Error("Session window authority changed");
      };
      assertCurrent();
      return {
        cwd: workspace.cwd,
        projectId,
        rootId,
        draft,
        assertCurrent,
        release: admission.release,
      };
    } catch (error) {
      admission.release();
      throw error;
    }
  }

  workInputImagesOnly(
    viewerId: string,
    sessionId: string,
    modelKey?: string,
    nativeConnectionId?: string,
  ): boolean {
    if (modelKey) {
      if (nativeConnectionId || !parseExternalRuntimeModelKey(modelKey))
        throw new Error("请选择有效的外部运行时模型。");
      return true;
    }
    return !nativeConnectionId && this.externalCommands.isExternal(sessionId, viewerId);
  }

  async submitSessionInput(
    {
      sessionVersion,
      deviceId,
      viewerId,
      key,
      input,
    }: {
      deviceId: string;
      viewerId: string;
      sessionVersion?: 2 | 3;
      key: SessionInputKey;
      input: MobileSessionInputFields;
    },
    token: string,
    authority: SelectedSessionInput,
  ) {
    this.turnQueue.observeViewer(viewerId, deviceId);
    const state = this.mobileDeviceStates.get(deviceId);
    return dispatchSessionInput(this.ctx(), {
      deviceId,
      viewerId,
      sessionVersion,
      sessionId: key.sessionId,
      clientMessageId: key.inputId,
      input,
      selection: {
        fallbackCwd: () => authority.cwd,
        freshNative: !!authority.draft,
        permissionMode:
          state?.selectedSessionId === key.sessionId ? state.permissionMode : undefined,
      },
      reserved: { authority, token, uploadOwner: { ...key, viewerId } },
    });
  }

  /**
   * Run one queued turn through the unchanged submit path (see turn-queue-host).
   * A detached turn first re-verifies its admission authority (device still
   * trusted, Session/project unchanged, room mode unchanged) and then runs
   * without re-selecting any tab, on the device binding it was admitted with.
   */
  private submitQueuedTurn(dispatch: QueuedDispatch): Promise<TurnQueueDispatchResult> {
    return runQueuedDispatch(dispatch, {
      ctx: this.ctx(),
      isTrustedDevice: (deviceId) => this.deps.remote.isTrustedDevice(deviceId),
      sessionAuthority: mobileSessionCommandAuthority,
      roomMode: (roomId) => this.deps.roomManager?.effectiveMode(roomId),
      handle: handleClientEvent,
    });
  }
  // ── Rooms ──────────────────────────────────────────────────────────────────

  roomToPublic(room: {
    id: string;
    name: string;
    cwd: string;
    kind: "claude-code" | "codex";
    permissionMode: "default" | "acceptEdits" | "bypassPermissions";
    modelKey?: string;
    createdAt: number;
    lastActiveAt: number;
    linkedSessionMode?: "observe-only";
    claudeSessionId?: string;
  }): RoomPublic {
    return {
      ...room,
      modelKey: room.modelKey ?? null,
      open: this.deps.roomManager?.isOpen(room.id) ?? false,
      observing: room.linkedSessionMode === "observe-only",
      ...(room.claudeSessionId ? { sessionId: room.claudeSessionId } : {}),
    };
  }

  /**
   * Publish a room's authoritative mode/status to every phone and Desktop
   * window after it changed, so no view keeps showing the mode it opened with.
   */
  broadcastRoomState(roomId: string): void {
    const room = this.deps.roomManager?.getRoom(roomId);
    if (!this.deps.roomManager) return;
    this.deps.remote.broadcast({
      type: "room.list.ok",
      rooms: this.deps.roomManager.listRooms().map((r) => this.roomToPublic(r)),
    });
    if (room) this.deps.broadcastToWindows("ccRoom:roomState", this.roomToPublic(room));
  }

  roomMatchesTranscript(
    roomId: string,
    cwd: string,
    sessionId: string,
    kind: "claude-code" | "codex",
  ): boolean {
    const room = this.deps.roomManager?.getRoom(roomId);
    // Rooms opened through the Host authority store the canonical directory.
    return Boolean(
      room &&
      canonicalRoomDirectory(room.cwd) === canonicalRoomDirectory(cwd) &&
      room.claudeSessionId === sessionId &&
      room.kind === kind,
    );
  }

  private async settleMobileUploadClaims(
    deviceId: string,
    claims: ClaimedMobileUpload[],
    action: "release" | "finalize",
  ): Promise<void> {
    const results = await Promise.allSettled(
      claims.map((claim) => this.deps.uploads[action](deviceId, claim.uploadId, claim.claimId)),
    );
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length > 0) {
      dlog("main", `mobile.attachment_claim.${action}_failed`, {
        count: failures.length,
        errors: failures.map((result) => String(result.reason)),
      });
    }
  }
}
