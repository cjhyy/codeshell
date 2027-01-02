import { codeShellHome } from "@cjhyy/code-shell-core";
import { stat } from "node:fs/promises";
import {
  createSessionHistoryWorker,
  SessionV2Directory,
  type SessionV2Registration,
} from "@cjhyy/code-shell-host/session-v2";
import { FocusLogStore } from "../../host/composition/focus-log-store.js";
import { isApprovalLogCommand, runApprovalLog } from "../../host/composition/approval-log.js";
import { runCookieFileWork } from "../../host/composition/cookie-files.js";
import {
  commitLinkedFileSources,
  type LinkedFileWork,
} from "../../host/composition/linked-file-sources.js";
import {
  readMobileInputEvidence,
  rememberMobileInput,
} from "../../host/composition/mobile-input-evidence.js";
import {
  readTranscriptContext,
  readRetryInput,
} from "../../host/composition/transcript-context.js";
import {
  storedAttentionReceipts,
  storedMimiProactiveState,
  StoredMimiConversationRoutes,
  StoredMimiNoticeLedger,
  StoredMimiRules,
  storedMimiTurns,
  StoredMimiWorkMemory,
  StoredMimiRecords,
} from "@cjhyy/code-shell-pet/host";
import { quickChatCommand, runQuickChatCommand } from "../../host/composition/quick-chat-storage.js";
import { changeSessionFiles, deletionStore } from "../../host/composition/session-files.js";
import { SessionManager } from "@cjhyy/code-shell-core";
import { readStoredGoal } from "../../host/composition/goal-recovery.js";
import { isProjectMigrationCommand } from "../../shared/project-migration.js";
import { writeHostedProjectMigration } from "../../host/composition/stored-project-migrations.js";
import { changeAgentDefinition, type AgentDefinitionWork } from "../hosted-agent-definitions.js";
import { isProfileLibraryChange } from "../../shared/profile-library.js";
import { changeProfileLibrary } from "../hosted-profile-library.js";
import { isMemoryCommand, writeHostedMemory } from "../hosted-memory.js";
import { dirname, join, isAbsolute } from "node:path";
import { attachCronStorage } from "../../host/automation/storage-owner.js";
import { MessagePort, workerData } from "node:worker_threads";
import { RunOperationStorage } from "../../host/composition/run-operation-storage.js";
import { installDefaultLinkProviders } from "@cjhyy/code-shell-server/links";
import { OperationBatches, type BatchPayload } from "../../host/composition/operation-batches.js";
import { isBatchCommand } from "../desktop-host/private-operations.js";
import {
  OperationStorage,
  type ResolveOperation,
  type PreparedOperationKey,
} from "../../host/composition/operation-storage.js";
import { isCatalogEdit } from "../../shared/catalog-edits.js";
import { writeHostedCatalog, commitPickedSourceUpload } from "../hosted-catalog-edits.js";
import { writeHostedProjectRegistry, type RegisteredSessions } from "../hosted-project-registry.js";
import { isProjectRegistryCommand } from "../../shared/project-registry-operations.js";
import { getTrust, registerProjectSettingsTrust } from "@cjhyy/code-shell-host/project-trust";
import { writeHostedProjectTrust } from "../hosted-project-trust.js";
import { writeHostedSettings } from "../hosted-settings-write.js";
import {
  credentialCommands,
  credentialFileCommand,
  type CredentialFileCommand,
} from "@cjhyy/code-shell-core/internal/storage";
import { serveSessionIndexWorker } from "@cjhyy/code-shell-server/storage";
import { installCapabilityLogs } from "../capability-logs.js";
import { isTaskSource, TASK_SOURCES } from "./task-inbox-types.js";
import { createTaskInboxStorageHandlers } from "./task-projection-storage.js";
import { usageIndexCommand } from "../usage-history-service.js";

registerProjectSettingsTrust();
const port = workerData?.config?.schedulerPort;
if (port instanceof MessagePort) attachCronStorage(port);
const taskRefreshPort = workerData?.config?.taskRefreshPort;
installCapabilityLogs((trouble) => {
  if (taskRefreshPort instanceof MessagePort) taskRefreshPort.postMessage(trouble);
});
const tasks = createTaskInboxStorageHandlers(() => {
  if (taskRefreshPort instanceof MessagePort) taskRefreshPort.postMessage("due");
});
if (taskRefreshPort instanceof MessagePort) {
  taskRefreshPort.on("message", (event) => {
    if (
      !Array.isArray(event?.sources) ||
      event.sources.length > TASK_SOURCES.length ||
      (event.id !== undefined &&
        (typeof event.id !== "string" || !event.id.length || event.id.length > 1024))
    )
      return;
    for (const source of event.sources) if (isTaskSource(source)) tasks.mark(source, event.id);
  });
  taskRefreshPort.unref();
}
let runLedger: RunOperationStorage | undefined;
let ledger: OperationStorage | undefined;
let attentionReceipts: ReturnType<typeof storedAttentionReceipts> | undefined;
let proactiveState: ReturnType<typeof storedMimiProactiveState> | undefined;
let conversationRoutes: StoredMimiConversationRoutes | undefined;
let noticeLedger: StoredMimiNoticeLedger | undefined;
let mimiRules: StoredMimiRules | undefined;
let mimiTurns: ReturnType<typeof storedMimiTurns> | undefined;
let mimiWork: StoredMimiWorkMemory | undefined;
let mimi: StoredMimiRecords | undefined;
let batches: OperationBatches | undefined;
let focusLog: FocusLogStore | undefined;
let sessionV2: SessionV2Directory | undefined;
/** Open windows and phones hold on to it, also while the ledger is replaced. */
let hostId: string | undefined;
// Link-backed source definitions are validated against this process-local registry.
installDefaultLinkProviders();
await serveSessionIndexWorker({
  ...tasks,
  createHistory: createSessionHistoryWorker,
  close(ctx) {
    sessionV2?.close();
    sessionV2 = undefined;
    return tasks.close?.(ctx);
  },
  async handle(ctx, command, payload) {
    // Go through the serial business queue. A direct MessagePort pong can
    // still succeed while every command is waiting on an unresolved write.
    if (command === "host/health") {
      // Exercise asynchronous I/O as well. Any completion proves progress,
      // including a missing sessions directory on a fresh installation.
      await stat(ctx.sessionsRoot).catch(() => undefined);
      return true;
    }
    const directory = () => {
      if (sessionV2?.damaged) {
        sessionV2.close();
        sessionV2 = undefined;
      }
      sessionV2 ??= new SessionV2Directory(
        join(codeShellHome(), "session-v2"),
        ctx.sessionsRoot,
        join(codeShellHome(), "no-repo"),
        Date.now,
        undefined,
        hostId,
      );
      hostId = sessionV2.hostId;
      return sessionV2;
    };
    if (command.startsWith("session-v2/")) {
      sessionV2 = directory();
      switch (command) {
        case "session-v2/beginArchiveRelease":
          return sessionV2.beginArchiveRelease(payload as string);
        case "session-v2/archiveState":
          return sessionV2.archiveState(payload as string);
        case "session-v2/workOrder":
          return sessionV2.workOrders.apply(
            payload as Parameters<SessionV2Directory["workOrders"]["apply"]>[0],
          );
        case "session-v2/directOrder":
          return sessionV2.workOrders.direct(
            payload as Parameters<SessionV2Directory["workOrders"]["direct"]>[0],
          );
        case "session-v2/directory":
          return sessionV2.directory.run(
            payload as Parameters<SessionV2Directory["directory"]["run"]>[0],
          );
        case "session-v2/hostId":
          return sessionV2.hostId;
        case "session-v2/generatedTitle":
          return sessionV2.generatedTitle(
            payload as Parameters<SessionV2Directory["generatedTitle"]>[0],
          );
        case "session-v2/commitCreation":
          return sessionV2.commitCreation(
            payload as Parameters<SessionV2Directory["commitCreation"]>[0],
          );
        case "session-v2/register":
          return sessionV2.register(payload as SessionV2Registration);
        case "session-v2/confirmRuntime":
          return sessionV2.confirmRuntime(
            payload as Parameters<SessionV2Directory["confirmRuntime"]>[0],
          );
        case quickChatCommand:
          return runQuickChatCommand(sessionV2.quickChats, payload);
        case "session-v2/purgeQuickChats":
          sessionV2.purgeQuickChats((payload as string | null) ?? undefined);
          return true;
        case "session-v2/registeredProject":
          return { projectId: sessionV2.registeredProject(payload as string) ?? null };
        // Only the Host's fenced output-history recovery sends these three.
        case "session-v2/prepareRecoveryRebind":
          return sessionV2.prepareRecoveryRebind(
            ...(payload as Parameters<SessionV2Directory["prepareRecoveryRebind"]>),
          );
        case "session-v2/settleRecoveryRebind":
          return sessionV2.settleRecoveryRebind(
            ...(payload as Parameters<SessionV2Directory["settleRecoveryRebind"]>),
          );
        case "session-v2/recoveryRebindPending":
          return sessionV2.recoveryRebindPending(payload as string);
        case "session-v2/historyIdentity":
          return sessionV2.historyIdentity(
            ...(payload as Parameters<SessionV2Directory["historyIdentity"]>),
          );
        case "session-v2/prepareDesktopDraft":
          return sessionV2.prepareDesktopDraft(
            ...(payload as Parameters<SessionV2Directory["prepareDesktopDraft"]>),
          );
        case "session-v2/discardDesktopDraft":
          return sessionV2.discardDesktopDraft(
            ...(payload as Parameters<SessionV2Directory["discardDesktopDraft"]>),
          );
        case "session-v2/stageDraftSettings":
          return sessionV2.stageDraftSettings(
            ...(payload as Parameters<SessionV2Directory["stageDraftSettings"]>),
          );
        case "session-v2/inputReservation":
          return sessionV2.inputReservation(
            ...(payload as Parameters<SessionV2Directory["inputReservation"]>),
          );
        case "session-v2/rejectInput":
          return sessionV2.rejectInput(
            ...(payload as Parameters<SessionV2Directory["rejectInput"]>),
          );
        case "session-v2/externalDraft":
        case "session-v2/inputEvidence": {
          const event = payload as Parameters<SessionV2Directory["rememberInput"]>[0] & {
            token: string;
          };
          return rememberMobileInput(
            sessionV2,
            ctx.sessionsRoot,
            event,
            command === "session-v2/inputEvidence" ? event : undefined,
          );
        }
        // Storage for the settings and metadata writes. No connection dispatches these yet.
        case "session-v2/sessionRecord":
          return sessionV2.sessionRecord(
            ...(payload as Parameters<SessionV2Directory["sessionRecord"]>),
          );
        case "session-v2/updateSettings":
          return sessionV2.updateSettings(
            ...(payload as Parameters<SessionV2Directory["updateSettings"]>),
          );
        case "session-v2/updateMeta":
          return sessionV2.updateMeta(...(payload as Parameters<SessionV2Directory["updateMeta"]>));
        default:
          throw new Error("Unknown Session v2 storage command");
      }
    }
    if (
      command === "cookies/materialize" ||
      command === "cookies/inspect" ||
      command === "cookies/sweep"
    )
      return runCookieFileWork(command, payload as Parameters<typeof runCookieFileWork>[1]);
    if (command === "sources/addLinkedFiles")
      return commitLinkedFileSources(payload as LinkedFileWork);
    if (command === "transcripts/mobileInput")
      return readMobileInputEvidence(
        ctx.sessionsRoot,
        payload as Parameters<typeof readMobileInputEvidence>[1],
      );
    if (command === "transcripts/retryInput")
      return readRetryInput(ctx.sessionsRoot, payload as Parameters<typeof readRetryInput>[1]);
    if (command === "transcripts/context")
      return readTranscriptContext(
        ctx.sessionsRoot,
        payload as Parameters<typeof readTranscriptContext>[1],
      );
    if (command === "usage/reconcile" || command === "usage/summary")
      return usageIndexCommand(ctx, command, payload);
    if (command === "focus/log") {
      const { input, permit } = payload as { input: unknown; permit: Int32Array };
      focusLog ??= new FocusLogStore(ctx.sessionsRoot);
      return focusLog.run(input, permit);
    }
    if (isApprovalLogCommand(command)) return runApprovalLog(ctx.sessionsRoot, command, payload);
    if (command === "sessions/deletionReview") {
      const { sessionId, key } = payload as { sessionId: string; key: PreparedOperationKey | null };
      return deletionStore(ctx.sessionsRoot, key).reviewDeletion(sessionId);
    }
    if (command === "sessions/archive" || command === "sessions/deleteFiles") {
      return changeSessionFiles(
        ctx.sessionsRoot,
        command,
        payload as Parameters<typeof changeSessionFiles>[2],
        directory(),
      );
    }
    if (
      command === "goals/read" ||
      command === "goals/resume" ||
      command === "goals/recent" ||
      command === "goals/attention"
    )
      return readStoredGoal(command, payload, new SessionManager(ctx.sessionsRoot));
    if (command === "agents/save" || command === "agents/delete")
      return changeAgentDefinition(command, payload as AgentDefinitionWork);
    if (isProfileLibraryChange(command))
      return changeProfileLibrary(command, payload as Parameters<typeof changeProfileLibrary>[1]);
    if (isMemoryCommand(command))
      return writeHostedMemory(command, payload as Parameters<typeof writeHostedMemory>[1]);
    if (
      command === "mimi/attentionReceipts" ||
      command === "mimi/proactiveState" ||
      command === "mimi/conversationRoutes" ||
      command === "mimi/noticeLedger" ||
      command === "mimi/rules" ||
      command === "mimi/turnStorage" ||
      command === "mimi/records" ||
      command === "mimi/workMemory"
    ) {
      const directory = workerData?.config?.taskInboxDirectory;
      if (typeof directory !== "string" || !isAbsolute(directory))
        throw Error("Desktop data directory unavailable");
      const root = join(dirname(directory), "pet");
      if (command === "mimi/attentionReceipts") {
        attentionReceipts ??= storedAttentionReceipts(root);
        return attentionReceipts(payload as Parameters<typeof attentionReceipts>[0]);
      }
      if (command === "mimi/proactiveState") {
        proactiveState ??= storedMimiProactiveState(root);
        return proactiveState(payload as Parameters<typeof proactiveState>[0]);
      }
      if (command === "mimi/conversationRoutes") {
        conversationRoutes ??= new StoredMimiConversationRoutes(root);
        return conversationRoutes.run(
          payload as Parameters<StoredMimiConversationRoutes["run"]>[0],
        );
      }
      if (command === "mimi/noticeLedger") {
        noticeLedger ??= new StoredMimiNoticeLedger(root);
        return noticeLedger.run(payload as Parameters<StoredMimiNoticeLedger["run"]>[0]);
      }
      if (command === "mimi/rules") {
        mimiRules ??= new StoredMimiRules(root);
        return mimiRules.run(payload as Parameters<StoredMimiRules["run"]>[0]);
      }
      if (command === "mimi/turnStorage") {
        mimiTurns ??= storedMimiTurns(root);
        return { value: await mimiTurns(payload as Parameters<typeof mimiTurns>[0]) };
      }
      if (command === "mimi/workMemory") {
        mimiWork ??= new StoredMimiWorkMemory(root);
        return mimiWork.run(payload as Parameters<StoredMimiWorkMemory["run"]>[0]);
      }
      mimi ??= new StoredMimiRecords(root);
      return mimi.run(payload as Parameters<StoredMimiRecords["run"]>[0]);
    }
    if (command === "sources/commitPicked")
      return commitPickedSourceUpload(payload as Parameters<typeof commitPickedSourceUpload>[0]);
    if (isCatalogEdit(command))
      return writeHostedCatalog(command, payload as Parameters<typeof writeHostedCatalog>[1]);
    if (isProjectMigrationCommand(command))
      return writeHostedProjectMigration(
        command,
        payload as Parameters<typeof writeHostedProjectMigration>[1],
      );
    const registered: RegisteredSessions = (projectId, rootId) =>
      directory().directory.registered(projectId, rootId);
    if (isProjectRegistryCommand(command))
      return writeHostedProjectRegistry(
        command,
        payload as Parameters<typeof writeHostedProjectRegistry>[1],
        ctx.db,
        registered,
      );
    if (command === "trust/set")
      return writeHostedProjectTrust(
        payload as Parameters<typeof writeHostedProjectTrust>[0],
        registered,
      );
    if (command === "trust/readProjection") return getTrust(payload as string);
    if (command === "settings/patch")
      return writeHostedSettings(payload as Parameters<typeof writeHostedSettings>[0]);
    if (command === "operations/run" || command === "operations/endRun") {
      runLedger ??= new RunOperationStorage(ctx.sessionsRoot);
      if (command === "operations/run")
        return runLedger.run(payload as Parameters<RunOperationStorage["run"]>[0]);
      const { token, seal } = payload as { token: string; seal?: true };
      return runLedger.end(token, seal);
    }
    if (isBatchCommand(command)) {
      batches ??= new OperationBatches(ctx.sessionsRoot);
      return batches.run(command, payload as BatchPayload);
    }
    if (
      command === "operations/wrappedKey" ||
      command === "operations/review" ||
      command === "operations/resolve"
    ) {
      ledger ??= new OperationStorage(ctx.sessionsRoot);
      if (command === "operations/wrappedKey") return ledger.wrappedKey();
      if (command === "operations/resolve") return ledger.resolve(payload as ResolveOperation);
      const { sessionId, key } = payload as { sessionId: string; key: PreparedOperationKey | null };
      return ledger.review(sessionId, key);
    }
    if (credentialCommands.includes(command as CredentialFileCommand)) {
      const req = payload as { payload?: unknown; permit?: unknown };
      const config = ctx.config as { credentialsUserDir?: string } | undefined;
      return credentialFileCommand(
        config?.credentialsUserDir,
        command as CredentialFileCommand,
        req?.payload,
        req?.permit,
      );
    }
    return tasks.handle!(ctx, command, payload);
  },
});
