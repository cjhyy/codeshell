import { mobileSessionViews } from "./mobile-session-views.js";
import { bindMobileLive } from "./mobile-session-live.js";
import { releaseDirectoryWorkspace, directoryStorage } from "./session-directory.js";
import { setSessionArchiveAuthority, sessionArchiveTime } from "../session-archive-authority.js";
import { SessionDirectoryService } from "@cjhyy/code-shell-host/session-v2";
import { workbenchDirectoryOperation } from "./workbench-directory.js";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { adoptDelegatedSessions } from "./delegated-session-adoption.js";
import { SessionTitles } from "./session-title.js";
import { mountedProject, SessionCreation, type RuntimeConfirmation } from "./session-creation.js";
import { desktopQuickChats } from "./quick-chat-runtime.js";
import { sessionV2Methods } from "./session-v2-methods.js";
import { mobileSessionCommandAuthority } from "../mobile-remote/output-recovery-authority.js";
import { captureSessionWorkspace } from "./session-workspace-capture.js";
import { getPersistedTrustSync } from "../trust-store.js";
import { sessionV2Projects } from "./session-v2-projects.js";
import { sessionRunAdmissions } from "./session-run-admission.js";
import { HostRevokedError } from "./authority.js";
import type { PetDispatchOptions } from "../pet/pet-dispatch-service.js";
import { DeferredMemoryRecovery } from "../../host/composition/startup-memory-host.js";
import { externalRuntimeWorkbench } from "../../host/composition/external-runtime-workbench.js";
import { listBackgroundWorkForUI, cancelBackgroundWorkForUI, observeBackgroundWorkChange, isQuickChatSessionId } from "@cjhyy/code-shell-core/internal";
import { HostedExternalRuntimeScopes } from "../../host/composition/external-runtime-scopes.js";
import { serveExternalRuntimeControl } from "../../host/composition/external-runtime-control-port.js";
import { createHostedExternalRuntime } from "../../host/composition/external-runtime-lifecycle.js";
import { HostedExternalRuntimePorts } from "../../host/composition/external-runtime-port.js";
import { readPanelTaskModels } from "../panel-app-agent-task-models.js";
import { transcriptContextOperation } from "../../host/composition/transcript-context.js";
import { sessionFileOperations } from "../../host/composition/session-files.js";
import { focusDigestOperation } from "../../host/composition/focus-native-sessions.js";
import type { FocusLogReply } from "../../shared/focus-log.js";
import { goalRecoveryOperations } from "../../host/composition/goal-recovery.js";
import { hostedMimiRuleScheduler } from "../../host/composition/mimi-rule-scheduler.js";
import type { MimiRuleReply } from "../../shared/mimi-rules.js";
import { HostDreamJobs } from "../../host/composition/dream-jobs.js";
import { hostRuntimePath } from "../../host/runtime-path.js";
import { hostedMimiAttention } from "../../host/composition/mimi-attention.js";
import { HostedMimiProjection } from "../../host/composition/mimi-projection.js";
import type { MimiRecords } from "../../shared/mimi-records.js";
import { hostedMimiFollowUps } from "../../host/composition/mimi-follow-ups.js";
import { gitOperations } from "../../host/composition/git.js";
import { HostedMimiDispatch } from "../../host/composition/mimi-dispatch.js";
import { hostedMimiSessionDirectory } from "../../host/composition/mimi-session-directory-host.js";
import { HostedMimiChat, mimiSegmentDivider } from "../../host/composition/mimi-chat.js";
import { mimiClosureRowId, mimiCorrectedResult } from "../pet/mimi-chat-turn-rows.js";
import { randomUUID } from "node:crypto";
import { labFiles } from "../../host/composition/optimization-lab.js";
import {hostedMarketplace} from "../../host/composition/marketplace.js";
import { agentDefinitionChanges } from "../../host/composition/agent-definitions.js";
import { hostedProfileLibrary } from "../../host/composition/profile-library.js";
import { configuredMcpProbe } from "../../host/composition/configured-mcp-probe.js";
import { HostedMimiTasks } from "../../host/composition/mimi-tasks.js";
import { parseMimiSegmentRange } from "../../shared/mimi-records.js";
import { hostSessionVisible } from "../../shared/disk-session-query.js";
import { hostedMimiSegments } from "../../host/composition/mimi-segments.js";
import { hostedSkills } from "../../host/composition/skills.js";
import { wechatLoginOperations } from "../../host/composition/wechat-login.js";
import { electronPrivatePort } from "../../host/native-peer.js";
import { mimiWorkView, type MimiWorkSnapshot } from "../../shared/mimi-work-memory.js";
import { ccRoomReads } from "../../host/composition/cc-room-reads.js";
import { hostedMediaProtocol } from "../../host/composition/media-protocol.js";
import { workbenchAttachments } from "./quick-chat-attachments.js";
import { workbenchRoomMethods } from "../../host/rooms/workbench-methods.js";
import { hostedActivityHistory } from "../../host/composition/activity-history.js";
import { backfillUsageIndex } from "../../host/composition/usage-index.js";
import { ActivityHistoryWorker } from "../activity-history-worker-client.js";
import { memoryReads } from "./memory-reads.js";
import { workbenchMemoryPromotion } from "../../host/composition/workbench-memory-promotion.js";
import { workbenchMemoryEdits } from "../../host/composition/workbench-memory-edits.js";
import { memoryOperations } from "../../host/composition/memory.js";
import { bindImGateway } from "../../host/im/gateway.js";
import { bindRemoteServices } from "../../host/remote/service.js";
import {
  desktopClaudeRoomLaunch,
  desktopCodexRoomLaunch,
} from "../../host/composition/codex-room-launch.js";
import { bindRemoteTerminals } from "../../host/composition/remote-terminals.js";
import { hostedTerminals } from "../../host/composition/terminals.js";
import { mimiRecordsOperations, readMimiList } from "../../host/composition/mimi-records.js";
import { getProjectStore } from "../project-store.js";
import { parseExternalSessionPage } from "../../shared/mimi-recent-sessions.js";
import { parseMimiRecentSessionsParams } from "../../host/composition/mimi-recent-sessions.js";
import { resolveNoRepoCwd } from "../no-repo-cwd.js";
import { HostScheduler } from "../../host/automation/host-scheduler.js";
import { installDefaultLinkProviders } from "@cjhyy/code-shell-server/links";
import { workspaceReads } from "./workspace-reads.js";
import { HostAutomationRuns } from "../../host/composition/automation-run.js";
import { ExternalRuntimeDirectory } from "../../host/composition/external-runtime-directory.js";
import { createSeatbeltAcpExecution } from "../../host/composition/acp-seatbelt-execution.js";
import { externalRuntimeSettingsOperation } from "../../host/composition/external-runtime-settings.js";
import { externalRuntimeEnabled, externalRuntimeCatalogOperations, warmExternalRuntimeCatalog } from "../../host/composition/external-runtime-catalog.js";
import { MessageChannel, Worker } from "node:worker_threads";
import { checkHostHealth } from "./health-check.js";
import type { BusinessMethods } from "../../host/composition/business-calls.js";
import { RunKeyClient } from "./run-key-client.js";
import { HostRunOperations } from "../../host/composition/run-operations.js";
import { nativeOperations } from "../../host/composition/operations.js";
import { HostBusinessCalls } from "../../host/composition/business-calls.js";
import { catalogEdits } from "../../host/composition/catalog-edits.js";
import { projectRegistryOperations } from "../../host/composition/project-registry.js";
import { projectTrustOperations } from "../../host/composition/project-trust.js";
import { businessRead, noBusinessArguments } from "./business-read.js";
import { runtimeBindings, externalRuntimeModelRead } from "./external-runtime-model-read.js";
import { workspaceRuntimeVersionMethod } from "./workspace-runtime-version.js";
import { workbenchCatalogEdits } from "../../host/composition/workbench-catalog-edits.js";
import {
  pickPluginPackageWriters,
  workbenchPluginLibrary,
} from "../../host/composition/workbench-plugin-library.js";
import { workbenchSettings } from "../../host/composition/workbench-settings.js";
import { settingsOperations } from "../../host/composition/settings.js";
import { scopedConfigurationReads } from "./scoped-configuration-reads.js";
import { configurationReads } from "./configuration-reads.js";
import { isDesktopAgentMethod } from "../../shared/desktop-agent-methods.js";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { contextForks } from "./context-fork.js";
import { ingressMethods } from "./ingress-methods.js";
import { HostApprovalState } from "./approval-state.js";
import { hostLiveDecisions } from "./live-decisions.js";
import {
  credentialCommands,
  type CredentialFileCommand,
  openStateStorage,
} from "@cjhyy/code-shell-core/internal/storage";
import { taskHostReads } from "../task-inbox/task-host-reads.js";
import { taskRefreshEvents } from "../../host/composition/task-refresh-events.js";
import { isPrivateTaskCommand } from "../task-inbox/private-task-command.js";
import { ExternalProjectTrust } from "../../host/composition/external-project-trust.js";
import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { HostOutput } from "./host-output.js";
import { sessionHistoryAttachmentOperation } from "./session-history-attachment-operation.js";
import { desktopSessionAttachment } from "./session-history-desktop-attachment.js";
import { desktopAttachmentSaves } from "./session-history-desktop-attachment-save.js";
import { notifySessionHistory } from "./session-history-notifications.js";
import { startOutputLane } from "./output-lane.js";
import { outputMethods } from "./output-methods.js";
import { bindHostWorker } from "./host-worker.js";
import { SessionManager, SettingsManager, codeShellHome, registerOpenRouterCatalogCache, sessionsRoot } from "@cjhyy/code-shell-core";
import { cookieFileOperations } from "../../host/composition/cookie-files.js";
import { approvalLogOperations, kernelDecisionLog } from "../../host/composition/approval-log.js";
import { approvalLogWorkbench } from "../../host/composition/approval-log-workbench.js";
import { linkedFileSourceOperation } from "../../host/composition/linked-file-sources.js";
import { startupOperations } from "../../host/composition/startup.js";
import { createSessionIndex } from "@cjhyy/code-shell-server/storage";
import {
  isDesktopHostControl,
  isDesktopHostIdentity,
  isRpcRequest,
  isRpcResponse,
} from "../../shared/desktop-host-protocol.js";
import { failedCommand } from "./revocation-log.js";
import { DesktopSessionListVisibility } from "./session-list-visibility.js";
import {
  DesktopHostServer,
  desktopHostMethods,
  WorkerCommandError,
  InvalidParams,
} from "./server.js";

// Dream, scheduled Engines and Mimi auxiliary models price their calls in this process.
registerOpenRouterCatalogCache(join(codeShellHome(), "cache", "openrouter-models.json"));
// Cache the immutable app version so renderer catalog calls do not wait on Main.
const parent = process.parentPort;
const versionRequestId = "host:app-version";
const schedulerPorts = new MessageChannel();
const taskRefreshPorts = new MessageChannel();
taskRefreshPorts.port1.on("message", (event) => {
  if (event === "due") parent.postMessage({ type: "task-refresh-due" });
});
taskRefreshPorts.port1.unref();
const taskChanges = taskRefreshEvents(taskRefreshPorts.port1);
const historyDirectory = join(codeShellHome(), "session-v2");
const storage = openStateStorage(sessionsRoot(), {
  workerConfig: {
    historyDirectory,
    taskInboxDirectory: process.argv[2],
    schedulerPort: schedulerPorts.port2,
    taskRefreshPort: taskRefreshPorts.port2,
  },
  workerPorts: [schedulerPorts.port2, taskRefreshPorts.port2],
  workerUrl: new URL("./session-index-worker.mjs", import.meta.url),
  readerUrl: new URL("./storage-reader.mjs", import.meta.url),
  readerConfig: { historyDirectory, unassignedRoot: join(codeShellHome(), "no-repo") },
});
async function archiveState(id: string) {
  const state = await (await storage).request<ReturnType<import("@cjhyy/code-shell-host/session-v2").SessionV2Directory["archiveState"]>>("session-v2/archiveState", id);
  if (!state) throw Error("Session archive unavailable");
  return state;
}
setSessionArchiveAuthority(archiveState);
const runKeys = new RunKeyClient((frame) => parent.postMessage(frame));
const runOperations = new HostRunOperations(
  storage,
  (create) => runKeys.request(create),
  (sessionId) => {
    if (!server) throw new Error("Host unavailable");
    return server.captureWorkerOperation(sessionId);
  },
  (id): void => sessionReads.liveSource?.invalidate(id),
);
const operations = nativeOperations(storage, () => server);
const titles = new SessionTitles(async (input) =>
  (await storage).request<boolean>("session-v2/generatedTitle", input),
);
const creation = new SessionCreation(async (input) => {
  const result = await (
    await storage
  ).request<
    ReturnType<import("@cjhyy/code-shell-host/session-v2").SessionV2Directory["commitCreation"]>
  >("session-v2/commitCreation", input);
  // session_started precedes the directory transaction. Only its commit
  // can wake an authorized workbench waiting to open a draft.
  if (
    result &&
    result !== "conflict" &&
    input.source.origin === "desktop" &&
    (input.source.runtime === "native" || input.draftToken)
  )
    server?.notifySession(input.sessionId, "host/workSessionRegistered", {
      sessionId: input.sessionId,
    });
  return result;
});
const confirmRuntime = async (event: RuntimeConfirmation) =>
  (await storage).request("session-v2/confirmRuntime", event);
const automation = new HostAutomationRuns(
  {
    admitRun: admitLocalRun,
    register: (...args) => creation.automation(...args),
    operations: runOperations,
    notice: (notice) => parent.postMessage({ type: "automation-notice", notice }),
    share: (id, enabled) => server?.setStreamView(id, enabled),
    publish: (sessionId, event) => {
      void output
        .mutate({ type: "publish", sessionId, event, visibility: "hidden" })
        .catch((error) => {
          console.error("[Desktop Host] Automation output storage unavailable", error);
          process.exit(1);
        });
    },
    drain: () => output.drain(),
  },
  new URL("./automation-worker.mjs", import.meta.url),
);
const scheduler = new HostScheduler(schedulerPorts.port1, automation, undefined, (id) =>
  taskChanges.mark(["automation"], id),
);
const ruleScheduler = hostedMimiRuleScheduler({
  petDir: join(dirname(process.argv[2]), "pet"),
  rule: (call) => mimiBusiness("mimi/rules", call) as Promise<MimiRuleReply>,
  cron: (command) => mimiBusiness("automation/command", command),
  fire: (...args) => scheduler.fireRule(...args),
  report: (event, error) => console.warn("[Desktop Host]", event, error),
});
scheduler.rules = ruleScheduler.coordinator;
// Link-backed source definitions are validated against this process-local registry.
installDefaultLinkProviders();
const historyWorker = new ActivityHistoryWorker(
  {
    petDir: join(dirname(process.argv[2]), "pet"),
    sessionsDir: sessionsRoot(),
  },
  (options) =>
    new Worker(new URL("./activity-history-worker.mjs", import.meta.url), { workerData: options }),
);
const projection = new HostedMimiProjection({
  catalog: (options) => catalog.list(options),
  worker: () => worker,
  memory: async () => {
    const stored = await (await storage).request<MimiWorkSnapshot>("mimi/workMemory",{type:"snapshot"});
    if (!stored) throw Error("Mimi work memory unavailable");
    return stored;
  },
  external: (input) => historyWorker.mimiExternalActivity(input),
  publish: (update) => {
    taskChanges.projection(update);
    parent.postMessage({ type: "mimi-projection", update });
  },
  report: (operation,error) => console.warn("[Desktop Host] Mimi projection",operation,error),
});
const attention = hostedMimiAttention(projection, async (call, permit) => {
  const result = await (await storage).request<string[]>("mimi/attentionReceipts", {call, permit});
  if (!result) throw Error("Mimi attention storage unavailable");
  return result;
}, (event) => parent.postMessage({type: "mimi-attention", event}),
  (error) => console.warn("[Desktop Host] Mimi attention", error));
historyWorker.onExternalActivityChanged = () => projection.activityChanged();
const profileLibrary = hostedProfileLibrary(storage, historyWorker, (options) => catalog.list(options));
const activities = hostedActivityHistory(historyWorker, storage);
// Index usage receipts once startup has settled; reads stay correct meanwhile.
void backfillUsageIndex(storage).catch((error) =>
  console.warn("[Desktop Host] usage index", error),
);
const roomReads = ccRoomReads(historyWorker);
// ACP launches and version probes only run behind the Host's Seatbelt boundary.
const runtimeDirectory = new ExternalRuntimeDirectory(
  codeShellHome(),
  process.env,
  createSeatbeltAcpExecution(),
  () => parent.postMessage({ type: "external-runtime-catalog-changed" }),
);
const runtimeCatalog = externalRuntimeCatalogOperations(runtimeDirectory);
warmExternalRuntimeCatalog(runtimeDirectory);
const mediaProtocol = hostedMediaProtocol();
const externalWork: NonNullable<PetDispatchOptions["externalWork"]> = {
  workGeneration: (...args) => runtimeControl?.workGeneration(...args),
  controlDelegatedWork: (...args) =>
    runtimeControl?.controlDelegatedWork(...args) ?? Promise.resolve(false),
};
const mimiTasks = new HostedMimiTasks(
  join(dirname(process.argv[2]), "pet"),
  {
    getSnapshot: () => projection.snapshot(),
    subscribe: (listener) => projection.state.subscribe(listener),
  },
  externalWork,
  () => taskChanges.mark(["mimi-delegation"]),
  // A corrected result replaces the closure's text in place; it is not re-sent.
  (task) => {
    const text = mimiCorrectedResult(task);
    if (text) void mimiChat.updateQuietly(mimiClosureRowId(task), { text, edited: true });
  },
);
const segments = hostedMimiSegments(storage, historyWorker, (domain) =>
  parent.postMessage({ type: "mimi-records-changed", domain }),
);
const pluginCommandsChanged=(requestId:string)=>{
  pluginEdits.changed(requestId);
  parent.postMessage({
    type:"settings-committed",requestId,effects:{panelApps:false,git:false,pet:false,externalVisibility:false,pluginCommands:true}
  });
};
const startupMemory = new DeferredMemoryRecovery(new URL("./startup-memory-worker.mjs", import.meta.url));
const dreams = new HostDreamJobs(new URL("./dream-worker.mjs", import.meta.url));
const skills=hostedSkills(new URL("./skill-worker.mjs",import.meta.url),pluginCommandsChanged);
const marketplace=hostedMarketplace(new URL("./marketplace-worker.mjs",import.meta.url),jobs=>parent.postMessage({type:"plugin-jobs",jobs}),pluginCommandsChanged);
async function mimiBusiness(
  method: "mimi/tasks" | "mimi/records" | "mimi/turnStorage" | "mimi/rules" | "automation/command",
  input: unknown,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const id = `mimi:${randomUUID()}`;
  const cancel = () => business.revoke(id);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await business.run(id, method, input);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
const followUps = hostedMimiFollowUps({
  petDir: join(dirname(process.argv[2]), "pet"),
  sessionsDir: sessionsRoot(),
  history: historyWorker,
  sessions: async () => (await projection.snapshot()).sessions,
  managerId: async () => (await readMimiList(storage, "metadata")).petSessionId,
  inbox: (grant) => ({
    getSnapshot: () => readMimiList(storage, "inboxSnapshot"),
    addIfAbsentDurably: (id) =>
      mimiBusiness("mimi/records", { action: "inboxClaim", args: [id] }, grant.signal) as
        Promise<ReturnType<MimiRecords["inboxClaim"]>>,
  }),
});
const mimiChat = new HostedMimiChat({
  worker: historyWorker,
  sessionId: async () => (await readMimiList(storage, "metadata")).petSessionId,
  changed: (change) => parent.postMessage({ type: "mimi-chat-changed", change }),
  warn: (message, error) => console.warn("[Desktop Host]", message, error),
});
const mimiDispatch = new HostedMimiDispatch(
  storage,
  sessionsRoot(),
  (options) => catalog.list(options),
  mimiTasks,
  {
    getSnapshot: () => projection.snapshot(),
    resolveNavigation: async (request) => {
      await projection.start();
      return projection.state.resolveNavigation(request);
    },
    refreshCatalog: async (...args) => {
      await projection.start();
      return projection.state.refreshCatalog(...args);
    },
  },
  {
    admitTyping: (id, origin) => im?.admitTyping(id, origin),
    render: (input) => historyWorker.mimiReply("mimi/renderReply", input),
    chat: mimiChat,
  },
  (cmd, signal) => mimiBusiness("mimi/tasks", cmd, signal),
  (cmd, signal) => mimiBusiness("mimi/records", cmd, signal),
  (cmd, signal) => mimiBusiness("mimi/turnStorage", cmd, signal),
  externalWork,
  hostedMimiSessionDirectory(
    (options) => catalog.list(options),
    (input) => historyWorker.mimiSessionsDirectory(input),
  ),
);
let server: DesktopHostServer | undefined;
const liveDecisions = hostLiveDecisions(historyDirectory, () => sessionsRoot());
try {
  liveDecisions.decisions.recover();
} catch (error) {
  // A debt that cannot be closed now stays in the ledger for the next start.
  console.error("[desktop-host] pending request recovery failed", error);
}
const approvals = new HostApprovalState(
  (id, window) => server?.answers(id, window) ?? false,
  Date.now,
  liveDecisions,
  {
    views: () => sessionReads,
    publish: (...args) => void server?.notifyQuickChatApproval(...args),
    decline: (route) => void worker?.declineQuickChatApproval(route).catch(() => {
      console.warn("[desktop-host] private approval no longer available");
    }),
  },
  (id) => server?.approvalRequested(id),
);
const decisionLog = kernelDecisionLog(storage, (decision) => approvals.logEntry(decision));
// Native lifecycle retains the verified roots across Host restarts for its periodic sweep.
const reportedGitRoots = new Set<string>();
function reportGitRoot(root: string) {
  if (reportedGitRoots.has(root)) return;
  parent.postMessage({ type: "git-root-observed", root });
  reportedGitRoots.add(root);
}
const externalTrust = new ExternalProjectTrust(async (root) =>
  (await (await storage).request<"trusted" | "untrusted" | "unknown">("trust/readProjection", root)) ?? "unknown",
);
const callExternalRuntime: import("../../shared/external-runtime-rpc.js").CallExternalRuntime = (
  route,
  input,
  signal,
) => {
  if (!runtimeControl) throw Error("External runtime unavailable");
  return runtimeControl.call(route, input, signal);
};
const reserveWorkbenchCommit = (context: import("./authority.js").HostRequestContext, abort?: () => void) => {
  if (!server) throw new Error("Desktop Host unavailable");
  return server.reserveDocumentCommit(context.identity, context, abort);
};
const pluginEdits = workbenchPluginLibrary(
  { ...marketplace.operations, ...pickPluginPackageWriters(skills.methods) },
  reserveWorkbenchCommit,
);
const directSettings = workbenchSettings(
  storage,
  (options) => catalog.list(options),
  reserveWorkbenchCommit,
  (requestId, effects) => parent.postMessage({ type: "settings-committed", requestId, effects }),
);
const memory = memoryOperations(storage, dreams);
async function sessionReadHostId() {
  const id = await (await storage).request<string>("session-v2/hostId");
  if (!id) throw new Error("Session v2 Host identity unavailable");
  return id;
}

// Desktop v3 and mobile discover the controlled root. Desktop v2
// continues to resolve it only for an explicit unassigned address.
const readSessionProjects = (projectId?: string, includeUnassigned = false) =>
  sessionV2Projects(
    projectId,
    (path) => externalTrust.isChanging(path),
    includeUnassigned || projectId === unassignedSessionProject
      ? join(codeShellHome(), "no-repo")
      : undefined,
  );
const watchSessionTrust = (path: string) => {
  const watcher = externalTrust.watch(path);
  const { signal } = watcher.capture();
  return {
    assertCurrent() {
      if (signal.aborted || externalTrust.isChanging(path)) throw new HostRevokedError();
    },
    release: watcher.release,
  };
};
function mobileSessionAuthority(deviceId: string, assertCurrent: () => void) {
  return {
    key: "mobile:" + deviceId,
    principal: "mobile:" + deviceId,
    assertCurrent,
    projects: (projectId?: string) => readSessionProjects(projectId, true),
    visible: () => true,
    historyVisible: (id: string) => hostSessionVisible((options) => catalog.list(options), id),
    capture: (scope: { projectId: string; sessionId: string }) =>
      captureSessionWorkspace(scope, "operationId" in scope),
  };
}
const historyFence = new OutputHistoryFence();
// The single place a turn's permission and model are decided, for every sender.
const runAdmissions = sessionRunAdmissions({
  hostId: sessionReadHostId,
  async registeredProject(id) {
    const answer = await (
      await storage
    ).request<{ projectId: string | null }>("session-v2/registeredProject", id);
    if (!answer) throw new Error("Session registration is unavailable");
    return answer.projectId;
  },
  async record(key, rootIds, mainRoot) {
    return (await storage).request("session-v2/sessionRecord", [key, rootIds, mainRoot]);
  },
  async authority(sessionId) {
    const state = new SessionManager().readSessionState(sessionId);
    // A Quick Chat is the one ephemeral Session the directory holds.
    if (state && ((state.ephemeral && !isQuickChatSessionId(sessionId)) || state.parentSessionId || state.kind !== "work"))
      return "outside";
    // The directory's own archive mark decides; the disk flag is not an access boundary.
    return mobileSessionCommandAuthority(sessionId);
  },
  exists: (sessionId) => {
    // A failed external start can leave an unconfirmed creation on disk. Only
    // SessionCreation can consume it, with matching provider, origin and nonce.
    if (!existsSync(join(sessionsRoot(), sessionId))) return false;
    const state = new SessionManager().readSessionState(sessionId);
    const proof = state?.sessionV2Creation;
    return !(
      proof &&
      proof.runtime !== "native" &&
      !proof.ready &&
      !state?.runId &&
      !state?.turnCount
    );
  },
  trusted: (mainRoot) => getPersistedTrustSync(mainRoot) === "trusted",
  noRepo: (mainRoot) => getProjectStore().isNoRepoCwd(mainRoot),
  userHome: codeShellHome,
});
async function admitLocalRun(request: import("./session-run-admission.js").RunAdmissionRequest) {
  const { admission } = await runAdmissions.admit(request);
  return { admission, assertCurrent: () => runAdmissions.assertCurrent(request, admission) };
}
async function releaseLiveWorkspace(id: string) {
  await output.drain();
  if (runOperations.isRunning(id)) throw Error("Session is running");
  await worker?.releaseWorkspace(id);
}
const directoryService = new SessionDirectoryService({
  ...directoryStorage(storage, sessionReadHostId),
  async repair(ids) { await index.projectDirectory?.(ids); },
  changed(id) { void index.changed(id).catch(() => {}); },
});
/**
 * Private Main pipe only. Prepare and settle require the output-history write
 * fence Main holds for this exact recovery; no client supplies these fields.
 */
async function outputRecoveryRegistration(params: unknown) {
  const { action, sessionId, token, projectId, planId } = (params ?? {}) as Record<string, unknown>;
  if (typeof sessionId !== "string") throw new Error("Invalid output recovery registration");
  const db = await storage;
  if (action === "pending")
    return (await db.request<boolean>("session-v2/recoveryRebindPending", sessionId)) === true;
  if (
    typeof token !== "string" ||
    !historyFence.owns(sessionId, token) ||
    (projectId !== null && typeof projectId !== "string")
  )
    throw new Error("Output recovery fence is not held");
  const project = projectId ?? unassignedSessionProject;
  if (action === "prepare") {
    if (typeof planId !== "string") throw new Error("Invalid output recovery registration");
    return db.request("session-v2/prepareRecoveryRebind", [sessionId, project, planId]);
  }
  if (action !== "settle") throw new Error("Invalid output recovery registration");
  const result = await db.request<string>("session-v2/settleRecoveryRebind", [sessionId, project]);
  if (!historyFence.owns(sessionId, token)) throw new Error("Output recovery fence is not held");
  if (result === "rebound") {
    // Old views, cursors and live state all belong to the replaced identity.
    sessionReads.liveSource?.invalidate(sessionId);
    directoryService.announce(await sessionReadHostId(), project, sessionId);
  }
  return result;
}
const quickChat = desktopQuickChats({
  onDesktopViewsGone: (id) => approvals.declineUnattendedQuickChat(id),
  storage, root: sessionsRoot(), creation, admissions: runAdmissions, worker: () => worker,
  snapshotUrl: new URL("./quick-chat-snapshot-worker.mjs", import.meta.url),
});
const sessionReads = sessionV2Methods(
  {
    quickChat,
    hostId: sessionReadHostId,
    readHistory: (command) => index.readHistory(command),
    async registeredProject(id) {
      const answer = await (
        await storage
      ).request<{ projectId: string | null }>("session-v2/registeredProject", id);
      if (!answer) throw new Error("Session registration is unavailable");
      return answer.projectId;
    },
    async historyIdentity(...args) {
      return (await storage).request<string>("session-v2/historyIdentity", args);
    },
    prepareDesktopDraft: async (...args) => (await storage).request("session-v2/prepareDesktopDraft", args),
    discardDesktopDraft: async (...args) => (await storage).request("session-v2/discardDesktopDraft", args),
    stageDraftSettings: async (...args) => (await storage).request("session-v2/stageDraftSettings", args),
    async inputReservation(...args) {
      return (await storage).request("session-v2/inputReservation", args);
    },
    async inputEvidence(key, token) {
      return (await storage).request("session-v2/inputEvidence", { ...key, token });
    },
    rejectInput: async (...input) => (await storage).request("session-v2/rejectInput", input),
  },
  (ctx, projectId) => readSessionProjects(projectId, ctx.sessionProtocol === 3),
  (ctx, id) => server!.allowsSessionV2Read(id, ctx.identity.webContentsId),
  historyFence,
  () => server!.sessionV2VisibilityRevision(),
  watchSessionTrust,
  captureSessionWorkspace,
  (channel, params, ctx) => server!.dispatchSessionInput(channel, params, ctx),
  {
    service: directoryService,
    ...liveDecisions,
    releaseLiveWorkspace,
    reserve: reserveWorkbenchCommit,
    visibility: () => server!.sessionV2VisibilityRevision(),
    live(id) {
      return {
        ...liveDecisions.decisions.counts(id),
        ...(runOperations.isRunning(id) && { running: true }),
        ...(id.startsWith("room-") && remote?.roomService().directoryState(id.slice(5))),
      };
    },
    external: async workspaceCwd => (await runtimeCatalog["external-runtime/models"]({
      searchPath: process.env.PATH ?? "", workspaceCwd, includeLocal: true, presentationOnly: true,
    })).map(row => row.key),
  },
);

const phoneViews = mobileSessionViews(sessionReads, mobileSessionAuthority);
const business = new HostBusinessCalls({
  "session/admitRun": async (request) => {
    const { admission } = await runAdmissions.admit(request);
    if (request.draftToken) {
      const staged = admission.creating && (await (await storage).request(
        "session-v2/stageDraftSettings",
        [request.sessionId, request.draftToken, admission.initial ?? {}],
      ));
      if (!staged) throw Error("手机会话草稿已失效。");
    }
    return admission;
  },
  "session/assertRunAdmission": ({ request, admission }) =>
    runAdmissions.assertCurrent(request, admission),
  "session/archiveState": archiveState,
  "mobile/sessionV2Host": sessionReadHostId,
  ...workbenchDirectoryOperation(
    sessionReads,
    mobileSessionAuthority,
    () => server!.sessionV2VisibilityRevision(),
    captureSessionWorkspace,
  ),
  "mobile/directorySnapshot": ({ deviceId, viewerId, projectId }, grant) =>
    sessionReads.directorySnapshot(
      {
        ...mobileSessionAuthority(deviceId, grant.assertCurrent),
        key: viewerId,
      },
      projectId,
    ),
  ...phoneViews.operations,
  "mobile/sessionV2Reserve": ({ deviceId, params, draft }, grant) =>
    sessionReads.mobileReserve(params, mobileSessionAuthority(deviceId, grant.assertCurrent), draft),
  "mobile/sessionV2Renew": (token, grant) => {
    grant.assertCurrent();
    return sessionReads.renewMobileInput(token);
  },
  "mobile/sessionV2Reject": async (params, grant) => {
    grant.assertCurrent();
    await (await storage).request("session-v2/rejectInput", params);
    sessionReads.releaseMobileInput(params[1]);
  },
  ...sessionHistoryAttachmentOperation(sessionReads, mobileSessionAuthority, (command) =>
    index.readHistory(command),
  ),
  ...startupOperations(storage),
  "sessions/quickChatRunning": async ({ sessionId }) => worker?.hasQuickChatRun(sessionId) === true,
  ...cookieFileOperations(storage),
  "sources/addLinkedFiles": linkedFileSourceOperation(storage),
  "panels/taskModels": readPanelTaskModels,
  "terminal/command": (call, grant) => {
    if (!server) throw Error("Terminal Host unavailable");
    return server.runWorkbenchTerminal(call, grant.signal);
  },
  ...approvals.native,
  ...approvalLogOperations(storage),
  "approvalLog/recordDecision": decisionLog["approvalLog/recordDecision"],
  "mimi/tasks": (command, grant) => mimiTasks.run(command, grant),
  ...attention.methods,
  ...segments,
  "mobile/externalSessionPage": async (input) => {
    const request = parseExternalSessionPage(input);
    const projects = await getProjectStore().list();
    const roots = projects.flatMap(project => project.roots.map(root => root.path));
    return historyWorker.externalSessionPage({request, roots});
  },
  "mimi/recentSessions": (input) =>
    historyWorker.mimiRecentSessions(parseMimiRecentSessionsParams(input)),
  "mimi/proactiveState":async(call,grant)=>{
    const db=await storage;grant.assertCurrent();
    const reply=await db.request<import("../../shared/mimi-proactive-state.js").MimiProactiveReply>("mimi/proactiveState",{call,permit:grant.permit});
    if(!reply)throw Error("Mimi heartbeat state unavailable");
    return reply;
  },
  "mimi/conversationRoutes":async(call,grant)=>{
    const db=await storage;grant.assertCurrent();
    const reply=await db.request<import("../../shared/mimi-conversation-routes.js").MimiRouteReply>("mimi/conversationRoutes",{call,permit:grant.permit});
    if(!reply)throw Error("Mimi conversation routes unavailable");
    if (
      (reply.value &&
        (call.method === "upsert" || call.method === "leave" || call.method === "suspend")) ||
      (call.method === "expireStaleBoundRoutes" && Array.isArray(reply.value) && reply.value.length)
    )
      parent.postMessage({ type: "mimi-rules-changed" });
    return reply;
  },
  "mimi/noticeLedger":async(call,grant)=>{
    const db=await storage; grant.assertCurrent();
    const row=await db.request<import("../../shared/mimi-notice-ledger.js").NoticeLedgerReply>("mimi/noticeLedger",{call,permit:grant.permit});
    if(!row)throw Error("Mimi notice ledger unavailable");
    return row;
  },
  "mimi/ruleScheduler": (command) => ruleScheduler.run(command),
  "mimi/rules": async (call, grant) => {
    const db = await storage;
    grant.assertCurrent();
    const reply = await db.request<import("../../shared/mimi-rules.js").MimiRuleReply>(
      "mimi/rules",
      { call, permit: grant.permit },
    );
    if (!reply) throw Error("Mimi rule storage unavailable");
    if (reply.ok && reply.changed) {
      ruleScheduler.changed();
      parent.postMessage({ type: "mimi-rules-changed" });
    }
    return reply;
  },
  "mimi/renderReply": (input, grant) =>
    historyWorker.mimiReply("mimi/renderReply", input, grant.permit),
  ...mimiChat.methods(),
  ...followUps.methods,
  ...projection.methods,
  ...gitOperations(),
  "files/turnHistory": (input, grant) => historyWorker.turnHistory(input, grant.permit),
  ...labFiles,
  ...skills.methods,
  ...marketplace.operations,
  ...profileLibrary.operations,
  ...agentDefinitionChanges(storage),
  ...configuredMcpProbe,
  ...wechatLoginOperations((event) => parent.postMessage({ type: "wechat-login-event", event })),
  ...mimiRecordsOperations(
    storage,
    (domain) => parent.postMessage({ type: "mimi-records-changed", domain }),
    (row, command) => {
      projection.applyMemory(row);
      // A turn that opened a new topic gets its divider in Mimi's chat.
      void mimiChat.appendQuietly(mimiSegmentDivider(row, command));
    },
  ),
  ...mediaProtocol.methods,
  ...activities.operations,
  ...workbenchAttachments(() => server!, sessionReads),
  ...desktopAttachmentSaves(() => server),
  "automation/command": (cmd, grant) => scheduler.command(cmd, grant.permit, grant.signal),
  ...runtimeCatalog,
  "external-runtime/settings": externalRuntimeSettingsOperation(
    runtimeDirectory, externalRuntimeEnabled, codeShellHome(), hostRuntimePath.ready,
  ),
  "external-runtime/session": (input, grant) => callExternalRuntime("external-runtime/session", input, grant.signal),
  "external-runtime/goal": (input, grant) => callExternalRuntime("external-runtime/goal", input, grant.signal),
  ...roomReads.native,
  ...operations.methods,
  ...goalRecoveryOperations(storage),
  ...catalogEdits(storage),
  ...memory,
  ...projectTrustOperations(storage, externalTrust, () => server?.notifySessionV2Revocation()),
  "transcripts/mobileInput": async (input) =>
    (await (await storage).request<"delivered" | "absent" | "unknown">("transcripts/mobileInput", input)) ?? "unknown",
  "transcripts/context": transcriptContextOperation(storage),
  "focus/log": async (input, grant) => {
    const owner = await storage;
    grant.assertCurrent();
    const result = await owner.request<FocusLogReply>("focus/log", { input, permit: grant.permit });
    if (!result) throw Error("Focus storage unavailable");
    return result;
  },
  "focus/digests": focusDigestOperation((options) => catalog.list(options), historyWorker),
  ...sessionFileOperations(
    storage,
    (id) => {
      void directoryService.refresh([id]).catch(() => {});
      return index.changed(id);
    },
    () => output.drain(),
    id => releaseDirectoryWorkspace(id, releaseLiveWorkspace),
    quickChat.service,
  ),
  ...projectRegistryOperations(
    storage,
    (requestId, projects) => parent.postMessage({ type: "project-registry-committed", requestId, projects }),
    (sessionId) => server?.sessionV2WorkspaceChanged(sessionId),
  ),
  ...settingsOperations(storage, (requestId, effects) =>
    parent.postMessage({ type: "settings-committed", requestId, effects }),
  ),
} satisfies BusinessMethods);
const index = createSessionIndex(sessionsRoot(), {
  storage,
  historyDirectory,
  maintenanceUrl: new URL("./session-index-maintenance.mjs", import.meta.url),
});
// One startup pass proves every registered Session's directory facts and
// projects publications a notification missed. Lists never open those files.
void directoryService.reconcile().catch((error) =>
  console.warn("[Desktop Host] session directory reconcile", error),
);
const catalog = new DesktopSessionListVisibility(index);
const terminals = hostedTerminals(
  () => server!,
  (options) => catalog.list(options),
  join(codeShellHome(), "desktop", "terminal-history"),
);
let im: ReturnType<typeof bindImGateway> | undefined;
let remote: ReturnType<typeof bindRemoteServices> | undefined;
let stopping = false;
let closeRemoteTerminals: (() => void) | undefined;
let worker: ReturnType<typeof bindHostWorker> | undefined;
// Output appends get their own thread instead of the shared storage queue.
const outputLane = startOutputLane(
  sessionsRoot(),
  (workerData) =>
    new Worker(new URL("./output-lane-worker.mjs", import.meta.url), { workerData }),
);
function failSessionOutput(error: unknown): never {
  // An append failure requires a new epoch. Clients recover from their durable cursor.
  console.error("[Desktop Host] Session output storage unavailable", error);
  process.exit(1);
}
const output = new HostOutput(
  Promise.resolve(outputLane),
  (frames) => {
    for (const frame of frames) {
      const { envelope } = frame;
      worker?.observeSessionCreation(frame);
      notifySessionHistory(index, frame);
      server?.notifyOutput(frame);
      mimiDispatch.observe(envelope);
      taskChanges.sessionEvent(
        envelope.sessionId,
        (envelope.event as { type?: unknown } | undefined)?.type,
      );
    }
    worker?.publish(frames);
  },
  (message, details) => console.warn("[Desktop Host]", message, details),
  (paused) => worker?.pauseOutput(paused),
  failSessionOutput,
);

const runtimePorts = new HostedExternalRuntimePorts(() => output.drain(), historyFence, externalTrust);

const runtimeScopes = new HostedExternalRuntimeScopes(runtimePorts, () => output.drain(), hostRuntimePath.ready);
let runtimeControl: ReturnType<typeof serveExternalRuntimeControl> | undefined;

parent.on("message", ({ data, ports }) => {
  if (stopping) {
    for (const port of ports) port.close();
    return;
  }
  if (!ports.length && isDesktopHostControl(data) && data.type === "health-check") {
    void checkHostHealth(storage, (stage) => {
      if (!stopping)
        parent.postMessage({ type: "health", id: data.id, stage, ...business.health() });
    });
    return;
  }
  if (!ports.length && isDesktopHostControl(data) && data.type === "output-recovery-fence") {
    if (data.held) historyFence.hold(data.sessionId, data.token);
    else historyFence.release(data.sessionId, data.token);
    return;
  }
  if (!ports.length && isRpcRequest(data) && data.method === "host/checkOutputRecoveryFence") {
    const { sessionId, token } = data.params ?? {};
    parent.postMessage({ jsonrpc: "2.0", id: data.id, result: typeof sessionId === "string" &&
      typeof token === "string" && historyFence.owns(sessionId, token) });
    return;
  }
  if (!ports.length && isRpcRequest(data) && data.method === "host/outputRecoveryRegistration") {
    void outputRecoveryRegistration(data.params).then(
      (result) => parent.postMessage({ jsonrpc: "2.0", id: data.id, result }),
      (error) => parent.postMessage({ jsonrpc: "2.0", id: data.id, error: {
        code: -32603,
        message: error instanceof Error ? error.message : "Output recovery registration failed",
      } }),
    );
    return;
  }
  if (!ports.length && isDesktopHostControl(data) && data.type === "runtime-path") {
    hostRuntimePath.install(data.path);
    return;
  }
  if (
    isDesktopHostControl(data) &&
    data.type === "mobile-session-live" &&
    ports.length === 1 &&
    server &&
    sessionReads.liveSource
  ) {
    const port = ports[0];
    const { deviceId, viewerId, hostId } = data;
    let closed = false;
    port.on("close", () => {
      closed = true;
    });
    const mobile = mobileSessionAuthority(deviceId, () => {
      if (closed || stopping) throw new HostRevokedError();
    });
    bindMobileLive(electronPrivatePort(port), hostId, sessionReads.liveSource, (params, refresh) =>
      sessionReads.liveRead({
        ...mobile, ...phoneViews.access(deviceId, viewerId), version: 3, key: viewerId,
      }, params, refresh),
    );
    return;
  }
  if (isDesktopHostControl(data) && data.type === "im-gateway-port" && server && ports.length === 1 && !im) {
    im = bindImGateway(electronPrivatePort(ports[0]));
    return;
  }
  if (isDesktopHostControl(data) && data.type === "mimi-dispatch-port" && server && ports.length === 1) {
    mimiDispatch.bind(electronPrivatePort(ports[0]));
    return;
  }
  if (isDesktopHostControl(data) && data.type === "mimi-tasks-port" && server && ports.length === 1) {
    mimiTasks.bind(electronPrivatePort(ports[0]));
    return;
  }
  if (isDesktopHostControl(data) && data.type === "external-runtime-control-port" && server && ports.length === 1) {
    if (runtimeControl) ports[0].close();
    else {
      const connection = serveExternalRuntimeControl(electronPrivatePort(ports[0]), callbacks =>
      createHostedExternalRuntime(runtimeScopes, callbacks, output, failSessionOutput, historyFence,
        () => new SettingsManager(resolveNoRepoCwd(), "full").getForScope("user").featureFlags ?? {},
        (input) => historyWorker.externalMemoryIndex(input),
        (id,args) => mimiDispatch.requestImmediateDelegation(id,{...args}), runtimeDirectory,
        join(process.argv[2], "..", "mobile-remote", "room-processes"),
        titles,
        {
          external: creation.external.bind(creation), failed: creation.failed, confirmRuntime,
          externalDraft: async (sessionId, inputId, token) =>
            (await storage).request("session-v2/externalDraft", { sessionId, inputId, token }),
        },
        (id, args) => mimiDispatch.readSessions(id, args),
        admitLocalRun,
      ),
      runtimeScopes, {
        list: async () => listBackgroundWorkForUI("task-inbox", {scope: "all"}).filter(entry => entry.canCancel),
        cancel: cancelBackgroundWorkForUI,
        observe: observeBackgroundWorkChange,
      }, sessionReads);
      runtimeControl = connection;
      const retire = () => { if (runtimeControl === connection) runtimeControl = undefined; };
      void connection.closed.then(retire, retire);
    }
    return;
  }
  if (isDesktopHostControl(data) && data.type === "external-runtime-port" && server && ports.length === 1) {
    runtimePorts.bind(data.id, data.sessionId, data.mainRoot, electronPrivatePort(ports[0]));
    return;
  }
  if (
    isDesktopHostControl(data) &&
    data.type === "remote-terminal-port" &&
    server &&
    ports.length === 1
  ) {
    closeRemoteTerminals?.();
    closeRemoteTerminals = bindRemoteTerminals(ports[0]);
    return;
  }
  if (
    isDesktopHostControl(data) &&
    data.type === "remote-services-port" &&
    server &&
    ports.length === 1 &&
    !remote
  ) {
    remote = bindRemoteServices(electronPrivatePort(ports[0]), join(process.argv[2], ".."), {
      creation,
      titles,
      read: roomReads.read,
      decisions: liveDecisions.decisions,
      models: () =>
        runtimeCatalog["external-runtime/models"]({ searchPath: process.env.PATH ?? "" }),
      async beforeTurn(sessionId) {
        if (await sessionArchiveTime(sessionId) !== undefined) throw Error("Room is archived");
      },
      codexRoomLaunch: desktopCodexRoomLaunch(runtimeDirectory),
      claudeRoomLaunch: desktopClaudeRoomLaunch(runtimeDirectory),
      output: (sessionId, event) => {
        void output
          .mutate({ type: "publish", owned: true, sessionId, event })
          .catch((error) => console.warn("[Rooms] Session output publication failed", error));
      },
    });
    return;
  }
  if (
    isDesktopHostControl(data) &&
    data.type === "automation-port" &&
    server &&
    ports.length === 1
  ) {
    hostRuntimePath.whenReady(() => {
      if (stopping) ports[0].close();
      else scheduler.bind(electronPrivatePort(ports[0]), process.env.PATH ?? data.searchPath);
    });
    return;
  }
  if (
    isDesktopHostControl(data) &&
    data.type === "worker-port" &&
    server &&
    ports.length === 1 &&
    !worker
  ) {
    worker = bindHostWorker(ports[0], data, {
      sessionLive: sessionReads.liveSource,
      observeMobileRun: (requestId, id, input) => server!.observeMobileRun(requestId, id, input),
      inputs: sessionReads,
      historyFence,
      runAdmission: runAdmissions,
      runOperations,
      output,
      sessionRegistration: {
        confirmRuntime,
        ...creation.workbench({
          directory: join(historyDirectory, "native-creations"),
          hostId: sessionReadHostId,
          authorize: (scope) => captureSessionWorkspace(scope, true),
        }),
      },
      ...approvals.workerObservers(decisionLog, (error) =>
        console.warn("[Desktop Host] Approval log", error),
      ),
      petProjection: projection,
    });
    void quickChat.service.ready().catch(() => console.warn("[desktop-host] Quick Chat recovery deferred"));
    return;
  }
  if (isDesktopHostControl(data) && data.type === "bind" && server && ports.length === 1) {
    server.bind(data.identity, ports[0]);
    return;
  }
  for (const port of ports) port.close();
  if (ports.length) return;

  if (isDesktopHostControl(data) && data.type === "shutdown") {
    stopping = true;
    taskRefreshPorts.port1.close();
    const closingRuntime = (runtimeControl?.close() ?? Promise.resolve()).finally(() => runtimePorts.close());
    ruleScheduler.coordinator.stop();
    closeRemoteTerminals?.();
    terminals.close();
    runKeys.close();
    directSettings.close();
    pluginEdits.close();
    runOperations.close();
    attention.close();
    business.close();
    // Start Git cancellation before waiting for scheduled work. Wait for both
    // owners even if another service fails to close.
    const closingMarketplace = marketplace.close();
    const closingServices = scheduler.close().then(() =>
      Promise.all([
        index.close(),
        historyWorker.close(),
        skills.close(),
        dreams.close(),
        startupMemory.close(),
        mimiDispatch.close(),
        followUps.close(),
        mimiTasks.close(),
        projection.close(),
        worker?.close(),
        automation.close(),
        remote?.close(),
        im?.close(),
        mediaProtocol.close(),
      ]),
    );
    void Promise.allSettled([closingMarketplace, closingServices, closingRuntime])
      .then((closures) => {
        for (const result of closures) if (result.status === "rejected") throw result.reason;
        return output.drain();
      })
      .finally(async () => {
        await outputLane.close();
        await (await storage).close();
      })
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
    return;
  }
  if (!server) {
    if (!isRpcResponse(data) || data.id !== versionRequestId) return;
    if (data.error || typeof data.result !== "string" || !data.result) {
      throw new Error("Desktop Host could not read the application version from Main");
    }
    server = new DesktopHostServer(
      data.result,
      new Map([
        ...desktopHostMethods(),
        ...taskHostReads(storage),
        ["settings/patch", directSettings.method],
        ...workbenchMemoryEdits(memory, reserveWorkbenchCommit),
        ...workbenchMemoryPromotion(business),
        ...workbenchCatalogEdits(
          storage,
          (options) => catalog.list(options),
          reserveWorkbenchCommit,
        ),
        ...pluginEdits.methods,
        desktopSessionAttachment(sessionReads, (command) => index.readHistory(command)),
        ...approvalLogWorkbench(storage, reserveWorkbenchCommit),
        ...externalRuntimeWorkbench(
          (request, current) => {
            if (!worker) throw Error("External runtime admission unavailable");
            return worker.externalCommand(request, current);
          },
          async (method, params, ctx) => {
            const connection = runtimeControl;
            if (!connection) {
              if (method === "external/interrupt" && params.ifOwned === true)
                return { handled: false };
              if (method === "external/stop") return;
              if (method === "external/yieldGoal") return false;
              throw Error("External runtime unavailable");
            }
            const fence = historyFence.capture(params.sessionId as string);
            const check = () => {
              ctx.assertCurrent();
              if (runtimeControl !== connection) throw Error("External runtime connection changed");
              fence();
            };
            return connection.renderer(
              method,
              params,
              ctx.identity.webContentsId,
              check,
              ctx.sessionProtocol,
              ctx.progress,
            );
          },
          sessionReads.commands,
        ),
        businessRead("external/available", noBusinessArguments, () =>
          runtimeCatalog["external-runtime/available"]({ searchPath: process.env.PATH ?? "" }),
        ),
        externalRuntimeModelRead(
          (options) => catalog.list(options),
          runtimeCatalog["external-runtime/models"],
        ),
        workspaceRuntimeVersionMethod(
          (options) => catalog.list(options),
          runtimeDirectory,
          externalRuntimeEnabled,
          hostRuntimePath.ready,
        ),
        businessRead("mimi/projection", noBusinessArguments, () => projection.snapshot()),
        businessRead("mimi/longTasks", noBusinessArguments, () => mimiTasks.snapshot()),
        businessRead("mimi/workInbox", noBusinessArguments, () =>
          readMimiList(storage, "inboxSnapshot"),
        ),
        businessRead("mimi/recentSessions", parseMimiRecentSessionsParams, (params) =>
          historyWorker.mimiRecentSessions(params),
        ),
        businessRead("mimi/segmentMessages", parseMimiSegmentRange, (range) =>
          segments["mimi/segmentMessages"](range),
        ),
        businessRead("mimi/workMemory", noBusinessArguments, async () => {
          const snapshot = await (
            await storage
          ).request<MimiWorkSnapshot>("mimi/workMemory", { type: "snapshot" });
          if (!snapshot) throw Error("Mimi work memory unavailable");
          return mimiWorkView(snapshot.segments);
        }),
        businessRead("mimi/memories", noBusinessArguments, () =>
          readMimiList(storage, "memoryList"),
        ),
        businessRead("mimi/journal", noBusinessArguments, () =>
          readMimiList(storage, "journalList"),
        ),
        ...terminals.methods,
        ...roomReads.methods,
        ...workbenchRoomMethods(() => {
          if (!remote) throw Error("Room Host unavailable");
          return remote.roomService();
        }),
        ...configurationReads,
        ...memoryReads,
        ...activities.reads,
        ...profileLibrary.reads,
        ...marketplace.reads,
        ...scopedConfigurationReads((options) => catalog.list(options), historyWorker),
        ...workspaceReads((options) => catalog.list(options), reportGitRoot),
        ...ingressMethods(
          async (req, current, beforeDispatch, sent, progress) => {
            const connection = runtimeControl;
            const check = () => {
              beforeDispatch?.();
              current();
              if (connection !== runtimeControl) throw Error("Goal owner changed");
            };
            // goal() declines synchronously; once it takes the call it may act.
            const goal = connection?.goal(req, req.identity.webContentsId, check);
            if (goal !== undefined) sent();
            const reply = await goal;
            if (reply) {
              check();
              if (!isRpcResponse(reply)) throw Error("Invalid external Goal reply");
              if (reply.error) throw new WorkerCommandError(reply.error);
              return reply.result;
            }
            if (!worker) throw new Error("Desktop worker is unavailable");
            return worker.rendererCommand(req, current, beforeDispatch, sent, progress);
          },
          async (id) => {
            if (await hostSessionVisible((options) => catalog.list(options), id)) return "visible";
            try {
              await lstat(join(sessionsRoot(), id));
              return "hidden";
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
              throw error;
            }
          },
          historyFence,
          contextForks(sessionReads, creation, sessionReadHostId),
          sessionReads.commands,
          sessionReads,
          (id, window) => server!.answers(id, window),
        ),
        ["agent/pendingApprovals", approvals.method] as const,
        ...outputMethods(
          (id, since) => output.snapshot(id, since),
          (options) => catalog.list(options),
        ),
      ]),
      () => {
        operations.authorityChanged();
        runOperations.authorityChanged();
      },
      sessionReads,
      runtimeBindings(sessionReadHostId, (options) => catalog.list(options), runtimeDirectory,
        externalRuntimeEnabled, id => runtimeControl?.view(id),
        (id, caller, input) => runtimeControl?.append(id, caller, input) ?? Promise.resolve("stale")),
      (id) => approvals.waiting(id),
    );
    // The Host-owned no-repo root is the unassigned project's only grant. Make
    // it before reporting ready, so a first read waits for it instead of
    // seeing a missing mount as revoked access.
    resolveNoRepoCwd();
    parent.postMessage({ type: "ready" });
    startupMemory.schedule();
    void adoptDelegatedSessions({
      root: sessionsRoot(),
      sessions: new SessionManager(),
      registered: async (id) =>
        !!(await (await storage).request<{ projectId: string | null }>("session-v2/registeredProject", id))?.projectId,
      project: (cwd) =>
        mountedProject(cwd)?.projectId ??
        (getProjectStore().isNoRepoCwd(cwd) ? unassignedSessionProject : undefined),
      register: async (input) => (await storage).request<boolean>("session-v2/register", input),
      adopted: (id, project) =>
        void sessionReadHostId().then((hostId) => directoryService.announce(hostId, project, id)),
    }).catch((error) => console.warn("[Desktop Host] Delegated Session registration failed", error));
    return;
  }

  if (runKeys.receive(data) || pluginEdits.receive(data) || directSettings.receive(data)) return;
  if (
    isRpcRequest(data) &&
    data.method === "host/readOperationWrappedKey" &&
    Object.keys(data.params ?? {}).length === 0
  ) {
    void storage
      .then((db) => db.request<string>("operations/wrappedKey"))
      .then(
        (result) => parent.postMessage({ jsonrpc: "2.0", id: data.id, result }),
        () =>
          parent.postMessage({
            jsonrpc: "2.0",
            id: data.id,
            error: { code: -32603, message: "Operation key unavailable" },
          }),
      );
    return;
  }
  if (data?.type === "withdraw-business" && typeof data.id === "string") {
    business.revoke(data.id, data.timedOut === true);
    return;
  }
  if (isRpcRequest(data) && data.method === "host/business" && typeof data.id === "string") {
    const { id, params } = data;
    void business.run(id, String(params?.method), params?.input).then(
      (result) => {
        if (!stopping) parent.postMessage({ jsonrpc: "2.0", id, result });
      },
      (error) => {
        if (!stopping)
          parent.postMessage({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : "Business operation failed",
            },
          });
      },
    );
    return;
  }
  if (
    isRpcRequest(data) &&
    (isPrivateTaskCommand(data.method) ||
      credentialCommands.includes(data.method as CredentialFileCommand))
  ) {
    const { id, method, params } = data;
    const host = server;
    const invoke = async () => {
      const db = await storage;
      if (credentialCommands.includes(method as CredentialFileCommand)) {
        if (!params?.caller) return db.request(method, { payload: params?.payload });
        if (!isDesktopHostIdentity(params.caller)) throw new Error("Invalid credential caller");
        const reservation = host.reserveDocumentCommit(params.caller);
        try {
          return await db.request(method, { payload: params.payload, permit: reservation.permit });
        } finally {
          reservation.release();
        }
      }
      if (method !== "tasks/intent" || !params?.caller) return db.request(method, params?.payload);
      if (!isDesktopHostIdentity(params.caller)) throw new Error("Invalid task caller");
      const reservation = host.reserveDocumentCommit(params.caller);
      try {
        return await db.request("tasks/commitIntent", {
          intent: params.payload,
          permit: reservation.permit,
        });
      } finally {
        reservation.release();
      }
    };
    void invoke().then(
      (result) => {
        if (!stopping) parent.postMessage({ jsonrpc: "2.0", id, result });
      },
      (error: unknown) => {
        if (!stopping)
          parent.postMessage({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : "Task operation failed",
            },
          });
      },
    );
    return;
  }
  if (isRpcRequest(data) && data.method === "host/workbenchCommand") {
    const { caller, method, params } = data.params ?? {};
    const job =
      isDesktopHostIdentity(caller) &&
      isDesktopAgentMethod(method) &&
      params &&
      typeof params === "object" &&
      !Array.isArray(params)
        ? server.readWorkbenchOutput(caller, params as Record<string, unknown>, method)
        : Promise.reject(new Error("Invalid workbench command"));
    void job.then(
      (result) => {
        if (!stopping) parent.postMessage({ jsonrpc: "2.0", id: data.id, result });
      },
      (error) => {
        if (!stopping)
          parent.postMessage({
            jsonrpc: "2.0",
            id: data.id,
            error:
              error instanceof WorkerCommandError
                ? error.rpcError
                : error instanceof InvalidParams
                  ? { code: -32602, message: error.message }
                  : failedCommand(error, {
                      source: "legacy_host",
                      method: isDesktopAgentMethod(method) ? method : "unknown",
                      requestId: data.id,
                      sessionId: (params as { sessionId?: unknown } | undefined)?.sessionId,
                      ...(isDesktopHostIdentity(caller) && { identity: caller }),
                    }),
          });
      },
    );
    return;
  }
  if (isRpcRequest(data) && data.method === "host/readWorkbenchOutput") {
    const { caller, ...params } = data.params ?? {};
    const job = isDesktopHostIdentity(caller)
      ? server.readWorkbenchOutput(caller, params)
      : Promise.reject(new Error("Invalid workbench identity"));
    void job.then(
      (result) => {
        if (!stopping) parent.postMessage({ jsonrpc: "2.0", id: data.id, result });
      },
      () => {
        if (!stopping)
          parent.postMessage({
            jsonrpc: "2.0",
            id: data.id,
            error: { code: -32003, message: "Output access unavailable" },
          });
      },
    );
    return;
  }
  if (isRpcRequest(data) && data.method === "host/listDiskSessions") {
    // This pipe is private to Main. Renderer methods use the public view normalizer.
    const params = data.params;
    if (!params || typeof params.limit !== "number") {
      parent.postMessage({
        jsonrpc: "2.0",
        id: data.id,
        error: { code: -32602, message: "Invalid params" },
      });
      return;
    }
    void catalog.list({ ...params, limit: params.limit }).then(
      (result) => {
        if (!stopping) parent.postMessage({ jsonrpc: "2.0", id: data.id, result });
      },
      () => {
        if (!stopping)
          parent.postMessage({
            jsonrpc: "2.0",
            id: data.id,
            error: { code: -32603, message: "Session list failed" },
          });
      },
    );
    return;
  }
  if (!isDesktopHostControl(data)) return;
  switch (data.type) {
    case "window-closed":
      terminals.closeWindow(data.webContentsId);
      break;
    case "session-index-changed":
      for (const id of data.ids) {
        sessionReads.liveSource?.invalidate(id);
        void index.changed(id).catch(() => {});
      }
      // Lists trust the directory; the commit is where its facts are proved.
      void directoryService.refresh(data.ids).catch(() => {});
      break;
    case "stream-view":
      server.setStreamView(data.sessionId, data.enabled);
      break;
    case "revoke":
      server.revoke(data.identity);
      break;
    case "owner":
      server.setOwner(data.sessionId, data.webContentsId, data.externalRelease);
      break;
    case "deleting":
      if (data.deleting) approvals.forgetSession(data.sessionId);
      server.setDeleting(data.sessionId, data.deleting);
      catalog.setDeleting(data.sessionId, data.deleting);
      break;
  }
});

parent.postMessage({ jsonrpc: "2.0", id: versionRequestId, method: "app/getVersion" });
