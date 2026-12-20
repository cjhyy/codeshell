import { codeShellHome } from "@cjhyy/code-shell-core";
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
import { readTranscriptContext } from "../../host/composition/transcript-context.js";
import { storedAttentionReceipts } from "../../host/composition/mimi-attention-receipts.js";
import { storedMimiProactiveState } from "../../host/composition/mimi-proactive-state.js";
import { StoredMimiConversationRoutes } from "../../host/composition/mimi-conversation-routes.js";
import { changeSessionFiles } from "../../host/composition/session-files.js";
import { StoredMimiNoticeLedger } from "../../host/composition/mimi-notice-ledger.js";
import { SessionManager } from "@cjhyy/code-shell-core";
import { readStoredGoal } from "../../host/composition/goal-recovery.js";
import { StoredMimiRules } from "../../host/composition/mimi-rules.js";
import { isProjectMigrationCommand } from "../../shared/project-migration.js";
import { writeHostedProjectMigration } from "../../host/composition/stored-project-migrations.js";
import { changeAgentDefinition, type AgentDefinitionWork } from "../hosted-agent-definitions.js";
import { isProfileLibraryChange } from "../../shared/profile-library.js";
import { changeProfileLibrary } from "../hosted-profile-library.js";
import { isMemoryCommand, writeHostedMemory } from "../hosted-memory.js";
import { storedMimiTurns } from "../../host/composition/mimi-turn-storage.js";
import { StoredMimiWorkMemory } from "../../host/composition/mimi-work-memory.js";
import { dirname, join, isAbsolute } from "node:path";
import { StoredMimiRecords } from "../../host/composition/mimi-records.js";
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
import { writeHostedProjectRegistry } from "../hosted-project-registry.js";
import { isProjectRegistryCommand } from "../../shared/project-registry-operations.js";
import { getTrust } from "../trust-store.js";
import { writeHostedProjectTrust } from "../hosted-project-trust.js";
import { writeHostedSettings } from "../hosted-settings-write.js";
import { readCatalogArchive } from "../session-catalog-archive.js";
import { SessionCatalogStore } from "../session-catalog-store.js";
import { claimBusinessCommit } from "../../host/composition/business-calls.js";
import type { SessionCatalogPatch, SessionIndex } from "../../shared/session-catalog.js";
import {
  credentialCommands,
  credentialFileCommand,
  type CredentialFileCommand,
} from "@cjhyy/code-shell-core/internal/storage";
import { serveSessionIndexWorker } from "@cjhyy/code-shell-server/storage";
import { isTaskSource, TASK_SOURCES } from "./task-inbox-types.js";
import { createTaskInboxStorageHandlers } from "./task-projection-storage.js";
import { usageIndexCommand } from "../usage-history-service.js";

const port = workerData?.config?.schedulerPort;
if (port instanceof MessagePort) attachCronStorage(port);
const taskRefreshPort = workerData?.config?.taskRefreshPort;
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
const catalog = new SessionCatalogStore();
let catalogRevision: number | undefined;
catalog.onChanged((snapshot) => {
  catalogRevision = snapshot.revision;
  tasks.mark("session");
});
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
    const directory = () =>
      (sessionV2 ??= new SessionV2Directory(
        join(codeShellHome(), "session-v2"),
        ctx.sessionsRoot,
        join(codeShellHome(), "no-repo"),
      ));
    const catalogArchive = (id: string) => {
      const state = directory().archiveState(id);
      return state.registered
        ? state.archivedAt !== undefined
        : readCatalogArchive(ctx.sessionsRoot, id);
    };
    if (command.startsWith("session-v2/")) {
      sessionV2 = directory();
      switch (command) {
        case "session-v2/beginArchiveRelease":
          return sessionV2.beginArchiveRelease(payload as string);
        case "session-v2/archiveState":
          return sessionV2.archiveState(payload as string);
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
        case "session-v2/list":
          return sessionV2.list(...(payload as Parameters<SessionV2Directory["list"]>));
        case "session-v2/output":
          return sessionV2.output(...(payload as Parameters<SessionV2Directory["output"]>));
        case "session-v2/attachment":
          return sessionV2.attachment(...(payload as Parameters<SessionV2Directory["attachment"]>));
        case "session-v2/item":
          return sessionV2.item(...(payload as Parameters<SessionV2Directory["item"]>));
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
    if (command === "sessions/archive" || command === "sessions/deleteFiles") {
      if (command === "sessions/archive") sessionV2 = directory();
      return changeSessionFiles(
        ctx.sessionsRoot,
        command,
        payload as Parameters<typeof changeSessionFiles>[2],
        sessionV2,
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
    if (isProjectRegistryCommand(command))
      return writeHostedProjectRegistry(
        command,
        payload as Parameters<typeof writeHostedProjectRegistry>[1],
        ctx.db,
      );
    if (command === "trust/set")
      return writeHostedProjectTrust(payload as Parameters<typeof writeHostedProjectTrust>[0]);
    if (command === "trust/readProjection") return getTrust(payload as string);
    if (command === "settings/patch")
      return writeHostedSettings(payload as Parameters<typeof writeHostedSettings>[0]);
    if (command === "operations/run" || command === "operations/endRun") {
      runLedger ??= new RunOperationStorage(ctx.sessionsRoot);
      return command === "operations/endRun"
        ? runLedger.end((payload as { token: string }).token)
        : runLedger.run(payload as Parameters<RunOperationStorage["run"]>[0]);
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
    if (command === "catalog/reconcileArchives") {
      if (
        !Array.isArray(payload) ||
        payload.length > 64 ||
        !payload.every((id) => typeof id === "string")
      )
        throw Error("Invalid catalog archive batch");
      const before = catalogRevision;
      const snapshot = await catalog.reconcileArchives(payload, catalogArchive);
      return before === catalogRevision ? {} : { snapshot };
    }
    if (
      command === "catalog/load" ||
      command === "catalog/apply" ||
      command === "catalog/importLegacy"
    ) {
      const { input, permit } = payload as { input: unknown; permit: Int32Array };
      const commit = () => claimBusinessCommit(permit);
      if (command === "catalog/load") return { snapshot: await catalog.load(), changed: false };
      const before = catalogRevision;
      const snapshot =
        command === "catalog/apply"
          ? await catalog.commitPatch(input as SessionCatalogPatch, commit, catalogArchive)
          : await catalog.commitLegacy(input as Record<string, SessionIndex>, commit);
      return { snapshot, changed: before !== catalogRevision };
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
