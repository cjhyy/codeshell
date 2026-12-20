import type { WorkspaceVersionRequest } from "../shared/workspace-runtime-version.js";

type ExternalStartReceipt = {
  kind: string;
  runtimeSessionId: string | null;
  tools: string[];
  submissionTarget?: string;
  profileSwitch?: "changed" | "legacy";
};
import type { WorkbenchEdits, WorkbenchEdit } from "../shared/workbench-edits.js";
import { createWorkbenchRooms } from "./workbench-rooms.js";
import { createCcRoomReads } from "./cc-room-reads.js";
import { createRuntimeSettingsApi, subscribeRuntimeCatalog } from "./runtime-settings-api.js";
import { createConfigurationReads } from "./configuration-reads.js";
import { DesktopHostIpc } from "../shared/desktop-host-protocol";
import { isDesktopAgentMethod } from "../shared/desktop-agent-methods";
import type { TerminalCommands } from "../shared/pty.js";
import { DesktopHostClient, desktopHostRoutes, routeLocalProviders } from "./desktop-host-client";
import { persistentSessionInputAttempts } from "./session-input-attempts";
import { accountFeaturesApi } from "./account-features-api.js";
import { createOperationBatchApi } from "./operation-batch-api.js";
import { desktopPreferenceApi } from "./account-preferences.js";
import { cloudAccountApi } from "./cloud-account-api.js";
import { accountDeviceApi } from "./account-device-api.js";
import { cloudEnvironmentApi } from "./cloud-environment-api.js";
import type { CloudWorkbenchApi } from "../shared/cloud-management.js";
import { mobileRemoteApi } from "./mobile-remote-api.js";
import {
  normalizeMobileSessionAnnouncement,
  type MobileSessionAnnouncement,
} from "./mobile-session-announcement.js";
/**
 * Preload — bridges the renderer (browser context) to Electron main's
 * ipcMain via contextBridge. The renderer never imports core; it sees
 * only the typed `window.codeshell` surface defined here.
 *
 * Wire format on the IPC channel "agent:msg" is the full JSON-RPC
 * line (string) we relay verbatim to/from the agent worker's stdio.
 * That keeps the preload a true transparent transport — no protocol
 * interpretation in main, only in here (to fan out to listeners).
 *
 * Multi-session note: `agent/streamEvent` and `agent/approvalRequest`
 * notifications carry `sessionId` on their params; we forward that to
 * listeners as `{ sessionId, event }` / `{ sessionId, requestId, request }`
 * envelopes so the renderer can route by session bucket. `run`, `cancel`,
 * `approve`, and `closeSession` all take a sessionId so the worker can
 * dispatch via ChatSessionManager.
 */

import type { ExternalWorkbenchMethod } from "../shared/external-runtime-rpc";
import { normalizeStreamEnvelope } from "../shared/stream-envelope";
import { contextBridge, ipcRenderer, webFrame, webUtils, type IpcRendererEvent } from "electron";
import {
  cancelSessionRun,
  subscribeExternalRuntimeSessionState,
} from "./external-runtime-session-state";
import { createTaskInboxApi } from "./task-inbox-api";
import {
  fallbackNotice,
  fallbackReady,
  type NotificationFallback,
} from "../shared/notification-fallback";
import { createNotificationNavigationApi } from "./notification-navigation-api";
import { createOperationResolutionApi } from "./operation-resolution-api";
import { createOptimizationLabApi } from "./optimization-lab-api";
import { createComputerUseSettingsApi } from "./computer-use-api";
import { createSessionTranscriptApi } from "./session-transcript-api";
import { createBackgroundWorkApi, type BackgroundJobProgress } from "./background-work-api";
import { createModelTraceApi } from "./model-trace-api";
import { createQuotaApi } from "./quota-api";
import { createPendingNoticesApi } from "./pending-notices-api";
import { createProfilePluginExportApi } from "./profile-plugin-export-api";
import { createProfileMemoryPromotionApi } from "./profile-memory-promotion-api";
import { createPetApi } from "./pet-api";
import { createProjectAuthorityApi } from "./project-authority-api";
import { createProjectPanelVersionApi } from "./project-panel-version-api";
import { createPanelMutationApi } from "./panel-mutation-api";
import { createSessionCatalogApi } from "./session-catalog-api";
import { createApprovalLogApi } from "./approval-log-api";
import { createPreloadRpcIdFactory, takePreloadRpcResponse } from "./rpc-identity";
import {
  externalDecisionPayload,
  kernelApproveParams,
  readApprovalSubmission,
} from "./approval-submission";
import { rpcResult } from "./rpc-result";
import { createGoalControlApi } from "./goal-control-api";
import type { AgentPanelHostRequest, AgentPanelHostResponse } from "../shared/agent-panels";

import type { MediaPreviewRequest, MediaPreviewResult } from "../shared/media-preview";
import type { InstalledThemePack, ThemeImportKind, ThemePickPreview } from "../shared/theme-packs";
import type { WindowTitleBarOverlay } from "../shared/window-titlebar";
import type { RendererConfigurationTarget } from "../shared/renderer-configuration";
import type { ExternalRuntimeModelEntry } from "../shared/external-runtime-models";
import type { PanelAppWindowTarget } from "../shared/panel-apps";
import type { GoalConfig, MobileServerEvent, RunResult } from "@cjhyy/code-shell-core";
import type {
  CodeshellApi,
  DesktopHostStatus,
  RpcResponse,
  ForkSessionResult,
  StreamEventEnvelope,
  ApprovalRequestEnvelope,
  ApprovalResolvedEnvelope,
  MobileSessionSettingsEnvelope,
  AgentStatusEvent,
  AgentLifecycleEvent,
  LocalPluginPreview,
  PluginHookApprovalResult,
  PluginMcpApprovalResult,
} from "./types";
import { createNativePluginsApi } from "./native-plugins-api";
import { forwardAgentSideEffectEvent } from "./agent-side-effect-events";
import { sessionAttachmentSaveBridge } from "./session-attachment-save";
type CcAskUser = Extract<MobileServerEvent, { type: "ccRoom.approvalRequest" }>["req"]["askUser"];

/** One background shell as surfaced to the dock panel (TODO 3.2). Mirrors core
 *  BgShell's public shape; renderer-local since the renderer can't import core. */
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
  totalBytes?: number;
}

export interface BackgroundWorkSourceSession {
  sessionId: string;
  shortId: string;
  title?: string;
  current: boolean;
}

type BackgroundWorkWithSource<T> = T & { sourceSession: BackgroundWorkSourceSession };

/** One unified background-work row for the background panel. Discriminated by
 *  `kind`; mirrors core BackgroundWorkEntry. Renderer-local (no core import). */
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
      finalText?: string;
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

export type PtyStartResult = { ok: true; pid: number } | { ok: false; detail: string };

/** One transcript content-search match, mirroring the disclosure layer's
 *  SessionSearchMatch shape. Renderer-local (no pet/main import). */
export interface SessionContentSearchMatch {
  sessionId: string;
  title: string;
  cwd: string | null;
  updatedAt: number;
  snippets: { text: string; turnNumber: number }[];
}

/** Result of `searchSessionContent` — mirrors disclosure's SessionSearchResult. */
export interface SessionContentSearchResult {
  matches: SessionContentSearchMatch[];
  scannedSessions: number;
  truncated: boolean;
}

const nextRpcId = createPreloadRpcIdFactory();
const pending = new Map<
  string,
  { resolve: (resp: unknown) => void; reject: (err: Error) => void }
>();
// Multi-session: callbacks receive `{ sessionId, event, seq? }` for stream events
// and `{ sessionId, requestId, request }` for approval requests.
const streamListeners: Array<(env: StreamEventEnvelope) => void> = [];
const approvalListeners: Array<(env: ApprovalRequestEnvelope) => void> = [];
const approvalResolvedListeners: Array<(env: ApprovalResolvedEnvelope) => void> = [];
const mobileSessionSettingsListeners: Array<(env: MobileSessionSettingsEnvelope) => void> = [];
const statusListeners: Array<(evt: AgentStatusEvent) => void> = [];
const lifecycleListeners: Array<(evt: AgentLifecycleEvent) => void> = [];
const worktreeCleanupSkippedListeners: Array<(evt: WorktreeCleanupSkippedEvent) => void> = [];
// Live automation session announcements: `{ sessionId, cwd, title }`, fired
// once when an in-main automation Engine emits session_started.
const automationSessionListeners: Array<
  (meta: {
    sessionId: string;
    cwd: string;
    title: string;
    prompt: string;
    cronJobId: string;
    clientMessageId?: string;
  }) => void
> = [];
const mobileSessionListeners: Array<(meta: MobileSessionAnnouncement) => void> = [];
const petDelegationSessionListeners: Array<
  (meta: {
    sessionId: string;
    cwd: string;
    title: string;
    prompt: string;
    clientMessageId: string;
  }) => void
> = [];

// Browser automation may need to OPEN the panel before it can drive it (the
// agent asked to use the browser but no panel/tab is open yet). Main sends
// `browser:open-url`; we re-dispatch the renderer's existing `codeshell:open-url`
// window event, which opens the dock + browser panel and navigates to the URL —
// the same path a clicked chat link uses. did-attach-webview then registers the
// guest so the automation host has a target.
ipcRenderer.on(
  "browser:open-url",
  (_e: IpcRendererEvent, payload: { sessionId?: string; bucket?: string; url?: string }) => {
    window.dispatchEvent(
      new CustomEvent("codeshell:open-url", {
        detail: { sessionId: payload?.sessionId, bucket: payload?.bucket, url: payload?.url },
      }),
    );
  },
);

ipcRenderer.on(
  "browser:reveal-guest",
  (_event, payload: { sessionId: string; bucket: string; guestId: number }) => {
    window.dispatchEvent(new CustomEvent("codeshell:reveal-browser-guest", { detail: payload }));
  },
);

ipcRenderer.on("agent:streamEvent", (_e: IpcRendererEvent, env: unknown) => {
  const envelope = normalizeStreamEnvelope(env);
  if (envelope) streamListeners.forEach((cb) => cb(envelope as StreamEventEnvelope));
});

ipcRenderer.on("agent:msg", (_e: IpcRendererEvent, line: string) => {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return; // malformed — skip
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
  // Response: has id, no method
  if ("id" in msg && !("method" in msg)) {
    const entry = takePreloadRpcResponse(pending, msg.id);
    if (entry) {
      entry.resolve(msg);
    }
    return;
  }
  // Notification: has method
  const method = msg.method as string | undefined;
  const params = msg.params as Record<string, unknown> | undefined;
  if (
    forwardAgentSideEffectEvent(method, (eventName) => {
      window.dispatchEvent(method === "serve/configurationChanged" ? new CustomEvent(eventName, { detail: { workerReloaded: true } }) : new Event(eventName));
    })
  ) {
    return;
  }
  if (method === "agent/streamEvent") {
    // (external-runtime events join the same listeners below — see the
    // "externalRuntime:event" bridge near the bottom of this file)
    // Multi-session wire format: `{ sessionId, event }` envelope. The
    // renderer routes by sessionId; legacy callers can ignore it.
    const envelope = normalizeStreamEnvelope(params);
    if (envelope) streamListeners.forEach((cb) => cb(envelope as StreamEventEnvelope));
  } else if (method === "agent/automationSession") {
    const sessionId = (params?.sessionId as string | undefined) ?? "";
    const cwd = (params?.cwd as string | undefined) ?? "";
    const title = (params?.title as string | undefined) ?? "";
    const prompt = (params?.prompt as string | undefined) ?? "";
    const cronJobId = (params?.cronJobId as string | undefined) ?? "";
    const clientMessageId =
      typeof params?.clientMessageId === "string" ? params.clientMessageId : undefined;
    if (sessionId) {
      automationSessionListeners.forEach((cb) =>
        cb({ sessionId, cwd, title, prompt, cronJobId, clientMessageId }),
      );
    }
  } else if (method === "agent/mobileSession") {
    const announcement = normalizeMobileSessionAnnouncement(params);
    if (announcement) mobileSessionListeners.forEach((cb) => cb(announcement));
  } else if (method === "agent/petDelegationSession") {
    const sessionId = (params?.sessionId as string | undefined) ?? "";
    const cwd = (params?.cwd as string | undefined) ?? "";
    const title = (params?.title as string | undefined) ?? "";
    const prompt = (params?.prompt as string | undefined) ?? "";
    const clientMessageId = (params?.clientMessageId as string | undefined) ?? "";
    if (sessionId && clientMessageId) {
      petDelegationSessionListeners.forEach((cb) =>
        cb({ sessionId, cwd, title, prompt, clientMessageId }),
      );
    }
  } else if (method === "agent/approvalRequest") {
    if (typeof params?.requestId !== "string" || !params.request) return;
    // `{ sessionId, requestId, request }` envelope. requestId lets the
    // renderer echo the decision back via approve(sessionId, requestId, ...).
    approvalListeners.forEach((cb) => cb(msg.params as ApprovalRequestEnvelope));
  } else if (method === "agent/approvalResolved") {
    if (typeof params?.requestId !== "string") return;
    approvalResolvedListeners.forEach((cb) => cb(msg.params as ApprovalResolvedEnvelope));
  } else if (method === "agent/mobileSessionSettings") {
    if (typeof params?.sessionId !== "string") return;
    mobileSessionSettingsListeners.forEach((cb) => cb(msg.params as MobileSessionSettingsEnvelope));
  } else if (method === "agent/status") {
    statusListeners.forEach((cb) => cb(params as AgentStatusEvent));
  }
});

ipcRenderer.on("agent:lifecycle", (_e: IpcRendererEvent, evt: AgentLifecycleEvent) => {
  // Worker death is the fallback that used to be covered by the per-RPC
  // timeout. Now that agent/run runs untimed, a crashed/exited worker would
  // otherwise leave its pending Promise hanging forever (busy never clears).
  // Reject every in-flight RPC when the child goes away. On a clean exit the
  // run has already resolved, so `pending` is empty and this is a no-op.
  const type = (evt as { type?: string } | null)?.type;
  if (type === "exited" || type === "gave_up") {
    if (pending.size > 0) {
      const err = new Error(`worker ${type} before replying`);
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject(err);
      }
    }
  }
  lifecycleListeners.forEach((cb) => cb(evt));
});

ipcRenderer.on(
  "git:worktreeCleanupSkipped",
  (_e: IpcRendererEvent, evt: WorktreeCleanupSkippedEvent) => {
    worktreeCleanupSkippedListeners.forEach((cb) => cb(evt));
  },
);

const RPC_TIMEOUT_MS = 30_000;

/**
 * Send a JSON-RPC request to main and resolve with its reply.
 *
 * `timeoutMs` guards against main never replying so the caller doesn't hang
 * and the resolver doesn't leak in `pending`. Pass `0` to DISABLE the timeout
 * for long-running requests: `agent/run` only resolves when the whole turn
 * finishes (minutes, with Playwright / image-gen / multi-turn tool loops), and
 * its responses stream in via agent:lifecycle meanwhile. A fixed 30s timeout
 * there fired mid-run, rejecting a still-healthy run — App.tsx's .catch then
 * cleared busy and nulled runningBucketRef, so the eventual streamEvents and
 * final result had no bucket to land in (UI froze on the last task snapshot).
 *
 * Recovery model now: normal end / error → cleared by the streamEvent the
 * renderer already listens for (turn_complete/error, App.tsx); worker process
 * death → the exited/gave_up lifecycle handler above rejects the pending run;
 * a wedged-but-alive worker (no events, no exit) → the user's Stop button
 * (agent/cancel) clears busy. No clock can tell "slow" from "wedged", so that
 * last call is left to the human rather than guessed by a timeout.
 */
function rpc(
  method: string,
  params?: Record<string, unknown>,
  timeoutMs: number = RPC_TIMEOUT_MS,
): Promise<RpcResponse> {
  const id = nextRpcId();
  const sendIpc = () => rpcIpc(id, method, params, timeoutMs);
  return agentCommandsHost && isDesktopAgentMethod(method)
    ? agentCommandsHost.agentCommand(method, params, timeoutMs, id, sendIpc)
    : sendIpc();
}

function rpcIpc(
  id: string,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<RpcResponse> {
  const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  return new Promise<RpcResponse>((resolve, reject) => {
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (pending.delete(id)) {
              reject(new Error(`RPC '${method}' timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs)
        : null;
    pending.set(id, {
      resolve: (msg) => {
        if (timer) clearTimeout(timer);
        resolve(msg as RpcResponse);
      },
      reject: (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      },
    });
    try {
      ipcRenderer.send("agent:msg", line);
    } catch (err) {
      if (timer) clearTimeout(timer);
      pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * External-runtime events join the SAME stream listeners the worker feeds.
 *
 * The alternative — a separate `onExternalRuntimeEvent` subscription — would
 * mean every consumer of the transcript stream (the reducer, the pet provider,
 * unread badges, the mobile mirror) had to subscribe twice and stay in sync.
 * The event shape is already identical because the runtime adapters translate
 * into the same StreamEvent union, so the only real difference is which
 * process produced it, and no consumer needs to care.
 */
ipcRenderer.on("externalRuntime:event", (_e, payload: { sessionId?: unknown; event?: unknown }) => {
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
  const event = payload?.event;
  if (!sessionId || event === undefined) return;
  streamListeners.forEach((cb) => cb({ sessionId, event: event as StreamEventEnvelope["event"] }));
});

/**
 * External-runtime approval prompts join the SAME listeners the worker feeds,
 * so the renderer shows its existing dialog without knowing a different
 * transport is involved — one approval UI, not two that drift.
 *
 * `externalApprovalIds` records which prompts arrived this way, because the
 * answer must go back to main: an external session has no worker to receive
 * `agent/approve`.
 */
const externalApprovalIds = new Set<string>();

/**
 * Sessions currently backed by an external runtime, as last reported by Main.
 * It only replays ownership to late `onSessionState` subscribers; Main replays
 * it after a reload, and Stop asks Main directly (see `cancelSessionRun`).
 */
const externalRuntimeSessions = new Set<string>();
const externalRuntimeSessionStateListeners = new Set<
  (payload: { sessionId: string; active: boolean }) => void
>();
ipcRenderer.on(
  "externalRuntime:sessionState",
  (_e, payload: { sessionId?: unknown; active?: unknown }) => {
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
    if (!sessionId || typeof payload?.active !== "boolean") return;
    if (payload.active) externalRuntimeSessions.add(sessionId);
    else externalRuntimeSessions.delete(sessionId);
    const active = payload.active;
    externalRuntimeSessionStateListeners.forEach((cb) => cb({ sessionId, active }));
  },
);
ipcRenderer.on(
  "externalRuntime:approvalRequest",
  (_e, payload: { sessionId?: unknown; requestId?: unknown; request?: unknown }) => {
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : "";
    if (!sessionId || !requestId || payload?.request === undefined) return;
    externalApprovalIds.add(requestId);
    approvalListeners.forEach((cb) =>
      cb({
        sessionId,
        requestId,
        request: payload.request as ApprovalRequestEnvelope["request"],
        source: "external-runtime",
      }),
    );
  },
);
ipcRenderer.on("externalRuntime:approvalResolved", (_e, payload: { requestId?: unknown }) => {
  const requestId = typeof payload?.requestId === "string" ? payload.requestId : "";
  if (!requestId) return;
  externalApprovalIds.delete(requestId);
  approvalResolvedListeners.forEach((cb) => cb(payload as ApprovalResolvedEnvelope));
});

const desktopHost =
  process.isMainFrame && process.argv.includes("--codeshell-desktop-host")
    ? new DesktopHostClient(
        undefined,
        (data) => ipcRenderer.send("desktop:log", { msg: "desktop_host.read_queue", data }),
        persistentSessionInputAttempts(indexedDB),
      )
    : undefined;

const externalLegacyChannels = {
  "external/available": "externalRuntime:available",
  "external/models": "externalRuntime:models",
  "external/start": "externalRuntime:start",
  "external/send": "externalRuntime:send",
  "external/interrupt": "externalRuntime:interrupt",
  "external/answerRunningGoal": "externalRuntime:answerRunningGoal",
  "external/yieldGoal": "externalRuntime:yieldGoal",
  "external/stop": "externalRuntime:stop",
} satisfies Record<ExternalWorkbenchMethod, string>;

function externalRequest<T>(
  method: ExternalWorkbenchMethod,
  params: Record<string, unknown>,
  ...legacyArgs: unknown[]
): Promise<T> {
  const legacy = () => ipcRenderer.invoke(externalLegacyChannels[method], ...legacyArgs);
  return desktopHost ? desktopHost.externalRuntime<T>(method, params, legacy) : legacy();
}

function submitExternal<T>(payload: Record<string, unknown>): Promise<T> {
  const { projectId: _project, ...input } = payload;
  const send = () => externalRequest<T>("external/send", input, input);
  return desktopHost ? desktopHost.submitWorkInput("external", payload, send) : send();
}

function externalModels(
  refresh?: boolean,
  modelKey?: string,
  target?: RendererConfigurationTarget,
  presentationOnly?: true,
) {
  if (target !== undefined) {
    // A workspace query requires the document's authorized Host port.
    return desktopHost?.externalRuntime<ExternalRuntimeModelEntry[]>(
      "external/models",
      { refresh, modelKey, target, ...(presentationOnly ? { presentationOnly } : {}) },
      async () => [],
    ) ?? Promise.resolve([]);
  }
  if (modelKey !== undefined)
    return externalRequest<ExternalRuntimeModelEntry[]>("external/models", { modelKey }, false, modelKey);
  return refresh === true
    ? externalRequest<ExternalRuntimeModelEntry[]>("external/models", { refresh: true }, true)
    : externalRequest<ExternalRuntimeModelEntry[]>("external/models", {});
}

const configurationHost = desktopHostRoutes.configuration === "host" ? desktopHost : undefined;
const workbenchRooms = createWorkbenchRooms(desktopHost);
ipcRenderer.on("ccRoom:transcriptEnded", (_event, roomId: unknown) => {
  if (typeof roomId === "string") workbenchRooms.forgetTranscript(roomId);
});
function writeWorkbench<K extends WorkbenchEdit>(
  method: K,
  input: WorkbenchEdits[K]["input"],
  legacy: () => Promise<WorkbenchEdits[K]["result"]>,
) {
  return configurationHost ? configurationHost.writeWorkbench(method, input, legacy) : legacy();
}

function routeTerminal<K extends keyof TerminalCommands>(
  method: K,
  params: TerminalCommands[K]["input"],
  legacy: () => Promise<TerminalCommands[K]["result"]>,
) {
  return desktopHost
    ? desktopHost.terminal(method, params, configurationHost ? undefined : legacy)
    : legacy();
}

const { listProjects, ...configurationReads } = createConfigurationReads(
  ipcRenderer,
  configurationHost,
);
const agentCommandsHost = desktopHostRoutes.agentCommands === "host" ? desktopHost : undefined;
const agentHost = desktopHostRoutes.agentStream === "host" ? desktopHost : undefined;
agentHost?.onStreamEvent((env) => streamListeners.forEach((listener) => listener(env)));

if (desktopHost) {
  let documentGeneration = 0;
  let retired = false;
  ipcRenderer.on(DesktopHostIpc.port, (event, frameGeneration: unknown) => {
    const port = event.ports[0];
    if (!port) return;
    if (
      retired ||
      typeof frameGeneration !== "number" ||
      !Number.isSafeInteger(frameGeneration) ||
      frameGeneration < 1 ||
      frameGeneration < documentGeneration
    ) {
      port.close();
      return;
    }
    documentGeneration = frameGeneration;
    workbenchRooms.setDocumentGeneration(frameGeneration);
    void desktopHost.attach(port, frameGeneration);
  });
  ipcRenderer.on(DesktopHostIpc.status, (_event, status: unknown) => {
    if (status === "reconnecting" || status === "unavailable") desktopHost.disconnect(status);
  });
  window.addEventListener(
    "pagehide",
    () => {
      retired = true;
      desktopHost.disconnect("unavailable");
    },
    { once: true },
  );
  ipcRenderer.send(DesktopHostIpc.connect);
}

function browserActivity(sessionId: string, ids: string[], view: "title" | "page") {
  return ipcRenderer.invoke("browser-runtime:activity", sessionId, ids, view);
}

contextBridge.exposeInMainWorld("codeshell", {
  ...(desktopHost && {
    sessionV3: desktopHost.sessionV3,
    sessionV2: {
      initialize: () => desktopHost.initializeSessionV2(),
      listProjects: desktopHost.sessionV2.listProjects.bind(desktopHost.sessionV2),
      listSessions: desktopHost.sessionV2.listSessions.bind(desktopHost.sessionV2),
      readOutput: desktopHost.sessionV2.readOutput.bind(desktopHost.sessionV2),
      readItem: desktopHost.sessionV2.readItem.bind(desktopHost.sessionV2),
      output: desktopHost.sessionV2.output.bind(desktopHost.sessionV2),
      resolveSession: desktopHost.sessionV2.resolveSession.bind(desktopHost.sessionV2),
      submitInput: desktopHost.sessionV2.submitInput.bind(desktopHost.sessionV2),
      getInputReceipt: desktopHost.sessionV2.getInputReceipt.bind(desktopHost.sessionV2),
    },
    onDesktopHostStatus: (cb: (status: DesktopHostStatus) => void) => desktopHost.subscribe(cb),
  }),
  ...createNotificationNavigationApi(ipcRenderer),
  onNotificationFallback: (receive: (notice: NotificationFallback) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, notice: NotificationFallback) =>
      receive(notice);
    ipcRenderer.on(fallbackNotice, listener);
    ipcRenderer.send(fallbackReady);
    return () => {
      ipcRenderer.off(fallbackNotice, listener);
    };
  },
  ...createProfilePluginExportApi(ipcRenderer),
  ...createProfileMemoryPromotionApi(ipcRenderer, configurationHost),
  /** Main-process platform, exposed explicitly so renderer layout doesn't infer it from UA strings. */
  platform: process.platform,
  hasWindowTitleBarOverlay:
    process.platform === "win32" && process.argv.includes("--codeshell-titlebar-overlay"),
  sessionCatalog: createSessionCatalogApi(ipcRenderer, configurationHost),
  approvalLog: createApprovalLogApi(desktopHost),
  /**
   * Resolve a browser File created by an explicit picker/drop to its local
   * absolute path. Electron intentionally removed the old `file.path` field;
   * webUtils is the supported replacement and keeps path access user-driven.
   */
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  /** Read-only local Pet projection; no transcript, resolver, approval or mutation routes. */
  pet: createPetApi(ipcRenderer, configurationHost),
  taskInbox: createTaskInboxApi(
    ipcRenderer,
    desktopHost && desktopHostRoutes.taskInbox === "host"
      ? {
          list: desktopHost.listTasks.bind(desktopHost),
          get: desktopHost.getTask.bind(desktopHost),
        }
      : undefined,
  ),
  operationResolution: createOperationResolutionApi(ipcRenderer),
  operationBatch: createOperationBatchApi(ipcRenderer),
  optimizationLab: createOptimizationLabApi(ipcRenderer),
  computerUse: createComputerUseSettingsApi(ipcRenderer),
  /** Forward a renderer-side log line into ~/.code-shell/logs/desktop-*.log. */
  log: (msg: string, data?: Record<string, unknown>) =>
    ipcRenderer.send("desktop:log", { msg, data }),
  run: (
    task: string,
    opts?: {
      cwd?: string;
      sessionId?: string;
      bucket?: string;
      browserPartition?: string;
      permissionMode?: string;
      planMode?: boolean;
      behaviorMode?: "quickChatRestricted";
      workspaceProfile?: string;
      profileChoice?: import("@cjhyy/code-shell-core").SessionState["profileChoice"];
      /** Standing brief injected as system context (see SessionState.sessionBrief). */
      sessionBrief?: string;
      sessionMessageTargets?: Array<{
        sessionId: string;
        title: string;
        workspaceRoot: string;
        workspaceProfile?: string;
      }>;
      /** Main-process ownership generation for a process-local Quick Chat. */
      quickChatClaimId?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
    } & Record<string, unknown>,
  ) =>
    // No timeout: a run resolves only when the whole turn completes (can be
    // minutes). The Stop button (agent/cancel) is the abort path, not a clock.
    // Resolve the RunResult itself (the external runtime's shape) and reject an
    // error reply, such as Main's configuration gate, so the caller shows it.
    desktopHost && agentCommandsHost
      ? desktopHost.submitWorkInput("native", { task, ...(opts ?? {}) }, () =>
          rpc("agent/run", { task, ...(opts ?? {}) }, 0).then(rpcResult<RunResult>),
        )
      : rpc("agent/run", { task, ...(opts ?? {}) }, 0).then(rpcResult<RunResult>),
  /**
   * Cancel a session's running turn. sessionId is required for the
   * multi-session worker; legacy callers that omitted it routed through
   * the (now-removed) single-flag path — multi-session always wants the id.
   */
  cancel: (sessionId?: string, options?: { keepGoal?: boolean }) =>
    // Main answers for the external runtimes it owns, including after a reload.
    cancelSessionRun(
      ipcRenderer,
      (id) => rpc("agent/cancel", { sessionId: id }),
      sessionId,
      options,
      (id, flags) => externalRequest("external/interrupt", { sessionId: id, ...flags }, id, flags),
    ),
  /**
   * Steer an in-flight run: queue a user message that the running turn loop
   * splices into its NEXT step — 不打断 (vs cancel, which aborts). For 引导 (gentle
   * guidance mid-run). No-op-ish if the session has no active run (message waits
   * for its next run).
   */
  steer: (
    sessionId: string,
    text: string,
    id?: string,
    clientMessageId?: string,
    attachments?: InputAttachmentMeta[],
  ) =>
    rpc("agent/steer", {
      sessionId,
      text,
      id,
      clientMessageId,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    }),
  /**
   * Revoke a still-pending steer entry by id (撤回). Returns { removed } —
   * false means the turn loop already consumed it (can't take it back; it will
   * arrive as a user bubble). For the queue panel's per-item delete button.
   */
  unsteer: (sessionId: string, id: string) => rpc("agent/unsteer", { sessionId, id }),
  /** Persistent Goal controls (extend/clear/update/delete/get). */
  ...createGoalControlApi(rpc),
  /** List a session's background shells for the dock panel (TODO 3.2). */
  listBackgroundShells: (sessionId: string) =>
    rpc("agent/backgroundShells", { sessionId, action: "list" }).then(rpcResult) as Promise<{
      shells: BackgroundShellInfo[];
    }>,
  /** Read one background shell's full retained output. */
  backgroundShellOutput: (sessionId: string, shellId: string) =>
    rpc("agent/backgroundShells", { sessionId, action: "output", shellId }).then(
      rpcResult,
    ) as Promise<{
      header: string;
      text: string;
    }>,
  /** Terminate one background shell's process group. */
  killBackgroundShell: (sessionId: string, shellId: string) =>
    rpc("agent/backgroundShells", { sessionId, action: "kill", shellId }).then(
      rpcResult,
    ) as Promise<{
      ok: boolean;
    }>,
  ...createBackgroundWorkApi<BackgroundWorkInfo>(ipcRenderer),
  approve: (...args: unknown[]) => {
    // A person's own click arrives as one object marked `manual`, which the Host
    // and Main log; automatic answers use the positional forms and are not logged.
    const submission = readApprovalSubmission(args);
    const { requestId } = submission;
    // An external-runtime prompt has no worker to answer to, so it goes back to
    // main instead. Intercepting HERE — after the arguments are read — means
    // the renderer calls `approve(...)` identically for both transports and the
    // scope/pathScope handling is shared rather than reimplemented.
    if (externalApprovalIds.has(requestId) || requestId.startsWith("external-approval-")) {
      return ipcRenderer
        .invoke("externalRuntime:approvalDecision", externalDecisionPayload(submission))
        .then((result) => {
          if (!result?.ok)
            throw new Error(result?.error?.message || "The prompt is no longer pending.");
          externalApprovalIds.delete(requestId);
          return result;
        });
    }
    return rpc("agent/approve", kernelApproveParams(submission));
  },
  keepWaitingForQuestion: (sessionId: string, requestId: string) =>
    rpc("agent/approvalKeepWaiting", { sessionId, requestId }),
  closeSession: (sessionId: string) => rpc("agent/closeSession", { sessionId }),
  forkSession: (params: {
    sourceSessionId: string;
    targetSessionId?: string;
    mode: "full" | "summary" | "selection";
    forkKind?: "side";
    throughEventId?: string;
    ranges?: Array<{ fromEventId: string; toEventId: string }>;
    includeToolHistory?: boolean;
    summary?: string;
    quickChatClaimId?: string;
  }) => rpc("agent/forkSession", params).then(rpcResult<ForkSessionResult>),
  compactSession: (sessionId: string) =>
    rpc("agent/query", { type: "compact", sessionId }).then(rpcResult) as Promise<{
      type: "compact";
      data: { before: number; after: number; strategy: string };
    }>,
  readRunPermissionProfile: (sessionId: string) =>
    rpc("agent/query", { type: "permission_profile", sessionId })
      .then(rpcResult<{ data: import("@cjhyy/code-shell-core").RunPermissionProfile | null }>)
      .then(({ data }) => data),
  configure: (params: {
    sessionId?: string;
    model?: string;
    permissionMode?: string;
    planMode?: boolean;
    reloadModels?: boolean;
    reloadSettings?: boolean;
  }) => rpc("agent/configure", params),
  onStreamResync: (cb: (sessionIds: string[]) => void): (() => void) =>
    agentHost?.onStreamResync((ids) => cb([...ids])) ?? (() => {}),
  onStreamEvent: (cb: (env: StreamEventEnvelope) => void): (() => void) => {
    streamListeners.push(cb);
    return () => {
      const i = streamListeners.indexOf(cb);
      if (i >= 0) streamListeners.splice(i, 1);
    };
  },
  onAutomationSession: (
    cb: (meta: {
      sessionId: string;
      cwd: string;
      title: string;
      prompt: string;
      cronJobId: string;
      clientMessageId?: string;
    }) => void,
  ): (() => void) => {
    automationSessionListeners.push(cb);
    return () => {
      const i = automationSessionListeners.indexOf(cb);
      if (i >= 0) automationSessionListeners.splice(i, 1);
    };
  },
  onMobileSession: (cb: (meta: MobileSessionAnnouncement) => void): (() => void) => {
    mobileSessionListeners.push(cb);
    return () => {
      const i = mobileSessionListeners.indexOf(cb);
      if (i >= 0) mobileSessionListeners.splice(i, 1);
    };
  },
  onPetDelegationSession: (
    cb: (meta: {
      sessionId: string;
      cwd: string;
      title: string;
      prompt: string;
      clientMessageId: string;
    }) => void,
  ): (() => void) => {
    petDelegationSessionListeners.push(cb);
    return () => {
      const i = petDelegationSessionListeners.indexOf(cb);
      if (i >= 0) petDelegationSessionListeners.splice(i, 1);
    };
  },
  getPendingApprovals: async () => {
    const readIpc = () => ipcRenderer.invoke("agent:pendingApprovals");
    const pending = await (agentHost ? agentHost.pendingApprovals(readIpc) : readIpc());
    for (const env of pending) {
      if (env?.source === "external-runtime" && typeof env.requestId === "string")
        externalApprovalIds.add(env.requestId);
    }
    return pending;
  },
  onApprovalRequest: (cb: (req: ApprovalRequestEnvelope) => void): (() => void) => {
    approvalListeners.push(cb);
    return () => {
      const i = approvalListeners.indexOf(cb);
      if (i >= 0) approvalListeners.splice(i, 1);
    };
  },
  onApprovalResolved: (cb: (req: ApprovalResolvedEnvelope) => void): (() => void) => {
    approvalResolvedListeners.push(cb);
    return () => {
      const i = approvalResolvedListeners.indexOf(cb);
      if (i >= 0) approvalResolvedListeners.splice(i, 1);
    };
  },
  onMobileSessionSettings: (cb: (env: MobileSessionSettingsEnvelope) => void): (() => void) => {
    mobileSessionSettingsListeners.push(cb);
    return () => {
      const i = mobileSessionSettingsListeners.indexOf(cb);
      if (i >= 0) mobileSessionSettingsListeners.splice(i, 1);
    };
  },
  onStatus: (cb: (evt: AgentStatusEvent) => void): (() => void) => {
    statusListeners.push(cb);
    return () => {
      const i = statusListeners.indexOf(cb);
      if (i >= 0) statusListeners.splice(i, 1);
    };
  },
  onAgentLifecycle: (cb: (evt: AgentLifecycleEvent) => void): (() => void) => {
    lifecycleListeners.push(cb);
    return () => {
      const i = lifecycleListeners.indexOf(cb);
      if (i >= 0) lifecycleListeners.splice(i, 1);
    };
  },
  onWorktreeCleanupSkipped: (cb: (evt: WorktreeCleanupSkippedEvent) => void): (() => void) => {
    worktreeCleanupSkippedListeners.push(cb);
    return () => {
      const i = worktreeCleanupSkippedListeners.indexOf(cb);
      if (i >= 0) worktreeCleanupSkippedListeners.splice(i, 1);
    };
  },
  pickSkillDir: (): Promise<{ path: string; name: string } | null> =>
    ipcRenderer.invoke("dialog:pickSkillDir"),
  pickGitBinary: (): Promise<string | null> => ipcRenderer.invoke("dialog:pickGitBinary"),
  ...createProjectAuthorityApi(ipcRenderer, listProjects, configurationHost),
  ...configurationReads,
  setGitPrefs: (prefs: {
    branchPrefix: string;
    autoDeleteWorktrees: boolean;
    autoDeleteWorktreesGraceMins: number;
  }) => ipcRenderer.invoke("git:setPrefs", prefs),
  cloudAccount: cloudAccountApi,
  accountPreferences: desktopPreferenceApi,
  accountFeatures: accountFeaturesApi,
  accountDevices: accountDeviceApi,
  cloudEnvironment: cloudEnvironmentApi,
  openCloudWorkbench: ((input: unknown) =>
    ipcRenderer.invoke("cloud:open-workbench", input)) as CloudWorkbenchApi,
  openExternal: (url: string) => ipcRenderer.invoke("shell:openExternal", url),
  revealInFinder: (path: string, cwd?: string) =>
    ipcRenderer.invoke("shell:revealInFinder", path, cwd),
  openPath: (path: string, cwd?: string, requireFile?: boolean) =>
    ipcRenderer.invoke("shell:openPath", path, cwd, requireFile),
  /** Open a path in an external editor (Cursor/VS Code; CODE_SHELL_EDITOR override). */
  openInEditor: (path: string, cwd?: string) =>
    ipcRenderer.invoke("shell:openInEditor", path, cwd) as Promise<string>,
  /** Read an image file as a base64 data: URL (null on failure). */
  readImageDataUrl: (absPath: string, context?: { cwd?: string; sessionId?: string }) =>
    ipcRenderer.invoke("images:readDataUrl", { absPath, ...context }),
  getMediaPreview: (input: MediaPreviewRequest): Promise<MediaPreviewResult | null> =>
    ipcRenderer.invoke("media:getPreview", input),
  releaseMediaPreview: (url: string): Promise<void> =>
    ipcRenderer.invoke("media:releasePreview", url),
  stageAttachmentImageDataUrl: (payload: {
    cwd: string;
    sessionId: string;
    name?: string;
    mime?: string;
    dataUrl: string;
    origin: InputAttachmentOrigin;
    quickChatClaimId?: string;
  }) =>
    ipcRenderer.invoke("attachments:stageImageDataUrl", payload) as Promise<InputAttachmentMeta>,
  cleanupAttachments: (payload: { cwd: string; sessionId?: string; now?: number }) =>
    ipcRenderer.invoke("attachments:cleanup", payload) as Promise<{
      removed: string[];
      sessionsRemoved: string[];
    }>,
  inspectAttachments: (payload: { cwd: string; sessionId?: string }) =>
    ipcRenderer.invoke("attachments:inspect", payload) as Promise<InputAttachmentMeta[]>,
  markAttachmentsSent: (payload: {
    cwd: string;
    sessionId: string;
    attachments: InputAttachmentMeta[];
    quickChatClaimId?: string;
  }) => ipcRenderer.invoke("attachments:markSent", payload) as Promise<{ ok: true }>,
  /**
   * Save an image (data: URL) to a user-chosen location via a save dialog.
   * Returns the saved path, or null if the user cancelled.
   */
  saveImage: (src: string, opts?: { name?: string; mime?: string }) =>
    ipcRenderer.invoke("images:save", src, opts) as Promise<string | null>,
  sessionAttachmentSave: sessionAttachmentSaveBridge(ipcRenderer),
  undoFiles: (cwd: string, paths: string[]) => ipcRenderer.invoke("files:undo", cwd, paths),
  turnUndoState: (sessionId: string) => ipcRenderer.invoke("files:turnUndoState", sessionId),
  undoTurn: (sessionId: string) => ipcRenderer.invoke("files:undoTurn", sessionId),
  redoTurn: (sessionId: string) => ipcRenderer.invoke("files:redoTurn", sessionId),
  saveMemory: (input: Parameters<CodeshellApi["saveMemory"]>[0]) =>
    writeWorkbench("memory/save", input, () => ipcRenderer.invoke("memory:save", input)),
  deleteMemory: (level: import("./types").MemoryLevel, scope: import("./types").MemoryScope, name: string, cwd?: string, profileName?: string) =>
    writeWorkbench("memory/delete", { level, scope, name, cwd, profileName }, () => ipcRenderer.invoke("memory:delete", level, scope, name, cwd, profileName)),
  // 审批门 (pending global memories)
  approvePendingMemory: (name: string) => writeWorkbench("memory/approve", { name }, () => ipcRenderer.invoke("memory:pending:approve", name)),
  demotePendingMemory: (name: string) => writeWorkbench("memory/demote", { name }, () => ipcRenderer.invoke("memory:pending:demote", name)),
  rejectPendingMemory: (name: string) => writeWorkbench("memory/reject", { name }, () => ipcRenderer.invoke("memory:pending:reject", name)),
  promoteMemoryToGlobal: (cwd: string, name: string) =>
    writeWorkbench("memory/promote", { cwd, name }, () => ipcRenderer.invoke("memory:promote", cwd, name)),
  runDream: (level: "user" | "project", cwd?: string) =>
    writeWorkbench("memory/dream", { level, cwd }, () => ipcRenderer.invoke("memory:dream", level, cwd)),
  /** Authoritative no-repo conversation cwd (~/.code-shell/no-repo) from main.
   *  Renderer must use this, never recompute homedir() itself. */
  noRepoCwd: (): Promise<string> => ipcRenderer.invoke("no-repo:cwd"),
  updateSettings: async (scope: "user", patch: Record<string, unknown>) => {
    if (scope !== "user") throw new Error("settings:set is user-scoped");
    const legacy = () => ipcRenderer.invoke("settings:set", scope, patch);
    return configurationHost ? configurationHost.patchSettings({ scope, patch }, legacy) : legacy();
  },
  updateConfigurationSettings: (target: RendererConfigurationTarget, patch: Record<string, unknown>) => {
    const legacy = () => ipcRenderer.invoke("settings:setConfiguration", target, patch);
    return configurationHost ? configurationHost.patchSettings({ scope: "project", target, patch }, legacy) : legacy();
  },
  setSessionArchived: (id: string, archived: boolean) =>
    ipcRenderer.invoke("sessions:setArchived", id, archived),
  deleteSession: (id: string) => ipcRenderer.invoke("sessions:delete", id),
  claimQuickChatSession: (id: string, claimId: string) =>
    ipcRenderer.invoke("quickChat:claimSession", id, claimId),
  isQuickChatClaimActive: (id: string, claimId: string) =>
    ipcRenderer.invoke("quickChat:isClaimActive", id, claimId),
  cleanupQuickChatSession: (id: string, claimId: string) =>
    ipcRenderer.invoke("quickChat:cleanupSession", id, claimId),
  renameSession: (id: string, title: string) => ipcRenderer.invoke("sessions:rename", id, title),
  ...createSessionTranscriptApi(ipcRenderer, desktopHost),
  modelTraces: createModelTraceApi(ipcRenderer),
  /**
   * Re-subscribe to a session's main-held event snapshot after a remount.
   * Returns events past `sinceSeq` plus the next cursor, so the renderer can
   * replay what it missed and align the snapshot with the live stream.
   */
  subscribeSession: (sessionId: string, sinceSeq?: number) => {
    const readIpc = () => ipcRenderer.invoke("agent:subscribe", sessionId, sinceSeq);
    return agentHost ? agentHost.subscribeSession(sessionId, sinceSeq, readIpc) : readIpc();
  },
  deleteRun: (runId: string) => ipcRenderer.invoke("runs:delete", runId),
  listAutomations: () => ipcRenderer.invoke("automation:list"),
  getAutomation: (id: string) => ipcRenderer.invoke("automation:get", id),
  createAutomation: (input: {
    name: string;
    schedule: string;
    prompt: string;
    cwd?: string;
    projectId?: string | null;
    rootId?: string | null;
    timezone?: string;
    permissionLevel?: string;
    browser?: boolean;
    resumeSessionId?: string;
  }) => ipcRenderer.invoke("automation:create", input),
  updateAutomation: (
    id: string,
    patch: {
      name?: string;
      prompt?: string;
      schedule?: string;
      timezone?: string;
      cwd?: string;
      projectId?: string | null;
      rootId?: string | null;
      permissionLevel?: string;
      browser?: boolean;
      resumeSessionId?: string | null;
    },
  ) => ipcRenderer.invoke("automation:update", id, patch),
  deleteAutomation: (id: string) => ipcRenderer.invoke("automation:delete", id),
  pauseAutomation: (id: string) => ipcRenderer.invoke("automation:pause", id),
  resumeAutomation: (id: string) => ipcRenderer.invoke("automation:resume", id),
  runAutomationNow: (id: string) => ipcRenderer.invoke("automation:runNow", id),
  cancelAutomationRun: (id: string) => ipcRenderer.invoke("automation:cancelRun", id),
  searchSessionContent: (query: string): Promise<SessionContentSearchResult> =>
    configurationHost?.readBusiness("activity/searchTranscripts", { query }) ??
    Promise.reject(new Error("Session search requires the workbench Host")),
  onPluginCommandsChanged: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on("plugin-commands:changed", handler);
    return () => ipcRenderer.removeListener("plugin-commands:changed", handler);
  },
  listPanelApps: (cwd: string, locale: string) =>
    ipcRenderer.invoke("panel-apps:list", cwd, locale),
  listPanelAppExtensions: (cwd: string, locale: string) =>
    ipcRenderer.invoke("panel-apps:listExtensions", cwd, locale),
  getPanelAppBindings: (cwd: string) => ipcRenderer.invoke("panel-apps:bindings", cwd),
  getPanelAppBindingsForProjects: (projectPaths: string[]) =>
    ipcRenderer.invoke("panel-apps:bindingsForProjects", projectPaths),
  ...createProjectPanelVersionApi(ipcRenderer),
  ...createPanelMutationApi(ipcRenderer),
  listPanelAppsForProjects: (projectPaths: string[], locale: string) =>
    ipcRenderer.invoke("panel-apps:listForProjects", projectPaths, locale),
  preparePanelApp: (id: string, projectPath: string) =>
    ipcRenderer.invoke("panel-apps:prepare", id, projectPath),
  bindPanelApp: (input: import("../shared/panel-apps").PanelAppBindInput) =>
    ipcRenderer.invoke("panel-apps:bind", input),
  invokePanelAppAgentTool: (input: import("../shared/panel-apps").PanelAppAgentToolInvocation) =>
    ipcRenderer.invoke("panel-apps:invoke-agent-tool", input),
  onPanelAppsChanged: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on("panel-apps:changed", handler);
    return () => ipcRenderer.removeListener("panel-apps:changed", handler);
  },
  onAgentPanelRequest: (cb: (request: AgentPanelHostRequest) => void) => {
    const handler = (_event: IpcRendererEvent, request: AgentPanelHostRequest) => cb(request);
    ipcRenderer.on("panel:agent-request", handler);
    return () => ipcRenderer.removeListener("panel:agent-request", handler);
  },
  respondAgentPanelRequest: (response: AgentPanelHostResponse) =>
    ipcRenderer.send("panel:agent-response", response),
  /** Full content inventory for one installed plugin (详情页). */
  createAutomationFromPluginTemplate: (
    installKey: string,
    templateId: string,
    expectedRevision: string,
    cwd?: string,
  ) =>
    ipcRenderer.invoke(
      "plugins:createAutomationFromTemplate",
      installKey,
      templateId,
      expectedRevision,
      cwd,
    ),
  setCapabilityEnabled: (
    target: RendererConfigurationTarget | null,
    id: string,
    on: boolean,
    opts?: { scope?: "user" | "project" },
  ) => {
    const scope = opts?.scope ?? "user";
    const legacy = () => ipcRenderer.invoke("capabilities:setEnabled", target, id, on, opts);
    if (scope === "user" && target === null)
      return writeWorkbench("capabilities/setEnabled", { scope, target, id, on: Boolean(on) }, legacy);
    if (scope === "project" && target)
      return writeWorkbench("capabilities/setEnabled", { scope, target, id, on: Boolean(on) }, legacy);
    return Promise.reject(new Error("Invalid capability scope or target"));
  },
  setCapabilityOverride: (
    target: RendererConfigurationTarget,
    id: string,
    state: "inherit" | "on" | "off",
  ) => writeWorkbench("capabilities/setOverride", { target, id, state }, () => ipcRenderer.invoke("capabilities:setOverride", target, id, state)),
  linkedFileSources: {
    snapshot: (projectId: string) => ipcRenderer.invoke("sources:linkedFiles:snapshot", projectId),
    add: (
      projectId: string,
      input: import("../shared/linked-file-sources").AddLinkedFileSourcesInput,
    ) => ipcRenderer.invoke("sources:linkedFiles:add", projectId, input),
  },
  sourceCollections: {
    create: (input: { label: string; description?: string }) =>
      ipcRenderer.invoke("sources:collections:create", input),
    get: (id: string) => ipcRenderer.invoke("sources:collections:get", id),
    update: (
      id: string,
      revision: string,
      change: import("../shared/source-collections").SourceCollectionChange,
    ) => ipcRenderer.invoke("sources:collections:update", id, revision, change),
    pick: (id: string, revision: string, mode: "files" | "folder") =>
      ipcRenderer.invoke("sources:collections:pick", id, revision, mode),
    delete: (id: string, revision: string) =>
      ipcRenderer.invoke("sources:collections:delete", id, revision),
  },
  saveSourceCatalog: (definition: import("@cjhyy/code-shell-core").SourceDefinition) =>
    writeWorkbench("sources/save", { definition }, () => ipcRenderer.invoke("sources:catalogSave", definition)),
  deleteSourceCatalog: (id: string) => writeWorkbench("sources/delete", { id }, () => ipcRenderer.invoke("sources:catalogDelete", id)),
  bindProjectSource: (
    projectId: string,
    binding: import("@cjhyy/code-shell-core").WorkspaceSourceBinding,
  ) => writeWorkbench("sources/bind", { projectId, binding }, () => ipcRenderer.invoke("sources:bindProject", projectId, binding)),
  unbindProjectSource: (projectId: string, sourceId: string) =>
    writeWorkbench("sources/unbind", { projectId, sourceId }, () => ipcRenderer.invoke("sources:unbindProject", projectId, sourceId)),
  pickAndUploadProjectSources: (projectId: string) =>
    ipcRenderer.invoke("sources:pickAndUploadProject", projectId),
  deleteProjectUpload: (projectId: string, name: string) =>
    writeWorkbench("sources/deleteUpload", { projectId, name }, () => ipcRenderer.invoke("sources:deleteProjectUpload", projectId, name)),
  activateProfile: (target: RendererConfigurationTarget, name: string) =>
    ipcRenderer.invoke("profiles:activate", target, name),
  deactivateProfile: (target: RendererConfigurationTarget) =>
    ipcRenderer.invoke("profiles:deactivate", target),
  previewProfileSwitch: (target: RendererConfigurationTarget, name: string | null) =>
    ipcRenderer.invoke("profiles:previewSwitch", target, name),
  adoptProfileSwitch: (
    target: RendererConfigurationTarget,
    name: string | null,
    expectedRevision: string,
  ) => ipcRenderer.invoke("profiles:adoptSwitch", target, name, expectedRevision),
  setSessionWorkspaceProfile: (sessionId: string, profileName: string) =>
    ipcRenderer.invoke("profiles:setSession", sessionId, profileName),
  setSessionProfileChoice: (
    sessionId: string,
    choice: NonNullable<import("@cjhyy/code-shell-core").SessionState["profileChoice"]>,
  ) => ipcRenderer.invoke("profiles:setSession", sessionId, "", choice),
  installCatalogProfile: (name: string) => ipcRenderer.invoke("profiles:install", name),
  addProfileRepo: (repo: string) => ipcRenderer.invoke("profiles:addRepo", repo),
  removeProfileRepo: (repo: string) => ipcRenderer.invoke("profiles:removeRepo", repo),
  forceDeleteProfile: (name: string, target: RendererConfigurationTarget | null) =>
    ipcRenderer.invoke("profiles:forceDelete", name, target),
  previewProfileRequirements: (name: string, target: RendererConfigurationTarget) =>
    ipcRenderer.invoke("profiles:previewRequirements", name, target),
  installProfileRequirements: (name: string, target: RendererConfigurationTarget) =>
    ipcRenderer.invoke("profiles:installRequirements", name, target),
  saveProfile: (
    profile: import("@cjhyy/code-shell-core").WorkspaceProfile,
    target: RendererConfigurationTarget | null,
  ) => ipcRenderer.invoke("profiles:save", profile, target),
  pickProfileDefinitionImport: () => ipcRenderer.invoke("profiles:pickDefinitionImport"),
  importReviewedProfileDefinition: (
    input: import("../shared/digital-human-profile-transfer").DigitalHumanProfileImportCommitInput,
    target: RendererConfigurationTarget | null,
  ) => ipcRenderer.invoke("profiles:importReviewedDefinition", input, target),
  exportProfileDefinition: (name: string) => ipcRenderer.invoke("profiles:exportDefinition", name),
  exportProfileRepo: (names: string[]) => ipcRenderer.invoke("profiles:exportRepo", names),
  deleteProfile: (
    name: string,
    options?: { target?: RendererConfigurationTarget | null; clearActiveProject?: boolean },
  ) => ipcRenderer.invoke("profiles:delete", name, options),
  saveDigitalHumanTeam: (team: import("../shared/digital-human-team").DigitalHumanTeam) =>
    ipcRenderer.invoke("digital-human-teams:save", team),
  deleteDigitalHumanTeam: (id: string) => ipcRenderer.invoke("digital-human-teams:delete", id),
  uninstallPlugin: (pluginName: string, marketplaceName: string) =>
    writeWorkbench("marketplace/uninstall", { pluginName, marketplaceName }, () => ipcRenderer.invoke("plugins:uninstall", pluginName, marketplaceName)),
  uninstallLocalPlugin: (name: string) => writeWorkbench("plugins/uninstallLocal", { name }, () => ipcRenderer.invoke("plugins:uninstallLocal", name)),
  updatePlugin: (installKey: string) => writeWorkbench("marketplace/updatePlugin", { installKey }, () => ipcRenderer.invoke("plugins:update", installKey)),
  checkPluginUpdate: (name: string) => writeWorkbench("plugins/checkUpdate", { name }, () => ipcRenderer.invoke("plugins:checkUpdate", name)),
  // Theme packs (installable pet/color/wallpaper packs).
  listInstalledThemes: () => ipcRenderer.invoke("themes:list") as Promise<InstalledThemePack[]>,
  pickAndPreviewTheme: (kind?: ThemeImportKind) =>
    ipcRenderer.invoke("themes:pickAndPreview", kind) as Promise<ThemePickPreview>,
  installTheme: (input: { path: string; reviewToken: string }) =>
    ipcRenderer.invoke("themes:install", input) as Promise<InstalledThemePack>,
  uninstallTheme: (id: string) =>
    ipcRenderer.invoke("themes:uninstall", id) as Promise<{ ok: true }>,
  onThemesChanged: (listener: () => void) => {
    const handler = (): void => listener();
    ipcRenderer.on("themes:changed", handler);
    return () => ipcRenderer.removeListener("themes:changed", handler);
  },
  checkGit: () => ipcRenderer.invoke("git:check"),
  transcribeAudio: (payload: {
    cwd: string;
    audio: ArrayBuffer;
    mimeType?: string;
    provider?: string;
    language?: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }> =>
    ipcRenderer.invoke("stt:transcribe", payload),
  sttAvailable: (cwd: string): Promise<{ available: boolean }> =>
    ipcRenderer.invoke("stt:available", cwd),
  sttDescribe: (
    cwd: string,
  ): Promise<{
    source: "connection" | "fallback" | "none";
    model?: string;
    baseUrl?: string;
    maskedKey?: string;
    reusedCredentialId?: string;
    reusedCredentialCatalogId?: string;
  }> => ipcRenderer.invoke("stt:describe", cwd),
  ensureMicAccess: (): Promise<{ granted: boolean }> => ipcRenderer.invoke("stt:ensureMicAccess"),
  addMarketplace: (input: string) => writeWorkbench("marketplace/add", { source: input }, () => ipcRenderer.invoke("marketplace:add", input)),
  addRecommendedMarketplace: (id: string) => writeWorkbench("marketplace/addRecommended", { id }, () => ipcRenderer.invoke("marketplace:addRecommended", id)),
  removeMarketplace: (name: string) => writeWorkbench("marketplace/remove", { name }, () => ipcRenderer.invoke("marketplace:remove", name)),
  refreshMarketplace: (name: string): Promise<{ ok: boolean; error?: string }> =>
    writeWorkbench("marketplace/refresh", { name }, () => ipcRenderer.invoke("marketplace:refresh", name)),
  onPluginInstallJobsChanged: (cb: (jobs: import("./types").PluginInstallJob[]) => void) => {
    const h = (_e: IpcRendererEvent, jobs: import("./types").PluginInstallJob[]) => cb(jobs);
    ipcRenderer.on("plugins:installJobsChanged", h);
    return () => ipcRenderer.removeListener("plugins:installJobsChanged", h);
  },
  installPlugin: (pluginName: string, marketplaceName: string) =>
    writeWorkbench("marketplace/install", { pluginName, marketplaceName }, () => ipcRenderer.invoke("plugins:install", pluginName, marketplaceName)),
  retryPluginInstallJob: (id: string) => writeWorkbench("marketplace/retry", { id }, () => ipcRenderer.invoke("plugins:retryInstallJob", id)),
  pickPluginSource: (
    kind: "dir" | "zip",
  ): Promise<{ kind: "dir" | "zip"; path: string; name: string } | null> =>
    ipcRenderer.invoke("dialog:pickPluginSource", kind),
  previewLocalPlugin: (input: {
    kind: "dir" | "zip";
    path: string;
  }): Promise<{ ok: true; preview: LocalPluginPreview } | { ok: false; error: string }> =>
    ipcRenderer.invoke("plugins:previewLocal", input),
  installLocalPlugin: (input: {
    kind: "dir" | "zip";
    path: string;
    reviewToken: string;
    overwrite?: boolean;
  }): Promise<
    | { ok: true; name: string }
    | { ok: false; alreadyInstalled: true; name: string }
    | { ok: false; previewChanged: true; error: string }
    | { ok: false; error?: string }
  > => ipcRenderer.invoke("plugins:installLocal", input),
  pickPanelAppSource: (
    kind: "dir" | "zip",
  ): Promise<{ kind: "dir" | "zip"; path: string; name: string } | null> =>
    ipcRenderer.invoke("dialog:pickPanelAppSource", kind),
  previewLocalPanelApp: (
    input: import("@cjhyy/code-shell-core").PanelAppSourceInput,
    cwd: string,
  ): Promise<
    | {
        ok: true;
        preview: import("@cjhyy/code-shell-core").PanelAppPreview;
        installedVersion?: string;
      }
    | { ok: false; error: string }
  > => ipcRenderer.invoke("panel-apps:previewLocal", input, cwd),
  discoverGitPanelApps: (
    input: import("@cjhyy/code-shell-core").GitPanelAppSourceInput,
  ): Promise<
    | {
        ok: true;
        discovery: import("@cjhyy/code-shell-core").GitPanelAppDiscovery;
      }
    | { ok: false; error: string }
  > => ipcRenderer.invoke("panel-apps:discoverGit", input),
  checkPanelAppUpdate: (
    id: string,
    force: boolean | undefined,
    cwd: string,
  ): Promise<import("@cjhyy/code-shell-core").PanelAppUpdateCheck> =>
    ipcRenderer.invoke("panel-apps:checkUpdate", id, force, cwd),
  previewPanelAppUpdate: (
    id: string,
    cwd: string,
    expectedRevision: string,
  ): Promise<
    | {
        ok: true;
        preview: import("@cjhyy/code-shell-core").PanelAppPreview;
        installedVersion?: string;
      }
    | { ok: false; error: string }
  > => ipcRenderer.invoke("panel-apps:previewUpdate", id, cwd, expectedRevision),
  installLocalPanelApp: (input: {
    cwd: string;
    source: import("@cjhyy/code-shell-core").PanelAppSourceInput;
    reviewToken: string;
    overwrite?: boolean;
  }): Promise<
    | { ok: true; id: string; packageDigest: string }
    | { ok: false; alreadyInstalled?: true; previewChanged?: true; error: string }
  > => ipcRenderer.invoke("panel-apps:installLocal", input),
  installPanelAppUpdate: (
    input: import("../shared/panel-apps").PanelAppUpdateInput,
  ): Promise<import("../shared/panel-apps").PanelAppUpdateResult> =>
    ipcRenderer.invoke("panel-apps:installUpdate", input),
  updateSkill: (target: RendererConfigurationTarget | null, filePath: string) =>
    ipcRenderer.invoke("skills:update", target, filePath),
  installLocalSkill: (
    sourceDir: string,
    scope: "user" | "project",
    target: RendererConfigurationTarget | null,
    name?: string,
  ) => ipcRenderer.invoke("skills:installLocal", sourceDir, scope, target, name),
  uninstallSkill: (input: {
    scope: "user" | "project";
    target?: RendererConfigurationTarget;
    skillName: string;
  }) => ipcRenderer.invoke("skills:uninstall", input),
  saveAgent: (
    def: import("./types").AgentDefinitionInput,
    opts?: { scope?: "user" | "project"; target?: RendererConfigurationTarget },
  ) => ipcRenderer.invoke("agents:save", def, opts),
  deleteAgent: (
    name: string,
    opts?: { scope?: "user" | "project"; target?: RendererConfigurationTarget },
  ) => ipcRenderer.invoke("agents:delete", name, opts),
  inspectGithubSkill: (url: string, existingNames?: string[]) =>
    ipcRenderer.invoke("skills:inspectGithub", url, existingNames),
  installFromGithub: (input: unknown) => ipcRenderer.invoke("skills:installFromGithub", input),
  probeMcpServers: (
    cfgs: unknown,
    force?: boolean,
    target?: RendererConfigurationTarget | null,
    scope?: "user" | "project",
  ) => ipcRenderer.invoke("mcp:probe", cfgs, force, target, scope),
  approvePluginHooks: (installKey: string): Promise<PluginHookApprovalResult[]> =>
    ipcRenderer.invoke("hooks:approvePlugin", installKey),
  revokePluginHooks: (installKey: string): Promise<PluginHookApprovalResult[]> =>
    ipcRenderer.invoke("hooks:revokePlugin", installKey),
  approvePluginMcp: (installKey: string): Promise<PluginMcpApprovalResult[]> =>
    ipcRenderer.invoke("mcp:approvePlugin", installKey),
  revokePluginMcp: (installKey: string): Promise<PluginMcpApprovalResult[]> =>
    ipcRenderer.invoke("mcp:revokePlugin", installKey),
  ...createNativePluginsApi(ipcRenderer),
  invalidateMcpProbeCache: (name?: string) => ipcRenderer.invoke("mcp:invalidate", name),
  probeSearch: (input: unknown) => ipcRenderer.invoke("search:probe", input),
  probeImage: (input: unknown) => ipcRenderer.invoke("image:probe", input),
  saveCatalogEntry: (entry: unknown) => writeWorkbench("models/saveEntry", { entry }, () => ipcRenderer.invoke("catalog:save", entry)),
  deleteCatalogEntry: (id: string) => writeWorkbench("models/deleteEntry", { id }, () => ipcRenderer.invoke("catalog:delete", id)),
  setTrust: (path: string, level: "trusted" | "untrusted") =>
    ipcRenderer.invoke("trust:set", path, level),
  notify: (opts: { title: string; body?: string; subtitle?: string }) =>
    ipcRenderer.invoke("notify:show", opts),
  isWindowFullscreen: () => ipcRenderer.invoke("window:isFullscreen"),
  getWindowZoomFactor: (): number => webFrame.getZoomFactor(),
  setWindowTitleBarOverlay: (appearance: WindowTitleBarOverlay): Promise<void> =>
    ipcRenderer.invoke("window:titleBarOverlay", appearance),
  onWindowFullscreenChange: (cb: (state: { fullscreen: boolean }) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, state: { fullscreen: boolean }) => cb(state);
    ipcRenderer.on("window:fullscreen", h);
    return () => ipcRenderer.removeListener("window:fullscreen", h);
  },
  setBadgeCount: (count: number) => ipcRenderer.invoke("badge:set", count),
  newWindow: () => ipcRenderer.invoke("window:new"),
  getAppVersion: () => ipcRenderer.invoke("app:version"),
  perfDebug: Object.freeze({
    request: (request: import("../shared/perf-debug").PerfDebugRequest) =>
      ipcRenderer.invoke("debug:perf", request),
    onChanged: (cb: (state: import("../shared/perf-debug").PerfDebugState) => void) => {
      const h = (_e: IpcRendererEvent, state: import("../shared/perf-debug").PerfDebugState) =>
        cb(state);
      ipcRenderer.on("debug:perf:changed", h);
      return () => ipcRenderer.removeListener("debug:perf:changed", h);
    },
  }),
  managedRuntimes: Object.freeze({
    list: () => ipcRenderer.invoke("managed-runtimes:list"),
    resolve: (id: string) => ipcRenderer.invoke("managed-runtimes:resolve", id),
  }),
  checkForUpdate: () => ipcRenderer.invoke("updater:check"),
  downloadUpdate: () => ipcRenderer.invoke("updater:download"),
  installUpdate: () => ipcRenderer.invoke("updater:install"),
  getUpdaterStatus: () => ipcRenderer.invoke("updater:status"),
  onUpdaterStatus: (cb: Parameters<CodeshellApi["onUpdaterStatus"]>[0]): (() => void) => {
    const h = (_e: IpcRendererEvent, status: Parameters<typeof cb>[0]) => cb(status);
    ipcRenderer.on("updater:status", h);
    return () => ipcRenderer.removeListener("updater:status", h);
  },
  onMenuEvent: (cb: (event: string, payload?: unknown) => void): (() => void) => {
    const wrap = (channel: string) => (_e: IpcRendererEvent, payload?: unknown) =>
      cb(channel.replace(/^menu:/, ""), payload);
    const channels = [
      "menu:add-project",
      "menu:open-recent",
      "menu:find",
      "menu:palette",
      "menu:toggle-sidebar",
      "menu:toggle-inspector",
      "menu:new-window",
    ];
    const handlers = channels.map((c) => {
      const h = wrap(c);
      ipcRenderer.on(c, h);
      return { c, h };
    });
    return () => {
      handlers.forEach(({ c, h }) => ipcRenderer.removeListener(c, h));
    };
  },

  // ── Terminal (pty) ────────────────────────────────────────────────────
  /**
   * A token unique to this window's renderer process. Used to make terminal
   * session ids window-unique so two windows on the same repo don't hijack
   * each other's shell. Each BrowserWindow gets its own renderer process, so
   * its pid is a stable per-window discriminator for the window's lifetime.
   */
  windowToken: String(process.pid),
  ptyRemoteList: (cwd) =>
    routeTerminal("pty/remoteList", { cwd }, () => ipcRenderer.invoke("pty:remoteList", { cwd })),
  ptyRemoteAttach: (opts) =>
    routeTerminal("pty/remoteAttach", opts, () => ipcRenderer.invoke("pty:remoteAttach", opts)),
  ptyRemoteDetach: (sessionId) =>
    routeTerminal("pty/remoteDetach", { sessionId }, () =>
      ipcRenderer.invoke("pty:remoteDetach", { sessionId }),
    ),
  onPtyRemoteCatalogChanged: (cb) => desktopHost?.onTerminalCatalogChanged(cb) ?? (() => {}),
  ptyStart: (opts) => routeTerminal("pty/start", opts, () => ipcRenderer.invoke("pty:start", opts)),
  ptyWrite: (sessionId, data, reply) =>
    routeTerminal("pty/write", { sessionId, data, reply: reply === true }, () =>
      ipcRenderer.invoke("pty:write", sessionId, data, reply === true),
    ),
  ptyResize: (sessionId, cols, rows) =>
    routeTerminal("pty/resize", { sessionId, cols, rows }, () =>
      ipcRenderer.invoke("pty:resize", sessionId, cols, rows),
    ),
  ptyKill: (sessionId, opts) =>
    routeTerminal(
      "pty/kill",
      {
        sessionId,
        ...(opts?.historyKey ? { historyKey: opts.historyKey } : {}),
        ...(opts?.probe === true ? { probe: true } : {}),
      },
      () => ipcRenderer.invoke("pty:kill", sessionId, opts),
    ),
  onPtyData: (
    cb: (msg: { sessionId: string; data: string; replay?: boolean }) => void,
  ): (() => void) => {
    if (desktopHost) return desktopHost.onTerminalData(cb);
    const h = (_e: IpcRendererEvent, msg: { sessionId: string; data: string; replay?: boolean }) =>
      cb(msg);
    ipcRenderer.on("pty:data", h);
    return () => ipcRenderer.removeListener("pty:data", h);
  },
  onPtyExit: (
    cb: (msg: { sessionId: string; exitCode: number; signal?: number }) => void,
  ): (() => void) => {
    if (desktopHost) return desktopHost.onTerminalExit(cb);
    const h = (
      _e: IpcRendererEvent,
      msg: { sessionId: string; exitCode: number; signal?: number },
    ) => cb(msg);
    ipcRenderer.on("pty:exit", h);
    return () => ipcRenderer.removeListener("pty:exit", h);
  },
  onPtyRemoteViewers: (cb: (msg: { sessionId: string; count: number }) => void): (() => void) => {
    if (desktopHost) return desktopHost.onTerminalViewers(cb);
    const h = (_e: IpcRendererEvent, msg: { sessionId: string; count: number }) => cb(msg);
    ipcRenderer.on("pty:remoteViewers", h);
    return () => ipcRenderer.removeListener("pty:remoteViewers", h);
  },

  // ── Browser popout window ─────────────────────────────────────────────
  /** Credentials module: token/link/oauth store CRUD + cookie capture. */
  mcpOAuth: {
    login: (input: unknown) => ipcRenderer.invoke("mcpOAuth:login", input),
    refresh: (credentialId: string) => ipcRenderer.invoke("mcpOAuth:refresh", credentialId),
    logout: (credentialId: string) => ipcRenderer.invoke("mcpOAuth:logout", credentialId),
  },
  links: {
    cleanupLegacy: () => ipcRenderer.invoke("links:cleanupLegacy"),
    authorizationStart: (cwd: string, requestId: string, input: unknown, authModeId: string) =>
      ipcRenderer.invoke("links:authorizationStart", cwd, requestId, input, authModeId),
    authorizationGet: (cwd: string, id: string) =>
      ipcRenderer.invoke("links:authorizationGet", cwd, id),
    authorizationRespond: (cwd: string, id: string, response: unknown) =>
      ipcRenderer.invoke("links:authorizationRespond", cwd, id, response),
    authorizationCancel: (cwd: string, id: string) =>
      ipcRenderer.invoke("links:authorizationCancel", cwd, id),
    authorizationOpen: (cwd: string, id: string) =>
      ipcRenderer.invoke("links:authorizationOpen", cwd, id),
    remoteSnapshot: (cwd: string, forceCatalog?: boolean) =>
      ipcRenderer.invoke("links:remoteSnapshot", cwd, forceCatalog),
    remoteStart: (cwd: string, requestId: string, input: unknown) =>
      ipcRenderer.invoke("links:remoteStart", cwd, requestId, input),
    remoteCancel: (cwd: string, requestId: string) =>
      ipcRenderer.invoke("links:remoteCancel", cwd, requestId),
    remoteRename: (cwd: string, id: string, label: string, revision: string) =>
      ipcRenderer.invoke("links:remoteRename", cwd, id, label, revision),
    remoteDisconnect: (cwd: string, id: string, revision: string) =>
      ipcRenderer.invoke("links:remoteDisconnect", cwd, id, revision),
    listLocalProviders: routeLocalProviders(desktopHost, () =>
      ipcRenderer.invoke("links:listLocalProviders"),
    ),
    cliStatus: (providerId: string, cwd?: string) =>
      ipcRenderer.invoke("links:cliStatus", providerId, cwd),
    cliInstallStatus: (providerId: string) =>
      ipcRenderer.invoke("links:cliInstallStatus", providerId),
    installCli: (providerId: string) => ipcRenderer.invoke("links:installCli", providerId),
    browserAuthStatus: (providerId: string) =>
      ipcRenderer.invoke("links:browserAuthStatus", providerId),
    startBrowserAuth: (providerId: string) =>
      ipcRenderer.invoke("links:startBrowserAuth", providerId),
    completeBrowserAuth: (input: unknown) => ipcRenderer.invoke("links:completeBrowserAuth", input),
    cancelBrowserAuth: (attemptId: string) =>
      ipcRenderer.invoke("links:cancelBrowserAuth", attemptId),
    connectCli: (input: unknown) => ipcRenderer.invoke("links:connectCli", input),
    connectLocal: (input: unknown) => ipcRenderer.invoke("links:connectLocal", input),
  },
  credentials: {
    list: (cwd: string) => ipcRenderer.invoke("credentials:list", cwd),
    save: (cwd: string, scope: "user" | "project", cred: unknown) =>
      ipcRenderer.invoke("credentials:save", cwd, scope, cred),
    remove: (cwd: string, scope: "user" | "project", id: string) =>
      ipcRenderer.invoke("credentials:remove", cwd, scope, id),
    /** 只改元数据(label/autoUseByAI/meta),保留 secret —— 编辑/AI 开关用。 */
    patchMeta: (
      cwd: string,
      scope: "user" | "project",
      id: string,
      fields: {
        label?: string;
        exposeAsEnv?: string;
        autoUseByAI?: boolean;
        autoInjectByAI?: boolean;
        meta?: unknown;
      },
    ) => ipcRenderer.invoke("credentials:patchMeta", cwd, scope, id, fields),
    cookieDomains: (bucket?: string): Promise<string[]> =>
      ipcRenderer.invoke("credentials:cookieDomains", bucket),
    cookiePreview: (domain: string, bucket?: string): Promise<{ count: number }> =>
      ipcRenderer.invoke("credentials:cookiePreview", domain, bucket),
    /** 按域拓取 cookie jar(组装成 cookie 凭证用)。 */
    captureCookieJar: (
      domain: string,
      bucket?: string,
    ): Promise<{ jar: unknown[]; count: number }> =>
      ipcRenderer.invoke("credentials:captureCookieJar", domain, bucket),
    /** 全量拓取当前 chat session 浏览器分区所有 cookie(按域抓不全的站用)。 */
    captureAllCookies: (bucket?: string): Promise<{ jar: unknown[]; count: number }> =>
      ipcRenderer.invoke("credentials:captureAllCookies", bucket),
    /** 全量拓取所有当前活着的内置浏览器面板 session,去重合并。 */
    captureAllCookiesAllSessions: (): Promise<{ jar: unknown[]; count: number }> =>
      ipcRenderer.invoke("credentials:captureAllCookiesAllSessions"),
    /** 切换账号:把某 cookie 凭证导回浏览器覆盖当前登录态。 */
    restoreCookieToBrowser: (
      cwd: string,
      id: string,
      bucket?: string,
    ): Promise<{ count: number }> =>
      ipcRenderer.invoke("credentials:restoreCookieToBrowser", cwd, id, bucket),
    /** 独立窗口登录抓 cookie(登 Google/YouTube 用)。 */
    loginCapture: (req: {
      url: string;
      platform?: string;
      fullCapture?: boolean;
    }): Promise<
      | {
          ok: true;
          jar: unknown[];
          domain: string;
          suggestedLabel?: string;
          loginCheck: { ok: boolean; missing?: string[] };
        }
      | { ok: false; cancelled?: boolean; error?: string }
    > => ipcRenderer.invoke("credentials:loginCapture", req),
  },
  // ── External Agent Runtimes (Codex / Claude Code) ───────────────────────
  // Picked from the ordinary model dropdown as `codex/gpt-5.6-sol` etc. The
  // renderer never learns there is a separate backend beyond routing a send.
  runtimeSettings: createRuntimeSettingsApi(ipcRenderer),
  externalRuntime: {
    onCatalogChanged: (callback: () => void) => subscribeRuntimeCatalog(ipcRenderer, callback),
    workspaceVersion: (input: WorkspaceVersionRequest) =>
      configurationHost?.readBusiness("external/workspaceVersion", input) ??
      Promise.reject(new Error("Desktop workbench unavailable")),
    /** Runtime kinds whose binary is installed. Empty when the flag is off. */
    available: (): Promise<string[]> => externalRequest("external/available", {}),
    models: (refresh?: boolean, target?: RendererConfigurationTarget, presentationOnly?: true) =>
      externalModels(refresh, undefined, target, presentationOnly),
    modelInfo: async (modelKey: string, target?: RendererConfigurationTarget) =>
      (await externalModels(false, modelKey, target))[0],
    /** Start or restart a session on the runtime encoded in `modelKey`. */
    start: (payload: {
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
    }): Promise<ExternalStartReceipt> =>
      externalRequest<ExternalStartReceipt>(
        "external/start",
        payload,
        payload,
      ).then((result) => {
        externalRuntimeSessions.add(payload.sessionId);
        return result;
      }),
    /** Send one user turn. Resolves when the turn completes. */
    send: (payload: {
      projectId?: string | null;
      sessionId: string;
      text: string;
      submissionTarget?: string;
      goal?: string | GoalConfig;
      disableGoal?: boolean;
      goalReplyKey?: string;
      clientMessageId?: string;
      attachments?: InputAttachmentMeta[];
    }): Promise<{
      ok: boolean;
      reason?: string;
      text?: string;
      streamed?: boolean;
      code?: string;
    }> => submitExternal(payload),
    interrupt: (sessionId: string): Promise<void> =>
      externalRequest("external/interrupt", { sessionId }, sessionId),
    answerRunningGoal: (
      sessionId: string,
      key: string,
      answer: string,
      clientMessageId?: string,
    ): Promise<boolean> =>
      externalRequest(
        "external/answerRunningGoal",
        { sessionId, key, answer, clientMessageId },
        sessionId,
        key,
        answer,
        clientMessageId,
      ),
    yieldGoal: (sessionId: string): Promise<boolean> =>
      externalRequest("external/yieldGoal", { sessionId }, sessionId),
    stop: (sessionId: string): Promise<void> => {
      externalRuntimeSessions.delete(sessionId);
      return externalRequest("external/stop", { sessionId }, sessionId);
    },
    /** Main-side runtime start/stop for a session (e.g. a Panel App replaced it). */
    onSessionState: (cb: (payload: { sessionId: string; active: boolean }) => void): (() => void) =>
      subscribeExternalRuntimeSessionState(
        externalRuntimeSessions,
        externalRuntimeSessionStateListeners,
        cb,
      ),
  },
  /** Probe common localhost dev-server ports via real TCP connect in main.
   *  Returns the open ports (ascending). Pass a custom candidate list or omit
   *  for the default set. */
  probeLocalhostPorts: (ports?: number[]): Promise<number[]> =>
    ipcRenderer.invoke("browser:probePorts", ports),
  /** Open the standalone browser window, optionally at an initial URL. */
  openBrowserPopout: (initialUrl?: string, sourceGuestId?: number) =>
    ipcRenderer.invoke("browser:popout", initialUrl, sourceGuestId),
  /** Open a separate view of a project-bound installed Panel App. */
  openPanelAppWindow: (target: PanelAppWindowTarget): Promise<void> =>
    ipcRenderer.invoke("panel-apps:open-window", target),
  /** From a popout: send an element-pick anchor back to the parent window. */
  sendBrowserAnchor: (anchor: unknown) => ipcRenderer.send("browser:anchor", anchor),
  /** In the parent: receive anchors forwarded from a popout. Returns unsubscribe. */
  onBrowserAnchorFromPopout: (cb: (anchor: unknown) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, anchor: unknown) => cb(anchor);
    ipcRenderer.on("browser:anchor-from-popout", h);
    return () => ipcRenderer.removeListener("browser:anchor-from-popout", h);
  },
  // ── Browser-anchor hub(圈选统一:状态下行、操作上行)──────────────────
  /** Main window → hub: push the active session's browser anchors on change. */
  syncBrowserAnchors: (anchors: unknown[]) => ipcRenderer.send("browser:anchors-sync", anchors),
  /** Popout: subscribe to the broadcast anchor state. Returns unsubscribe. */
  onBrowserAnchorsState: (cb: (anchors: unknown[]) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, anchors: unknown[]) => cb(anchors);
    ipcRenderer.on("browser:anchors-state", h);
    return () => ipcRenderer.removeListener("browser:anchors-state", h);
  },
  /** A page link wanted a new window (target=_blank / window.open); main routes
   *  it here so the browser panel opens it as a new tab. Returns unsubscribe. */
  onBrowserPanelPointer: (callback: (pointer: import("../shared/browser-panel-pointer.js").BrowserPanelPointer) => void) => {
    const receive = (_event: unknown, pointer: Parameters<typeof callback>[0]) => callback(pointer);
    ipcRenderer.on("browser:panelPointer", receive);
    return () => ipcRenderer.removeListener("browser:panelPointer", receive);
  },
  onBrowserOpenTab: (cb: (payload: { url: string; bucket?: string }) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, payload: { url: string; bucket?: string }) => cb(payload);
    ipcRenderer.on("browser:open-tab", h);
    return () => ipcRenderer.removeListener("browser:open-tab", h);
  },
  /** A rendered local .html preview followed a web link; open it like a chat web link. */
  onHtmlPreviewOpenUrl: (cb: (payload: { preview: string; url: string }) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, payload: { preview: string; url: string }) => cb(payload);
    ipcRenderer.on("html-preview:open-url", h);
    return () => ipcRenderer.removeListener("html-preview:open-url", h);
  },
  /** Cookie 账号切换后,main 广播此事件让浏览器面板重载当前 tab。Returns unsubscribe. */
  onBrowserReload: (cb: (payload: { bucket?: string }) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, payload: { bucket?: string } = {}) => cb(payload);
    ipcRenderer.on("browser:reload", h);
    return () => ipcRenderer.removeListener("browser:reload", h);
  },
  registerBrowserSessionBucket: (payload: {
    sessionId: string;
    bucket: string;
    partition?: string;
  }) => ipcRenderer.send("browser:register-session-bucket", payload),
  registerBrowserGuest: (payload: {
    guestId: number;
    bucket: string;
    partition: string;
    engineSessionId?: string | null;
    active?: boolean;
  }) => ipcRenderer.send("browser:guest-attached", payload),
  revokeBuiltInBrowserFromRuntime: (sessionId: string) =>
    ipcRenderer.invoke("browser-runtime:revoke-built-in", sessionId),
  browserActivity: (sessionId: string, ids: string[]) => browserActivity(sessionId, ids, "page"),
  browserActivityTitle: (sessionId: string, ids: string[]) =>
    browserActivity(sessionId, ids, "title"),
  browserTakeover: (
    sessionId: string,
    id: string,
    action: "status" | "open" | "return" | "cancel",
  ) => ipcRenderer.invoke("browser-runtime:takeover", sessionId, id, action),
  getBuiltInBrowserRuntimeHandoff: (sessionId: string) =>
    ipcRenderer.invoke("browser-runtime:handoff-status", sessionId),
  /** From a popout: ask the owner (main window) to remove an anchor by id. */
  sendBrowserAnchorRemove: (anchorId: string) =>
    ipcRenderer.send("browser:anchor-remove", anchorId),
  /** From a popout: ask the owner to update an anchor's comment. */
  sendBrowserAnchorUpdate: (update: { id: string; comment: string }) =>
    ipcRenderer.send("browser:anchor-update", update),
  /** In the parent: receive a popout's update request. Returns unsubscribe. */
  onBrowserAnchorUpdateFromPopout: (cb: (update: unknown) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, update: unknown) => cb(update);
    ipcRenderer.on("browser:anchor-update-from-popout", h);
    return () => ipcRenderer.removeListener("browser:anchor-update-from-popout", h);
  },
  /** In the parent: receive a popout's remove request. Returns unsubscribe. */
  onBrowserAnchorRemoveFromPopout: (cb: (anchorId: unknown) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, anchorId: unknown) => cb(anchorId);
    ipcRenderer.on("browser:anchor-remove-from-popout", h);
    return () => ipcRenderer.removeListener("browser:anchor-remove-from-popout", h);
  },

  // ── Multi-channel Chat Gateway ───────────────────────────────────────
  imGateway: {
    status: () => ipcRenderer.invoke("im-gateway:status"),
    start: () => ipcRenderer.invoke("im-gateway:start"),
    stop: () => ipcRenderer.invoke("im-gateway:stop"),
    ensureConfig: () => ipcRenderer.invoke("im-gateway:ensureConfig"),
    getDingTalkSetup: () => ipcRenderer.invoke("im-gateway:dingtalkGetSetup"),
    saveDingTalkSetup: (input: {
      enabled: boolean;
      clientId: string;
      clientSecret?: string;
      allowedConversationIds: string[];
      allowedUserIds: string[];
    }) => ipcRenderer.invoke("im-gateway:dingtalkSaveSetup", input),
    startDingTalkDiscovery: () => ipcRenderer.invoke("im-gateway:dingtalkStartDiscovery"),
    stopDingTalkDiscovery: () => ipcRenderer.invoke("im-gateway:dingtalkStopDiscovery"),
    loginWechat: () => ipcRenderer.invoke("im-gateway:wechatLogin"),
    cancelWechatLogin: () => ipcRenderer.invoke("im-gateway:wechatCancelLogin"),
    submitWechatVerification: (input: { loginId: string; code: string }) =>
      ipcRenderer.invoke("im-gateway:wechatSubmitVerification", input),
    onEvent: (cb: Parameters<CodeshellApi["imGateway"]["onEvent"]>[0]): (() => void) => {
      const handler = (_event: IpcRendererEvent, payload: Parameters<typeof cb>[0]) => cb(payload);
      ipcRenderer.on("im-gateway:event", handler);
      return () => ipcRenderer.removeListener("im-gateway:event", handler);
    },
  },

  // ── Mobile Web Remote (LAN phone controller; off by default) ──────────
  mobileRemote: mobileRemoteApi,

  // ── Rooms (resident Claude Code sessions; dual-ended with the phone) ──
  rooms: {
    ...workbenchRooms.rooms,
    projects: () => ipcRenderer.invoke("rooms:projects"),
    onMessage: (cb: Parameters<CodeshellApi["rooms"]["onMessage"]>[0]): (() => void) => {
      const h = (_e: IpcRendererEvent, env: Parameters<typeof cb>[0]) => cb(env);
      ipcRenderer.on("room:message", h);
      return () => ipcRenderer.removeListener("room:message", h);
    },
  },

  // ── CC rooms (external `claude` CLI orchestration) ──
  ccRoom: {
    ...createCcRoomReads(ipcRenderer, configurationHost),
    ...workbenchRooms.ccRoom,
    onTranscriptResumed: workbenchRooms.onTranscriptResumed,
    onTranscriptRecovery: (cb: (event: { roomId: string; message: string }) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        value: { roomId: string; message: string },
      ) => cb(value);
      const off = workbenchRooms.onTranscriptRecovery(cb);
      ipcRenderer.on("ccRoom:transcriptRecovery", listener);
      return () => {
        off();
        ipcRenderer.removeListener("ccRoom:transcriptRecovery", listener);
      };
    },
    onRoomMessage: (cb: (env: { roomId: string; msg: unknown }) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, env: { roomId: string; msg: unknown }) => cb(env);
      ipcRenderer.on("room:message", h);
      return () => ipcRenderer.removeListener("room:message", h);
    },
    onApprovalRequest: (
      cb: (req: {
        roomId: string;
        requestId: string;
        toolName: string;
        displayName?: string;
        input: unknown;
        description?: string;
        askUser?: CcAskUser;
      }) => void,
    ): (() => void) => {
      const h = (
        _e: IpcRendererEvent,
        req: {
          roomId: string;
          requestId: string;
          toolName: string;
          displayName?: string;
          input: unknown;
          description?: string;
          askUser?: CcAskUser;
        },
      ) => cb(req);
      ipcRenderer.on("ccRoom:approvalRequest", h);
      return () => ipcRenderer.removeListener("ccRoom:approvalRequest", h);
    },
    onApprovalResolved: (
      cb: (p: { roomId: string; requestId: string; decision: unknown }) => void,
    ): (() => void) => {
      const h = (
        _e: IpcRendererEvent,
        p: { roomId: string; requestId: string; decision: unknown },
      ) => cb(p);
      ipcRenderer.on("ccRoom:approvalResolved", h);
      return () => ipcRenderer.removeListener("ccRoom:approvalResolved", h);
    },
    onRoomState: (
      cb: Parameters<NonNullable<CodeshellApi["ccRoom"]["onRoomState"]>>[0],
    ): (() => void) => {
      const h = (_e: IpcRendererEvent, room: Parameters<typeof cb>[0]) => cb(room);
      ipcRenderer.on("ccRoom:roomState", h);
      return () => ipcRenderer.removeListener("ccRoom:roomState", h);
    },
  },

  // ── Provider discovery and subscription quota ──
  quota: createQuotaApi(ipcRenderer),
  pendingNotices: createPendingNoticesApi(ipcRenderer),
} satisfies CodeshellApi);

// Only the registered main workbench windows receive this private request. Return tab kinds, never tab contents.
ipcRenderer.on("mobile:open-panel-summary", event => {
  const port=event.ports[0]; if(!port)return;
  const rows:Array<[string,string[]]>=[];
  try {
    for(const key of Object.keys(localStorage)){
      if(!key.startsWith("codeshell.panelState."))continue;
      const id=key.slice(key.lastIndexOf("::")+2);
      if(!id || id==="_none_")continue;
      try {const state=JSON.parse(localStorage.getItem(key)??"null");
        if(state?.open && Array.isArray(state.tabs) && state.tabs.length)rows.push([id,state.tabs.slice(0,32).map((tab:{kind?:string})=>tab.kind).filter((v:unknown)=>typeof v==="string")]);
      }catch{}
    }
  }finally{port.postMessage(rows);port.close();}
});
