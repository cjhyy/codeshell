import { shell } from "electron";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { AgentBridge, resolveNoRepoCwd } from "../agent-bridge.js";
import { getSessionCwdIndex } from "../session-cwd-index.js";
import { type PetNoticeWiring } from "../pet/pet-notice-wiring.js";
import { withExternalDecisions } from "../pet/pet-notice-external-decisions.js";
import {
  PetImDecisions,
  collectCurrentImDecisions,
  imDecisionWorkerActions,
} from "../pet/pet-im-decisions.js";
import {
  createOwnerReplyHandling,
  type NoticeActionControlsDeps,
} from "../pet/pet-notice-action-controls.js";
import { createPetExternalReplyModel } from "../pet/pet-external-reply-model.js";
import { dlog } from "../desktop-logger.js";
import { approvalLogSink, type ApprovalLogCall } from "../../shared/approval-log.js";
import type { MimiChatPage, MimiChatReadInput } from "../../shared/mimi-chat.js";
import { recentChatLines, RECENT_CHAT_READ } from "../pet/pet-im-reply-context.js";
import type { MimiShellOptions, NativeMimiHost, MimiBoundTasks } from "./mimi-shell-types.js";
export function startMimiDecisions({
  lastUserMessage,
  submitExternal,
  options,
  bridge,
  notices,
  longTaskStore,
  aggregator,
  longTaskCoordinator,
  currentSession,
  callBusiness,
  readChat,
}: {
  /** Mimi's chat, for what a short IM reply refers to. */
  readChat(input: MimiChatReadInput): Promise<MimiChatPage>;
  lastUserMessage(sessionId: string): Promise<string | undefined>;
  /** The host submission a bound chat uses (`runBound`). */
  submitExternal: NoticeActionControlsDeps["externalSubmit"];
  /** The Host's private append: an owner's IM answer is kept in its approval log. */
  callBusiness: ApprovalLogCall<"approvalLog/append">;
  options: Pick<
    MimiShellOptions,
    "pendingMobileApprovals" | "mobileOrchestrator" | "externalRuntime" | "revealSessionWindow"
  >;
  bridge: AgentBridge;
  notices: PetNoticeWiring;
  longTaskStore: NativeMimiHost["mimiTasks"];
  aggregator: NativeMimiHost["mimiProjection"];
  longTaskCoordinator: MimiBoundTasks;
  currentSession: () => string | undefined;
}) {
  const { pendingMobileApprovals, mobileOrchestrator, externalRuntime, revealSessionWindow } =
    options;
  const decisions = new PetImDecisions({
    // The worker's decisions and the desktop external runtimes' (Codex / Claude Code).
    ...withExternalDecisions(
      notices.externalDecisions,
      {
        read: async () => {
          const [lines, taskSnapshot] = await Promise.all([
            pendingMobileApprovals.replayForMimi(),
            longTaskStore.getSnapshot(),
          ]);
          return collectCurrentImDecisions(
            aggregator.getSnapshot(),
            taskSnapshot.tasks,
            lines,
            notices.decisions.deliveryFor,
          );
        },
        ...imDecisionWorkerActions(
          (method, params, timeoutMs, options) =>
            bridge.requestWorker(method, params, timeoutMs, options),
          (params) => mobileOrchestrator.broadcastApprovalResolved(params),
          approvalLogSink(callBusiness, (error) =>
            dlog("main", "pet.im-decision.log_failed", { error: String(error) }),
          ),
        ),
      },
      (source, error) =>
        dlog("main", "pet.im-decision.read_failed", { source, error: String(error) }),
    ),
    // The router decides whether a prompt goes to IM (presence, caps) and
    // where; its ledger records hold each prompt's lifecycle.
    router: notices.router,
    isOwnerConversation: notices.decisions.isOwnerConversation,
    ownerChannelIsDirect: notices.decisions.ownerChannelIsDirect,
    isAway: notices.decisions.isAway,
    decisionStatus: notices.decisions.decisionStatus,
    projectionLive: notices.decisions.projectionLive,
    workerGone: notices.decisions.workerGone,
    projection: aggregator,
    nudges: [notices.decisions.onBlocked],
    onAwayChange: notices.decisions.onAwayChange,
    onError: (error) => dlog("main", "pet.im-decision.failed", { error: String(error) }),
    recent: async () => recentChatLines(await readChat({ limit: RECENT_CHAT_READ })),
    // While an approval or a question waits, a model reads whether a message answers it (no text patterns).
    ...createOwnerReplyHandling({
      router: notices.router,
      openHosts: () => notices.settingsView().openHosts ?? [],
      cwd: resolveNoRepoCwd(),
      accounting: {
        sessionsRootDir: sessionsRoot(),
        sessionId: currentSession,
        purpose: "pet_notice_reply",
      },
      externalReplyModel: createPetExternalReplyModel({
        service: () => externalRuntime.control,
        cwd: resolveNoRepoCwd(),
      }),
      worker: bridge,
      external: () => externalRuntime.control ?? undefined,
      externalState: externalRuntime.mirror,
      externalSession: (sessionId) => getSessionCwdIndex().refreshSync(sessionId),
      externalSubmit: submitExternal,
      sessions: () => aggregator.getSnapshot().sessions,
      longTasks: {
        get: (id) => longTaskStore.get(id),
        control: (r) => longTaskCoordinator.control(r),
      },
      lastUserMessage,
      workspace: async (sessionId) => {
        const entry = await getSessionCwdIndex().refresh(sessionId);
        return entry?.status === "confirmed" ? (entry.workspaceRoot ?? entry.cwd) : undefined;
      },
      openPath: (path) => shell.openPath(path),
      revealPath: (path) => shell.showItemInFolder(path),
      openExternal: (url) => shell.openExternal(url),
      locateSession: (sessionId) => revealSessionWindow(sessionId),
      onError: (error) => dlog("main", "pet.notice.reply_failed", { error: String(error) }),
    }),
  });
  decisions.start();
  return decisions;
}
