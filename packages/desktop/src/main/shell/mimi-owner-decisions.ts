import { shell } from "electron";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { AgentBridge, resolveNoRepoCwd } from "../agent-bridge.js";
import { getSessionCwdIndex } from "../session-cwd-index.js";
import {
  type PetNoticeWiring,
  withExternalDecisions,
  PetImDecisions,
  collectCurrentImDecisions,
  imDecisionWorkerActions,
  createOwnerReplyHandling,
  type NoticeActionControlsDeps,
  createPetExternalReplyModel,
  recentChatLines,
  RECENT_CHAT_READ,
} from "@cjhyy/code-shell-pet/host";
import { dlog } from "../desktop-logger.js";
import { approvalLogSink, type ApprovalLogCall } from "../../shared/approval-log.js";
import type { MimiChatPage, MimiChatReadInput } from "@cjhyy/code-shell-pet/browser";
import { imDecisionLog } from "./im-decision-log.js";
import { openAbsolutePath } from "./open-local.js";
import type { MimiShellOptions, NativeMimiHost, MimiBoundTasks } from "./mimi-shell-types.js";
export function startMimiDecisions({
  retryInput,
  submitExternal,
  ownerRunFields,
  options,
  bridge,
  notices,
  longTaskStore,
  aggregator,
  longTaskCoordinator,
  currentSession,
  callBusiness,
  readChat,
  queueHostInput,
}: {
  /** Keeps an owner's reply in the queue of the Session it is for. */
  queueHostInput: NoticeActionControlsDeps["queueNative"];
  /** Mimi's chat, for what a short IM reply refers to. */
  readChat(input: MimiChatReadInput): Promise<MimiChatPage>;
  retryInput: NoticeActionControlsDeps["retryInput"];
  /** The host submission a bound chat uses (`runBound`). */
  submitExternal: NoticeActionControlsDeps["externalSubmit"];
  ownerRunFields: NoticeActionControlsDeps["ownerRunFields"];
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
            notices.longTasks.getSnapshot(),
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
          imDecisionLog(
            approvalLogSink(callBusiness, (error) =>
              dlog("main", "pet.im-decision.log_failed", { error: String(error) }),
            ),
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
      queueNative: (input) => queueHostInput(input),
      external: () => externalRuntime.control ?? undefined,
      externalState: externalRuntime.mirror,
      externalSession: (sessionId) => getSessionCwdIndex().refreshSync(sessionId),
      externalSubmit: submitExternal,
      ownerRunFields,
      sessions: () => aggregator.getSnapshot().sessions,
      longTasks: {
        get: (id) => longTaskStore.get(id),
        control: (r) => longTaskCoordinator.control(r),
      },
      retryInput,
      workspace: async (sessionId) => {
        const entry = await getSessionCwdIndex().refresh(sessionId);
        return entry?.status === "confirmed" ? (entry.workspaceRoot ?? entry.cwd) : undefined;
      },
      openPath: async (path) => (await openAbsolutePath(path)) === "opened",
      openExternal: (url) => shell.openExternal(url),
      locateSession: (sessionId) => revealSessionWindow(sessionId),
      onError: (error) => dlog("main", "pet.notice.reply_failed", { error: String(error) }),
    }),
  });
  decisions.start();
  return decisions;
}
