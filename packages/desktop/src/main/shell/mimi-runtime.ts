import { PET_IMMEDIATE_DELEGATION } from "@cjhyy/code-shell-pet/protocol";
import { PET_SESSIONS_READ_ACTION } from "@cjhyy/code-shell-pet/disclosure";
import { nativeMimiProactiveState } from "../desktop-host/mimi-proactive-client.js";
import { nativeMimiConversationRoutes } from "../desktop-host/mimi-conversation-routes-client.js";
import { mimiWindowIpc, trustedMimiWindows } from "./mimi-windows.js";
import type {
  MimiShellOptions,
  NativeMimiHost,
  MimiSegments,
  MimiReportEndpoints,
} from "./mimi-shell-types.js";
import { hydrateMimiWorkMemory } from "./mimi-work-context.js";
import { connectMimiDispatch } from "./mimi-dispatch-adapters.js";
import { startMimiDecisions } from "./mimi-owner-decisions.js";
import { connectMimiTasks, subscribeMimiReports } from "./mimi-reports.js";
import {
  mimiTurnStores,
  connectMimiChatBroadcast,
  type MimiReplyRender,
  PetWorkDelegationHost,
  wirePetNotices,
  type PetNoticeWiring,
  createExternalSessionCatalog,
  wireMimiNoticeTools,
  createPetFollowUpRules,
  judgeNoticeImportance,
  createReplyModels,
  wirePetProactive,
  createSessionOutcomeFanout,
  createSessionOutcomeTap,
  feedSessionOutcomeTap,
  SessionOutcomeDeriver,
  PetImDecisions,
  createReusableSessionResolver,
  type MimiDispatchService,
  createBoundSessionHealth,
  createBoundSessionRunner,
  createSessionBridgeWiring,
  type SessionBridgeWiring,
  createPetExternalReplyModel,
  closePetTasksForArchivedSession,
} from "@cjhyy/code-shell-pet/host";
import { app, BrowserWindow, ipcMain, powerMonitor } from "electron";
import { SettingsManager, SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { AgentBridge, resolveNoRepoCwd } from "../agent-bridge.js";
import { nativeMimiFollowUps } from "../desktop-host/mimi-follow-ups-client.js";
import { registerPetIpc } from "../pet/pet-ipc.js";
import { dirname, join } from "node:path";
import { readImageDataUrl } from "../image-read-service.js";
import { nativeMimiNoticeLedger } from "../desktop-host/mimi-notice-ledger-client.js";
import { currentMimiRuleDocument } from "../desktop-host/mimi-rules-client.js";
import { nativeMimiRecords } from "../desktop-host/mimi-records-client.js";
import { getSessionCwdIndex } from "../session-cwd-index.js";
import { getProjectStore } from "../project-store.js";
import {
  sendExternalSessionProjects,
  watchExternalSessionProjects,
} from "../pet/external-session-visibility.js";
import { createPresenceDetector } from "../pet/pet-presence.js";
import { createPetNoticeControls, type PetNoticeControls } from "../pet/pet-notice-ipc.js";
import { nativeMimiWorkMemory } from "../desktop-host/mimi-work-client.js";
import {
  petMemoryAutoExtractFromSettings,
  petMemoryAutoExtractSettingsPatch,
  focusOrganizeSettingsPatch,
  type FocusOrganizeChange,
} from "@cjhyy/code-shell-pet/browser";
import { createFocusOrganizeSettings } from "../focus/focus-organize-settings.js";
import {
  sessionModelKeyFromSettings,
  persistedWorkbenchModelKey,
  parseExternalRuntimeModelKey,
  isPersistedExternalRuntime,
} from "@cjhyy/code-shell-core/browser/session";
import { resolveExternalRuntimeStartWorkspace } from "../external-runtime-start-workspace.js";
import { admitRunThroughHost, ownerRunFieldsThrough } from "../run-admission-client.js";
import { mimiWorkSubmission } from "../pet/mimi-work-submission.js";
import { mimiDelegatedPermission, mimiExecutionDirectory } from "./mimi-targets.js";
import { injectMobileRunAndAwaitAcceptance } from "@cjhyy/code-shell-server/mobile-remote";
import {
  mimiAttachmentStore,
  mimiExternalApprovals,
  mimiExternalGoals,
  mimiRunAdmission,
} from "./mimi-external-adapters.js";
import { dlog } from "../desktop-logger.js";
import { readSettings } from "../settings-service.js";
import { mimiStartup, startMimiPart } from "./mimi-startup.js";
import { runPetAutoArchive } from "./mimi-archive.js";
/** Native window, IM and worker adapters share one process-wide Mimi lifecycle. */
export function createMimiRuntimeShell(desktopHost: NativeMimiHost) {
  let petStateAggregator: typeof desktopHost.mimiProjection | null = null;
  let reconcileExternalAdapters: (() => Promise<void>) | null = null;
  let petDispatchService: MimiDispatchService | null = null;
  let petRuleScheduler: import("@cjhyy/code-shell-pet/host").RuleSchedulerLifecycle | null = null;
  // The dispatcher exists before its worker and durable stores finish loading.
  // IM delivery shares the same completed initialization boundary as Pet IPC.
  let petRuntimeReady = false;
  let readNotice: ReturnType<typeof wireMimiNoticeTools>["readNotice"] | undefined;
  let petNoticeControls: PetNoticeControls | undefined;
  let petNotices: PetNoticeWiring | null = null;
  let petWorkInboxStore: ReturnType<typeof nativeMimiRecords>["workInbox"] | null = null;
  let petImDecisions: PetImDecisions | null = null;
  let unsubscribePetLongTaskStream: (() => void) | null = null;
  let unsubscribePetReportStream: (() => void) | null = null;
  let disposePetIpc: (() => void) | null = null;
  // Mimi's own Session id, once known: rules and watches never apply to it.
  let mimiSessionId: string | undefined;

  let sessionBridge: SessionBridgeWiring | undefined;
  const subscriptions: Array<() => void> = [];
  const renderMimiReply = (
    baseText: string,
    executions: MimiReplyRender["executions"],
    options: MimiReplyRender["options"],
  ) => desktopHost.callBusiness("mimi/renderReply", { baseText, executions, options });

  let retry: (() => Promise<void>) | undefined;
  let rulesRequested = false;
  function resume() {
    if (!petRuntimeReady)
      void retry?.().catch((error) =>
        dlog("main", "pet.initialization.failed", { error: String(error) }),
      );
  }
  function start(
    bridge: AgentBridge,
    loadRenderer: () => void,
    options: MimiShellOptions,
    ready: () => void,
  ) {
    const {
      externalRuntime,
      imGatewayService,
      nativeMimiScheduler,
      mobileOrchestrator,
      mainWindows,
      appRendererNavigation,
      publishGatewayControlEvent,
      listAllDiskSessions,
      archiveDiskSession,
      inspectKnownReplyAttachments,
    } = options;
    const mimiRecords = nativeMimiRecords(
      desktopHost.callBusiness,
      desktopHost.mimiRecordListeners,
    );
    const petMetadata = mimiRecords.metadata;
    const sessionStore = new SessionManager();
    const directory = mimiExecutionDirectory(
      desktopHost,
      sessionStore,
      () => mobileOrchestrator.projectList(),
      resolveNoRepoCwd(),
    );
    const admitRun = admitRunThroughHost(desktopHost.callBusiness);
    const ownerRunFields = ownerRunFieldsThrough(admitRun);
    const imExternalSubmissions = mimiWorkSubmission({
      admitRun,
      initialContext: (sessionId) =>
        desktopHost.callBusiness("transcripts/context", { sessionId, kind: "handoff" }),
      control: () => externalRuntime.control,
      mirror: externalRuntime.mirror,
      sessions: sessionStore,
      resolveStartWorkspace: (sessionId, cwd) =>
        resolveExternalRuntimeStartWorkspace(sessionId, cwd, { sessions: sessionStore }),
      ownerWindow: (sessionId) => {
        const owner = bridge.panelOwnerWebContentsId(sessionId);
        return trustedMimiWindows(mainWindows, appRendererNavigation).find(
          (window) =>
            !window.isDestroyed() && (owner === undefined || window.webContents.id === owner),
        );
      },
    });
    const petWorkDelegationHost = new PetWorkDelegationHost({
      admitRun: mimiRunAdmission(admitRun),
      injectRun: injectMobileRunAndAwaitAcceptance,
      attachments: mimiAttachmentStore,
      directory,
      bridge,
      noWorkspaceCwd: resolveNoRepoCwd(),
      external: {
        modelKey: async ({ sessionId, cwd, reused }) => {
          const state = sessionStore.readSessionState(sessionId);
          if (reused || state) {
            if (
              !reused ||
              !state ||
              state.sessionId !== sessionId ||
              state.origin !== "desktop" ||
              (state.kind !== undefined && state.kind !== "work") ||
              state.archivedAt !== undefined ||
              (state.workspace?.root ?? state.cwd) !== cwd
            )
              throw new Error("原工作会话不可用，未创建替代会话。");
            const model = persistedWorkbenchModelKey(state);
            if (isPersistedExternalRuntime(state)) {
              if (
                !model ||
                state.modelConnectionId ||
                parseExternalRuntimeModelKey(model)?.kind !== state.provider
              )
                throw new Error("外部会话模型不可用，未切换到 API 模型。");
              return model;
            }
            if (state.modelConnectionId && !model) throw Error("原会话的模型连接无法核验。");
            return model;
          }
          return sessionModelKeyFromSettings(new SettingsManager(cwd, "full").get());
        },
        run: imExternalSubmissions.run,
      },
      // Read per launch: a settings change applies to the next delegation. Like
      // the composer, a trusted project's default mode overrides the user's; an
      // unreadable settings file falls back to asking.
      permissionMode: async ({ cwd }) => {
        try {
          return await mimiDelegatedPermission(cwd);
        } catch {
          return "default";
        }
      },
      resolveSessionCwd: async (sessionId, workspacePath) => {
        const authority = await resolveExternalRuntimeStartWorkspace(
          sessionId,
          workspacePath ?? resolveNoRepoCwd(),
          { sessions: sessionStore },
        );
        const entry = await getSessionCwdIndex().refresh(sessionId);
        authority.assertStartAuthority();
        return entry?.status === "confirmed" && (entry.workspaceRoot ?? entry.cwd) === authority.cwd
          ? authority.cwd
          : undefined;
      },
      channelLabel: (channel) =>
        imGatewayService.ownerChannels().find((entry) => entry.id === channel)?.label,
    });
    const petWorkMemory = nativeMimiWorkMemory(desktopHost.callBusiness);
    const aggregator = desktopHost.mimiProjection;
    petStateAggregator = aggregator;
    const reconcileSources = () =>
      sendExternalSessionProjects(
        () => mobileOrchestrator.projectList(),
        (projectCwds) => aggregator.sources(projectCwds),
      );
    reconcileExternalAdapters = reconcileSources;
    subscriptions.push(
      watchExternalSessionProjects(
        (listener) => getProjectStore().onChanged(listener),
        desktopHost.projectRegistryListeners,
        reconcileSources,
        () => dlog("main", "pet.external.projects_failed", {}),
      ),
    );

    // The topic-segment controller is created inside petInitialization once the
    // durable pet session id is known; until then the dispatch service holds a
    // stable wrapper that no-ops (beginTurn → undefined; closure → nothing).
    const segments: MimiSegments = { controller: null, closure: null };
    const longTaskStore = desktopHost.mimiTasks;
    // The one interpreter of Session streams (see createSessionOutcomeTap below);
    // the bound-Session bridge reads its outcomes from `sessionOutcomes`.
    const sessionOutcomeDeriver = new SessionOutcomeDeriver();
    const sessionOutcomes = createSessionOutcomeFanout();
    // Desktop external-runtime Sessions (Codex / Claude Code run here in Main).
    const externalSessions = createExternalSessionCatalog({
      runtime: () => externalRuntime.mirror,
      readState: (id) => sessionStore.readSessionState(id),
    });
    // One of Mimi's files that cannot be read costs what it holds, never the
    // rest of her startup (the menu and every automation wait for that).
    const lifecycle = new AbortController();
    subscriptions.push(() => lifecycle.abort());
    const partFailed = (part: string) => (error: unknown) =>
      dlog("main", "pet.start.part_failed", { part, error: String(error) });
    void startMimiPart(
      async () => {
        const metadata = await petMetadata.ensure();
        mimiSessionId = metadata.petSessionId;
        bridge.setMimiSession(mimiSessionId);
        desktopHost.setStreamView(mimiSessionId, true);
      },
      lifecycle.signal,
      partFailed("identity"),
    );
    const noticeModelCwd = resolveNoRepoCwd();
    const externalNoticeModel = createPetExternalReplyModel({
      service: () => externalRuntime.control,
      cwd: noticeModelCwd,
    });
    const notices = wirePetNotices({
      judgeImportance: (notice) =>
        judgeNoticeImportance(notice, () =>
          createReplyModels(noticeModelCwd, {
            maxTokens: 80,
            external: externalNoticeModel,
            accounting: {
              sessionsRootDir: sessionsRoot(),
              sessionId: () => mimiSessionId,
              purpose: "pet_notice_importance",
            },
          }),
        ),
      rules: desktopHost.mimiRules,
      ledger: nativeMimiNoticeLedger(desktopHost.callBusiness),
      userDataDir: app.getPath("userData"),
      isMimiSession: (sessionId) => sessionId === mimiSessionId,
      bridge,
      projection: aggregator,
      attention: desktopHost.mimiAttention,
      longTasks: longTaskStore,
      sessionRoutes: () => sessionBridge?.routes,
      gateway: imGatewayService,
      outbox: {
        publish: (event, owner) => imGatewayService.publish(event, owner),
        revoke: (deliveryKey) => imGatewayService.revoke(deliveryKey),
        state: (deliveryKey) => imGatewayService.deliveryState(deliveryKey),
      },
      notifyPhone: (kind, id) => options.mobileRemote.notifyPairedPhones(kind, id),
      notifyDesktop: async (input) => options.notifier()?.notify(input),
      readSettings: () => new SettingsManager(resolveNoRepoCwd(), "full").getForScope("user"),
      presence: {
        getSystemIdleTimeSec: () => powerMonitor.getSystemIdleTime(),
        hasFocusedWindow: () => BrowserWindow.getFocusedWindow() !== null,
        createDetector: createPresenceDetector,
      },
      powerEvents: powerMonitor,
      focusEvents: app,
      hasLiveWorker: () => bridge?.hasLiveWorker() ?? false,
      externalSessions,
      externalGoals: mimiExternalGoals({
        call: desktopHost.callBusiness,
        isLive: (id) => externalSessions.isLive(id),
        isRunning: (id) => externalRuntime.mirror.isSessionRunning(id),
      }),
      externalApprovals: mimiExternalApprovals({
        approvals: () => externalRuntime.approvals,
        subscribe: (listener) => externalRuntime.subscribeApprovals(listener),
      }),
      onWorkerLost: (keep) => sessionOutcomeDeriver.reset(keep),
      lastUserMessageId: (sessionId) =>
        desktopHost.callBusiness("transcripts/context", { sessionId, kind: "lastUserMessageId" }),
      // Every IM notice is a row of Mimi's chat, and its delivery is written back there.
      chat: {
        notice: async (id, text, delivery) => {
          const added = await desktopHost.callBusiness("mimi/chat.append", {
            entries: [{ id, who: "mimi", kind: "notice", text, delivery }],
          });
          // Already a row (a resend): only its delivery moves.
          if (!added.lines.length)
            await desktopHost.callBusiness("mimi/chat.update", { id, patch: { delivery } });
        },
        setDelivery: (id, delivery) =>
          desktopHost.callBusiness("mimi/chat.update", { id, patch: { delivery } }),
        result: (key, update) => desktopHost.callBusiness("mimi/chat.delivery", { key, update }),
      },
    });
    petNotices = notices;
    const writePetNotificationSettings = async (notifications: Record<string, unknown>) => {
      await desktopHost.callBusiness(
        "settings/patch",
        {
          scope: "user",
          patch: { pet: { notifications } },
        },
        currentMimiRuleDocument(),
      );
    };
    // `pet.focus.organize`, kept briefly like the notices' settings (unreadable
    // reads as the defaults, as theirs does); written like them. Any settings
    // change main hears of drops the kept read, and so does every write here.
    const focusSettings = createFocusOrganizeSettings({
      readSettings: () =>
        new SettingsManager(resolveNoRepoCwd(), "full").getRawForScope("user", undefined, {
          strict: true,
        }),
      now: Date.now,
      log: (event, data) => dlog("main", event, data),
    });
    notices.onSettingsChange(focusSettings.changed);
    const readFocusOrganize = focusSettings.read;
    const writeFocusOrganize = async (change: FocusOrganizeChange) => {
      try {
        await desktopHost.callBusiness(
          "settings/patch",
          { scope: "user", patch: focusOrganizeSettingsPatch(change) },
          currentMimiRuleDocument(),
        );
      } finally {
        // The caller reads back at once, before the host's change notice lands.
        focusSettings.changed();
      }
    };
    // Mimi's Notices / Triggers / ManageTrigger / NotificationSettings (design §4.7) and Focus.
    const mimiNoticeTools = wireMimiNoticeTools({
      bridge,
      isMimiSession: (sessionId) => sessionId === mimiSessionId,
      ledger: notices.ledger,
      listMemories: mimiRecords.interactive.list,
      queryTasks: (query) => longTaskStore.query(query),
      focusRead: (call) => desktopHost.callBusiness("focus/log", call) as never,
      controls: () => petNoticeControls,
      noticeActions: () => {
        const decisions = petImDecisions;
        return decisions
          ? {
              noticeState: async (origin) =>
                origin.kind === "im" ? decisions.noticeState(origin) : { open: [], answered: [] },
              actOnNotice: (request) => decisions.actOnNotice(request),
            }
          : undefined;
      },
      settingsView: notices.settingsView,
      writeNotificationSettings: writePetNotificationSettings,
      channels: () => imGatewayService.ownerChannels(),
      sessionTitle: notices.sessionTitle,
      isOwnerConversation: (channel, target) =>
        imGatewayService.isOwnerConversation(channel, target),
    });
    readNotice = mimiNoticeTools.readNotice;
    const petWorkInbox = mimiRecords.workInbox;
    petWorkInboxStore = petWorkInbox;
    const turnStores = mimiTurnStores((command) =>
      desktopHost.callBusiness("mimi/turnStorage", command),
    );
    // Built inside petInitialization once the durable pet session id is known.

    const reports: MimiReportEndpoints = {
      get dispatcher() {
        return petDispatchService;
      },
      chat: (entries) => desktopHost.callBusiness("mimi/chat.append", { entries }),
      chatUpdate: (id, patch) => desktopHost.callBusiness("mimi/chat.update", { id, patch }),
      render: renderMimiReply,
    };
    const currentSession = () => mimiSessionId;
    const longTaskCoordinator = connectMimiTasks({
      longTaskStore,
      bridge,
      imExternalSubmissions,
      options,
      petWorkDelegationHost,
      notices,
      reports,
      segments,
    });
    petImDecisions = startMimiDecisions({
      retryInput: (sessionId, messageId) =>
        desktopHost.callBusiness("transcripts/retryInput", { sessionId, messageId }),
      submitExternal: imExternalSubmissions.runBound,
      ownerRunFields,
      options,
      bridge,
      notices,
      longTaskStore,
      aggregator,
      longTaskCoordinator,
      currentSession,
      callBusiness: desktopHost.callBusiness,
      readChat: (input) => desktopHost.callBusiness("mimi/chat.read", input),
    });
    // One interpretation of each Session event, handed to the long task and
    // the notice rules (see createSessionOutcomeTap). Which of them reports a
    // run is decided by the delivery plan, not by who hears of it first.
    const observeSessionOutcome = createSessionOutcomeTap(
      {
        coordinator: (sessionId, event, outcomes) =>
          void longTaskCoordinator
            .observeSessionEvent(sessionId, event, outcomes)
            .catch((error) => dlog("main", "pet.longTask.stream.failed", { error: String(error) })),
        watcher: (sessionId, outcomes) => notices.observeSessionOutcomes(sessionId, outcomes),
        stream: (sessionId, event, outcomes) => {
          notices.sessionEvent(sessionId, event);
          sessionOutcomes.emit(sessionId, event, outcomes);
        },
      },
      sessionOutcomeDeriver,
    );
    // Native worker lines and desktop external runtimes (owner window or not).
    unsubscribePetLongTaskStream = feedSessionOutcomeTap({
      sources: bridge,
      observe: observeSessionOutcome,
      deriver: sessionOutcomeDeriver,
      runtimeEnded: notices.externalRuntimeEnded,
    });
    // One root for both the Sessions disclosure tool and the resume resolver,
    // so the directory Mimi reads and the one selectors resolve against can
    // never drift apart.
    const petSessionsRootDir = sessionsRoot();
    // Briefs, the heartbeat and the daily Focus organize are system schedule rules on the
    // same scheduler, which starts only after Mimi has (`startRules`).
    const { focusOrganizer } = options;
    const petProactive = wirePetProactive({
      notices,
      focusOrganize: readFocusOrganize,
      organizeFocus: (trigger) => focusOrganizer.start(trigger),
      state: nativeMimiProactiveState(desktopHost.callBusiness),
      cwd: resolveNoRepoCwd(),
      accounting: {
        sessionsRootDir: petSessionsRootDir,
        sessionId: () => mimiSessionId,
        purpose: "pet_brief",
      },
      externalReplyModel: externalNoticeModel,
      tasks: async () => (await notices.longTasks.getSnapshot()).tasks,
      projection: () => aggregator.getSnapshot(),
      summariesFile: join(app.getPath("userData"), "pet", "summaries.json"),
      recentExternal: (sinceDays) => desktopHost.callBusiness("mimi/recentSessions", { sinceDays }),
      // A brief that went out by IM (or as a notification) is also a row of
      // Mimi's chat, so the desktop and phone show what the owner was sent.
      showInChat: async ({ key, text }) => {
        await desktopHost.callBusiness("mimi/chat.append", {
          entries: [{ id: key, who: "mimi", kind: "notice", text }],
        });
      },
      log: (event, data) => dlog("main", event, data),
    });
    // Follow-ups are schedule rules; the old follow-ups.json is deleted, not migrated.
    subscriptions.push(() => petProactive.dispose());
    subscriptions.push(
      connectMimiChatBroadcast(desktopHost.mimiChatListeners, {
        windows: options.windows,
        phones: options.mobileRemote,
      }),
    );
    const followUpRuntime = createPetFollowUpRules({
      fireSystem: () => petProactive.fire,
      rules: notices.ruleStore,
      makeScheduler: (fire) => nativeMimiScheduler.configure(fire),
      sessions: () => aggregator.getSnapshot().sessions,
      makeViews: (registered) => nativeMimiFollowUps(desktopHost.callBusiness, registered),
      tasks: longTaskStore,
      longTasks: longTaskCoordinator,
      submitNotice: notices.submitNotice,
      dispatch: () => petDispatchService,
      onError: (error) => dlog("main", "pet.followUp.wake.failed", { error: String(error) }),
      log: (event, data) => dlog("main", event, data),
    });
    const { petFollowUps, followUpHost } = followUpRuntime;
    petRuleScheduler = followUpRuntime.coordinator;
    // Entering a Work Session from a chat: the store, bridge, bind executor
    // and reply delivery are composed in session-bridge-wiring.ts so this
    // root only names the collaborators it already owns.
    const worker = bridge;
    sessionBridge = createSessionBridgeWiring({
      routes: nativeMimiConversationRoutes(desktopHost.callBusiness),
      resolveSelector: createReusableSessionResolver(petSessionsRootDir),
      createRunner: (onTurn) =>
        createBoundSessionRunner(
          worker,
          injectMobileRunAndAwaitAcceptance,
          aggregator,
          onTurn,
          sessionOutcomes,
          {
            queueNative: (input) => desktopHost.callBusiness("session/queueBoundInput", input),
            external: {
              isExternal: imExternalSubmissions.isExternal,
              isRunning: imExternalSubmissions.isRunning,
              run: imExternalSubmissions.runBound,
              stop: imExternalSubmissions.stop,
            },
            ownerRunFields,
          },
        ),
      health: createBoundSessionHealth(aggregator, petSessionsRootDir),
      isOwnerConversation: (channel, target) =>
        imGatewayService.isOwnerConversation(channel, target),
      describeStatus: async (route) => `当前在「${route.sessionTitle}」中。发送 /mimi 可退出。`,
      publish: (event) => publishGatewayControlEvent(event),
      // The conversations a turn's reply goes to come from the delivery plan.
      replyRoutes: (sessionId) => notices.deliveries.replyRoutes(sessionId),
      onDeliveryError: (error, turn) =>
        dlog("main", "pet.session.reply.retry", {
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          error: String(error),
        }),
    });
    // The Host marks this status reported only after durable IM publication.
    imGatewayService.boundInputNotice = sessionBridge.deliverSessionReply;
    subscriptions.push(() => {
      imGatewayService.boundInputNotice = undefined;
    });
    const sessionRoutesReady = sessionBridge.recoverOnStartup().catch(() => undefined);
    petDispatchService = connectMimiDispatch({
      listExecutionTargets: () => directory.options(),
      desktopHost,
      bridge,
      sessionStore,
      options,
      segments,
      followUpRuntime,
      mimiNoticeTools,
      notices,
      aggregator,
      longTaskStore,
      longTaskCoordinator,
      sessionBridge,
    });
    const manager = petDispatchService;
    subscriptions.push(
      bridge.setHostActionHandler(PET_IMMEDIATE_DELEGATION, (id, args) =>
        manager.requestImmediateDelegation(id, args),
      ),
      bridge.setHostActionHandler(PET_SESSIONS_READ_ACTION, (id, args) =>
        manager.readSessions(id, args),
      ),
    );
    unsubscribePetReportStream = subscribeMimiReports({
      bridge,
      reports,
      turnStores,
      notices,
    });
    const petInitialization = mimiStartup(lifecycle.signal, [
      () => Promise.all([followUpRuntime.ready, sessionRoutesReady]),
      () => petProactive.start(),
      () => aggregator.start(),
      reconcileSources,
      () =>
        Promise.all([
          notices.ready,
          // Read here only to be warm: every later call reads what it needs. A
          // failed receipt read still blocks host actions, whose own lookups and
          // claims load the same ledger and fail closed until it is repaired.
          petWorkInbox.load().catch(partFailed("work-inbox")),
          turnStores.receipts.load().catch(partFailed("receipts")),
          startMimiPart(
            async () => {
              await petWorkMemory.load();
              await hydrateMimiWorkMemory({
                bridge,
                desktopHost,
                petWorkMemory,
                mimiRecords,
                segments,
              });
            },
            lifecycle.signal,
            partFailed("work-memory"),
          ),
        ]),
      // Reconcile durable tasks after the projection and work memory are ready.
      () => longTaskCoordinator.start().catch(partFailed("tasks")),
      () => {
        // An archived Session leaves nothing for Mimi to take up.
        subscriptions.push(
          options.onSessionArchived((sessionId) => {
            void closePetTasksForArchivedSession(longTaskCoordinator, sessionId, (taskId, error) =>
              dlog("main", "pet.longTask.archiveClose.failed", { taskId, error: String(error) }),
            ).catch((error) =>
              dlog("main", "pet.longTask.archiveClose.failed", { sessionId, error: String(error) }),
            );
          }),
        );
      },
      () => notices.attention.start(),
      () => {
        // Auto-archive completed work sessions idle for 7+ days, then force a full
        // catalog rebuild. Rationale for the full pass: archiveDiskSession touches
        // state.json → bumps the session's dir mtime → the incremental
        // (mtime high-water) refresh would re-surface it at the front, yet
        // listDiskSessions now default-filters archived rows, so the freshly
        // archived session would be *dropped from the incremental page but never
        // evicted from the held diskSessions Map* — a persistent ghost. A full
        // rebuild repopulates the Map straight from the (archive-filtered)
        // listDiskSessions result, so archived sessions cleanly disappear.
        void runPetAutoArchive(aggregator, options, () =>
          desktopHost.automation.call("list", undefined),
        ).catch((error) => {
          dlog("main", "pet.autoArchive.failed", { error: String(error) });
        });
        petRuntimeReady = petDispatchService !== null;
        ready();
        if (rulesRequested)
          void petRuleScheduler
            ?.start()
            .catch((error) => dlog("main", "pet.rules.start.failed", { error: String(error) }));
      },
    ]);
    retry = petInitialization;
    disposePetIpc = registerPetIpc({
      ipcMain: mimiWindowIpc(
        ipcMain,
        options.windows,
        desktopHost.documentSignal,
        petInitialization,
      ),
      aggregator,
      dispatcher: petDispatchService,
      attention: notices.attention,
      notices: (petNoticeControls = createPetNoticeControls({
        bindings: async () => (await sessionBridge?.routes.all()) ?? [],
        notices,
        ownerChannels: () => imGatewayService.ownerChannels(),
        goals: sessionStore,
        proactive: () => petProactive.status(),
        writeNotificationSettings: writePetNotificationSettings,
        focusOrganize: readFocusOrganize,
        writeFocusOrganize,
        cancelFollowUp: (followUpId, expectedRevision) =>
          followUpHost({ action: "cancel", followUpId, expectedRevision }),
      })),
      workInbox: petWorkInbox,
      // Read-only topic-segment view for the Mimi chat UI. `segments` carries
      // the message-keyed boundary history (keyed by each segment's first-turn
      // client message id); the renderer skips any boundary whose message id is
      // absent from the current transcript.
      workMemory: {
        getActiveSegmentId: () => petWorkMemory.activeSegment()?.id ?? null,
        getSegments: () => petWorkMemory.segmentBoundaries(),
      },
      longTasks: {
        getSnapshot: () => longTaskStore.getSnapshot(),
        control: (request, signal) => longTaskCoordinator.control(request, signal),
        clearTerminal: (signal) => longTaskCoordinator.clearTerminal(signal),
        clearTask: (taskId, signal) => longTaskCoordinator.clearTerminalTask(taskId, signal),
        subscribe: (listener) => longTaskStore.subscribe(listener),
      },
      memories: mimiRecords.interactive,
      recordAuthority: (event) => desktopHost.documentSignal(event as Electron.IpcMainInvokeEvent),
      recordWindows: () => trustedMimiWindows(mainWindows, appRendererNavigation),
      summaries: {
        collect: (signal) => petFollowUps.collect(undefined, signal),
        control: (request, signal) => followUpHost({ ...request }, undefined, signal),
        subscribe: followUpRuntime.subscribe,
      },
      journal: {
        ...mimiRecords.journal,
        readSegmentMessages: async (range) =>
          segments.closure ? segments.closure.readSegmentMessages(range) : [],
      },
      preferences: {
        getAutoExtract: async () =>
          petMemoryAutoExtractFromSettings(await readSettings("user").catch(() => null)),
        setAutoExtract: async (enabled) => {
          await desktopHost.callBusiness("settings/patch", {
            scope: "user",
            patch: petMemoryAutoExtractSettingsPatch(enabled),
          });
          return enabled;
        },
      },
      sessionArchive: {
        archive: async (sessionId) => {
          // By-id archive must not be limited to a page of recent sessions.
          const sessions = await listAllDiskSessions();
          const session = sessions.find(
            (candidate) =>
              candidate.engineSessionId === sessionId && candidate.origin === "desktop",
          );
          if (!session) throw new Error("Session 不存在或不允许归档");
          if (session.archivedAt === undefined) {
            await archiveDiskSession(session.engineSessionId, Date.now());
            await aggregator.refreshCatalog(true, { full: true });
          }
          return { ok: true };
        },
      },
      chat: {
        read: (input) => desktopHost.callBusiness("mimi/chat.read", input),
        // The same folders and file rules Mimi may send from.
        image: async (path) => {
          const [file] = await inspectKnownReplyAttachments([path]).catch(() => []);
          return file ? readImageDataUrl(file.path, { cwd: dirname(file.path) }) : null;
        },
      },
      windows: options.windows,
    });
    const disposePetIpcRoutes = disposePetIpc;
    disposePetIpc = () => {
      readNotice = undefined;
      mimiNoticeTools.dispose();
      disposePetIpcRoutes();
    };
    // The renderer immediately publishes its active session and reads Mimi's
    // state. Register those handlers before loading it; handlers themselves
    // await hydration, so the interface can still load while indexes recover.
    loadRenderer();
    resume();
  }
  function stop() {
    retry = undefined;
    petRuntimeReady = false;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    petStateAggregator?.stop();
    petStateAggregator = null;
    reconcileExternalAdapters = null;
    petDispatchService = null;
    // Native shutdown has already stopped the scheduler while Host was available.
    petRuleScheduler = null;
    petImDecisions?.stop();
    petImDecisions = null;
    unsubscribePetLongTaskStream?.();
    unsubscribePetLongTaskStream = null;
    unsubscribePetReportStream?.();
    unsubscribePetReportStream = null;
    const petNoticeFlush = petNotices?.flush();
    petNotices?.dispose();
    petNotices = null;
    const petWorkInboxFlush = petWorkInboxStore?.flush();
    petWorkInboxStore = null;

    disposePetIpc?.();
    disposePetIpc = null;
    sessionBridge = undefined;
    return [petNoticeFlush, petWorkInboxFlush];
  }

  return {
    start,
    resume,
    stop,
    withdraw() {
      petRuntimeReady = false;
    },
    get projection() {
      return petStateAggregator;
    },
    get dispatcher() {
      return petDispatchService;
    },
    get readNotice() {
      return readNotice;
    },
    get noticeControls() {
      return petRuntimeReady ? petNoticeControls : undefined;
    },
    get notices() {
      return petNotices;
    },
    get decisions() {
      return petImDecisions;
    },
    get sessions() {
      return sessionBridge;
    },
    get ready() {
      return petRuntimeReady && petDispatchService !== null;
    },
    /** Mimi's own Session id; undefined until its metadata has loaded. */
    get sessionId() {
      return mimiSessionId;
    },
    startRules() {
      rulesRequested = true;
      if (petRuntimeReady) return petRuleScheduler?.start();
    },
    async reconcileSources() {
      await reconcileExternalAdapters?.();
    },
  };
}
