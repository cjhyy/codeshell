import type { SessionManager } from "@cjhyy/code-shell-core";
import { petRemoteMemoryContext } from "../pet/pet-memory-host.js";
import { taskInboxEnabled } from "../task-inbox/task-host-reads.js";
import { AgentBridge, resolveNoRepoCwd } from "../agent-bridge.js";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { type PetNoticeWiring } from "../pet/pet-notice-wiring.js";
import { wireMimiNoticeTools } from "../pet/pet-mimi-notice-tools.js";
import { archivePetSessionsBySelector } from "../pet/pet-session-archive.js";
import { parseNoticeMedia } from "../pet/pet-notice-types.js";
import { type SessionBridgeWiring } from "../pet/session-bridge-wiring.js";
import { createPetExternalRuntime } from "../pet/pet-external-runtime.js";
import { mimiExternalChatHost } from "./mimi-external-adapters.js";
import { taskInboxPetView } from "../task-inbox/task-inbox-pet-view.js";
import type {
  MimiShellOptions,
  NativeMimiHost,
  MimiBoundTasks,
  MimiFollowUps,
  MimiSegments,
} from "./mimi-shell-types.js";
export function connectMimiDispatch({
  listExecutionTargets,
  desktopHost,
  bridge,
  options,
  sessionStore,
  segments,
  followUpRuntime,
  mimiNoticeTools,
  notices,
  aggregator,
  longTaskStore,
  longTaskCoordinator,
  sessionBridge,
}: {
  desktopHost: Pick<NativeMimiHost, "mimiDispatch" | "callBusiness">;
  bridge: AgentBridge;
  options: MimiShellOptions;
  sessionStore: SessionManager;
  listExecutionTargets: import("../pet/pet-dispatch-service.js").PetDispatchOptions["listExecutionTargets"];
  segments: MimiSegments;
  followUpRuntime: MimiFollowUps;
  mimiNoticeTools: ReturnType<typeof wireMimiNoticeTools>;
  notices: PetNoticeWiring;
  aggregator: NativeMimiHost["mimiProjection"];
  longTaskStore: NativeMimiHost["mimiTasks"];
  longTaskCoordinator: MimiBoundTasks;
  sessionBridge: SessionBridgeWiring;
}) {
  const { petFollowUps, followUpHost } = followUpRuntime;
  const {
    externalRuntime,
    taskInboxService,
    stopMobileRemote,
    startMobileRemote,
    listAllDiskSessions,
    archiveDiskSession,
    inspectKnownReplyAttachments,
    imGatewayService,
    getMobileRemoteGatewayStatus,
    mobileOrchestrator,
    knownReplyAttachmentCwds,
  } = options;
  return desktopHost.mimiDispatch.configure({
    worker: bridge,
    appearance: options.appearance,
    hostCwd: resolveNoRepoCwd(),
    externalRuntime: createPetExternalRuntime({
      service: () => externalRuntime.control,
      host: mimiExternalChatHost,
      supportsVision: async (key) => {
        const models = await desktopHost.callBusiness("external-runtime/models", {
          searchPath: process.env.PATH ?? "",
        });
        return models.find((model) => model.key === key)?.supportsVision !== false;
      },
      cwd: resolveNoRepoCwd(),
    }),
    segmentController: {
      requestContextClear: async () => {
        if (!segments.controller) throw new Error("Pet work-memory sink is not ready");
        await segments.controller.requestContextClear();
      },
      beginTurn: async (clientMessageId) => segments.controller?.beginTurn(clientMessageId),
      completeSegmentClosure: (closed) =>
        segments.controller?.completeSegmentClosure(closed) ?? Promise.resolve(),
      onDelegationClosed: (closure) =>
        segments.controller?.onDelegationClosed(closure) ?? Promise.resolve(),
    },
    validateFollowUpContinuation: followUpRuntime.validateContinuation,
    taskInbox: async (options) => {
      if (!taskInboxService || !taskInboxEnabled()) throw new Error("Task inbox is unavailable");
      return taskInboxPetView(await taskInboxService.reconcile(), 100, options);
    },
    // Atomic CodeShell capabilities Mimi may request via her host-action
    // tools; each runs only after her turn, and the real outcome is folded
    // into the reply. The key set gates which tools the worker exposes.
    recentProactive: mimiNoticeTools.recentProactive,
    noticeState: mimiNoticeTools.noticeState,
    noticeTurns: mimiNoticeTools.turnGate,
    hostActions: {
      ...mimiNoticeTools.hostActions,
      mobileRemote: async (payload) => {
        if (payload.action === "close") {
          await stopMobileRemote();
          return { action: "close" };
        }
        if (payload.action !== "open") throw new Error("invalid mobile-remote request");
        const opened = await startMobileRemote({ mode: "tunnel" });
        return {
          action: "open",
          url: opened.url,
          pairingUrl: opened.pairingUrl,
          expiresAt: opened.expiresAt,
        };
      },
      // A notice rule for the asking conversation (an active long task keeps reporting).
      sessionWatch: notices.sessionWatch({
        refreshCatalog: () => aggregator.refreshCatalog(false),
        sessions: () => aggregator.getSnapshot().sessions,
        longTasks: {
          activeForSession: (sessionId) => longTaskStore.activeForSession(sessionId),
          watchSession: (input) => longTaskCoordinator.watchSession(input),
          reconcileNow: () => longTaskCoordinator.reconcileNow(),
        },
        goals: sessionStore,
      }),
      followUpMutation: followUpHost,
      sessionBind: async (payload, context) =>
        sessionBridge
          ? sessionBridge.sessionBindExecutor(payload, context)
          : Promise.reject(new Error("session bridge is unavailable")),
      sessionArchive: async (payload) => {
        if (payload.action !== "archive" || !Array.isArray(payload.sessionIds)) {
          throw new Error("invalid session archive request");
        }
        const selectors = payload.sessionIds.filter(
          (value): value is string => typeof value === "string",
        );
        if (selectors.length !== payload.sessionIds.length) {
          throw new Error("invalid session archive request");
        }
        return archivePetSessionsBySelector({
          selectors,
          // By-id archive must not be limited to a page of recent sessions.
          listSessions: listAllDiskSessions,
          archiveSession: archiveDiskSession,
          refreshCatalog: () => aggregator.refreshCatalog(true, { full: true }),
        });
      },
      outboundMessage: async (payload) => {
        const targetId = typeof payload.targetId === "string" ? payload.targetId : "";
        const text = typeof payload.text === "string" ? payload.text : "";
        const paths = Array.isArray(payload.attachmentPaths) ? payload.attachmentPaths : [];
        if (
          !targetId ||
          !text.trim() ||
          paths.length > 4 ||
          !paths.every((path) => typeof path === "string")
        ) {
          throw new Error("invalid outbound message request");
        }
        const target = imGatewayService
          .listOwnerMessageTargets()
          .find((entry) => entry.id === targetId);
        if (!target) throw new Error("消息目标未授权、已移除或 Gateway 尚未运行");
        const media = parseNoticeMedia({
          attachments: await inspectKnownReplyAttachments(paths as string[]),
        });
        // Mimi's message goes the way her notices go: through the gateway
        // outbox, as its own row of her chat with its delivery state, and
        // resent word for word when the owner writes again after a refusal.
        const sent = await notices.sendMessage({
          channel: target.channel,
          targetId: target.id,
          text: text.trim(),
          ...(media && { media }),
        });
        if (sent !== "accepted")
          throw new Error(
            `${target.label}现在发不出去；主人下次在${target.label}发消息时会原样补发`,
          );
        const attachmentCount = media?.attachments?.length ?? 0;
        return {
          targetId: target.id,
          channel: target.channel,
          label: target.label,
          accepted: true,
          ...(attachmentCount > 0 ? { attachmentCount } : {}),
        };
      },
      gatewayReply: async (payload) => {
        const text = typeof payload.text === "string" ? payload.text.trim() : "";
        const button = payload.button;
        const paths = Array.isArray(payload.attachmentPaths) ? payload.attachmentPaths : [];
        if (
          paths.length > 4 ||
          !paths.every((path) => typeof path === "string") ||
          !text ||
          (button !== undefined &&
            (!button ||
              typeof button !== "object" ||
              Array.isArray(button) ||
              typeof (button as Record<string, unknown>).text !== "string" ||
              typeof (button as Record<string, unknown>).url !== "string"))
        ) {
          throw new Error("invalid Gateway reply request");
        }
        const attachments = await inspectKnownReplyAttachments(paths as string[]);
        return {
          text,
          ...(button ? { button } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        };
      },
    },
    remoteContext: () => petRemoteMemoryContext(getMobileRemoteGatewayStatus()),
    listExecutionTargets,
    listWorkspaces: () => mobileOrchestrator.projectList(),
    listFollowUps: (model) =>
      petFollowUps.listOpen({ allowGenerate: !parseExternalRuntimeModelKey(model) }),
    listOutboundTargets: async () =>
      imGatewayService.listOwnerMessageTargets().map((target) => ({
        id: target.id,
        channel: target.channel,
        label: target.label,
        maxTextLength: target.maxTextLength,
        attachments: target.attachments,
        maxAttachments: target.maxAttachments,
        maxAttachmentBytes: target.maxAttachmentBytes,
        // Mimi labels an unproven WeChat context instead of the host hiding it.
        proactiveReady: target.proactiveReady,
      })),
    replyAttachmentRoots: knownReplyAttachmentCwds,
  });
}
