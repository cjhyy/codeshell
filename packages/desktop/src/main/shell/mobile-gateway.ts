import { connectMobileLive } from "../desktop-host/mobile-session-live.js";
import { admitRunThroughHost } from "../run-admission-client.js";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  powerSaveBlocker,
  safeStorage,
  shell,
} from "electron";
import { createDefaultUsageProviderService } from "../usage-provider-host.js";
import { readUsageOverview, recordedUsageMetrics } from "../../shared/usageOverview.js";
import { mobileWorkbench } from "../mobile-remote/workbench.js";
import {
  createMobileBackgroundTasks,
  type MobileTaskInboxSource,
} from "../mobile-remote/background-tasks.js";
import { taskInboxEnabled } from "../task-inbox/task-host-reads.js";
import { phoneQuickChatView } from "../mobile-remote/quick-chat-view.js";
import { listDiskSessions } from "@cjhyy/code-shell-server/storage";
import { hostname } from "node:os";
import { environmentIdentity } from "@cjhyy/code-shell-server/remote-relay";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";
import { codeShellHome } from "@cjhyy/code-shell-core";
import {
  sessionV3,
  mobilePrepareInputAttachments,
  type SessionInputKey,
} from "@cjhyy/code-shell-core/session-v2";
import { resolve } from "node:path";
import { sessionAttachmentThumbnail } from "./session-attachment-thumbnail.js";
import {
  AccessPasscode,
  CloudflaredBinary,
  MobilePushGateway,
  MOBILE_LARGE_UPLOADS,
  MobileUploadService,
  RemoteHostManager,
  TrustedDeviceStore,
  TunnelManager,
} from "@cjhyy/code-shell-server/mobile-remote";
import { accountRelayRecoveryPage } from "@cjhyy/code-shell-web/account-relay-bootstrap";
import { nativePendingApprovals } from "../../shared/pending-approvals.js";
import { createDesktopRemoteServices } from "../desktop-remote-services.js";
import type { NativeCloudAccount } from "../desktop-host/cloud-client.js";
import { createDesktopWebService, deploymentRemoteLink } from "../desktop-web-service.js";
import type { PrepareAccountGitHubLink } from "../account-github-link.js";
import { requireLinkAccountAccess } from "../link-account-access.js";
import { getProjectStore } from "../project-store.js";
import { resolveDesktopPanelProjectPath } from "../panel-project-scope.js";
import {
  openCloudWorkbench,
  openManagedCloudWorkbench,
  closeManagedCloudWorkbench,
} from "../cloud-workbench-window.js";
import {
  MobileRemoteOrchestrator,
  type AuthenticatedMobileClientEvent,
  type MobileRemoteOrchestratorDeps,
} from "../mobile-remote-orchestrator.js";
import {
  phoneSessionQueue,
  preparePhoneInputAttachments,
  submitPhoneSessionInput,
} from "../mobile-remote/session-v2-input.js";
import { sessionUnavailable } from "../mobile-remote/output-recovery-authority.js";
import { mobileQueueDispatcher } from "../mobile-remote/queue-dispatch.js";
import { bindNativeRooms } from "../mobile-remote/native-rooms.js";
import { resolveMobileStaticRoot } from "../mobile-remote/mobile-static-root.js";
import { startMobileExternalRuntime } from "../mobile-remote/start-external-runtime.js";
import { NativeRemoteTerminals } from "../mobile-remote/native-terminals.js";
import { bindMobileKeepAwake } from "../mobile-remote/keep-awake.js";
import { RemoteTerminalPolicy } from "../mobile-remote/remote-terminal-policy.js";
import { phoneApprovalLog } from "../mobile-remote/approval-log-phone.js";
import { registerRoomsIpc } from "../rooms-ipc.js";
import { registerMobileRemoteIpc } from "../mobile-remote-ipc.js";
import { dlog } from "../desktop-logger.js";
import type { GatewayControlEventInput } from "../im-gateway-control-server.js";
import type { PanelAppBridge } from "../panel-app-bridge.js";
import type { createDesktopHost } from "../desktop-host/main.js";
import { logRevocation } from "../desktop-host/revocation-log.js";

type WebService = Parameters<typeof createDesktopWebService>[0];
type MobileShellOptions = Required<
  Pick<
    MobileRemoteOrchestratorDeps,
    | "getBridge"
    | "getExternalRuntimeControl"
    | "externalRuntimeMirror"
    | "getExternalRuntimeModels"
    | "getExternalRuntimeApprovals"
    | "listDiskSessions"
  >
> & {
  host: Pick<
    ReturnType<typeof createDesktopHost>,
    | "remote"
    | "im"
    | "callBusiness"
    | "documentSignal"
    | "workbenchDocumentSignal"
    | "mobileSessionPort"
    | "setRemoteTerminals"
  >;
  mimi?: WebService["mimi"];
  mimiChat: import("../mobile-remote/mimi-entrance.js").MobileMimiChat;
  /** Mimi's own Session, which the phone opens read-only. */
  mimiSessionId?: () => Promise<string | undefined>;
  /** The selected desktop character, shown as Mimi's avatar on the phone. */
  mimiAppearance?: () => string | undefined;
  mainDirectory: string;
  mainWindows: Set<BrowserWindow>;
  displayWindows: () => BrowserWindow[];
  panel: Pick<PanelAppBridge, "sharedToolJobs" | "authorizePanelDirectory">;
  automations: WebService["automations"];
  resolveProjectScope: WebService["resolveProjectScope"];
  removeSession: NonNullable<WebService["removeSession"]>;
  onPanelsChanged: NonNullable<WebService["onPanelsChanged"]>;
  prepareGitHubLink: PrepareAccountGitHubLink;
};

/** Native custody of paired sockets, user-approved tunnel processes and OS account effects.
 * The utility owns room execution, PTYs, grants and remote controller decisions. */
export function createMobileGatewayShell(options: MobileShellOptions) {
  const { host: desktopHost, mainWindows, getBridge } = options;
  const data = app.getPath("userData");
  const quota = createDefaultUsageProviderService();
  const broadcastToWindows = (channel: string, payload: unknown) => {
    for (const window of BrowserWindow.getAllWindows())
      if (!window.isDestroyed()) window.webContents.send(channel, payload);
  };
  const mobileDevices = new TrustedDeviceStore(resolve(data, "mobile-remote", "devices.json"));
  const mobileUploads = new MobileUploadService({
    rootDir: resolve(data, "mobile-remote", "uploads"),
  });
  // Phone notifications go through the signed-in CodeShell account, whose
  // token stays in the host. That account is built further down.
  const pushAccount: { current?: Pick<NativeCloudAccount, "push"> } = {};
  const mobilePush = new MobilePushGateway(mobileDevices, async (path, body) =>
    pushAccount.current?.push(path, body),
  );
  // Background work shown to, and finishes reminded to, paired phones. The Task
  // inbox is built after this shell, so index.ts attaches it once it exists.
  const backgroundTasks = createMobileBackgroundTasks({
    list: options.listDiskSessions ?? listDiskSessions,
    // The same switch the Task inbox itself honours (shell/task-inbox.ts).
    enabled: taskInboxEnabled,
    notify: (eventId) => mobileRemote.notifyPairedPhones("reminder", eventId),
    onError: (error) => dlog("main", "mobileRemote.task_reminder.failed", { error: String(error) }),
  });
  const lookupPhoneInput = (
    deviceId: string,
    params: SessionInputKey & { inputDigest?: string },
    signal: AbortSignal,
    draft?: import("../desktop-host/session-v2-methods.js").MobileDraftRoot,
  ) =>
    desktopHost.callBusiness(
      "mobile/sessionV2Read",
      { deviceId, method: "session-v2/sessions/getInputReceipt", params, draft },
      signal,
    );
  const capturePhoneInput = (
    viewer: string,
    device: string,
    key: SessionInputKey,
    signal: AbortSignal,
  ) => mobileOrchestrator.captureSessionV2Input(viewer, device, key, signal);
  const phoneCommands: Parameters<typeof submitPhoneSessionInput>[0] = {
    lookup: lookupPhoneInput,
    uploads: mobileUploads,
    reserve: (deviceId, params, signal, draft) =>
      desktopHost.callBusiness(
        "mobile/sessionV2Reserve",
        { deviceId, params, draft },
        signal,
      ),
    renew: (token, signal) => desktopHost.callBusiness("mobile/sessionV2Renew", token, signal),
    reject: (key, token, message, signal) =>
      desktopHost.callBusiness("mobile/sessionV2Reject", [key, token, message], signal),
    capture: capturePhoneInput,
    dispatch: (command, token, authority) =>
      mobileOrchestrator.submitSessionInput(command, token, authority),
  };
  const queueViews = new WeakSet<AbortSignal>();
  // A phone may type and send before the worker acknowledges cancelling
  // the countdown. Serialize only that viewer's exact pending request.
  const extending = new Map<string, Promise<void>>();
  const quickView = phoneQuickChatView({
    capture: (...args) => mobileOrchestrator.captureDirectoryWrite(...args),
    read: (input, signal) => desktopHost.callBusiness("mobile/sessionV2Read", input, signal),
    drop: (input) => desktopHost.callBusiness("mobile/dropSessionView", input),
  });
  const mobileRemote = new RemoteHostManager({
    pushGateway: mobilePush,
    sessionRead: {
      openLive: (input, send, resync) =>
        connectMobileLive(desktopHost.mobileSessionPort(input), send, resync),
      directorySnapshot: (input, lifetime) =>
        desktopHost.callBusiness("mobile/directorySnapshot", input, lifetime),
      workAttachmentUploads: true,
      workFilePreview: true,
      hostId: () => desktopHost.callBusiness("mobile/sessionV2Host", undefined),
      async read(input, lifetime) {
        const { deviceId, method, params } = input;
        if (method === mobilePrepareInputAttachments)
          return preparePhoneInputAttachments(
            {
              capture: capturePhoneInput,
              lookup: lookupPhoneInput,
              uploads: mobileUploads,
            },
            input,
            lifetime,
          );
        const side = quickView({ ...input, method }, lifetime);
        if (side) return side;
        if (method !== "session-v2/sessions/submitInput") {
          if (
            method === "session-v2/sessions/resolveWriter" ||
            method === "session-v2/sessions/queue" ||
            method === "session-v2/sessions/updateSettings" ||
            method === "session-v2/sessions/updateMeta"
          ) {
            const parsed = sessionV3[method].params.safeParse(params);
            if (!parsed.success)
              return { error: { code: -32602, message: "Invalid directory request" } };
            try {
              // Only the initial read can wait for session.select. Never defer
              // an edit or a claim onto a different authorization.
              const readQueue = method === "session-v2/sessions/queue" &&
                "action" in parsed.data && typeof parsed.data.action !== "string" &&
                parsed.data.action.kind === "read";
              const selection = readQueue
                ? await quickView.captureForRead(input.viewerId, deviceId, parsed.data.sessionId, lifetime)
                : mobileOrchestrator.captureDirectoryWrite(input.viewerId, deviceId, parsed.data.sessionId);
              const signal = AbortSignal.any([lifetime, selection.signal]);
              const claim = "action" in parsed.data &&
                (typeof parsed.data.action === "string" || parsed.data.action.kind === "claim" ||
                  parsed.data.action.kind === "guide" ||
                  (parsed.data.action.kind === "enqueue" && parsed.data.action.guideRunId));
              if (claim && !queueViews.has(selection.signal)) {
                queueViews.add(selection.signal);
                const binding = { deviceId, viewerId: input.viewerId, key: selection.key };
                signal.addEventListener("abort", () => {
                  queueViews.delete(selection.signal);
                  void desktopHost.callBusiness("mobile/dropSessionView", binding).catch(() => {});
                }, { once: true });
              }
              const request = () =>
                desktopHost.callBusiness(
                  "mobile/sessionV2Read",
                  {
                    deviceId,
                    method,
                    params: parsed.data,
                    sessionVersion: input.sessionVersion,
                    viewerId: input.viewerId,
                    ...(claim && { view: { parentId: parsed.data.sessionId, key: selection.key } }),
                  },
                  signal,
                );
              const reply = await ("action" in parsed.data && typeof parsed.data.action !== "string"
                ? phoneSessionQueue(mobileUploads, deviceId, parsed.data, request)
                : request());
              selection.assertCurrent();
              return reply;
            } catch (error) {
              const kept = sessionUnavailable(error);
              if (kept) return { error: kept };
              logRevocation({
                source: "phone_queue",
                method,
                reason:
                  lifetime.aborted || (error as { name?: unknown } | null)?.name === "AbortError"
                    ? "document_revoked"
                    : "access_denied",
                sessionId: parsed.data.sessionId,
              });
              return { error: { code: -32010, message: "Session write authority unavailable" } };
            }
          }
          const read = () => desktopHost.callBusiness(
            "mobile/sessionV2Read",
            {
              deviceId,
              method,
              params,
              sessionVersion: input.sessionVersion,
              viewerId: input.viewerId,
              push: input.push,
              sessionPush: input.sessionPush,
            },
            lifetime,
          );
          if (method === "session-v2/sessions/bots" && input.viewerId) {
            const request = sessionV3[method].params.safeParse(params);
            if (request.success && request.data.kind === "group" && request.data.relayFor) {
              const { relayFor, sessionId } = request.data;
              // Recheck membership and grant after the asynchronous snapshot.
              // Replay only to the same authenticated viewer, never broadcast or rebind.
              try {
                const selection = await quickView.captureForRead(input.viewerId, deviceId, sessionId, lifetime);
                const first = await read();
                if ("error" in first) return first;
                selection.assertCurrent();
                const lines = await pendingMobileApprovals.replayLines(relayFor.sessionId);
                const reply = await read();
                if ("error" in reply) return reply;
                const parsed = sessionV3[method].result.safeParse(reply.result);
                selection.assertCurrent();
                if (parsed.success && parsed.data.kind === "group" && parsed.data.sessionId === sessionId &&
                    parsed.data.group?.leadOnly && parsed.data.teamId === relayFor.teamId && !lifetime.aborted &&
                    mobileRemote.hasAuthenticatedViewer(input.viewerId, deviceId))
                  for (const line of lines) mobileRemote.sendRawToViewer(input.viewerId, line);
                return reply;
              } catch {
                return { error: { code: -32010, message: "Team selection unavailable" } };
              }
            }
          }
          return read();
        }
        return submitPhoneSessionInput(phoneCommands, input, lifetime);
      },
    },
    describeHost: async () => ({
      environmentId: await environmentIdentity(resolve(codeShellHome(), "desktop")),
      name: hostname(),
    }),
    accountRelayRecoveryPage,
    composer: true,
    roomRecovery: true,
    nativeModelSelection: true,
    fileAttachments: true,
    largeUploads: MOBILE_LARGE_UPLOADS,
    ccRoomModelSelection: true,
    roomCreate: true,
    sessionReplacement: true,
    devices: mobileDevices,
    uploads: mobileUploads,
    webApi: createDesktopWebService({
      sessionAttachmentV3: (deviceId, params, signal) =>
        desktopHost.callBusiness("mobile/sessionAttachmentV3", { deviceId, params }, signal),
      sessionAttachmentThumbnail,
      mimi: options.mimi,
      usage: {
        listProviders: () => quota.service.listProviders(),
        async query(id) {
          const { provider, windows, planType, errorCode, error } = await quota.service.query(id);
          return {
            provider,
            windows,
            planType,
            errorCode: errorCode ?? (error ? "request-failed" : undefined),
          };
        },
        async history(range, cancelled) {
          const overview = await readUsageOverview(
            (query) => desktopHost.callBusiness("activity/usage", { query }),
            range,
            cancelled,
          );
          return overview && recordedUsageMetrics(overview);
        },
      },
      workbench: mobileWorkbench({
        windows: mainWindows,
        list: options.listDiskSessions ?? listDiskSessions,
        externalSessions: (input) => desktopHost.callBusiness("mobile/externalSessionPage", input),
        recentSessions: () => desktopHost.callBusiness("mimi/recentSessions", { sinceDays: 1 }),
        chat: options.mimiChat,
        mimiImages: { cwd: resolveNoRepoCwd, thumbnail: sessionAttachmentThumbnail },
        chatLog: (input) => desktopHost.callBusiness("mimi/chat.read", input),
        notifyPhone: (deviceId, outcome, clientMessageId) =>
          mobileRemote.notifyPairedPhones(outcome, clientMessageId, deviceId),
        backgroundTasks: backgroundTasks.read,
        ...(options.mimiSessionId && { mimiSessionId: options.mimiSessionId }),
        ...(options.mimiAppearance && { mimiAppearance: options.mimiAppearance }),
      }),
      devices: mobileDevices,
      automations: options.automations,
      sharedToolJobs: options.panel.sharedToolJobs(),
      resolveProjectScope: options.resolveProjectScope,
      resolvePanelProjectPath: (cwd) => resolveDesktopPanelProjectPath(getProjectStore(), cwd),
      authorizePanelDirectory: (app, projectPath, workspacePath) =>
        options.panel.authorizePanelDirectory(app, projectPath, workspacePath),
      getBridge,
      removeSession: options.removeSession,
      captureRemoteAuthority: () => requireLinkAccountAccess(captureLinkAccount),
      remoteLink: () => deploymentRemoteLink(() => requireLinkAccountAccess(captureLinkAccount)),
      onPanelsChanged: options.onPanelsChanged,
      resolveWorkspace: (input, deviceId) =>
        mobileOrchestrator.resolveWebWorkspace(input, deviceId),
      relayStatus: () => mobileRemoteController.relayStatus(),
      phoneFeature: () => accountFeatures.snapshot()["relay.phone"],
      onSessionsChanged: (cwd, sessionId) => {
        const line = JSON.stringify({
          jsonrpc: "2.0",
          method: "serve/sessionsChanged",
          params: { cwd, sessionId },
        });
        mobileRemote.broadcastRaw(line);
        broadcastToWindows("agent:msg", line);
      },
    }),
    // The mobile SPA resides beside the Desktop main bundle (unpacked in the packaged app).
    mobileRootDir: resolveMobileStaticRoot(options.mainDirectory),
    onClientEvent: async (event) => {
      // The remote host tags authenticated events with both the device id and a
      // per-socket viewer id. Device state/replies remain shared per phone, while
      // transcript ownership follows the exact tab that subscribed.
      const command = event as AuthenticatedMobileClientEvent;
      if ((command.type === "approval.keepWaiting" || command.type === "approval.respond") &&
          command.relay && command.viewerId && command.deviceId) {
        const { viewerId, deviceId, relay } = command;
        const key = JSON.stringify([deviceId, viewerId, relay.sessionId, relay.teamId, command.sessionId,
          command.approvalId, command.connectionId, command.generation]);
        const pending = extending.get(key);
        if (command.type === "approval.keepWaiting") {
          if (pending) return pending;
          const request = mobileOrchestrator.handleMobileClientEvent(command);
          extending.set(key, request);
          try { await request; } finally { extending.delete(key); }
          return;
        }
        if (pending) {
          try {
            const lead = mobileOrchestrator.captureDirectoryWrite(viewerId, deviceId, relay.sessionId);
            await pending.catch(() => {});
            lead.assertCurrent();
          } catch {
            if (mobileRemote.hasAuthenticatedViewer(viewerId, deviceId))
              mobileRemote.sendToViewer(viewerId, {
                type: "error", approvalId: command.approvalId, message: "团队对话已切换，请核对后重试。",
              });
            return;
          }
        }
      }
      const verified = mobileOrchestrator.handleMobileClientEvent(command);
      if (command.type === "session.select" && command.viewerId)
        await quickView.selecting(command.viewerId, verified);
      else await verified;
    },
  });
  const pendingMobileApprovals = nativePendingApprovals(desktopHost.callBusiness);

  // Settings starts the public tunnel explicitly through mobileRemote:start.
  const cloudflaredBinary = new CloudflaredBinary({
    baseDir: resolve(data, "mobile-remote"),
  });
  const tunnelManager = new TunnelManager({
    binaryPath: () => cloudflaredBinary.binaryPath(),
  });
  const accessPasscode = new AccessPasscode({
    filePath: resolve(data, "mobile-remote", "access.json"),
  });
  const {
    mobileRemoteController,
    cloudManagementManager,
    captureLinkAccount,
    accountFeatures,
    cloudAccountManager,
  } = createDesktopRemoteServices({
    remote: desktopHost.remote,
    documentSignal: desktopHost.documentSignal,
    app,
    ipcMain,
    userDataDir: data,
    listProjects: async () =>
      (await getProjectStore().list()).flatMap((project) => {
        const root = project.roots.find((entry) => entry.id === project.primaryRootId);
        return root ? [{ id: project.id, name: project.name, path: root.path }] : [];
      }),
    safeStorage,
    windows: () => mainWindows,
    displayWindows: options.displayWindows,
    openExternal: (url) => shell.openExternal(url),
    prepareGitHubLink: options.prepareGitHubLink,
    host: mobileRemote,
    tunnel: tunnelManager,
    binary: cloudflaredBinary,
    passcode: accessPasscode,
    cloudWindows: { open: openManagedCloudWorkbench, close: closeManagedCloudWorkbench },
    openLegacyCloud: openCloudWorkbench,
  });
  pushAccount.current = cloudAccountManager;
  function publishGatewayControlEventBestEffort(event: GatewayControlEventInput): void {
    void desktopHost.im.publish(event).catch((error) =>
      dlog("main", "im_gateway.notification_publish.failed", {
        type: event.type,
        error: String(error),
      }),
    );
  }
  // Forward tunnel status changes to every renderer so the UI can reflect
  // connected / disconnected (address invalidated) without polling.
  tunnelManager.on("status", (status: string, detail?: unknown) => {
    if (status === "connected" && typeof detail === "string") {
      mobileRemote.setPublicBaseUrl(detail);
    }
    broadcastToWindows("mobileRemote:tunnelStatus", { status, detail });
    if (status === "connected" && typeof detail === "string") {
      publishGatewayControlEventBestEffort({
        type: "tunnel.connected",
        title: "CodeShell 公网隧道已连接",
        text: `公网地址：${detail}`,
        button: { text: "打开 CodeShell", url: detail },
      });
    } else if (status === "disconnected") {
      publishGatewayControlEventBestEffort({
        type: "tunnel.disconnected",
        title: "CodeShell 公网隧道已断开",
        text: "公网隧道连接已断开，请在桌面端或聊天命令中重新开启。",
      });
    } else if (status === "error") {
      publishGatewayControlEventBestEffort({
        type: "tunnel.error",
        title: "CodeShell 公网隧道异常",
        text: typeof detail === "string" ? detail : "公网隧道发生异常。",
      });
    }
  });
  const releaseMobileKeepAwake = bindMobileKeepAwake(mobileRemote, powerSaveBlocker, (error) =>
    dlog("main", "mobileRemote.keep_awake.failed", { error: String(error) }),
  );
  // Push the live online-device set to every renderer whenever a phone connects
  // or disconnects, so the trusted-device list can show per-device online lamps.
  mobileRemote.on("online-change", (ids: string[]) => {
    broadcastToWindows("mobileRemote:onlineChange", ids);
  });

  const { hostedRooms } = bindNativeRooms(
    desktopHost,
    mobileRemote,
    mobileUploads,
    mainWindows,
    getBridge,
    (device) => mobileOrchestrator.sendProjectList(device),
    () => options.getExternalRuntimeControl?.()?.hostedBackground,
  );
  const remoteTerminals = new NativeRemoteTerminals({
    remote: mobileRemote,
    policy: new RemoteTerminalPolicy(resolve(data, "mobile-remote", "terminal.json")),
  });
  desktopHost.setRemoteTerminals(remoteTerminals);
  const mobileOrchestrator: MobileRemoteOrchestrator = new MobileRemoteOrchestrator({
    confirmComposerMode: async (sessionId, cwd, mode) => {
      const owner = getBridge()?.panelOwnerWebContentsId(sessionId);
      const window = [...mainWindows].find(
        (w) => !w.isDestroyed() && (owner === undefined || w.webContents.id === owner),
      );
      if (!window) return false;
      const bypass = mode === "bypassPermissions";
      const { response } = await dialog.showMessageBox(window, {
        type: "warning",
        buttons: ["保持原模式", "批准更改"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: bypass
          ? "允许手机将此会话切换为完全访问？"
          : "允许手机将此会话切换为自动接受编辑？",
        detail: [
          bypass ? "高风险，工具调用将跳过审批。" : "文件编辑将自动获准。",
          cwd,
          sessionId,
        ].join("\n"),
        signal: AbortSignal.timeout(120000),
      });
      return response === 1 && !window.isDestroyed();
    },
    admitRun: admitRunThroughHost(desktopHost.callBusiness),
    modelCapabilities: (model, cwd) =>
      desktopHost.callBusiness("session/runtimeCapabilities", { model, cwd }),
    commitComposerMode: (input) => desktopHost.callBusiness("session/confirmPermission", input),
    readColdGoal: (sessionId) => desktopHost.callBusiness("goals/read", { sessionId }),
    readCcRoom: desktopHost.callBusiness,
    readMobileInput: (input) => desktopHost.callBusiness("transcripts/mobileInput", input),
    lookupInput: lookupPhoneInput,
    listDiskSessions: options.listDiskSessions,
    remote: mobileRemote,
    terminals: remoteTerminals,
    uploads: mobileUploads,
    pendingApprovals: pendingMobileApprovals,
    async verifyRelay({ deviceId, viewerId, sessionId, relay, signal }) {
      const { teamId, ...lead } = relay;
      const method = "session-v2/sessions/bots";
      const reply = await desktopHost.callBusiness("mobile/sessionV2Read", {
        deviceId, viewerId, sessionVersion: 3, method,
        params: { kind: "group", ...lead, relayFor: { teamId, sessionId } },
      }, signal);
      if ("error" in reply) return false;
      const result = sessionV3[method].result.safeParse(reply.result);
      return result.success && result.data.kind === "group" && result.data.group?.leadOnly === true &&
        result.data.teamId === teamId && result.data.sessionId === lead.sessionId &&
        result.data.projectId === lead.projectId && result.data.hostId === lead.hostId;
    },
    approvalLog: phoneApprovalLog({
      callBusiness: desktopHost.callBusiness,
      devices: mobileDevices,
      failed: (error) => dlog("main", "mobile.approval_log_failed", { error: String(error) }),
    }),
    hostedRooms,
    getBridge,
    getExternalRuntimeControl: options.getExternalRuntimeControl,
    externalRuntimeMirror: options.externalRuntimeMirror,
    getExternalRuntimeModels: options.getExternalRuntimeModels,
    getExternalRuntimeApprovals: options.getExternalRuntimeApprovals,
    startMobileRuntime: (request) =>
      startMobileExternalRuntime(
        {
          control: options.getExternalRuntimeControl,
          mirror: options.externalRuntimeMirror,
          bridge: getBridge,
          windows: () => mainWindows,
        },
        request,
      ),
    broadcastToWindows,
  });

  mobileRemote.on("online-change", () => hostedRooms.presence());
  mobileRemote.on("viewers-changed", () =>
    getBridge()?.mobileOutput.setViewers(mobileRemote.onlineViewerIds()),
  );
  const dispatcher = mobileQueueDispatcher(
    desktopHost.callBusiness, mobileOrchestrator, mobileRemote, phoneCommands,
  );
  dispatcher.start();
  mobileRemote.on("viewer-offline", ({ viewerId }) => mobileOrchestrator.releaseViewer(viewerId));

  return {
    mobileRemote,
    mobileOrchestrator,
    pendingMobileApprovals,
    captureLinkAccount,
    /** Returns the detach for shutdown. */
    attachTaskInbox: (inbox: MobileTaskInboxSource) => backgroundTasks.attach(inbox),
    registerIpc() {
      registerRoomsIpc({
        quota,
        readCcRoom: desktopHost.callBusiness,
        mainWindows,
        mobileOrchestrator,
      });
      return registerMobileRemoteIpc({
        approvalCaller(event, sessionId) {
          const signal = desktopHost.documentSignal(event);
          if (getBridge()?.panelOwnerWebContentsId(sessionId) !== event.sender.id)
            throw Error("Approval session belongs to another document");
          return { owner: event.sender.id, signal };
        },
        mobileDevices,
        mobileRemote,
        cloudflaredBinary,
        tunnelManager,
        accessPasscode,
        mobileRemoteController,
        mobileOrchestrator,
        remoteTerminals,
      });
    },
    async stop() {
      dispatcher.close();
      backgroundTasks.dispose();
      releaseMobileKeepAwake();
      await Promise.allSettled([
        mobileRemoteController.dispose(),
        cloudManagementManager.dispose(),
      ]);
    },
    disposeUploads: () => mobileUploads.dispose(),
  };
}
