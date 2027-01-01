import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { NativeOutputHistoryRecoveryController } from "./app/NativeOutputHistoryRecovery";
import { ChatView, type AttachmentSelection } from "./ChatView";
import { TeamConversation } from "./digital-humans/TeamConversation";
import { BotSidebar } from "./digital-humans/BotSidebar";
import { BotDirectBar, BotDialogs, BotWelcome } from "./digital-humans/BotChat";
import { useBotWorkspace } from "./digital-humans/useBotWorkspace";
import type { DigitalHumanSelection, DigitalHumanProfileEntry } from "./digital-humans/types";
import { TeamWelcome } from "./digital-humans/TeamWelcome";
import { emptyComposerMetadata, type ComposerMetadata } from "./chat/composerMetadata";
import { useProjectRuntimeSelection } from "./projects/useProjectRuntimeSelection";
import { useCloudProjectRuntime } from "./runtime/useCloudProjectRuntime";
import { CloudProjectWorkspace } from "./runtime/CloudProjectWorkspace";
import { Sidebar } from "./app/AppSidebar";
import { ResponsiveSidebar, SIDEBAR_NAVIGATION_ID } from "./app/ResponsiveSidebar";
import { useResponsiveSidebar } from "./app/useResponsiveSidebar";
import { useThemeAudio } from "./app/useThemeAudio";
import { ThemeMusicMiniPlayer } from "./app/ThemeMusicMiniPlayer";
import { PetPage } from "./pet/PetPage";
import { useOptionalPetState } from "./pet/PetStateProvider";
import { PetWorldPane } from "./pet/PetWorldPane";
import { createPetTargetNavigator } from "./pet/createPetTargetNavigator";
import { PetChatHost } from "./pet/PetChatHost";
import { PetSettingsPage } from "./pet/PetSettingsPage";
import { PetMemoryCenterPage } from "./pet/PetMemoryCenterPage";
import { PetPeekHost } from "./pet/PetPeekHost";
import {
  PET_WIDGET_RECEIPTS_KEY,
  initialPetWidgetReceiptState,
  markPetWidgetCompletionsSeen,
  parsePetWidgetReceiptState,
} from "./pet/petWidgetActivity";
import { TopBar } from "./TopBar";
import { WorkspaceWelcome } from "./chat/WorkspaceWelcome";
import { usePetSprite } from "./app/useAppPetSprite";
import { notifyAgentDone } from "./topbar/SessionNoticeBell";
// InspectorPanel removed — tool details now live inline in the chat
// stream's expandable tool cards (no dedicated detail pane).
import { useToast } from "./ui/ToastProvider";
import { useSessionIndices } from "./app/useSessionIndices";
import { useOptionalConfirm } from "./ui/DialogProvider";
import { useT } from "./i18n/I18nProvider";
import { ensureDigitalHumanRequirements } from "./digital-humans/profileRequirements";
import { switchSessionProfileChoice } from "./app/sessionProfileChoiceSwitch";
import { boundExecutionRoute, draftExecutionRoute } from "./app/draftExecutionRoute";
import { startOnBaseFromApp } from "./app/startSessionOnBase";
import { runtimeBasesFromDirectory } from "../shared/profile-runtime-bases";
import { sessionProfileChoice, type SessionProfileChoice } from "./sessionProfileChoice";
import { type ActiveGoal, type ApprovalState, type AskUserAnswerHandler } from "./types";
import {
  unbindWorkspaceProfileEverywhere,
  createSession,
  NO_REPO_KEY,
  bucketKey,
  projectBucketSegment as projectBucketSegmentFor,
  migrateBucketOverride,
  setSessionWorkspaceProfileLocal,
  setSessionProfileChoiceLocal,
} from "./transcripts";
import { resolveAttachmentSessionId } from "./attachmentSession";
import { buildPathAttachment, sha256FromDataUrl, type ImageAttachment } from "./chat/attachments";
import { findAskUserOrigin, findOwnedAskUserOrigin } from "./streamRouting";
import { approvalKey, waitingForYouCount } from "./approvals/approvalRecords";
import { useNowAtDeadlines } from "./approvals/useNowAtDeadlines";
import { usePendingNotices } from "./app/usePendingNotices";
import type { PendingQuestion, QuestionDispatch, QuestionHolders } from "./app/questionCards";
import { EMPTY_MAIN_CHAT, mainChatReducer, type MainChatLocalMap } from "./app/mainChatLocal";
import { useBucketRuntime } from "./app/useBucketRuntime";
import { statusForBucket, type SessionStatus } from "./sessionStatus";
import type { AgentPanelHostRequest, AgentPanelHostResponse } from "../shared/agent-panels";
import type {
  ApprovalRequestEnvelope,
  PetPeek,
  SelectionForkSessionResult,
  SummaryForkSessionResult,
} from "../preload/types";
import {
  loadActiveProjectId,
  saveActiveProjectId,
  unmarkProjectPathRemoved,
  reconcileProjectsFromDiskWithRemap,
  projectLabel,
  trackedProjectFromRegistry,
} from "./projects";
import { type SerialTaskQueue, type QueuedInputState } from "./queuedInput";
import { loadView, saveView, type ViewState } from "./view";
import { useTaskInboxFeature } from "./task-inbox/useTaskInboxFeature";
import { ActivityNavigation, isActivityPage } from "./activity/ActivityNavigation";
import { useOptimizationLabFeature } from "./optimization-lab/useOptimizationLabFeature";
import { PAGE_REGISTRY } from "./pages/PageRegistry";
import { PanelCatalogContext } from "./panels/PanelCatalogContext";
import {
  projectPanelChoices,
  projectPanelPicker,
  projectStartupSettings,
} from "./panels/panelPalette";
import { showStartupSettings } from "./panels/panelLauncherKind";
import { otherPanelTerminals } from "./panels/otherPanelTerminals";
import {
  panelTerminalChoices,
  showPanelPicker,
  showPanelTerminal,
} from "./panels/panelTerminalNavigation";
import { usePanelAppCatalog } from "./app/usePanelAppCatalog";
import { usePanelPreloads } from "./app/usePanelPreloads";
import { usePanelStartup } from "./app/usePanelStartup";
import { CommandPalette, buildCommands } from "./shell/CommandPalette";
import { SessionSearchModal } from "./shell/SessionSearchModal";
import { SearchBar } from "./shell/SearchBar";
import { TrustGate } from "./workspace-trust/TrustGate";
import { loadGitPrefs } from "./gitPrefs";
import {
  fromSettingsPermissionMode,
  settingsPermissionMode,
  type PermissionMode,
} from "./chat/PermissionPill";
import { SessionWriterNotice } from "./app/SessionWriterNotice";
import { finishContextPackage, type ContextPackageCreatedOptions } from "./contextSelection";
import { MAX_HANDOFF_CHARS } from "./externalRuntimeRun";
import { useBackgroundSessions } from "./app/useBackgroundSessions";
import { useSessionCapabilities } from "./app/useSessionCapabilities";
import { composerModelPolicy } from "./chat/composerModelPolicy";
import type { SessionRuntimeCapabilities } from "@cjhyy/code-shell-core/session-v2";
import type { ModelOption } from "./chat/ModelPill";
import {
  botNeedsDesktop,
  isExternalRuntimeModelKey,
  normalizeExternalRuntimeModelKey,
  layeredModelEntries,
  defaultSessionModelKeyFromSettingsLayers,
} from "@cjhyy/code-shell-core/browser/session";
import { catalogModelOptions, type ModelInstance } from "./settings/textConnections";
import type { QuickChatSessionRef } from "./quickChatSession";
import { inheritedMimiModelKey, isPetChatModelKey } from "@cjhyy/code-shell-pet/browser";
import type { SettingsModuleId } from "./settings/SettingsPage";
import {
  agentPanelHostErrorResponse,
  panelAppAgentToolInvocation,
  resolveAgentPanelHostRequest,
  shouldHandleAgentPanelHostRequest,
} from "./panels/AgentPanelHost";
import {
  browserPartitionForBucket,
  EMPTY_ATTACHMENTS,
  parsePanelBucket,
  resolveMainComposerBucket,
  shouldShowPanelDockFallback,
  type ComposerDraftsMap,
} from "./app/appUtils";
import { useBucketOverrides } from "./app/useBucketOverrides";
import { readSummary } from "./app/workbenchInput";
import { toCorePermissionMode } from "./chat/PermissionPill";
import { useGroupRoster } from "./digital-humans/useGroupRoster";
import { captureWorkbenchPort, workbenchClient } from "./session-connection";
import { useWorkbenchRecovery } from "./app/useWorkbenchRecovery";
import { useCloudMatchCount } from "./runtime/useCloudMatchCount";
import { goalFromStatus, useWorkbenchFeed } from "./app/useWorkbenchFeed";
import { workbenchDirectory } from "./workbenchDirectory";
import { useMimiPresence } from "./app/useMimiPresence";
import { useSessionNavigation } from "./app/useSessionNavigation";
import { useNewProjectDialog } from "./projects/NewProjectDialog";
import { useNotificationSessionNavigation } from "./app/useNotificationSessionNavigation";
import { useSessionHistorySync } from "./app/useSessionHistorySync";
import { recentRead } from "./app/composerGlobalReads";
import { useDamagedSettingsNotice } from "./app/useDamagedSettingsNotice";
import {
  profileRoutingForBucket,
  useSessionWorkspaceProfiles,
} from "./app/useSessionWorkspaceProfiles";
import { useHostSubscriptions } from "./app/useHostSubscriptions";
import { goalControls } from "./app/sessionControls";
import { queuedFollowUpProps } from "./app/queuedFollowUpProps";
import { useRunController } from "./app/useRunController";
import { submitAskUserAnswer } from "./app/submitAskUserAnswer";
import { useGoalPendingBuckets } from "./app/useGoalPendingBuckets";
import { usePetMemoryNavigation } from "./app/usePetMemoryNavigation";
import { mimiSettingsBackLabel, useMimiSettingsNavigation } from "./app/useMimiSettingsNavigation";
import { createChatLinkReadHandler } from "./chat/linkResourceIntents";
import { usePanelBuckets } from "./app/usePanelBuckets";
import { useViewTargets } from "./app/useViewTargets";
import {
  createComposerDraftTargets,
  createVoiceDraftTarget,
  pinPendingAttachmentRoot,
  resumePendingAttachmentRoot,
  type PendingAttachmentRoot,
} from "./app/composerDraftTargets";
import {
  createAuthoritySignal,
  prepareAttachmentWhenReady,
  type AuthoritySignal,
} from "./app/attachmentAuthorityWait";
import { useQuickChatImages } from "./chat/useQuickChatImages";
import { AppMainView, AppShell } from "./app/AppShell";
import { WindowTitleBar } from "./app/WindowTitleBar";
import { switchActiveModel } from "./app/switchActiveModel";
import { useWorkbenchModelSelection } from "./app/useWorkbenchModelSelection";
import { useActiveSessionUiAuthority } from "./sessionUiAuthority";
import { readReviewAvailability, useReviewAvailability } from "./panels/useReviewAvailability";
import { buildTeamBriefings, type TeamMemberSlot } from "../shared/digital-human-team-briefing";
import { newTeamLaunchId, resolveTeamView, teamSidebarLabels } from "./digital-humans/teamSessions";
import { useTrackedProjects } from "./app/useTrackedProjects";
import { useProjectRegistrySync } from "./app/useProjectRegistrySync";
import {
  useExternalRuntimeModelCatalog,
  useSelectedExternalRuntimeModel,
  withCurrentModelOption,
} from "./app/useExternalRuntimeModels";
import {
  existingSessionModelRoute,
  moveDesktopModelChoice,
  sessionRowModel,
  type WorkbenchModelRoute,
} from "./app/sessionModelRoute";

// Large, low-frequency pages stay off the chat startup path. Each route keeps
// its own visible loading state through the Suspense boundaries below.
const SettingsPage = React.lazy(() =>
  import("./settings/SettingsPage").then((module) => ({ default: module.SettingsPage })),
);
const CredentialsPage = React.lazy(() =>
  import("./credentials/CredentialsPage").then((module) => ({ default: module.CredentialsPage })),
);
const DigitalHumansView = React.lazy(() =>
  import("./digital-humans/DigitalHumansView").then((module) => ({
    default: module.DigitalHumansView,
  })),
);
const ApprovalsView = React.lazy(() =>
  import("./approvals/ApprovalsView").then((module) => ({ default: module.ApprovalsView })),
);
const AutomationView = React.lazy(() =>
  import("./automation/AutomationView").then((module) => ({ default: module.AutomationView })),
);
const SessionPanelDock = React.lazy(() =>
  import("./app/SessionPanelDock").then((module) => ({ default: module.SessionPanelDock })),
);
// Bucket key for sessions without a project — re-exported from transcripts.
// We use NO_REPO_KEY everywhere instead of a local const so the renderer
// and the persistence layer can't drift apart. `bucketKey`/`projectBucketSegment` are
// imported from transcripts (the single source of truth) so App's map build
// can't drift from Sidebar's row lookup.
const GLOBAL_KEY = NO_REPO_KEY;

function PageLoading({ label }: { label: string }) {
  return (
    <div
      className="flex min-h-40 flex-1 items-center justify-center text-sm text-muted-foreground"
      role="status"
    >
      <span className="mr-2 size-3 animate-pulse rounded-full bg-primary/60" aria-hidden />
      {label}
    </div>
  );
}

function App() {
  useThemeAudio();
  const toast = useToast();
  const confirm = useOptionalConfirm();
  const { t, lang } = useT();
  const dogIcon = usePetSprite();
  const {
    state: petState,
    dispatch: petDispatch,
    surfaceablePendingCount,
    peeks: petPeeks,
    removePeek,
    longTasks: petLongTasks,
    chatModelKey: petChatModelKey,
    setChatModelKey: setPetChatModelKey,
  } = useOptionalPetState();
  // Pet visibility is process-scoped and mirrored by the desktop host.
  const {
    petWidgetVisible,
    mimiPresence,
    presenceError: mimiPresenceError,
    dismissPresenceError: dismissMimiPresenceError,
    setPetWidgetVisibility,
    togglePetWidget,
    changeMimiPresence,
    previewMimi,
    retryMimi,
  } = useMimiPresence();
  // Every conversation's history comes from the Session client. Each keeps only
  // its question cards and Goal control state locally (quick chats included).
  const [mainChat, dispatchMain] = useReducer(mainChatReducer, {} as MainChatLocalMap);
  const [approval, setApproval] = useState<ApprovalState>(null);
  const [approvalQueue, setApprovalQueue] = useState<ApprovalRequestEnvelope[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestion[]>([]);
  const waitingNow = useNowAtDeadlines(approvalQueue, pendingQuestions);
  const pendingNotices = usePendingNotices();
  const waitingForYou = waitingForYouCount(
    approvalQueue,
    pendingQuestions,
    waitingNow,
    pendingNotices.keys,
  );
  const [lifecycle, setLifecycle] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const [profileSwitchBusy, setProfileSwitchBusy] = useState(false);
  const [compactingBuckets, setCompactingBuckets] = useState<Set<string>>(() => new Set());
  const compactingBucketsRef = useRef<Set<string>>(new Set());
  const panelToggleRef = useRef<HTMLButtonElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const [queuedInputs, setQueuedInputs] = useState<QueuedInputState>({});
  // Buckets mid-引导打断: the turn was cancelled and a merged re-send is about
  // to fire on the next busy=false tick. State (not a ref) so `liveTurnActive`
  // re-renders to stay lit across the cancel→re-send gap — without it busy
  // briefly drops to false and the "正在思考…" indicator blinks off, leaving the
  // user unsure anything is still working (interrupt-relay UX, decision #3).
  const [relayingBuckets, setRelayingBuckets] = useState<Set<string>>(() => new Set());
  // Buckets that finished a turn while the user was viewing a different
  // session. Cleared when the user selects the bucket (handleSelectSession).
  // Not persisted — purely a live "did something finish off-screen" hint.
  const [unreadBuckets, setUnreadBuckets] = useState<Set<string>>(() => new Set());
  const [projects, setProjects] = useTrackedProjects();
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() =>
    workbenchDirectory.activeProject === undefined
      ? loadActiveProjectId()
      : workbenchDirectory.activeProject!,
  );
  const [view, setView] = useState<ViewState>(() => loadView((mode) => PAGE_REGISTRY.has(mode)));
  const {
    historyViewIntentRef,
    credentialsInitialTab,
    traceTarget,
    openTrace,
    navigateTo,
    openLinkCredentials,
  } = useViewTargets(view.viewMode, setView);
  // Settings replace the chrome, while the wide-window navigation preference
  // remains independent of the temporary narrow-window drawer.
  const isSettingsPage = view.viewMode === "settings_page" || view.viewMode === "project_config";
  const toggleDesktopSidebar = useCallback(
    () => setView((current) => ({ ...current, sidebarCollapsed: !current.sidebarCollapsed })),
    [],
  );
  const {
    narrow: isNarrowWindow,
    visible: sidebarVisible,
    toggle: toggleSidebar,
    close: closeSidebarDrawer,
    navigate: navigateFromSidebar,
    afterClose: afterSidebarDrawerClose,
  } = useResponsiveSidebar(view.sidebarCollapsed, toggleDesktopSidebar, !isSettingsPage);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [contextSelectionRequest, setContextSelectionRequest] = useState(0);
  const requestContextSelection = useCallback(
    () => setContextSelectionRequest((request) => request + 1),
    [],
  );
  // Stable identity for the memoized chat view; the handler itself reads live state.
  const summaryHandoffsRef = useRef(new Set<string>());
  const summarizeToNewSessionRef = useRef<() => void>(() => {});
  const requestSummaryHandoff = useCallback(() => summarizeToNewSessionRef.current(), []);
  /** Cmd+P / sidebar 搜索 — cross-project session picker (modal). */
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  // The GLOBAL default model — the choice that seeds *new* sessions. Lives in
  // settings.sessionDefaults.model (with defaults.text as legacy/native fallback).
  // Composer changes are session-local;
  // users change this global default explicitly in Settings.
  const [defaultActiveModelKey, setDefaultActiveModelKey] = useState<string | null>(null);
  const [mimiDefaultModelKey, setMimiDefaultModelKey] = useState<string | null>(null);
  const [configuredModelOptions, setConfiguredModelOptions] = useState<ModelOption[]>([]);
  const [defaultPermissionMode, setDefaultPermissionMode] = useState<PermissionMode | null>(null);
  // Provider-agnostic image clarity (low/standard/high) from merged settings;
  // drives renderer-side downscale before send. Undefined = follow default.
  const [imageDetail, setImageDetail] = useState<"low" | "standard" | "high" | undefined>(
    undefined,
  );
  const {
    permissionOverrides,
    setPermissionOverrides,
    modelOverrides,
    setModelOverrides,
    goalOverrides,
    setGoalOverrides,
  } = useBucketOverrides(window.codeshell.mobileRemote?.updatePermissionModes);
  const [settingsRevision, setSettingsRevision] = useState(0);
  const optimizationLabEnabled = useOptimizationLabFeature(settingsRevision, setView);

  const [settingsInitialModule, setSettingsInitialModule] = useState<
    SettingsModuleId | undefined
  >();
  const [settingsNavigation, setSettingsNavigation] = useState(0);
  useEffect(() => {
    const openAccount = () => {
      setSettingsInitialModule("account");
      // SettingsPage consumes its initial module on mount, including when a
      // login prompt is clicked from another module in the already open page.
      setSettingsNavigation((revision) => revision + 1);
      setViewMode("settings_page");
    };
    window.addEventListener("codeshell:open-account-settings", openAccount);
    return () => window.removeEventListener("codeshell:open-account-settings", openAccount);
  }, []);
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set());
  const [revealedSessionIds, setRevealedSessionIds] = useState<Record<string, string>>({});

  const { sessionIndices, archivedPetSessionIds } = useSessionIndices();
  const locallyCreatedSessionIdsRef = useRef<Set<string>>(new Set());
  const [voiceDraft] = useState(createVoiceDraftTarget);
  const pendingAttachmentRootsRef = useRef(new Map<string, PendingAttachmentRoot>());

  /**
   * Create a fresh session on demand (lazy: only when the user actually
   * sends a message). A null `activeSessionId` means "draft state" —
   * chat surface shows the welcome, sidebar shows no row, no empty
   * stub clutters the session list. Caller-owned setState so the new
   * id can be threaded into a follow-up `touchSession` without two
   * back-to-back setSessionIndices calls clobbering each other.
   */
  const ensureActiveSession = (projectId: string | null): string => {
    const active = workbenchDirectory.project(projectId).activeSessionId;
    if (active) return active;
    const { sessionId } = createSession(projectId);
    locallyCreatedSessionIdsRef.current.add(sessionId);
    voiceDraft.move(projectId, sessionId);
    return sessionId;
  };

  const activeProjectBucketSegment = projectBucketSegmentFor(activeProjectId);
  const activeSessionId = sessionIndices[activeProjectBucketSegment]?.activeSessionId ?? null;
  const activeProject = projects.find((project) => project.id === activeProjectId) ?? null;
  const projectRuntime = useProjectRuntimeSelection(activeProjectId);
  const cloudRuntime = useCloudProjectRuntime(projectRuntime.selectedBinding);
  const cloudSelected = projectRuntime.bindingId !== null;
  const visibleSessionIndices = useMemo(
    () =>
      cloudSelected && activeProjectId && cloudRuntime
        ? {
            ...sessionIndices,
            [activeProjectId]: {
              sessions: cloudRuntime.sessions,
              activeSessionId: cloudRuntime.activeSessionId,
            },
          }
        : sessionIndices,
    [cloudSelected, activeProjectId, cloudRuntime, sessionIndices],
  );
  const [pendingNewProject, setPendingNewProject] = useState<string | undefined>(undefined);
  const [noRepoCwd, setNoRepoCwd] = useState<string | null>(null);
  const noRepoCwdRef = useRef<string | null>(null);
  noRepoCwdRef.current = noRepoCwd;
  const { activeSessionSummary, activeEngineSessionId, sessionUiAuthority } =
    useActiveSessionUiAuthority({
      activeProject,
      activeProjectId,
      activeSessionId,
      sessions: sessionIndices[activeProjectBucketSegment]?.sessions ?? [],
      noRepoCwd,
      locallyCreatedSessionIds: locallyCreatedSessionIdsRef,
    });
  const attachmentAuthoritySignalRef = useRef<AuthoritySignal | null>(null);
  attachmentAuthoritySignalRef.current ??= createAuthoritySignal(sessionUiAuthority);
  const attachmentAuthoritySignal = attachmentAuthoritySignalRef.current;
  // Committed (not merely rendered) authority wakes attachments waiting for it.
  useLayoutEffect(() => {
    attachmentAuthoritySignal.publish(sessionUiAuthority);
  }, [attachmentAuthoritySignal, sessionUiAuthority]);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [starterBasesRevision, setStarterBasesRevision] = useState(0);
  const {
    models: externalRuntimeModels,
    removeModel: removeExternalModel,
    failed: externalModelsFailed,
    retry: retryExternalModels,
  } = useExternalRuntimeModelCatalog(
    sessionUiAuthority.configurationAvailable,
    settingsRevision,
    modelPickerOpen,
    starterBasesRevision,
    sessionUiAuthority.configurationTarget,
  );
  // A sidebar click changes the transcript immediately. Give secondary toolbar
  // and repository reads a chance to disappear if the user keeps navigating.
  const [settledSession, setSettledSession] = useState(activeEngineSessionId);
  useEffect(() => {
    if (!activeEngineSessionId) {
      setSettledSession(null);
      return;
    }
    const timer = setTimeout(() => setSettledSession(activeEngineSessionId), 180);
    return () => clearTimeout(timer);
  }, [activeEngineSessionId]);
  const sessionDetailsReady = !activeEngineSessionId || settledSession === activeEngineSessionId;
  const reviewAvailability = useReviewAvailability(
    activeEngineSessionId,
    sessionUiAuthority.rootStatus === "ok" && sessionUiAuthority.workspaceRoot
      ? JSON.stringify([
          activeProject?.path ?? null,
          sessionUiAuthority.mainRootId,
          sessionUiAuthority.workspaceRoot,
          activeProject?.roots,
        ])
      : null,
    sessionDetailsReady && !cloudSelected,
  );
  const modelOptions = useMemo<ModelOption[]>(() => {
    const options: ModelOption[] = [...configuredModelOptions, ...externalRuntimeModels];
    if (defaultActiveModelKey && !options.some((option) => option.key === defaultActiveModelKey)) {
      options.push({
        key: defaultActiveModelKey,
        label: t("settingsX.sessionDefault.unavailable", { model: defaultActiveModelKey }),
        provider: "",
      });
    }
    return options;
  }, [configuredModelOptions, externalRuntimeModels, defaultActiveModelKey, t]);
  // DK-25 starter cards read the very snapshot the model picker shows.
  const starterBases = useMemo(() => runtimeBasesFromDirectory(modelOptions), [modelOptions]);
  const petModelOptions = useMemo(
    () => modelOptions.filter((option) => option.provider !== "" && isPetChatModelKey(option.key)),
    [modelOptions],
  );
  const activeBucket = bucketKey(activeProjectId, activeSessionId);
  const activeBucketRef = useRef(activeBucket);
  activeBucketRef.current = activeBucket;
  const permissionMode = permissionOverrides[activeBucket] ?? defaultPermissionMode;
  const pendingFirstRun =
    activeSessionSummary?.pendingFirstRun === true && !activeSessionSummary.engineSessionId;
  const {
    profiles: sessionWorkspaceProfiles,
    routing: sessionProfileRouting,
    retry: retrySessionProfiles,
  } = useSessionWorkspaceProfiles({
    // A not-yet-run Session's first route needs its list now, not after the
    // navigation debounce meant for secondary reads.
    configurationAvailable:
      (sessionDetailsReady || pendingFirstRun) &&
      !cloudSelected &&
      sessionUiAuthority.configurationAvailable,
    // Settles: a Session authority lookup always resolves to ok or unavailable.
    configurationPending:
      !cloudSelected &&
      (!(sessionDetailsReady || pendingFirstRun) ||
        (sessionUiAuthority.rootStatus === "loading" &&
          "sessionId" in sessionUiAuthority.configurationTarget)),
    configurationTarget: sessionUiAuthority.configurationTarget,
    configurationKey: JSON.stringify([
      sessionUiAuthority.configurationTarget,
      sessionUiAuthority.workspaceRoot,
      sessionUiAuthority.mainRootId,
    ]),
    refreshKey: view.viewMode,
  });
  const localTeam = useMemo(
    () => cloudSelected ? undefined : resolveTeamView(
      activeSessionSummary,
      sessionIndices[activeProjectBucketSegment]?.sessions ?? [],
      sessionWorkspaceProfiles,
    ),
    [cloudSelected, activeSessionSummary, sessionIndices, activeProjectBucketSegment, sessionWorkspaceProfiles],
  );
  const activeProjectSessions = sessionIndices[activeProjectBucketSegment]?.sessions;
  const activeTeam = useGroupRoster(workbenchClient(), localTeam, activeProjectSessions);
  const teamShortcutOrder = useRef<{ projectId: string; ids: string[] } | undefined>(undefined);
  const activeTeamLabels = useMemo(
    () => !cloudSelected && activeProjectSessions
      ? teamSidebarLabels(activeProjectSessions, sessionWorkspaceProfiles)
      : undefined,
    [cloudSelected, activeProjectSessions, sessionWorkspaceProfiles],
  );
  // Opening the model picker is the recovery point after a failed list read
  // (once per opening, so a persistent failure cannot loop).
  const sessionProfilesFailedRef = useRef(false);
  sessionProfilesFailedRef.current = sessionProfileRouting.status === "failed";
  useEffect(() => {
    if (modelPickerOpen && sessionProfilesFailedRef.current) retrySessionProfiles();
  }, [modelPickerOpen, retrySessionProfiles]);
  // Same recovery for a failed runtime model read: the last list stays shown,
  // and opening the picker asks again (once per opening).
  const externalModelsFailedRef = useRef(false);
  externalModelsFailedRef.current = externalModelsFailed;
  useEffect(() => {
    if (modelPickerOpen && externalModelsFailedRef.current) retryExternalModels();
  }, [modelPickerOpen, retryExternalModels]);
  // A bound Session's next-turn model is its Host directory row (with an
  // unconfirmed local pick shown over it), read synchronously from the list.
  const currentWorkbenchModelRoute = (bucket: string): WorkbenchModelRoute => {
    const { projectBucketSegment, projectId, sessionId } = parsePanelBucket(bucket);
    const override = modelOverrides[bucket];
    const summary = sessionId
      ? (
          sessionIndices[projectBucketSegment] ?? workbenchDirectory.project(projectId)
        ).sessions.find((row) => row.id === sessionId)
      : undefined;
    // Not run yet: explicit Session model → effective profile preference → default.
    if (!sessionId || (summary?.pendingFirstRun && !summary.engineSessionId))
      return draftExecutionRoute({
        bucket,
        override,
        fallback: override || defaultActiveModelKey,
        choice: sessionProfileChoice(summary),
        profiles: profileRoutingForBucket(sessionProfileRouting, bucket, activeBucket),
        availableKeys: modelOptions.map((option) => option.key),
        messages: {
          loading: t("misc.app.readingSessionProfiles"),
          failed: t("misc.app.sessionProfilesFailed"),
        },
      });
    if (bucket === activeBucketRef.current && bucket !== activeBucket) return { reason: "loading" };
    // The effort needs this bucket's proven list, never the display list.
    return boundExecutionRoute({
      bucket,
      bound: existingSessionModelRoute(bucket, summary, override),
      override,
      modelSource: summary?.modelSource,
      choice: sessionProfileChoice(summary),
      profiles: profileRoutingForBucket(sessionProfileRouting, bucket, activeBucket),
      availableKeys: modelOptions.map((option) => option.key),
      messages: {
        loading: t("misc.app.readingSessionProfiles"),
        failed: t("misc.app.sessionProfilesFailed"),
      },
    });
  };
  const workbenchModelRouteRef = useRef(currentWorkbenchModelRoute);
  workbenchModelRouteRef.current = currentWorkbenchModelRoute;
  const workbenchModelRoute = useCallback(
    (bucket: string) => workbenchModelRouteRef.current(bucket),
    [],
  );
  const modelRoute = currentWorkbenchModelRoute(activeBucket);
  const routeModelKey = ("key" in modelRoute ? modelRoute.key : modelRoute.held?.key) ?? null;
  const activeModelKey = sessionUiAuthority.configurationAvailable ? routeModelKey : null;
  const pendingModelReconcile = "reason" in modelRoute && modelRoute.reason === "loading";
  const sessionModelError =
    "reason" in modelRoute
      ? ("message" in modelRoute && modelRoute.message) ||
        t(pendingModelReconcile ? "misc.app.readingSessionModel" : "misc.app.reselectSessionModel")
      : undefined;
  const runtimeCapabilities = useSessionCapabilities(
    sessionUiAuthority.configurationTarget, activeModelKey,
    sessionUiAuthority.configurationAvailable && !cloudSelected, settingsRevision,
    activeTeam?.leadSessionId === activeSessionId && !activeTeam?.restored,
  );
  const selectedExternalModel = useSelectedExternalRuntimeModel(
    activeModelKey,
    externalRuntimeModels,
    settingsRevision,
    sessionUiAuthority.configurationAvailable,
    sessionUiAuthority.configurationTarget,
  );
  const composerModelOptions = useMemo(
    () =>
      withCurrentModelOption(modelOptions, activeModelKey, (key, label) => ({
        key,
        label,
        provider: "",
      })),
    [modelOptions, activeModelKey],
  );
  const goalEnabled = goalOverrides[activeBucket] ?? false;
  const busy = busyKeys.has(activeBucket);
  const compacting = compactingBuckets.has(activeBucket);
  const platform = typeof window !== "undefined" ? window.codeshell?.platform : undefined;
  const isMac =
    platform === "darwin" ||
    (!platform && typeof navigator !== "undefined" && /Mac/.test(navigator.platform));
  const [composerDrafts, setComposerDrafts] = useState<ComposerDraftsMap>({});
  const [quickChatSessions, setQuickChatSessions] = useState<Record<string, QuickChatSessionRef>>(
    {},
  );
  const [quickChatDrafts, setQuickChatDrafts] = useState<Record<string, string>>({});
  const quickChatSessionsRef = useRef<Record<string, QuickChatSessionRef>>({});
  quickChatSessionsRef.current = quickChatSessions;
  const {
    attachments: quickChatAttachments,
    setAttachments: setQuickChatAttachments,
    forSession: quickChatImageComposer,
  } = useQuickChatImages(quickChatSessionsRef);
  useEffect(() => {
    // The Session's own model decides, also while its configuration target
    // is still resolving: an external runtime never takes the renderer bucket.
    if (!activeSessionId || sessionModelError || runtimeCapabilities?.handoff !== false) return;
    window.codeshell.registerBrowserSessionBucket({
      sessionId: activeSessionId,
      bucket: activeBucket,
      partition: browserPartitionForBucket(activeBucket),
    });
  }, [activeBucket, runtimeCapabilities?.handoff, activeSessionId, sessionModelError]);
  const composerDraftsRef = useRef(composerDrafts);
  composerDraftsRef.current = composerDrafts;
  const composerDraft = composerDrafts[activeBucket] ?? {
    text: "",
    attachments: EMPTY_ATTACHMENTS,
  };
  const mainComposerBucket = (opts?: {
    bucket?: string;
    continueGoal?: boolean;
    goalReplyKey?: string;
  }) =>
    activeSessionId && parsePanelBucket(activeBucketRef.current).sessionId
      ? (opts?.bucket ?? activeBucket)
      : resolveMainComposerBucket(opts, activeBucket, activeBucketRef.current);
  const setComposerDraftText: React.Dispatch<React.SetStateAction<string>> = (next) => {
    setComposerDrafts((prev) => {
      const targetBucket = mainComposerBucket();
      const current = prev[targetBucket] ?? { text: "", attachments: EMPTY_ATTACHMENTS };
      const text = typeof next === "function" ? next(current.text) : next;
      if (text === current.text && (text || !current.retryClientMessageId)) return prev;
      return {
        ...prev,
        [targetBucket]: {
          ...current,
          text,
          retryClientMessageId: text ? current.retryClientMessageId : undefined,
        },
      };
    });
  };
  const composerTargets = createComposerDraftTargets(activeBucketRef, setComposerDrafts);
  const setComposerDraftAttachments: React.Dispatch<React.SetStateAction<ImageAttachment[]>> = (
    next,
  ) => composerTargets.updateAttachments(activeBucketRef.current, next);
  // A render's ordinary editor callback may never adopt a later live bucket.
  const setComposerMetadata: React.Dispatch<React.SetStateAction<ComposerMetadata>> = (next) =>
    composerTargets.updateMetadata(activeBucket, next);
  // Attach an on-disk image to the composer by absolute path (file-panel add —
  // TODO 2.1). The staged attachment keeps the real path as its name so the
  // chip shows it and the wire payload carries it. Reads bytes via IPC.
  const attachImageByPath = async (absPath: string): Promise<void> => {
    const selection = beginAttachmentSelection();
    const context = await selection?.prepareWhenReady?.();
    if (!selection || !context) return;
    const dataUrl = await window.codeshell.readImageDataUrl(absPath, {
      cwd: context.cwd,
      sessionId: context.sessionId,
    });
    if (!selection.isCurrent()) return;
    if (!dataUrl) {
      window.codeshell.log("attach.path.not_image", { path: absPath });
      return;
    }
    const sha256 = await sha256FromDataUrl(dataUrl).catch(() => undefined);
    if (!selection.isCurrent()) return;
    const modelPath = pathForModel(absPath, context.cwd);
    selection.updateAttachments((cur) => {
      const { attachment } = buildPathAttachment(absPath, dataUrl, cur, {
        path: modelPath,
        relPath: modelPath === absPath ? undefined : modelPath,
        absPath,
        sha256,
        origin: "file-panel",
        sessionId: context.sessionId,
      });
      return attachment ? [...cur, attachment] : cur;
    });
  };
  /**
   * Most-recently-started run's bucket. Soft fallback only — the
   * authoritative per-session routing is engineToBucketRef. We keep this
   * around for the brief window between sending agent/run and receiving
   * the first stream event back (envelopes during that window may carry
   * an empty sessionId for very legacy engines).
   */
  const runningBucketRef = useRef<string | null>(null);
  // Steer entry ids already handed to the engine (so the busy auto-steer effect
  // sends each queued draft exactly once even though it re-fires on every queue
  // change). The item stays VISIBLE in the panel until the engine's
  // steer_injected event confirms it — only then is it removed and shown as a
  // user bubble (insert-time and display-time are decoupled). Cleared per id on
  // confirmation / removal so the set can't grow unbounded.
  const steeredIdsRef = useRef<Set<string>>(new Set());
  // Queued ids already confirmed by steer_injected. React state updates can race
  // with the auto-steer effect's closed-over queuedInputs; keep a ref tombstone
  // so a confirmed draft is never sent again even if an old queue snapshot renders.
  const injectedSteerIdsRef = useRef<Set<string>>(new Set());
  // Monotonic fallback counter for queued-draft ids when crypto.randomUUID is
  // unavailable (older webview). crypto path is the norm.
  const queuedSeqRef = useRef<number>(0);
  // Compatibility path for old main/preload builds that announced a mobile
  // turn without a generated clientMessageId.
  const downgradeRunQueueRef = useRef<SerialTaskQueue>({ tail: Promise.resolve() });
  /**
   * Per-bucket timestamp of when the current turn went busy, so a manual Stop
   * can show "你在 Ns 后停止了" (TODO 2.8). Set when busy flips true, read+cleared
   * on stop / when busy flips false.
   */
  const busySinceRef = useRef<Map<string, number>>(new Map());
  /**
   * Engine sessionId → UI bucket. Populated when send() fires (we use the
   * UI sessionId directly as the engine sessionId — see notes in send())
   * and reinforced when session_started arrives. This is what makes
   * concurrent runs route to the correct tab.
   */
  const engineToBucketRef = useRef<Map<string, string>>(new Map());
  const approvalBucketsRef = useRef<Map<string, string>>(new Map());
  // Live mirror so long-lived event listeners (onApprovalResolved, registered
  // once with a [toast]-only dep) can find a question card by requestId.
  const mainChatRef = useRef(mainChat);
  // Every conversation's question cards.
  const questionHolders: QuestionHolders = mainChat;
  const questionHoldersRef = useRef(questionHolders);
  const dispatchQuestion = useCallback<QuestionDispatch>((action) => dispatchMain(action), []);
  /** Latest local Goal mutation per session bucket. Prevents a slower failed
   *  edit from rolling back a newer pause/edit/delete without letting an
   *  operation in another tab suppress this bucket's reconciliation. */
  const goalMutationSeqRef = useRef<Map<string, number>>(new Map());
  const { goalPendingBuckets, markGoalPending } = useGoalPendingBuckets();
  /**
   * The no-repo sandbox cwd (~/.code-shell/no-repo), fetched once from Main.
   * State feeds the draft authority projection; the ref still serves callbacks
   * that must observe it without waiting for a render.
   */
  /**
   * Mirror of `sessionIndices` for the mount-time stream listener (which
   * closes over stale state). Lets resolveBucket reverse-look-up an engine
   * sessionId in the on-disk indices when the in-memory route table missed —
   * the recovery path after a renderer remount.
   */
  const sessionIndicesRef = useRef(sessionIndices);
  const permissionModeRef = useRef<PermissionMode | null>(permissionMode);
  // A persisted project-config route can outlive a removed project. Fail back
  // to chat instead of leaving a full-page overlay with no project to render.
  useEffect(() => {
    if (view.viewMode !== "project_config" || activeProject) return;
    setView((current) => ({ ...current, viewMode: "chat" }));
  }, [activeProject, view.viewMode]);

  // Deep-link targets are one-shot. Clear them after leaving Settings so the
  // ordinary Settings entry can resume the user's last visited module.
  useEffect(() => {
    if (view.viewMode === "settings_page" || view.viewMode === "project_config") return;
    setSettingsInitialModule(undefined);
  }, [view.viewMode]);

  const panelCatalog = usePanelAppCatalog({
    projectPaths: projects.map((project) => project.path),
    activeProjectPath: activeProject?.path ?? null,
    locale: lang,
  });

  function liveAttachmentEngineSessionId(): string | null {
    const liveBucket = parsePanelBucket(activeBucketRef.current);
    if (!liveBucket.sessionId) return null;
    const sessionId = resolveAttachmentSessionId(
      liveBucket.sessionId,
      sessionIndices[projectBucketSegmentFor(liveBucket.projectId)]?.sessions ??
        workbenchDirectory.project(liveBucket.projectId).sessions,
    );
    return sessionId ?? liveBucket.sessionId;
  }

  function prepareAttachmentSession(): { cwd: string; sessionId: string } | null {
    // The ref is updated synchronously by navigation actions, while the
    // render-time activeProjectId/activeSessionId can lag until React commits.
    // Treat it as the source of truth so a rapid follow-up action cannot attach
    // to the session the user just left.
    const liveBucket = parsePanelBucket(activeBucketRef.current);
    const projectId = liveBucket.projectId;
    // A selection can outlive the render that began it; always judge it by
    // the latest committed authority, never the one captured at pick time.
    const sessionUiAuthority = attachmentAuthoritySignal.current();
    if (liveBucket.sessionId) {
      const engineSessionId = liveAttachmentEngineSessionId() ?? liveBucket.sessionId;
      if (
        !sessionUiAuthority.configurationAvailable ||
        !("sessionId" in sessionUiAuthority.configurationTarget) ||
        sessionUiAuthority.configurationTarget.sessionId !== engineSessionId ||
        !sessionUiAuthority.workspaceRoot
      ) {
        return resumePendingAttachmentRoot({
          pin: pendingAttachmentRootsRef.current.get(liveBucket.sessionId),
          projectId,
          sessionId: liveBucket.sessionId,
          summary: workbenchDirectory
            .project(projectId)
            .sessions.find((candidate) => candidate.id === liveBucket.sessionId),
          locallyCreated: locallyCreatedSessionIdsRef.current.has(liveBucket.sessionId),
          noRepoCwd: noRepoCwdRef.current,
          authority: sessionUiAuthority,
        });
      }
      return { cwd: sessionUiAuthority.workspaceRoot, sessionId: engineSessionId };
    }

    const project = projects.find((candidate) => candidate.id === projectId) ?? null;
    const cwd = project?.path ?? (projectId === null ? noRepoCwdRef.current : null);
    if (!cwd) return null;

    const draftBucket = bucketKey(projectId, null);
    const { sessionId } = createSession(projectId);
    locallyCreatedSessionIdsRef.current.add(sessionId);
    const pin = pinPendingAttachmentRoot(projectId, cwd, noRepoCwdRef.current, sessionUiAuthority);
    if (pin) pendingAttachmentRootsRef.current.set(sessionId, pin);
    const nextBucket = bucketKey(projectId, sessionId);
    voiceDraft.move(projectId, sessionId);
    activeBucketRef.current = nextBucket;

    setComposerDrafts((prev) => {
      const current = prev[draftBucket];
      if (!current) return prev;
      const { [draftBucket]: _drop, ...rest } = prev;
      return { ...rest, [nextBucket]: current };
    });
    setPermissionOverrides((prev) => migrateBucketOverride(prev, draftBucket, nextBucket));
    setGoalOverrides((prev) => migrateBucketOverride(prev, draftBucket, nextBucket));
    moveDesktopModelChoice(draftBucket, nextBucket);
    setModelOverrides((prev) => migrateBucketOverride(prev, draftBucket, nextBucket));
    return { cwd, sessionId };
  }

  // Late async steps of a selection use the newest render's view of sessions.
  const attachmentPrepareRef = useRef({
    prepare: prepareAttachmentSession,
    liveEngineSessionId: liveAttachmentEngineSessionId,
  });
  attachmentPrepareRef.current = {
    prepare: prepareAttachmentSession,
    liveEngineSessionId: liveAttachmentEngineSessionId,
  };

  const beginAttachmentSelection = (): AttachmentSelection | null =>
    composerTargets.beginSelection(
      activeBucket,
      () => attachmentPrepareRef.current.prepare(),
      (isCurrent) =>
        prepareAttachmentWhenReady({
          prepare: () => attachmentPrepareRef.current.prepare(),
          isCurrent,
          liveEngineSessionId: () => attachmentPrepareRef.current.liveEngineSessionId(),
          signal: attachmentAuthoritySignal,
        }),
    );

  const materializeActiveSessionForPanel = (): string | null => {
    const current = parsePanelBucket(activeBucketRef.current);
    if (current.sessionId) return activeBucketRef.current;
    return prepareAttachmentSession() ? activeBucketRef.current : null;
  };

  function pathForModel(absPath: string, cwd: string): string {
    const normalizedPath = absPath.replace(/\\/g, "/");
    const normalizedCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalizedPath === normalizedCwd) return ".";
    if (normalizedPath.startsWith(`${normalizedCwd}/`)) {
      return normalizedPath.slice(normalizedCwd.length + 1);
    }
    return absPath;
  }

  const [draftGitStatus, setDraftGitStatus] = useState<{
    projectId: string;
    clean: boolean;
    needsTrust?: boolean;
  } | null>(null);
  const [trustDecisions, setTrustDecisions] = useState(0);

  /**
   * Per-session sidebar status, keyed by the SAME bucketKey() the Sidebar
   * derives per row (projectBucketSegment::uiSessionId). Priority asking > running > unread.
   *
   * - asking: a pending approval / ask_user envelope is queued for this bucket.
   *   The envelope carries an ENGINE sessionId, so we map it through the exact
   *   same resolveBucket() machinery stream events use (live route table → disk
   *   index reverse-lookup → runningBucket hint). Falls back to activeBucket so
   *   an unattributable approval at least lights up the bucket the user sees.
   * - running: bucket is in busyKeys.
   * - unread: bucket finished a turn off-screen.
   *
   * Iterates every known session across all repo indices so the keys here line
   * up 1:1 with the rows Sidebar renders. NOTE: bucketKey()/projectBucketSegmentFor() must
   * stay byte-identical to Sidebar's per-row key derivation (see Sidebar.tsx).
   */
  const sessionStatusMap = useMemo<Record<string, SessionStatus>>(() => {
    // Build the engineSessionId → bucket reverse index ONCE (O(total-sessions))
    // instead of letting resolveBucket re-scan every repo index per approval.
    // This mirrors resolveBucket's lookup precedence exactly — live route table
    // first, then this reverse index, then the runningBucket hint — but pays the
    // expensive scan a single time. (When the live table is cold after an
    // HMR/remount, every approval would otherwise hit the full reverse scan →
    // O(approvals × total-sessions).)
    const engineToBucketIndex = new Map<string, string>();
    const map: Record<string, SessionStatus> = {};
    for (const [projectBucketSegment, index] of Object.entries(sessionIndices)) {
      const projectId = projectBucketSegment === GLOBAL_KEY ? null : projectBucketSegment;
      for (const s of index.sessions) {
        if (s.engineSessionId && !engineToBucketIndex.has(s.engineSessionId)) {
          engineToBucketIndex.set(s.engineSessionId, bucketKey(projectId, s.id));
        }
      }
    }

    const asking = new Set<string>();
    for (const env of approvalQueue) {
      // Routes are keyed by request identity: another session may reuse the id.
      const routedBucket = approvalBucketsRef.current.get(approvalKey(env));
      if (routedBucket) {
        asking.add(routedBucket);
        continue;
      }
      const sid = env.sessionId ?? "";
      // Replicate resolveBucket order: live table → precomputed reverse index →
      // runningBucket → activeBucket fallback. Same bucket choice, O(1) per item.
      let bucket: string | null = null;
      if (sid) {
        bucket = engineToBucketRef.current.get(sid) ?? engineToBucketIndex.get(sid) ?? null;
      }
      bucket = bucket ?? runningBucketRef.current ?? activeBucketRef.current;
      if (bucket) asking.add(bucket);
    }

    for (const [projectBucketSegment, index] of Object.entries(sessionIndices)) {
      const projectId = projectBucketSegment === GLOBAL_KEY ? null : projectBucketSegment;
      for (const s of index.sessions) {
        const bucket = bucketKey(projectId, s.id);
        const status = statusForBucket(bucket, asking, busyKeys, unreadBuckets);
        if (status) map[bucket] = status;
      }
    }
    return map;
  }, [approvalQueue, sessionIndices, busyKeys, unreadBuckets]);
  const backgroundCounts = useBackgroundSessions(busyKeys);

  useEffect(() => {
    let cancelled = false;
    void window.codeshell
      ?.isWindowFullscreen?.()
      .then((value) => {
        if (!cancelled) setIsFullscreen(Boolean(value));
      })
      .catch(() => undefined);
    const off = window.codeshell?.onWindowFullscreenChange?.((state) => {
      setIsFullscreen(Boolean(state.fullscreen));
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);
  useProjectRegistrySync({
    setProjects,
    setActiveProjectId,
    setPermissionOverrides,
    setModelOverrides,
    setGoalOverrides,
  });
  useEffect(() => {
    saveActiveProjectId(activeProjectId);
  }, [activeProjectId]);
  useEffect(() => {
    saveView(view);
  }, [view]);
  useEffect(() => {
    activeBucketRef.current = activeBucket;
  }, [activeBucket]);
  useEffect(() => {
    mainChatRef.current = mainChat;
    questionHoldersRef.current = questionHolders;
  }, [mainChat, questionHolders]);
  // Fetch the no-repo sandbox cwd once; a no-repo send passes it explicitly.
  useEffect(() => {
    window.codeshell
      .noRepoCwd()
      .then((p) => {
        noRepoCwdRef.current = p;
        setNoRepoCwd(p);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    sessionIndicesRef.current = sessionIndices;
  }, [sessionIndices]);
  useEffect(() => {
    permissionModeRef.current = permissionMode;
  }, [permissionMode]);

  useEffect(() => {
    const refreshSettings = (event: Event): void => {
      setSettingsRevision((n) => n + 1);
      if (event instanceof CustomEvent && event.detail?.workerReloaded) return;
      // The worker holds its own SettingsManager; without an explicit
      // reload it keeps the bootstrap-time snapshot and ignores any
      // edits the user makes via the settings page. Fire-and-forget;
      // a stale reload is harmless (configure() with no model just
      // refreshes the pool from disk).
      void window.codeshell.configure({ reloadModels: true });
      // Config hot-reload layer 2: also push the disk-default config fields
      // (preset / custom & append system prompt / personalization / mcpServers)
      // + settings hooks onto ALREADY-RUNNING sessions, applied at their next
      // turn boundary. Without this, editing personalization/preset/prompts
      // only affected sessions created AFTER the edit. Worker-global (no
      // sessionId) → every live session; in-flight turns are untouched.
      void window.codeshell.configure({ reloadSettings: true });
    };
    window.addEventListener("codeshell:settings-changed", refreshSettings);
    return () => window.removeEventListener("codeshell:settings-changed", refreshSettings);
  }, []);

  // Push Electron-local Git prefs to main on mount and whenever the
  // user edits them. Main needs branchPrefix as a default for worktree
  // creation and autoDelete settings for the periodic cleanup sweep.
  useEffect(() => {
    const push = (): void => {
      void window.codeshell.setGitPrefs?.(loadGitPrefs());
    };
    push();
    window.addEventListener("codeshell:git-prefs-changed", push);
    return () => window.removeEventListener("codeshell:git-prefs-changed", push);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const target = sessionUiAuthority.configurationTarget;
    if (
      activeEngineSessionId ||
      cloudSelected ||
      view.viewMode !== "chat" ||
      !sessionUiAuthority.configurationAvailable ||
      !("projectId" in target)
    ) {
      setDraftGitStatus(null);
      return;
    }
    void window.codeshell
      .getProjectGitStatus(target.projectId)
      .then(({ clean, needsTrust }) => {
        if (!cancelled) setDraftGitStatus({ projectId: target.projectId, clean, needsTrust });
      })
      .catch(() => {
        if (!cancelled) setDraftGitStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeEngineSessionId,
    busy,
    cloudSelected,
    trustDecisions,
    view.viewMode,
    sessionUiAuthority.configurationAvailable,
    sessionUiAuthority.configurationTarget,
  ]);

  // No auto-create here: a null activeSessionId is the legitimate
  // "draft" state. A real session row only appears after the user
  // actually sends a message (see `send` below).

  const { setBusyForKey } = useBucketRuntime({
    busySinceRef,
    setBusyKeys,
  });
  const mainLocal = mainChat[activeBucket] ?? EMPTY_MAIN_CHAT;
  const activeGoal = mainLocal.activeGoal;

  const feed = useWorkbenchFeed({
    search: searchQuery,
    review: reviewAvailability.available,
    sessionId: cloudSelected ? null : activeEngineSessionId,
    projectId: activeProjectId,
    bucket: activeBucket,
    pending: pendingFirstRun,
    setBusyForKey,
    queuedInputs,
    setQueuedInputs,
    steeredIdsRef,
    injectedSteerIdsRef,
    dispatchMain,
    // Codex continues an active Goal when its thread is resumed. Main decides
    // again: a paused, asking or already running Goal is left alone.
    onInterruptedGoal: (sessionId, { goalId, revision }) =>
      void goalControls
        .goalUpdate(sessionId, {
          paused: false,
          interrupted: true,
          expectedGoalId: goalId,
          expectedRevision: revision,
        })
        .catch((error) => {
          const detail = error instanceof Error ? error.message : String(error);
          window.codeshell.log("goal.continue.failed", { sessionId, error: detail });
          toast({ message: t("chat.goal.continueFailed"), detail, variant: "error" });
        }),
  });

  const recovery = useWorkbenchRecovery(
    workbenchClient(),
    pendingFirstRun || cloudSelected ? null : activeEngineSessionId,
    activeProjectId,
    activeSessionId,
    feed.phase,
  );
  // Only the selected v3 view may supply external handoff context.
  const externalHandoffPending =
    !!activeEngineSessionId &&
    !pendingFirstRun &&
    runtimeCapabilities?.handoff === true &&
    (feed.phase === "loading" || feed.phase === "failed");

  const markViewedPetCompletions = useCallback(
    (sessionId?: string): void => {
      const projection = petState.projection;
      if (!projection) return;
      try {
        const current =
          parsePetWidgetReceiptState(localStorage.getItem(PET_WIDGET_RECEIPTS_KEY)) ??
          initialPetWidgetReceiptState(projection);
        const next = markPetWidgetCompletionsSeen(
          current,
          projection,
          petLongTasks,
          sessionId ? new Set([sessionId]) : undefined,
        );
        if (next !== current) {
          localStorage.setItem(PET_WIDGET_RECEIPTS_KEY, JSON.stringify(next));
        }
      } catch {
        // Receipt sync is best-effort; viewing the Session must still succeed.
      }
    },
    [petLongTasks, petState.projection],
  );

  const settlePetPeek = (peek: PetPeek, state: "seen" | "dismissed"): void => {
    removePeek(peek.id);
    void window.codeshell.pet?.markAttentionReceipt?.(peek.receiptKeys, state);
  };

  const handlePetPeekAction = (peek: PetPeek): void => {
    settlePetPeek(peek, "seen");
    if (peek.action.type === "open_session") {
      void handleOpenPetTarget(peek.action.target);
      return;
    }
    petDispatch({ type: "set-overview-focus", focus: "pending" });
    setView((current) => ({
      ...current,
      viewMode: "pet",
      sidebarCollapsed: isNarrowWindow ? current.sidebarCollapsed : false,
    }));
  };

  const openPetPage = useCallback((): void => {
    petDispatch({ type: "set-overview-focus", focus: null });
    setView((current) => ({
      ...current,
      viewMode: "pet",
      sidebarCollapsed: isNarrowWindow ? current.sidebarCollapsed : false,
    }));
  }, [petDispatch, isNarrowWindow]);

  useEffect(() => {
    const pet = window.codeshell.pet;
    if (!pet?.onWidgetOpenOverview) return;
    return pet.onWidgetOpenOverview((target) => {
      if (target && "prompt" in target) {
        // A companion handoff: the user confirms by sending it themselves.
        openPetPage();
        petDispatch({ type: "insert-chat-prompt", draft: target.prompt });
      } else if (target) void handleOpenPetTarget(target);
      else openPetPage();
    });
  }, [openPetPage, petDispatch]);

  const autoCompaction = useHostSubscriptions({
    services: { toast, t, dispatchQuestion },
    routing: {
      engineToBucketRef,
      sessionIndicesRef,
      runningBucketRef,
      injectedSteerIdsRef,
      steeredIdsRef,
      activeBucketRef,
      quickChatSessionsRef,
      questionHoldersRef,
    },
    permissions: { approvalBucketsRef, setApprovalQueue, setApproval, setPendingQuestions },
    sessions: {
      setQueuedInputs,
      setUnreadBuckets,
      setCollapsedProjects,
      setRevealedSessionIds,
    },
    activity: { setBusyForKey, setLifecycle },
  });

  const pendingPermissions = useRef(new Map<string, symbol>());
  const runController = useRunController({
    shell: { t, lang, toast, setView },
    session: {
      activeProjectId,
      activeSessionId,
      activeBucket,
      projects,
      sessionIndices,
      ensureActiveSession,
    },
    preferences: {
      compactAvailable: runtimeCapabilities?.compact,
      pendingPermissions,
      permissionOverrides,
      setPermissionOverrides,
      goalOverrides,
      setGoalOverrides,
      modelOverrides,
      setModelOverrides,
      workbenchModelRoute,
      sessionModelError,
      externalHandoffPending,
    },
    runtime: {
      setBusyForKey,
      runningBucketRef,
      engineToBucketRef,
      noRepoCwdRef,
      quickChatSessionsRef,
      queuedInputs,
      setQueuedInputs,
      busy,
      busyKeys,
      relayingBuckets,
      setRelayingBuckets,
      steeredIdsRef,
      injectedSteerIdsRef,
      downgradeRunQueueRef,
      queuedSeqRef,
      busySinceRef,
      compactingBucketsRef,
      setCompactingBuckets,
    },
    transcript: { mainChat, mainChatRef, dispatchMain },
    approvals: {
      approval,
      approvalQueue,
      setApprovalQueue,
      setApproval,
      approvalBucketsRef,
    },
  });
  const {
    send,
    sendQuickChat,
    queueInput,
    forceSend,
    removeActiveQueuedInput,
    stop,
    resolveEngineSessionIdForBucket,
    compactActiveSession,
    extendGoal,
    decideEnvelope,
    visibleApproval,
    approvalForBucket,
    setViewMode,
  } = runController;
  // A conversation with nothing to show yet: no Session feed, or an empty one.
  const showWelcome = !feed.render;
  const activeQueue = queuedInputs[activeBucket] ?? [];
  const queuedGoalAnswer = activeQueue.find((item) => item.goalReplyKey && !item.unconfirmed && !item.rejected);
  const queuedFollowUps = activeQueue.filter((item) => !item.goalReplyKey || item.unconfirmed || item.rejected);

  const { openPetMemory, leavePetMemory } = usePetMemoryNavigation({ openPetPage, setViewMode });
  const {
    mimiSettingsSection,
    mimiSettingsOrigin,
    selectMimiSettingsSection,
    openMimiSettings,
    leaveMimiSettings,
  } = useMimiSettingsNavigation({
    viewMode: view.viewMode,
    setViewMode,
    openPetPage,
    openSettingsModule: (module) => {
      setSettingsInitialModule(module);
      setViewMode("settings_page");
    },
  });

  const {
    panelByBucket,
    setPanelByBucket,
    updatePanelBucket,
    onRevealConsumed,
    onOpenCliSessionConsumed,
    ensureQuickChatSession,
    restartQuickChatSession,
    setQuickChatDraft,
    setQuickChatAttachmentState,
    activePanelState,
    panelBuckets,
    togglePanel,
    openPanel,
    openSubagent,
    panelWidth,
    beginPanelResize,
    composerSeed,
    composerSeedNonce,
    onComposerSeedConsumed,
    startConversationalAutomation,
    anchors,
    anchorsByBucket,
    removeAnchor,
    updateAnchorComment,
    clearAnchors,
  } = usePanelBuckets({
    sessions: {
      activeBucket,
      activeProjectId,
      activeBucketRef,
      sessionIndices,
      sessionIndicesRef,
      materializeActiveSessionForPanel,
      draftSettingsPending: pendingFirstRun && pendingModelReconcile,
      draftSettings(bucket) {
        const { projectId, sessionId } = parsePanelBucket(bucket);
        const parent = workbenchDirectory.project(projectId).sessions.find((s) => s.id === sessionId);
        if (!parent?.pendingFirstRun || parent.engineSessionId) return;
        const route = workbenchModelRoute(bucket);
        if ("reason" in route) throw Error(route.message ?? t("misc.app.reselectSessionModel"));
        const picked = permissionOverrides[bucket];
        return {
          ...(route.key && { model: route.key }),
          ...(route.effort && { effort: route.effort }),
          ...(picked && { permission: toCorePermissionMode(picked) }),
        };
      },
      appendReviewDraft: composerTargets.appendText,
    },
    quickChat: {
      quickChatSessions,
      setQuickChatSessions,
      setQuickChatDrafts,
      setQuickChatAttachments,
      quickChatSessionsRef,
    },
    controls: {
      gitReviewAvailable: reviewAvailability.available,
      engineToBucketRef,
      resolveEngineSessionIdForBucket,
      forgetLocal: (bucket) => dispatchMain({ type: "forget", bucket }),
      approvalBucketsRef,
      setApprovalQueue,
      setApproval,
      setBusyForKey,
    },
    stream: { runningBucketRef },
    shell: { toast, t, setViewMode },
  });

  const localPanelSessionReady =
    projectRuntime.ready &&
    !cloudSelected &&
    Boolean(activeSessionId && activeSessionSummary) &&
    sessionDetailsReady &&
    !pendingFirstRun;
  // A catalog refresh gates new launches, not navigation to a retained terminal.
  const panelSessionReady =
    localPanelSessionReady && !panelCatalog.loading && !panelCatalog.refreshing;
  const terminalOwners = useRef({ localPanelSessionReady, panelByBucket });
  terminalOwners.current = { localPanelSessionReady, panelByBucket };
  const panelPreloads = usePanelPreloads(
    projects,
    sessionIndices,
    !panelCatalog.loading,
    cloudSelected ? activeProjectId : null,
    resolveEngineSessionIdForBucket,
  );
  const onPanelTrustDecision = usePanelStartup(
    activeProject?.path ?? null,
    activeBucket,
    panelSessionReady && view.viewMode === "chat",
    updatePanelBucket,
    panelCatalog.error,
  );

  useEffect(() => {
    const compatibilityApi = window.codeshell as typeof window.codeshell & {
      onAgentPanelRequest?: (cb: (request: AgentPanelHostRequest) => void) => () => void;
      respondAgentPanelRequest?: (response: AgentPanelHostResponse) => void;
    };
    if (!compatibilityApi.onAgentPanelRequest || !compatibilityApi.respondAgentPanelRequest) {
      return;
    }
    return compatibilityApi.onAgentPanelRequest((request) => {
      const isLocalBucket =
        request.bucket === activeBucket || Boolean(panelByBucket[request.bucket]);
      if (!shouldHandleAgentPanelHostRequest(request, isLocalBucket)) return;
      void (async () => {
        try {
          const { projectId } = parsePanelBucket(request.bucket);
          let cwd: string | null = null;
          let projectPath: string | null = null;
          if (request.sessionId) {
            const authority = await window.codeshell.getSessionWorkspaceAuthority(
              request.sessionId,
            );
            if (authority.rootStatus === "ok") {
              cwd = authority.workspace.root;
              projectPath = authority.mainRoot;
            }
          } else if (projectId) {
            projectPath = projects.find((project) => project.id === projectId)?.path ?? null;
            cwd = projectPath;
          } else {
            cwd = noRepoCwdRef.current;
          }
          const response = await resolveAgentPanelHostRequest(request, {
            availability: {
              projectPath,
              cwd,
              engineSessionId: request.sessionId,
              gitReviewAvailable:
                request.sessionId &&
                cwd &&
                (request.action === "list" || request.panelId === "review")
                  ? (await readReviewAvailability(request.sessionId, cwd)).available
                  : false,
            },
            translate: (key) => t(key as never),
            open: (panelId) => {
              updatePanelBucket(request.bucket, (state) => ({
                ...state,
                open: true,
                requestNonce: state.requestNonce + 1,
                requestKind: panelId,
              }));
            },
            invoke: (panelId, toolName, args) =>
              window.codeshell.invokePanelAppAgentTool(
                panelAppAgentToolInvocation(request, panelId, toolName, args),
              ),
          });
          compatibilityApi.respondAgentPanelRequest?.(response);
        } catch (error) {
          compatibilityApi.respondAgentPanelRequest?.(agentPanelHostErrorResponse(request, error));
        }
      })();
    });
  }, [activeBucket, panelByBucket, projects, t, updatePanelBucket]);

  const {
    handleAddProject: handleAddLocalProject,
    handleRemoveProject,
    handleToggleProject,
    handlePinProject,
    handleRenameProject,
    handleArchiveAllSessions,
    handleNewConversationForProject,
    handleNewConversation,
    handleSelectSession,
    handleRenameSession,
    handlePinSession,
    handleArchiveSession,
    handleRestoreArchivedSession,
    handleDeleteSession,
    handleOpenAutomationRunSession,
    handleOpenAutomationDiskSession,
    handleOpenHistorySession,
  } = useSessionNavigation({
    projects,
    setProjects,
    activeProjectId,
    setActiveProjectId,
    beforeSelectLocalSession: async (projectId) => {
      if (projectId === null) return true;
      try {
        if (projectId === activeProjectId) {
          if (!projectRuntime.ready || projectRuntime.bindingId !== null)
            await projectRuntime.select(null);
        } else
          await window.codeshell.cloudEnvironment.select({
            localProjectId: projectId,
            bindingId: null,
          });
        return true;
      } catch (cause) {
        toast({ message: String(cause), variant: "error" });
        return false;
      }
    },
    sessionIndices,
    setCollapsedProjects,
    setUnreadBuckets,
    setPermissionOverrides,
    setModelOverrides,
    setGoalOverrides,
    panelByBucket,
    setPanelByBucket,
    activeBucketRef,
    setView,
    onOpenTrace: openTrace,
  });

  const [handleAddProject, newProjectDialog] = useNewProjectDialog(handleAddLocalProject, {
    cloudBindings: projectRuntime.bindings,
    sandboxSource:
      !cloudSelected && activeEngineSessionId
        ? {
            sessionId: activeEngineSessionId,
            items: () => {
              const client = workbenchClient();
              return client?.selectedSessionId === activeEngineSessionId
                ? (client.current?.state.items ?? [])
                : [];
            },
          }
        : undefined,
    onOpenCloudProject: async (binding) => {
      await projectRuntime.select(binding.id);
      setViewMode("chat");
    },
  });

  useEffect(() => window.codeshell.onNotificationFallback?.(toast), [toast]);
  useNotificationSessionNavigation({
    selectSession: selectVisibleSession,
    unavailable: (sessionId) =>
      toast({ message: t("misc.toast.sessionUnavailable"), detail: sessionId, variant: "error" }),
  });

  const handleOpenPetTarget = createPetTargetNavigator({
    api: window.codeshell.pet,
    activeBucketRef,
    updatePanelBucket,
    setView,
    isNarrowWindow,
    markViewedPetCompletions,
    openDiskSession: handleOpenAutomationDiskSession,
    openArchivedSessions: () => {
      setSettingsInitialModule("archived");
      setSettingsNavigation((revision) => revision + 1);
      setViewMode("settings_page");
    },
    toast,
    t,
  });
  const { taskInboxEnabled, automationInitialId, petInitialTaskId, onOpenTaskInboxRecord } =
    useTaskInboxFeature({
      settingsRevision,
      setView,
      openHistorySession: (id) => {
        const intent = historyViewIntentRef.current.revision;
        return handleOpenHistorySession(id, () => historyViewIntentRef.current.revision === intent);
      },
      openPetTarget: handleOpenPetTarget,
      petSnapshot: petState.projection,
      openPetPage,
      onOpenTrace: openTrace,
    });

  const { onSessionDeleted } = useSessionHistorySync({
    sessionIndicesRef,
    activeBucketRef,
    setPanelByBucket,
    mainChatRef,
    dispatchMain,
    engineToBucketRef,
    runningBucketRef,
    setBusyForKey,
    setUnreadBuckets,
    setQueuedInputs,
    setComposerDrafts,
  });

  const toggleInspector = useCallback(() => {
    openTrace(activeEngineSessionId ?? undefined);
  }, [activeEngineSessionId, openTrace]);

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (view.viewMode === "settings_page" || view.viewMode === "project_config") return;

      const mod = e.metaKey || e.ctrlKey;
      // Is the user typing into an editable field? Panel-switch hotkeys
      // (esp. ⌃` and ⌘⇧E, which produce/consume printable chars) must not
      // fire while typing, or they'd swallow keystrokes. The app-global
      // ⌘K/⌘P/⌘F palette/search keys deliberately still work from inputs.
      const t = e.target as HTMLElement | null;
      const _typing =
        !!t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.isContentEditable ||
          // xterm's helper textarea / the terminal viewport
          !!t.closest(".xterm"));
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        navigateFromSidebar(() => setPaletteOpen((o) => !o));
      } else if (mod && e.key.toLowerCase() === "p") {
        e.preventDefault();
        navigateFromSidebar(() => setSessionSearchOpen(true));
      } else if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        navigateFromSidebar(() => setSearchOpen(true));
      } else if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleSidebar();
      } else if (mod && e.key >= "1" && e.key <= "9") {
        // Cmd+N — jump to Nth session under active repo.
        const n = parseInt(e.key, 10) - 1;
        const idx = visibleSessionIndices[projectBucketSegmentFor(activeProjectId)];
        const order = !cloudSelected ? teamShortcutOrder.current : undefined;
        // Cmd+1 must land on the row marked ⌘1, never a folded member.
        const target = order && order.projectId === activeProjectId
          ? idx?.sessions.find((s) => s.id === order.ids[n] && !s.archived)
          : idx?.sessions[n];
        if (target) {
          e.preventDefault();
          navigateFromSidebar(() => {
            if (cloudSelected) cloudRuntime?.selectSession(target.id);
            else handleSelectSession(activeProjectId, target.id);
          });
        }
      } else if (e.key === "Escape") {
        if (paletteOpen) setPaletteOpen(false);
        if (searchOpen) setSearchOpen(false);
        if (sessionSearchOpen) setSessionSearchOpen(false);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    paletteOpen,
    searchOpen,
    sessionSearchOpen,
    visibleSessionIndices,
    cloudSelected,
    cloudRuntime,
    activeProjectId,
    view.viewMode,
    toggleSidebar,
    navigateFromSidebar,
  ]);

  useEffect(() => {
    const off = window.codeshell.onMenuEvent((evt, payload) => {
      switch (evt) {
        case "open-recent": {
          const p = payload as { path: string; name: string } | undefined;
          if (!p) return;
          unmarkProjectPathRemoved(p.path);
          const existing = projects.find((project) => project.path === p.path);
          if (existing) setActiveProjectId(existing.id);
          else {
            void window.codeshell.projectRegistry.list().then((registry) => {
              const target = registry
                .map(trackedProjectFromRegistry)
                .find((project) => project.path === p.path);
              if (!target) return;
              setProjects((prev) => reconcileProjectsFromDiskWithRemap(registry, prev).projects);
              setActiveProjectId(target.id);
              void workbenchDirectory.refresh();
            });
          }
          break;
        }
        case "find":
          navigateFromSidebar(() => setSearchOpen(true));
          break;
        case "palette":
          navigateFromSidebar(() => setPaletteOpen(true));
          break;
        case "toggle-sidebar":
          toggleSidebar();
          break;
        case "toggle-inspector":
          navigateFromSidebar(toggleInspector);
          break;
        case "new-window":
          void window.codeshell.newWindow();
          break;
      }
    });
    return off;
  }, [projects, toggleSidebar, toggleInspector, navigateFromSidebar]);

  const [composerFocusRevision, setComposerFocusRevision] = useState(0);
  useEffect(() => {
    const refresh = () => setComposerFocusRevision((revision) => revision + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const composerGlobals = useMemo(
    () => ({
      settings: recentRead(() => window.codeshell.getSettings("user")),
      catalog: recentRead(() => window.codeshell.getModelCatalog()),
    }),
    [settingsRevision, composerFocusRevision],
  );
  const damagedSettings = useDamagedSettingsNotice();
  // Refresh model list + active selection + permission from settings.
  useEffect(() => {
    let cancelled = false;
    const clear = (): void => {
      if (cancelled) return;
      setDefaultActiveModelKey(null);
      setMimiDefaultModelKey(null);
      setDefaultPermissionMode(null);
      setImageDetail(undefined);
      setConfiguredModelOptions([]);
    };
    const refresh = async (): Promise<void> => {
      if (!sessionUiAuthority.configurationAvailable) {
        clear();
        return;
      }
      try {
        let damaged = false;
        const projectS =
          (await window.codeshell
            .getConfigurationSettings(sessionUiAuthority.configurationTarget)
            .catch((error: unknown) => {
              // The engine also runs without a damaged project layer.
              damaged = damagedSettings.report(error);
              if (!damaged) throw error;
              return null;
            })) ?? {};
        if (cancelled) return;
        const [settings, catalog] = await Promise.all([
          composerGlobals.settings(),
          composerGlobals.catalog().catch(() => []),
        ]);
        if (cancelled) return;
        if (!damaged) damagedSettings.reset();
        const userS = settings ?? {};
        const merged: Record<string, unknown> = {
          ...userS,
          ...projectS,
          modelConnections: layeredModelEntries(userS, projectS),
        };
        // Unified catalog (统一模型接入方案 §6): the composer picker lists text
        // `modelConnections` resolved through the catalog — the same store the
        // engine pool keys by instance id. The explicit session preference can
        // also select an external runtime; defaults.text remains the native default.
        const configuredDefault = defaultSessionModelKeyFromSettingsLayers(userS, projectS);
        setDefaultActiveModelKey(
          configuredDefault ? normalizeExternalRuntimeModelKey(configuredDefault) : null,
        );
        const mimiDefault = inheritedMimiModelKey(
          configuredDefault,
          defaultSessionModelKeyFromSettingsLayers(
            { defaults: userS.defaults },
            { defaults: projectS.defaults },
          ),
        );
        setMimiDefaultModelKey(mimiDefault ? normalizeExternalRuntimeModelKey(mimiDefault) : null);
        setDefaultPermissionMode(
          fromSettingsPermissionMode(
            settingsPermissionMode(projectS) ?? settingsPermissionMode(userS),
          ),
        );
        // Image clarity: migrate legacy "original" → "high"; anything else
        // unrecognized → undefined (follow default, no downscale).
        const rawDetail = (merged.images as { detail?: string } | undefined)?.detail;
        const d = rawDetail === "original" ? "high" : rawDetail;
        setImageDetail(d === "low" || d === "standard" || d === "high" ? d : undefined);
        const conns = Array.isArray(merged.modelConnections)
          ? (merged.modelConnections as ModelInstance[])
          : [];
        const baseOpts = catalogModelOptions(conns, catalog);
        setConfiguredModelOptions(baseOpts);

        // Backfill maxContextTokens/supportsVision for connections whose
        // catalog preset omitted them (e.g. OpenRouter dynamic models). Resolve
        // via the main-process model-meta-service (OpenRouter API → hardcoded
        // table → fallback), keyed by the connection's model id. Out-of-band so
        // the initial render doesn't wait on the network; the preset always wins.
        const needsMeta = baseOpts.some(
          (o) => o.maxContextTokens === undefined || o.supportsVision === undefined,
        );
        if (needsMeta) {
          const metaInput = conns
            .filter((c) => c.tag === "text")
            .map((c) => ({ key: c.id, model: c.model }));
          const meta = await window.codeshell.resolveModelMeta(metaInput, []);
          if (cancelled) return;
          const byKey = new Map(meta.map((m) => [m.key, m]));
          setConfiguredModelOptions((prev) =>
            prev.map((o) => {
              const r = byKey.get(o.key);
              if (!r) return o;
              return {
                ...o,
                maxContextTokens: o.maxContextTokens ?? r.maxContextTokens,
                supportsVision: o.supportsVision ?? r.supportsVision,
              };
            }),
          );
        }
      } catch (error) {
        damagedSettings.report(error);
        clear();
      }
    };
    void refresh();
    return () => {
      cancelled = true;
    };
  }, [
    sessionUiAuthority.configurationAvailable,
    sessionUiAuthority.configurationTarget,
    view.viewMode,
    composerGlobals,
  ]);

  useEffect(() => {
    void window.codeshell.setBadgeCount(waitingForYou);
  }, [waitingForYou]);

  const prevBusyRef = useRef(busy);
  useEffect(() => {
    if (prevBusyRef.current && !busy && document.hidden)
      void notifyAgentDone(activeEngineSessionId, {
        title: "code-shell",
        body: activeProject
          ? t("misc.app.notifyDone", { name: activeProject.name })
          : t("misc.app.notifyAgentDone"),
      });
    prevBusyRef.current = busy;
  }, [busy, activeProject]);

  // One delivery per question: the dock and the inline card can both submit it.
  const askUserSubmissionsRef = useRef(new Map<string, Promise<void>>());
  const handleAskUserAnswer: AskUserAnswerHandler = (requestId, answer, skip, owner) => {
    // Route the answer to the session that ORIGINATED the prompt. Another
    // session may reuse the request id, so the card is looked up where it is
    // shown (owner.bucket) and by the session that asked; a caller naming
    // neither is accepted only when exactly one such card exists.
    const origin = findOwnedAskUserOrigin(questionHolders, requestId, owner);
    if (origin === "ambiguous" || !origin) {
      window.codeshell.log("ask_user.answer_unowned", {
        requestId,
        bucket: owner?.bucket ?? null,
        ambiguous: origin === "ambiguous",
      });
      toast({ message: t("msg.ask.ownerUnknown"), variant: "error" });
      return Promise.reject(new Error(t("msg.ask.ownerUnknown")));
    }
    if (origin.answer !== undefined) return Promise.resolve();
    if (origin.expiresAt !== undefined && origin.expiresAt <= Date.now())
      return Promise.reject(new Error(t("msg.ask.timedOut")));
    const originBucket = origin.bucket;
    // Older prompts carry no session: the bucket holding the card names it.
    let engineSessionId = origin.engineSessionId;
    if (!engineSessionId) {
      const sep = originBucket.indexOf("::");
      const uiSessionId = sep > 0 ? originBucket.slice(sep + 2) : null;
      const projectBucketSegment = sep > 0 ? originBucket.slice(0, sep) : null;
      const summary =
        uiSessionId && uiSessionId !== "_none_"
          ? sessionIndices[projectBucketSegment ?? GLOBAL_KEY]?.sessions.find(
              (s) => s.id === uiSessionId,
            )
          : undefined;
      engineSessionId = summary?.engineSessionId ?? uiSessionId ?? undefined;
    }
    const submissionKey = JSON.stringify([originBucket, requestId]);
    const inFlight = askUserSubmissionsRef.current.get(submissionKey);
    if (inFlight) return inFlight;
    const submission = deliverAskUserAnswer(
      origin,
      originBucket,
      engineSessionId,
      requestId,
      answer,
      skip,
    ).finally(() => askUserSubmissionsRef.current.delete(submissionKey));
    askUserSubmissionsRef.current.set(submissionKey, submission);
    return submission;
  };

  const deliverAskUserAnswer = async (
    origin: NonNullable<ReturnType<typeof findAskUserOrigin>>,
    originBucket: string,
    engineSessionId: string | undefined,
    requestId: string,
    answer: string,
    skip?: boolean,
  ): Promise<void> => {
    const isCurrent = runController.captureApprovalFence(originBucket, requestId);
    if (!isCurrent()) return;
    if (!(await submitAskUserAnswer(engineSessionId, requestId, answer, isCurrent, skip))) return;
    dispatchQuestion({
      type: "ask_user_answered",
      // Mark answered in the bucket that actually holds the prompt (found above),
      // not blindly the active bucket — they differ for a background-session ask.
      bucket: originBucket,
      requestId,
      answer,
    });
    // Native Core publishes the accepted decision with its exact route.
    if (origin.source !== "external-runtime") return;
    // The external worker accepted the answer. A mirror notification failure must
    // not turn a successful send into a retry that submits the answer twice.
    void window.codeshell.mobileRemote
      .notifyApprovalResolved({
        requestId,
        sessionId: engineSessionId,
        approved: !skip,
        ...(skip ? {} : { answer }),
      })
      .catch((error) =>
        window.codeshell.log("ask_user.answer_mirror_failed", { requestId, error: String(error) }),
      );
  };

  const saveChoice = async (
    patch: import("@cjhyy/code-shell-core/session-v2").SessionSettingsPatch,
  ) => {
    if (!activeSessionId || pendingFirstRun || cloudSelected) return;
    try {
      const port = captureWorkbenchPort();
      if (!port) return;
      await port.configure(activeSessionId, activeProjectId, patch);
      return true;
    } catch (error) {
      toast({ message: t("misc.session.saveFailed"), detail: String(error), variant: "error" });
      return false;
    }
  };
  const onPermissionChange = (m: PermissionMode): void => {
    if (activeSessionId && !pendingFirstRun && !cloudSelected) {
      const edit = Symbol();
      pendingPermissions.current.set(activeBucket, edit);
      void saveChoice({ permission: toCorePermissionMode(m) }).then((saved) => {
        if (saved && pendingPermissions.current.get(activeBucket) === edit)
          pendingPermissions.current.delete(activeBucket);
      });
    }
    setPermissionOverrides((prev) => ({ ...prev, [activeBucket]: m }));
  };

  const onGoalToggle = (next: boolean): void => {
    setGoalOverrides((prev) => ({ ...prev, [activeBucket]: next }));
    // Convenience coupling (one-shot): enabling Goal defaults the permission
    // pill to 完全访问 so the agent isn't interrupted mid-goal. Only applied
    // when this bucket has no explicit override yet — the user can still
    // dial it back afterward, and we never override a deliberate choice.
    if (next && permissionOverrides[activeBucket] === undefined &&
        runtimeCapabilities?.permissionModes.includes("bypassPermissions")) {
      onPermissionChange("bypass");
    }
  };

  const commitModelChange = (opt: ModelOption, capabilities?: SessionRuntimeCapabilities): boolean => {
    const { error } = composerModelPolicy({
      capabilities, goalActive: !!(goalEnabled || (activeGoal && !activeGoal.paused)), permissionMode,
    });
    if (error && window.codeshell.sessionV3) {
      toast({ message: error === "pending" ? t("misc.app.readingSessionModel") : t(`chat.model.${error}`), variant: "error" });
      return false;
    }
    void switchActiveModel({
      currentModelKey: activeModelKey,
      nextModelKey: opt.key,
      activeBucket,
      activeSessionId,
      hostModelKey: sessionRowModel(activeSessionSummary?.directory),
      setModelOverrides,
      save: saveChoice,
    });
    runController.releaseModelBlockedQueue(activeBucket, opt.key);
    return true;
  };
  const onModelChange = useWorkbenchModelSelection({
    bucket: activeBucket,
    target: sessionUiAuthority.configurationTarget,
    available: sessionUiAuthority.configurationAvailable && !isSettingsPage && !cloudSelected,
    commit: commitModelChange,
    unavailable: (key) => {
      removeExternalModel(key);
      toast({ message: t("chat.model.externalUnavailable"), variant: "error" });
    },
  });

  /**
   * Engine sessionId of the currently-active UI session, or null for a draft
   * (or a session that hasn't bound an engine id yet). Mirrors the lookup in
   * send()/resume — engineSessionId falls back to the UI session id, which is
   * the new normal (UI sessionId == engine sessionId).
   */
  const engineSessionIdForActive = (): string | null => {
    return activeEngineSessionId;
  };

  useEffect(() => {
    // A reloaded window loses its document grant while Mimi is still starting.
    // The next mount publishes its own selection. Never retry a stale window's id.
    let current = true;
    void window.codeshell.pet?.setActiveSession?.(activeEngineSessionId).catch((error) => {
      if (current)
        window.codeshell.log("pet.active_session.update_failed", { error: String(error) });
    });
    return () => {
      current = false;
    };
  }, [activeEngineSessionId]);

  const cloudMatchCount = useCloudMatchCount(cloudSelected ? cloudRuntime : null, searchQuery);

  const sessionTitleForTop = activeSessionSummary?.title ?? null;
  const profileChoiceGenerationsRef = useRef(new Map<string, number>());
  const profileChoiceSessionRef = useRef<string | null>(null);
  profileChoiceSessionRef.current = activeSessionSummary?.id ?? null;
  const handleSessionProfileChoiceChange = useCallback(
    async (choice: SessionProfileChoice): Promise<void> => {
      if (
        !activeProjectId ||
        !activeSessionSummary ||
        !sessionUiAuthority.configurationAvailable ||
        busy ||
        profileSwitchBusy
      )
        return;
      const sessionId = activeSessionSummary.id;
      setProfileSwitchBusy(true);
      try {
        await switchSessionProfileChoice({
          projectId: activeProjectId,
          session: activeSessionSummary,
          choice,
          generations: profileChoiceGenerationsRef.current,
          isCurrent: () => profileChoiceSessionRef.current === sessionId,
          ensureRequirements: (name) =>
            ensureDigitalHumanRequirements({
              name,
              configurationTarget: sessionUiAuthority.configurationTarget,
              api: window.codeshell,
              confirm,
              toast,
              t,
            }),
          writeLocal: setSessionProfileChoiceLocal,
          persist: async (engineSessionId, next) => {
            if (activeSessionSummary.pendingFirstRun) return;
            await window.codeshell.setSessionProfileChoice(engineSessionId, next);
            await workbenchDirectory.refresh();
          },
          notify: (message, variant) => toast({ message, ...(variant ? { variant } : {}) }),
          t,
          labelFor: (name) =>
            sessionWorkspaceProfiles.find((profile) => profile.name === name)?.label ?? name,
        });
      } finally {
        setProfileSwitchBusy(false);
      }
    },
    [
      activeProjectId,
      activeSessionSummary,
      busy,
      confirm,
      profileSwitchBusy,
      sessionUiAuthority.configurationAvailable,
      sessionUiAuthority.configurationTarget,
      sessionWorkspaceProfiles,
      t,
      toast,
    ],
  );

  const handleSessionWorkspaceProfileChange = useCallback(
    async (profileName: string): Promise<void> => {
      if (
        !activeProjectId ||
        !activeSessionSummary ||
        !sessionUiAuthority.configurationAvailable ||
        busy ||
        profileSwitchBusy
      )
        return;
      const previousProfile = activeSessionSummary.workspaceProfile;
      if (previousProfile === profileName) return;
      setProfileSwitchBusy(true);
      try {
        if (
          profileName !== "" &&
          !(await ensureDigitalHumanRequirements({
            name: profileName,
            configurationTarget: sessionUiAuthority.configurationTarget,
            api: window.codeshell,
            confirm,
            toast,
            t,
          }))
        ) {
          return;
        }

        setSessionWorkspaceProfileLocal(activeProjectId, activeSessionSummary.id, profileName);

        await window.codeshell.setSessionWorkspaceProfile(
          activeSessionSummary.engineSessionId ?? activeSessionSummary.id,
          profileName,
        );
        if (profileName === "") {
          // Unbinding is its own outcome — "switched to ''" would read as a bug.
          toast({ message: t("digitalHumans.sessionBinding.cleared") });
        } else {
          const label =
            sessionWorkspaceProfiles.find((profile) => profile.name === profileName)?.label ??
            profileName;
          toast({ message: t("digitalHumans.sessionBinding.switched", { name: label }) });
        }
      } catch (error) {
        setSessionWorkspaceProfileLocal(activeProjectId, activeSessionSummary.id, previousProfile);

        toast({
          message: t("digitalHumans.sessionBinding.failed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          variant: "error",
        });
      } finally {
        setProfileSwitchBusy(false);
      }
    },
    [
      activeProjectBucketSegment,
      activeProjectId,
      activeSessionSummary,
      busy,
      confirm,
      profileSwitchBusy,
      sessionUiAuthority.configurationAvailable,
      sessionUiAuthority.configurationTarget,
      sessionUiAuthority.mainRoot,
      sessionWorkspaceProfiles,
      t,
      toast,
    ],
  );

  /** Only a still-selected view may confirm a rejected optimistic edit. */
  const reconcileGoalMutation = async (
    eid: string,
    bucket: string,
    before: ActiveGoal,
    expectedProjection: ActiveGoal | null,
    mutationSeq: number,
  ): Promise<"active" | "deleted" | "superseded"> => {
    if (goalMutationSeqRef.current.get(bucket) !== mutationSeq) return "superseded";
    try {
      const client = workbenchClient();
      const view = client?.current;
      if (!view || !client || client.selectedSessionId !== eid) throw Error("Session changed");
      await view.refresh();
      if (goalMutationSeqRef.current.get(bucket) !== mutationSeq || client.current !== view)
        return "superseded";
      const verified = view.state.status?.activeGoal;
      if (verified === undefined) throw Error("Goal status unavailable");
      dispatchMain({
        type: "goal_reconcile",
        bucket,
        expected: expectedProjection,
        goal: goalFromStatus(verified),
      });
      return verified === null ? "deleted" : "active";
    } catch (error) {
      window.codeshell.log("goal.reconcile.failed", {
        sessionId: eid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (goalMutationSeqRef.current.get(bucket) !== mutationSeq) return "superseded";
    dispatchMain({
      type: "goal_reconcile",
      bucket,
      expected: expectedProjection
        ? { goalId: expectedProjection.goalId, revision: expectedProjection.revision }
        : null,
      goal: before,
    });
    return "active";
  };

  /** Optimistically project one Goal edit, then reconcile the canonical RPC
   *  result. A failed operation is logged and rolled back as long as no newer
   *  local Goal mutation superseded it. */
  const mutateActiveGoal = (next: ActiveGoal, operation: "edit" | "pause" | "resume"): void => {
    const eid = engineSessionIdForActive();
    const before = activeGoal;
    if (!eid || !before || !before.goalId || before.revision === undefined) return;
    const expectedGoalId = before.goalId;
    const expectedRevision = before.revision;
    const bucket = activeBucket;
    const optimistic: ActiveGoal = {
      ...next,
      revision: Math.max(1, before.revision) + 1,
    };
    const mutationSeq = (goalMutationSeqRef.current.get(bucket) ?? 0) + 1;
    goalMutationSeqRef.current.set(bucket, mutationSeq);
    markGoalPending(bucket, true);
    // A resume is shown only once the host confirms it: it can fail to start.
    if (operation !== "resume")
      dispatchMain({
        type: "goal_updated",
        bucket,
        goalId: optimistic.goalId,
        revision: optimistic.revision,
        objective: optimistic.objective,
        paused: optimistic.paused,
      });

    void (async () => {
      try {
        const result = await goalControls.goalUpdate(eid, {
          ...(next.objective !== before.objective ? { objective: next.objective } : {}),
          ...(operation !== "edit" ? { paused: next.paused } : {}),
          expectedGoalId,
          expectedRevision,
        });
        if (!result.ok || !result.updated) {
          throw new Error(result.ok ? "goal was not updated" : "goal update rejected");
        }
        if (goalMutationSeqRef.current.get(bucket) !== mutationSeq) return;
        dispatchMain({
          type: "goal_updated",
          bucket,
          goalId: result.goalId ?? optimistic.goalId,
          revision: result.revision ?? optimistic.revision,
          objective: result.goal?.trim() || optimistic.objective,
          paused: result.paused ?? optimistic.paused,
        });
      } catch (error) {
        window.codeshell.log("goal.update.failed", {
          operation,
          sessionId: eid,
          error: error instanceof Error ? error.message : String(error),
        });
        if (operation === "resume")
          toast({
            message: t("chat.goal.resumeFailed", {
              error: error instanceof Error ? error.message : String(error),
            }),
            variant: "error",
          });
        await reconcileGoalMutation(
          eid,
          bucket,
          before,
          operation === "resume" ? before : optimistic,
          mutationSeq,
        );
      } finally {
        if (goalMutationSeqRef.current.get(bucket) === mutationSeq) markGoalPending(bucket, false);
      }
    })();
  };

  const handleUpdateGoal = (objective: string): void => {
    const goal = activeGoal;
    const nextObjective = objective.trim();
    if (!goal || !nextObjective || nextObjective === goal.objective) return;
    mutateActiveGoal({ ...goal, objective: nextObjective }, "edit");
  };

  const handleGoalPausedChange = (paused: boolean): void => {
    const goal = activeGoal;
    // An unpaused Goal whose last turn ended early still needs a start.
    if (!goal || (paused && goal.paused)) return;
    mutateActiveGoal({ ...goal, paused }, paused ? "pause" : "resume");
  };

  // Delete is optimistic for the same idle-session reason as the legacy clear
  // control: without a live worker no goal_cleared event is streamed back. Keep
  // goalClear as a runtime fallback for an older preload during hot reload.
  const handleDeleteGoal = (): void => {
    const eid = engineSessionIdForActive();
    const before = activeGoal;
    if (!eid || !before || !before.goalId || before.revision === undefined) return;
    const expectedGoalId = before.goalId;
    const expectedRevision = before.revision;
    const bucket = activeBucket;
    const previousGoalToggle = goalOverrides[bucket] ?? false;
    const mutationSeq = (goalMutationSeqRef.current.get(bucket) ?? 0) + 1;
    goalMutationSeqRef.current.set(bucket, mutationSeq);
    markGoalPending(bucket, true);
    dispatchMain({
      type: "goal_cleared",
      bucket,
      goalId: before.goalId,
      revision: before.revision,
    });
    setGoalOverrides((prev) => ({ ...prev, [bucket]: false }));

    void (async () => {
      try {
        const result = window.codeshell.sessionV3 || typeof window.codeshell.goalDelete === "function"
          ? await goalControls.goalDelete(eid, {
              expectedGoalId,
              expectedRevision,
            })
          : await window.codeshell
              .goalClear(eid)
              .then(({ ok, cleared }) => ({ ok, deleted: cleared }));
        if (!result.ok || !result.deleted) {
          throw new Error(result.ok ? "goal was not deleted" : "goal delete rejected");
        }
      } catch (error) {
        window.codeshell.log("goal.delete.failed", {
          sessionId: eid,
          error: error instanceof Error ? error.message : String(error),
        });
        const reconciled = await reconcileGoalMutation(eid, bucket, before, null, mutationSeq);
        if (reconciled === "active") {
          setGoalOverrides((prev) => ({ ...prev, [bucket]: previousGoalToggle }));
        }
      } finally {
        if (goalMutationSeqRef.current.get(bucket) === mutationSeq) markGoalPending(bucket, false);
      }
    })();
  };

  const handleContextPackageCreated = async (
    result: SelectionForkSessionResult | SummaryForkSessionResult,
    options?: ContextPackageCreatedOptions,
  ): Promise<void> => {
    await finishContextPackage(
      workbenchDirectory,
      activeProjectId,
      result.sessionId,
      result.titleSuggestion?.trim() || t("chat.contextPackage.cardTitle"),
      handleSelectSession,
      options,
    );
  };

  /**
   * One click: the session's own main model writes a handoff summary as an
   * ordinary turn, then a new session starts from that text. Whatever runs the
   * session writes it (the Engine, Claude Code, Codex), so nothing here has to
   * resolve a model, and the user watches the summary arrive and can stop it.
   */
  summarizeToNewSessionRef.current = (): void => {
    const bucket = activeBucket;
    const sourceSessionId = resolveEngineSessionIdForBucket(bucket);
    if (!sourceSessionId || busy || summaryHandoffsRef.current.has(bucket)) return;
    const clientMessageId = crypto.randomUUID();
    const sourceTitle = sessionTitleForTop?.trim();
    const port = workbenchClient();
    const connection = port?.hello;
    summaryHandoffsRef.current.add(bucket);
    void send(t("chat.contextPackage.summaryPrompt"), { clientMessageId, suppressGoal: true })
      .then(async () => {
        if (!port) throw new Error(t("chat.contextPackage.summaryMissing"));
        const turn = await readSummary(
          port,
          connection,
          activeProjectId,
          sourceSessionId,
          clientMessageId,
        );
        // A stopped or failed turn already explained itself in the stream.
        if (turn.status === "failed") return;
        if (turn.status !== "ready") throw new Error(t("chat.contextPackage.summaryMissing"));
        const result = await window.codeshell.forkSession({
          sourceSessionId,
          mode: "summary",
          summary: turn.summary,
        });
        if (result.mode !== "summary") throw new Error(t("chat.contextPackage.summaryMissing"));
        await handleContextPackageCreated(
          {
            ...result,
            ...(sourceTitle
              ? { titleSuggestion: t("chat.contextPackage.summaryTitle", { title: sourceTitle }) }
              : {}),
          },
          { shouldActivate: () => activeBucketRef.current === bucket },
        );
      })
      .catch((error) => {
        toast({
          message: t("chat.contextPackage.failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
          variant: "error",
        });
      })
      .finally(() => summaryHandoffsRef.current.delete(bucket));
  };

  const platformClass = isMac ? "platform-darwin" : "";
  const isPetView = view.viewMode === "pet";
  const isPetSettingsView = view.viewMode === "pet_settings";
  const isPetMemoryView = view.viewMode === "pet_memory";
  const isPetSurface = isPetView || isPetSettingsView || isPetMemoryView;
  const isChatView = view.viewMode === "chat";
  /**
   * Does the TopBar describe a live chat Session right now?
   *
   * Full-screen views (sessions / approvals / runs / settings / credentials)
   * reuse this same TopBar. Showing the project name, session title, status dot
   * and digital-human switcher there describes a surface the user is not
   * looking at — the status dot even kept a hover tooltip ("空闲") on pages with
   * no session at all. One flag so these stay in step; `busy` remains the
   * separate "can't act right now" signal.
   */
  const sessionChromeVisible = !isPetSurface && isChatView;
  useEffect(() => {
    if (!isPetView) return;
    const markIfVisible = (): void => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        markViewedPetCompletions();
      }
    };
    markIfVisible();
    window.addEventListener("focus", markIfVisible);
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      window.removeEventListener("focus", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [isPetView, markViewedPetCompletions]);
  // A completion the user already looked at in the main window is read: opening
  // a Session from the sidebar (or watching it finish) must clear its Mimi dot,
  // not only navigating there from Mimi. Mimi keys work by engine session id.
  // Only a settled selection counts: arrowing through the sidebar passes over
  // Sessions the user never looked at.
  const viewedEngineSessionId = settledSession === activeEngineSessionId ? settledSession : null;
  useEffect(() => {
    if (!isChatView || cloudSelected || !viewedEngineSessionId) return;
    const markIfVisible = (): void => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        markViewedPetCompletions(viewedEngineSessionId);
      }
    };
    markIfVisible();
    window.addEventListener("focus", markIfVisible);
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      window.removeEventListener("focus", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [viewedEngineSessionId, cloudSelected, isChatView, markViewedPetCompletions]);
  // Re-render when pages register/unregister; builtin-only today, but the
  // seam is what plugin pages will use.
  React.useSyncExternalStore(
    PAGE_REGISTRY.subscribe,
    PAGE_REGISTRY.snapshot,
    PAGE_REGISTRY.snapshot,
  );
  const registeredPageRender = !isPetView
    ? (PAGE_REGISTRY.get(view.viewMode)?.render ?? null)
    : null;
  const petPendingCount = surfaceablePendingCount;
  const petRunningCount =
    petState.projection?.sessions.filter((session) => session.runState === "running").length ?? 0;

  function selectVisibleSession(projectId: string | null, sessionId: string) {
    if (sessionId.startsWith("cloud:")) {
      if (projectId === activeProjectId && cloudSelected) {
        cloudRuntime?.selectSession(sessionId);
        setViewMode("chat");
      }
      return;
    }
    void handleSelectSession(projectId, sessionId);
  }
  const newVisibleConversation = (projectId: string | null = activeProjectId) => {
    if (projectId !== null && projectId === activeProjectId && !projectRuntime.ready) {
      setPendingNewProject(projectId);
    } else if (projectId === activeProjectId && cloudSelected) {
      cloudRuntime?.newSession();
      setViewMode("chat");
    } else if (projectId !== null && projectId !== activeProjectId) {
      setPendingNewProject(projectId);
      setActiveProjectId(projectId);
      setViewMode("chat");
    } else handleNewConversationForProject(projectId);
  };
  useEffect(() => {
    if (!pendingNewProject || pendingNewProject !== activeProjectId || !projectRuntime.ready)
      return;
    setPendingNewProject(undefined);
    if (cloudSelected) cloudRuntime?.newSession();
    else handleNewConversationForProject(pendingNewProject);
  }, [pendingNewProject, activeProjectId, projectRuntime.ready, cloudSelected, cloudRuntime]);

  function startDigitalHuman(
    selection: DigitalHumanSelection,
    starterPrompt?: string,
    profiles: readonly Pick<
      DigitalHumanProfileEntry,
      "name" | "label" | "runtime"
    >[] = sessionWorkspaceProfiles,
  ) {
    if (!activeProjectId || !activeProject) {
      toast({ message: t("digitalHumans.pickProject"), variant: "error" });
      return;
    }
    const members = selection.kind === "single" ? [selection.id] : selection.members;
    if (members.length === 0) return;
    const team = selection.kind === "team" ? selection.team : undefined;
    if (team?.lead && profiles.some((p) => members.includes(p.name) && botNeedsDesktop(p))) {
      toast({ message: t("digitalHumans.team.directOnly"), variant: "error" });
      return;
    }
    const launchId = team?.lead ? newTeamLaunchId() : team?.id;
    // The lead is activated (and gets the composer draft) rather
    // than whoever happens to be first — that is the Session the
    // user actually talks to.
    const leadIndex = team?.lead ? Math.max(0, members.indexOf(team.lead)) : 0;
    let activeCreatedId: string | null = null;
    const roster: TeamMemberSlot[] = [];
    members.forEach((profileName, index) => {
      const label = profiles.find((p) => p.name === profileName)?.label ?? profileName;
      const title =
        selection.kind === "single"
          ? selection.label
          : `${team?.name ?? selection.label} · ${label}`;
      const created = createSession(activeProjectId, title, {
        activate: index === leadIndex,
        workspaceProfile: profileName,
        profileChoice: { kind: "profile", name: profileName },
        ...(team
          ? {
              teamId: launchId,
              teamRole: profileName === team.lead ? "lead" : "member",
            }
          : {}),
      });
      locallyCreatedSessionIdsRef.current.add(created.sessionId);
      if (index === leadIndex) activeCreatedId = created.sessionId;
      roster.push({ profileName, sessionId: created.sessionId, label });
    });
    if (!activeCreatedId) return;
    const bucket = bucketKey(activeProjectId, activeCreatedId);
    activeBucketRef.current = bucket;
    if (team) {
      // The brief is configuration for the agent, so it goes to
      // the prompt (SessionState.sessionBrief → a system section),
      // not the composer. Pre-filling the input box read as if the
      // user had typed a specification, and one stray edit or Enter
      // destroyed it. Nothing auto-sends either way: summoning a
      // team must not fire N runs behind the user's back.
      const briefings = buildTeamBriefings(team, roster, starterPrompt);
      const teamView = team.lead
        ? {
            launchId,
            name: team.name,
            leadSessionId: activeCreatedId,
            roster,
            steps: team.workflow,
          }
        : undefined;
      if (briefings.length > 0) {
        for (const { sessionId, text: brief, sessionMessagePlan } of briefings) {
          workbenchDirectory.edit(activeProjectId, sessionId, (row) => ({
            ...row,
            sessionBrief: brief,
            ...(teamView && { teamView }),
            ...(sessionMessagePlan && {
              botDraft: {
                team,
                teamId: launchId!,
                ids: roster.map((slot) => slot.sessionId),
                expectedLabels: roster.map((slot) => slot.label.trim()),
                goal: starterPrompt,
              },
            }),
          }));
        }
      }
    } else if (starterPrompt) {
      setComposerDrafts((previous) => ({
        ...previous,
        [bucket]: { text: starterPrompt, attachments: EMPTY_ATTACHMENTS },
      }));
    }
    setViewMode("chat");
  }

  const localBotProject = !cloudSelected && projectRuntime.ready ? activeProject : null;
  const bot = useBotWorkspace({
    projectId: localBotProject?.id ?? null,
    primaryRootId: localBotProject?.primaryRootId,
    activeId: activeSessionId,
    sessions: activeProjectSessions,
    page: view.viewMode,
    select: (id) => navigateFromSidebar(() => selectVisibleSession(activeProjectId, id)),
    start: (selection, prompt, profiles) => {
      closeSidebarDrawer();
      startDigitalHuman(selection, prompt, profiles);
    },
  });
  const botActor = activeTeam?.roster.find((m) => m.sessionId === activeSessionId);
  const botName = botActor?.label ?? bot.directory.active?.label ?? "CodeShell";
  const botId = botActor?.profileName ?? bot.directory.active?.id ?? "codeshell";
  const portrait = bot.directory.active?.portrait;
  const tone = bot.directory.active?.tone;
  const botIdentity = useMemo(
    () =>
      bot.enabled && !cloudSelected
        ? { id: botId, label: botName, sessionId: activeSessionId, portrait, tone }
        : null,
    [bot.enabled, cloudSelected, botId, botName, activeSessionId, portrait, tone],
  );

  const openCompanionPanel = (panelId: string, projectPath: string): boolean => {
    if (cloudSelected || !projectRuntime.ready || activeProject?.path !== projectPath) return false;
    if (!openPanel(panelId)) return false;
    setViewMode("chat");
    return true;
  };

  return (
    <AppShell
      platformClass={platformClass}
      platform={platform}
      sidebarCollapsed={!sidebarVisible}
      isFullscreen={isFullscreen}
      sidebarIsDialog={isNarrowWindow}
    >
      <div
        data-workbench-mode={bot.enabled ? "bot" : "session"}
        className={isSettingsPage ? "hidden" : "flex min-h-0 flex-1 flex-col"}
        aria-hidden={isSettingsPage}
      >
        <div className="shrink-0">
          <TopBar
            projectName={sessionChromeVisible ? (activeProject?.name ?? null) : null}
            projectPath={
              sessionChromeVisible && !cloudSelected && sessionDetailsReady
                ? sessionUiAuthority.mainRoot
                : null
            }
            workspaceAuthority={
              sessionChromeVisible && !cloudSelected && sessionDetailsReady && activeEngineSessionId
                ? sessionUiAuthority
                : undefined
            }
            sessionId={sessionChromeVisible && !cloudSelected ? engineSessionIdForActive() : null}
            sessionTitle={
              sessionChromeVisible
                ? cloudSelected
                  ? (cloudRuntime?.sessions.find(
                      (session) => session.id === cloudRuntime.activeSessionId,
                    )?.title ?? null)
                  : botIdentity && (sessionTitleForTop === botName ||
                      (activeTeam && sessionTitleForTop === activeTeam.name + " · " + botName))
                    ? null
                    : sessionTitleForTop
                : null
            }
            workspaceProfile={
              sessionChromeVisible && !cloudSelected ? activeSessionSummary?.workspaceProfile : null
            }
            workspaceProfiles={
              sessionChromeVisible && !cloudSelected ? sessionWorkspaceProfiles : []
            }
            workspaceActiveProfileLabel={
              "sessionId" in sessionUiAuthority.configurationTarget
                ? (sessionWorkspaceProfiles.find((profile) => profile.active)?.label ?? null)
                : undefined
            }
            workspaceProfileSwitchDisabled={busy || profileSwitchBusy}
            onWorkspaceProfileChange={
              activeProjectId && sessionUiAuthority.configurationAvailable
                ? handleSessionWorkspaceProfileChange
                : undefined
            }
            workspaceProfileChoice={
              sessionChromeVisible && !cloudSelected
                ? sessionProfileChoice(activeSessionSummary)
                : undefined
            }
            onWorkspaceProfileChoiceChange={
              activeProjectId && sessionUiAuthority.configurationAvailable
                ? handleSessionProfileChoiceChange
                : undefined
            }
            busy={isPetSurface ? false : cloudSelected ? !!cloudRuntime?.busy : busy}
            sidebarCollapsed={!sidebarVisible}
            onToggleSidebar={toggleSidebar}
            sidebarToggleRef={sidebarToggleRef}
            sidebarControlsId={SIDEBAR_NAVIGATION_ID}
            sidebarIsDialog={isNarrowWindow}
            panelOpen={!cloudSelected && activePanelState.open}
            onTogglePanel={togglePanel}
            panelToggleRef={panelToggleRef}
            isMac={isMac}
            isFullscreen={isFullscreen}
            // Opening a panel is allowed from a draft and materializes its
            // session on demand. Non-chat pages still have no panel dock.
            panelAvailable={isChatView && !cloudSelected}
            statusAvailable={sessionChromeVisible && !cloudSelected}
            contextSelectionAvailable={
              !cloudSelected && activeSessionId !== null && isChatView && !busy
            }
            onSelectContext={requestContextSelection}
            activity={sessionChromeVisible && !cloudSelected ? feed.overview?.activity : undefined}
            tasks={sessionChromeVisible && !cloudSelected ? (feed.overview?.tasks ?? null) : null}
            activeGoal={sessionChromeVisible && !cloudSelected ? activeGoal : null}
            onUpdateGoal={handleUpdateGoal}
            onGoalPausedChange={handleGoalPausedChange}
            onDeleteGoal={handleDeleteGoal}
          />
        </div>

        <ThemeMusicMiniPlayer />
        <div data-app-body className="relative flex min-h-0 flex-1">
          <ResponsiveSidebar
            narrow={isNarrowWindow}
            open={sidebarVisible}
            onClose={closeSidebarDrawer}
            onAfterClose={afterSidebarDrawerClose}
            toggleRef={sidebarToggleRef}
          >
            <Sidebar
              onModeChange={(next) => {
                bot.change(next);
                if (next && !isChatView) setViewMode("chat");
              }}
              botContent={bot.enabled ? (
                <BotSidebar
                  key={activeProjectId ?? ""}
                  bot={bot}
                  projects={projects}
                  projectId={activeProjectId}
                  activeId={isChatView ? activeSessionId : null}
                  local={!!localBotProject}
                  selectProject={(id) => {
                    setActiveProjectId(id);
                    setViewMode("chat");
                  }}
                  addProject={() => navigateFromSidebar(handleAddProject)}
                  onGroup={() => navigateFromSidebar(() => bot.show({ kind: "group" }))}
                  onHistory={(id) =>
                    navigateFromSidebar(() => bot.show({ kind: "history", id }))
                  }
                  onLibrary={() => navigateFromSidebar(() => navigateTo("digital_humans"))}
                  order={teamShortcutOrder}
                  draftFor={(id) => composerDrafts[bucketKey(activeProjectId, id)]?.text}
                  statusFor={(id) => sessionStatusMap[bucketKey(activeProjectId, id)]}
                />
              ) : undefined}
              projects={projects}
              sessions={visibleSessionIndices}
              activeTeamLabels={activeTeamLabels}
              teamShortcutOrder={teamShortcutOrder}
              activeProjectId={activeProjectId}
              cloudProjectId={cloudSelected ? activeProjectId : null}
              activeSessionId={
                cloudSelected ? (cloudRuntime?.activeSessionId ?? null) : activeSessionId
              }
              collapsedProjects={collapsedProjects}
              revealedSessionIds={revealedSessionIds}
              sidebarCollapsed={false}
              petPendingCount={petPendingCount}
              petRunningCount={petRunningCount}
              petWidgetVisible={petWidgetVisible}
              sessionHistoryLoading={false}
              hasMoreSessionHistory={false}
              sessionStatuses={sessionStatusMap}
              backgroundCounts={backgroundCounts}
              onSelectProject={setActiveProjectId}
              onSelectSession={(projectId, sessionId) =>
                navigateFromSidebar(() => selectVisibleSession(projectId, sessionId))
              }
              onToggleProject={handleToggleProject}
              onAddProject={handleAddProject}
              onRemoveProject={handleRemoveProject}
              onPinProject={handlePinProject}
              onRenameProject={handleRenameProject}
              onArchiveAllSessions={handleArchiveAllSessions}
              onNewConversationForProject={(projectId) =>
                navigateFromSidebar(() => newVisibleConversation(projectId))
              }
              onNewConversation={() => navigateFromSidebar(() => newVisibleConversation())}
              onOpenSearch={() => navigateFromSidebar(() => setSessionSearchOpen(true))}
              onNavigate={(mode) => navigateFromSidebar(() => navigateTo(mode))}
              onOpenProjectConfig={(projectId) => {
                navigateFromSidebar(() => {
                  setActiveProjectId(projectId);
                  setViewMode("project_config");
                });
              }}
              onOpenSettingsPage={() => navigateFromSidebar(() => setViewMode("settings_page"))}
              onOpenAccountSettings={() =>
                navigateFromSidebar(() => {
                  setSettingsInitialModule("account");
                  setSettingsNavigation((revision) => revision + 1);
                  setViewMode("settings_page");
                })
              }
              onOpenPetPage={() => navigateFromSidebar(openPetPage)}
              onTogglePetWidget={togglePetWidget}
              onLoadMoreSessionHistory={() => void workbenchDirectory.refresh()}
              onRenameSession={handleRenameSession}
              onPinSession={handlePinSession}
              onArchiveSession={handleArchiveSession}
              onDeleteSession={handleDeleteSession}
              activeProjectPath={activeProject?.path ?? null}
              viewMode={view.viewMode}
              taskInboxEnabled={taskInboxEnabled}
              optimizationLabEnabled={optimizationLabEnabled}
            />
          </ResponsiveSidebar>
          {bot.enabled && localBotProject && (
            <BotDialogs
              bot={bot}
              activeId={activeSessionId}
              statusFor={(id) => sessionStatusMap[bucketKey(activeProjectId, id)]}
              draftFor={(id) => composerDrafts[bucketKey(activeProjectId, id)]?.text}
            />
          )}

          {/* Chat column + dock share a relative container so a maximized panel can
          overlay the chat/composer (TODO 2.4) without covering the sidebar. */}
          <div className="relative flex min-w-0 flex-1 overflow-hidden">
            <AppMainView
              lifecycle={isChatView && !cloudSelected ? lifecycle : null}
              navigation={
                isActivityPage(view.viewMode) ? (
                  <ActivityNavigation
                    page={view.viewMode}
                    taskInboxEnabled={taskInboxEnabled}
                    onNavigate={navigateTo}
                    counts={{ approvals: waitingForYou }}
                  />
                ) : null
              }
              searchLayer={
                !isPetSurface ? (
                  <SearchBar
                    open={searchOpen}
                    value={searchQuery}
                    onChange={setSearchQuery}
                    onClose={() => setSearchOpen(false)}
                    matchCount={cloudSelected ? cloudMatchCount : (feed.overview?.matches ?? 0)}
                  />
                ) : null
              }
            >
              {isPetView ? (
                <PetPage overview={petState} revealTask={!!petInitialTaskId}>
                  <PetWorldPane
                    projection={petState.projection}
                    status={petState.status}
                    focusPending={petState.overviewFocus === "pending"}
                    selectedLongTaskId={petInitialTaskId}
                    excludedSessionIds={archivedPetSessionIds}
                    onNavigate={(request) => void handleOpenPetTarget(request)}
                    modelOptions={petModelOptions}
                    onOpenFocusSettings={() => openMimiSettings({ section: "memory" })}
                  />
                  <PetChatHost
                    defaultProjectPath={activeProject?.path ?? null}
                    defaultModelKey={mimiDefaultModelKey}
                    modelOptions={petModelOptions}
                    onModelPickerOpenChange={setModelPickerOpen}
                    onOpenSession={(request) => void handleOpenPetTarget(request)}
                    onOpenSettings={() => openMimiSettings()}
                    onOpenMemory={() => openPetMemory("workspace")}
                  />
                </PetPage>
              ) : isPetSettingsView ? (
                <PetSettingsPage
                  section={mimiSettingsSection}
                  onSectionChange={selectMimiSettingsSection}
                  backLabel={t(mimiSettingsBackLabel(mimiSettingsOrigin))}
                  onBack={leaveMimiSettings}
                  activeModelKey={petChatModelKey ?? mimiDefaultModelKey}
                  modelOptions={petModelOptions}
                  onModelPickerOpenChange={setModelPickerOpen}
                  hasModelOverride={petChatModelKey !== null}
                  onSelectModel={(option) => setPetChatModelKey(option.key)}
                  onResetModel={() => setPetChatModelKey(null)}
                  widgetVisible={petWidgetVisible}
                  presence={mimiPresence}
                  presenceError={mimiPresenceError}
                  onDismissPresenceError={dismissMimiPresenceError}
                  onWidgetVisibleChange={(visible) =>
                    mimiPresence ? changeMimiPresence({ visible }) : setPetWidgetVisibility(visible)
                  }
                  onPresenceChange={changeMimiPresence}
                  onPreviewMoving={previewMimi}
                  onRetryPresence={retryMimi}
                  onOpenMemoryCenter={() => openPetMemory("settings")}
                  onOpenSession={(sessionId) => {
                    const projection = petState.projection;
                    if (!projection) return;
                    void handleOpenPetTarget({
                      agentSessionId: sessionId,
                      snapshotVersion: projection.version,
                      generation: projection.generation,
                    });
                  }}
                />
              ) : isPetMemoryView ? (
                <PetMemoryCenterPage onBack={leavePetMemory} />
              ) : registeredPageRender ? (
                <React.Suspense fallback={<PageLoading label={t("ext.common.loading")} />}>
                  {registeredPageRender({
                    tracesInitialSessionId: traceTarget.sessionId,
                    tracesInitialTraceId: traceTarget.traceId,
                    onOpenTrace: openTrace,
                    onOpenTaskInboxRecord,
                    activeProjectPath: activeProject?.path ?? null,
                    onOpenCompanionPanel: openCompanionPanel,
                    activeProjectId: activeProject?.id ?? null,
                    onNewSession: handleNewConversation,
                    onOpenSession: async (id) => {
                      const intent = historyViewIntentRef.current.revision;
                      const result = await handleOpenHistorySession(
                        id,
                        () => historyViewIntentRef.current.revision === intent,
                      );
                      if (result === "unavailable") return false;
                    },
                    onSessionDeleted,
                  })}
                </React.Suspense>
              ) : view.viewMode === "approvals" ? (
                <React.Suspense fallback={<PageLoading label={t("ext.common.loading")} />}>
                  <ApprovalsView
                    queue={approvalQueue}
                    questions={pendingQuestions}
                    takeovers={pendingNotices.takeovers}
                    panelConfirmations={pendingNotices.panelConfirmations}
                    onRevealPanelConfirmation={pendingNotices.revealPanelConfirmation}
                    sessionIndices={sessionIndices}
                    projects={projects}
                    onDecide={decideEnvelope}
                  />
                </React.Suspense>
              ) : view.viewMode === "digital_humans" ? (
                <React.Suspense fallback={<PageLoading label={t("ext.common.loading")} />}>
                  <DigitalHumansView
                    configurationTarget={
                      activeProjectId ? { projectId: activeProjectId } : { noRepo: true }
                    }
                    projectPath={activeProject?.path ?? null}
                    projectName={activeProject ? projectLabel(activeProject) : null}
                    onOpenSettings={() => {
                      setSettingsInitialModule("digital-humans");
                      setViewMode("settings_page");
                    }}
                    onProfileDeleted={(name) => {
                      // Drop the binding from every project's Session index. The
                      // backend can only unbind Sessions that reached disk; one
                      // that never ran lives solely here, and opening it later
                      // would send a profile that no longer exists.
                      const projectIds: (string | null)[] = [
                        ...projects.map((project) => project.id),
                        null,
                      ];
                      unbindWorkspaceProfileEverywhere(name, projectIds);
                    }}
                    starterBases={activeProjectId ? starterBases : undefined}
                    onRefreshStarterBases={() => setStarterBasesRevision((value) => value + 1)}
                    onStartWithBase={(choice) => {
                      startOnBaseFromApp(
                        {
                          projectId: activeProjectId,
                          bucketSegment: projectBucketSegmentFor,
                          markLocallyCreated: (id) => locallyCreatedSessionIdsRef.current.add(id),
                          activate: (bucket) => {
                            activeBucketRef.current = bucket;
                          },
                          setModelOverride: (bucket, key) =>
                            setModelOverrides((previous) => ({ ...previous, [bucket]: key })),
                          notify: (name) =>
                            toast({ message: t("digitalHumans.starter.started", { name }) }),
                          showChat: () => setViewMode("chat"),
                        },
                        choice,
                      );
                    }}
                    onUse={startDigitalHuman}
                  />
                </React.Suspense>
              ) : view.viewMode === "credentials" ? (
                <React.Suspense fallback={<PageLoading label={t("ext.common.loading")} />}>
                  <CredentialsPage
                    activeProjectPath={activeProject?.path ?? null}
                    activeBucket={activeSessionId !== null ? activeBucket : null}
                    initialTab={credentialsInitialTab}
                    onOpenMimiConnections={() => openMimiSettings({ section: "connections" })}
                  />
                </React.Suspense>
              ) : view.viewMode === "automation" ? (
                <React.Suspense fallback={<PageLoading label={t("ext.common.loading")} />}>
                  <AutomationView
                    initialAutomationId={automationInitialId}
                    onCreateConversational={startConversationalAutomation}
                    onOpenRunSession={(run) => {
                      void handleOpenAutomationRunSession(run);
                    }}
                    onOpenDiskSession={(session) => {
                      void handleOpenAutomationDiskSession(session);
                    }}
                    onOpenSession={selectVisibleSession}
                    sessionIndices={sessionIndices}
                    projects={projects}
                    modelOptions={modelOptions}
                  />
                </React.Suspense>
              ) : !projectRuntime.ready ? (
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6">
                  <p
                    role={projectRuntime.error ? "alert" : "status"}
                    className="text-sm text-muted-foreground"
                  >
                    {projectRuntime.error ?? t("ext.common.loading")}
                  </p>
                  {projectRuntime.error && (
                    <button type="button" onClick={() => void projectRuntime.refresh()}>
                      {t("ext.common.retry")}
                    </button>
                  )}
                </div>
              ) : cloudSelected && cloudRuntime ? (
                <CloudProjectWorkspace
                  runtime={cloudRuntime}
                  projects={projects}
                  activeProjectId={activeProjectId}
                  onSelectProject={setActiveProjectId}
                  onAddProject={() => void handleAddProject()}
                />
              ) : (
                <TeamConversation
                  botIdentity={botIdentity}
                  team={activeTeam}
                  sessionMessages={runtimeCapabilities?.sessionMessages}
                  ordinal={activeSessionId ? activeTeamLabels?.get(activeSessionId)?.ordinal : undefined}
                  models={composerModelOptions}
                  activeId={activeSessionId}
                  sessions={activeProjectSessions ?? []}
                  statusFor={(id) => sessionStatusMap[bucketKey(activeProjectId, id)]}
                  onSelect={(id) => selectVisibleSession(activeProjectId, id)}
                >
                  {botIdentity && localBotProject && !activeTeam && <BotDirectBar bot={bot} />}
                  <ChatView
                    linkEvidence={feed.overview?.linkEvidence}
                    sessionFeed={feed.render?.(
                      busy || feed.occupied ? undefined : runController.retryInput,
                      openSubagent,
                      activeTeam,
                    )}
                    messages={feed.questions(mainLocal.messages)}
                    composerDisabled={feed.offline || externalHandoffPending || !!feed.occupied}
                    writerNotice={feed.occupied && (
                      <SessionWriterNotice
                        key={JSON.stringify([activeBucket, feed.occupied.createdAt])}
                        source={feed.occupied}
                        disabled={feed.offline || busy || recovery.outputRecoveryPending}
                        onFork={async (id, unsent) => {
                          const current = () => activeBucketRef.current === activeBucket;
                          if (!current()) return;
                          const target = bucketKey(activeProjectId, id);
                          const text = composerDraft.text || unsent;
                          if (text) setComposerDrafts(prev => prev[target] ? prev : {
                            ...prev, [target]: { text, attachments: EMPTY_ATTACHMENTS },
                          });
                          await finishContextPackage(
                            workbenchDirectory, activeProjectId, id, "", handleSelectSession,
                            { shouldActivate: current },
                          );
                        }}
                      />
                    )}
                    recoveryPending={recovery.outputRecoveryPending}
                    deliveryEpoch={runController.deliveryEpoch}
                    outputHistoryRecovery={
                      <NativeOutputHistoryRecoveryController
                        sessionId={activeEngineSessionId}
                        identity={JSON.stringify([
                          activeBucket,
                          activeEngineSessionId,
                          sessionUiAuthority.workspaceRoot,
                        ])}
                        history={recovery}
                        controller={runController}
                        busy={busy}
                        onStartNew={() => newVisibleConversation()}
                      />
                    }
                    engineSessionId={engineSessionIdForActive()}
                    browserTakeovers={
                      !cloudSelected && isExternalRuntimeModelKey(activeModelKey)
                        ? pendingNotices.takeovers
                        : undefined
                    }
                    onSummarizeToNewSession={requestSummaryHandoff}
                    handoffCharLimit={runtimeCapabilities?.handoff ? MAX_HANDOFF_CHARS : undefined}
                    onContextPackageCreated={handleContextPackageCreated}
                    contextSelectionRequest={contextSelectionRequest}
                    sendBucket={activeBucket}
                    onPrepareLinkSubmission={() => {
                      const context = prepareAttachmentSession();
                      return context ? { bucket: activeBucketRef.current, cwd: context.cwd } : null;
                    }}
                    onReadLinkResource={createChatLinkReadHandler(
                      () => ({
                        bucket: activeBucketRef.current,
                        cwd: sessionUiAuthority.workspaceRoot,
                        available:
                          sessionUiAuthority.configurationAvailable &&
                          !recovery.outputRecoveryPending,
                        busy:
                          busyKeys.has(activeBucketRef.current) ||
                          busySinceRef.current.has(activeBucketRef.current),
                        compacting: compactingBucketsRef.current.has(activeBucketRef.current),
                      }),
                      send,
                    )}
                    onSend={(text, opts) => {
                      const bucket = mainComposerBucket(opts);
                      const answering = opts?.continueGoal || opts?.goalReplyKey;
                      if (!answering && bucket !== activeBucketRef.current) return false;
                      if (
                        "reason" in workbenchModelRoute(bucket) ||
                        (bucket === activeBucket && externalHandoffPending)
                      )
                        return false;
                      const restoreDraft = (
                        owner: string,
                        retryClientMessageId?: string,
                        hasQueuedFollowUps?: boolean,
                      ) => {
                        const current = composerDraftsRef.current[owner];
                        // If the user has already started a new draft, keep the
                        // entire unsent submission in this Session's queue.
                        if (
                          hasQueuedFollowUps ||
                          current?.text ||
                          current?.attachments.length ||
                          current?.metadata?.localFilePaths.length ||
                          current?.metadata?.inputReferences.length
                        )
                          return false;
                        setComposerDrafts((previous) => ({
                          ...previous,
                          [owner]: { ...composerDraft, retryClientMessageId },
                        }));
                        return true;
                      };
                      return send(text, {
                        ...opts,
                        bucket,
                        ...(bucket === activeBucket &&
                        !answering &&
                        composerDraft.retryClientMessageId
                          ? { clientMessageId: composerDraft.retryClientMessageId }
                          : {}),
                        // Anchors are cleared independently of per-Session draft
                        // state. Keep their complete wire payload in the queue.
                        ...(bucket === activeBucket &&
                        !answering &&
                        !anchors.length &&
                        (composerDraft.text ||
                          composerDraft.attachments.length ||
                          composerDraft.metadata?.localFilePaths.length)
                          ? { onUnsent: restoreDraft }
                          : {}),
                      });
                    }}
                    onQueueInput={(text, opts) =>
                      queueInput(text, { ...opts, bucket: mainComposerBucket(opts) })
                    }
                    onForceSend={
                      runController.recoveringQueuedInput
                        ? undefined
                        : (text, opts) => {
                            const bucket = mainComposerBucket(opts);
                            const deliver =
                              bucket === activeBucketRef.current ? forceSend : queueInput;
                            deliver(text, { ...opts, bucket });
                          }
                    }
                    onCompactCommand={compactActiveSession}
                    onStop={() => stop()}
                    busy={busy}
                    compacting={compacting}
                    autoCompacting={busy && autoCompaction.get(activeBucket)?.active === true}
                    pendingGoalAnswer={queuedGoalAnswer}
                    onCancelGoalAnswer={() => {
                      if (queuedGoalAnswer) removeActiveQueuedInput(queuedGoalAnswer.id);
                    }}
                    {...queuedFollowUpProps({
                      items: queuedFollowUps,
                      controller: runController,
                      owner: activeBucket,
                      activeBucketRef,
                      draft: composerDraft,
                      setDrafts: setComposerDrafts,
                    })}
                    activeProjectId={activeProjectId}
                    composerSeed={composerSeed}
                    composerSeedNonce={composerSeedNonce}
                    onComposerSeedConsumed={onComposerSeedConsumed}
                    draft={composerDraft.text}
                    draftClientMessageId={composerDraft.retryClientMessageId}
                    onDraftChange={setComposerDraftText}
                    beginVoiceDraft={() => voiceDraft.begin(activeBucket, composerTargets.appendText)}
                    attachments={composerDraft.attachments}
                    onAttachmentsChange={setComposerDraftAttachments}
                    composerMetadata={
                      composerDraft.metadata ?? emptyComposerMetadata(composerDraft.text)
                    }
                    onComposerMetadataChange={setComposerMetadata}
                    anchors={anchors}
                    onRemoveAnchor={removeAnchor}
                    onClearAnchors={clearAnchors}
                    onAskUserAnswer={(id, ...args) =>
                      feed.actionable("question", id, args[2]?.engineSessionId)
                        ? handleAskUserAnswer(id, ...args)
                        : Promise.resolve()
                    }
                    onExtendGoal={extendGoal}
                    onAttachImagePath={(p) => void attachImageByPath(p)}
                    onPrepareAttachmentSession={prepareAttachmentSession}
                    onBeginAttachmentSelection={beginAttachmentSelection}
                    imageDetail={imageDetail}
                    pendingApproval={
                      visibleApproval &&
                      feed.actionable(
                        "approval",
                        visibleApproval.requestId,
                        visibleApproval.sessionId,
                      )
                        ? visibleApproval
                        : null
                    }
                    onApprovalDecide={
                      visibleApproval
                        ? (decision, reason, scope, pathScope) =>
                            feed.actionable(
                              "approval",
                              visibleApproval.requestId,
                              visibleApproval.sessionId,
                            )
                              ? decideEnvelope(visibleApproval, decision, reason, scope, pathScope)
                              : Promise.resolve()
                        : undefined
                    }
                    permissionMode={permissionMode}
                    onPermissionChange={onPermissionChange}
                    goalEnabled={goalEnabled}
                    onGoalToggle={onGoalToggle}
                    activeGoal={cloudSelected ? null : activeGoal}
                    goalPending={goalPendingBuckets.has(activeBucket)}
                    goalActivity={cloudSelected ? undefined : feed.goalActivity}
                    onUpdateGoal={handleUpdateGoal}
                    onGoalPausedChange={handleGoalPausedChange}
                    onDeleteGoal={handleDeleteGoal}
                    modelOptions={composerModelOptions}
                    onModelPickerOpenChange={setModelPickerOpen}
                    onShowSessionMode={() => bot.change(false)}
                    activeModelKey={activeModelKey}
                    sessionModelError={sessionModelError}
                    selectedExternalModel={selectedExternalModel}
                    runtimeCapabilities={runtimeCapabilities}
                    onModelChange={onModelChange}
                    contextTokens={feed.context?.promptTokens}
                    contextMax={
                      (selectedExternalModel ?? modelOptions.find((o) => o.key === activeModelKey))
                        ?.maxContextTokens
                    }
                    singleTurnPromptTokens={feed.context?.singleTurnPromptTokens}
                    singleTurnCacheReadTokens={feed.context?.singleTurnCacheReadTokens}
                    singleTurnCacheCreationTokens={feed.context?.singleTurnCacheCreationTokens}
                    cumulativePromptTokens={feed.context?.cumulativePromptTokens}
                    cumulativeCacheReadTokens={feed.context?.cumulativeCacheReadTokens}
                    cumulativeCacheCreationTokens={feed.context?.cumulativeCacheCreationTokens}
                    projects={projects}
                    // Picking a project (or 不使用项目) from the composer's
                    // ProjectPicker enters a fresh draft for that project rather than a
                    // bare setActiveProjectId — otherwise the chat snaps to whatever
                    // session that bucket last had active (the top of its list),
                    // which reads as an unexpected auto-jump. (The reload-time
                    // auto-jump was fixed separately in transcripts.ts; this is the
                    // interactive project-switch path, same symptom, different code.)
                    onSelectProject={handleNewConversationForProject}
                    onAddProject={handleAddProject}
                    configurationTarget={sessionUiAuthority.configurationTarget}
                    configurationAvailable={sessionUiAuthority.configurationAvailable}
                    conversationRoot={sessionUiAuthority.workspaceRoot}
                    conversationRootId={sessionUiAuthority.mainRootId}
                    conversationRootStatus={sessionUiAuthority.rootStatus}
                    repoStatus={
                      draftGitStatus?.projectId === activeProjectId ? draftGitStatus : null
                    }
                    welcomeNode={
                      showWelcome && activeTeam ? <TeamWelcome /> : showWelcome && botIdentity && localBotProject ? (
                        <BotWelcome bot={bot} onLibrary={() => navigateTo("digital_humans")} />
                      ) : showWelcome ? (
                        <WorkspaceWelcome projectName={activeProject?.name} pet={dogIcon} />
                      ) : null
                    }
                  />
                </TeamConversation>
              )}
            </AppMainView>

            {/* Keep session panels mounted across dock close, project selection and
          cloud views. The dock admits new buckets only after local runtime
          selection resolves; existing bodies stay hidden with their own state.
          BrowserPanel handles idle guest eviction. Empty docks mount no bodies. */}
            {(panelBuckets.length > 0 || Object.keys(panelPreloads).length > 0) && (
              <React.Suspense
                fallback={
                  !cloudSelected &&
                  projectRuntime.ready &&
                  shouldShowPanelDockFallback(activePanelState.open, isChatView) ? (
                    <div
                      className="flex shrink-0 items-center justify-center border-l border-border text-xs text-muted-foreground"
                      style={{ width: panelWidth }}
                      role="status"
                    >
                      {t("panels.common.loading")}
                    </div>
                  ) : null
                }
              >
                <PanelCatalogContext.Provider value={panelCatalog}>
                  <SessionPanelDock
                    preloads={panelPreloads}
                    setBusyForKey={setBusyForKey}
                    panelBuckets={panelBuckets}
                    panelByBucket={panelByBucket}
                    activeBucket={activeBucket}
                    isChatView={isChatView}
                    localPanelsReady={!cloudSelected && projectRuntime.ready}
                    onRestorePanelFocus={() =>
                      panelToggleRef.current?.focus({ preventScroll: true })
                    }
                    projects={projects}
                    updatePanelBucket={updatePanelBucket}
                    onRevealConsumed={onRevealConsumed}
                    onOpenCliSessionConsumed={onOpenCliSessionConsumed}
                    panelWidth={panelWidth}
                    beginPanelResize={beginPanelResize}
                    onAttachImage={(path) => void attachImageByPath(path)}
                    anchorsByBucket={anchorsByBucket}
                    removeAnchor={removeAnchor}
                    updateAnchorComment={updateAnchorComment}
                    resolveEngineSessionIdForBucket={resolveEngineSessionIdForBucket}
                    quickChatSessions={quickChatSessions}
                    activeWorkspace={sessionUiAuthority.workspaceRoot ?? null}
                    mainChat={mainChat}
                    busyKeys={busyKeys}
                    approvalForBucket={approvalForBucket}
                    noRepoCwd={noRepoCwdRef.current}
                    permissionOverrides={permissionOverrides}
                    defaultPermissionMode={defaultPermissionMode}
                    modelOverrides={modelOverrides}
                    defaultSessionModelKey={defaultActiveModelKey}
                    quickChatDrafts={quickChatDrafts}
                    quickChatAttachments={quickChatAttachments}
                    quickChatImageComposer={quickChatImageComposer}
                    imageDetail={imageDetail}
                    ensureQuickChatSession={ensureQuickChatSession}
                    restartQuickChatSession={restartQuickChatSession}
                    setQuickChatDraft={setQuickChatDraft}
                    setQuickChatAttachmentState={setQuickChatAttachmentState}
                    sendQuickChat={sendQuickChat}
                    stop={stop}
                    handleAskUserAnswer={handleAskUserAnswer}
                    decideEnvelope={decideEnvelope}
                  />
                </PanelCatalogContext.Provider>
              </React.Suspense>
            )}
          </div>
        </div>

        {newProjectDialog}

        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          commands={buildCommands({
            setViewMode: navigateTo,
            openPanel,
            openStartupSettings:
              paletteOpen && panelSessionReady && activeProject
                ? projectStartupSettings(activeProject.path, () => {
                    if (activeBucketRef.current !== activeBucket) return;
                    updatePanelBucket(activeBucket, (state) =>
                      showStartupSettings(state, activeProject.path),
                    );
                    setViewMode("chat");
                  })
                : undefined,
            openPanelPicker:
              paletteOpen && panelSessionReady && activeProject
                ? projectPanelPicker(activeProject.path, () => {
                    if (activeBucketRef.current !== activeBucket) return;
                    updatePanelBucket(activeBucket, showPanelPicker);
                    setViewMode("chat");
                  })
                : undefined,
            otherTerminals:
              paletteOpen && localPanelSessionReady && activeProject
                ? otherPanelTerminals(
                    activeProject.id,
                    activeBucket,
                    sessionIndices[activeProjectBucketSegment],
                    panelByBucket,
                    (sessionId, owner, target) => {
                      const current = () => {
                        const live = terminalOwners.current;
                        const state = live.panelByBucket[owner];
                        return Boolean(
                          live.localPanelSessionReady &&
                          activeBucketRef.current === activeBucket &&
                          state &&
                          showPanelTerminal(state, target) !== state,
                        );
                      };
                      void handleSelectSession(
                        activeProject.id,
                        sessionId,
                        current,
                        undefined,
                        () => {
                          if (activeBucketRef.current === owner)
                            updatePanelBucket(owner, (state) => showPanelTerminal(state, target));
                        },
                      );
                    },
                  )
                : [],
            panelTerminals:
              paletteOpen && localPanelSessionReady && activeProject
                ? panelTerminalChoices(activePanelState, (target) => {
                    if (activeBucketRef.current !== activeBucket) return;
                    updatePanelBucket(activeBucket, (state) => showPanelTerminal(state, target));
                    setViewMode("chat");
                  })
                : [],
            panelApps:
              paletteOpen && panelSessionReady && activeProject
                ? projectPanelChoices(activeProject.path, (key) => {
                    if (activeBucketRef.current === activeBucket)
                      openCompanionPanel(key, activeProject.path);
                  })
                : [],
            gitReviewAvailable: reviewAvailability.available,
            localRuntime: !cloudSelected && projectRuntime.ready,
            taskInboxEnabled,
            toggleSidebar,
            toggleInspector,
            openSearch: () => setSearchOpen(true),
          })}
        />

        <SessionSearchModal
          open={sessionSearchOpen}
          onClose={() => setSessionSearchOpen(false)}
          projects={projects}
          sessions={visibleSessionIndices}
          activeProjectId={activeProjectId}
          onPick={(projectId, sid) => selectVisibleSession(projectId, sid)}
        />

        <TrustGate
          projectPath={!cloudSelected && projectRuntime.ready ? sessionUiAuthority.mainRoot : null}
          onDecide={(level) => {
            setTrustDecisions((count) => count + 1);
            onPanelTrustDecision(level);
          }}
        />

        {/* Inspector panel removed — tool detail lives inline in each
          tool card's expandable body. */}
      </div>

      <PetPeekHost
        peeks={petPeeks}
        onAction={handlePetPeekAction}
        onDismiss={(peek) => settlePetPeek(peek, "dismissed")}
      />

      {isSettingsPage && (
        <div className="absolute inset-0 z-50 flex min-h-0 flex-col overflow-hidden bg-background">
          <WindowTitleBar isFullscreen={isFullscreen} />
          <div className="min-h-0 flex-1">
            <React.Suspense fallback={<PageLoading label={t("ext.common.loading")} />}>
              {view.viewMode === "settings_page" ? (
                <SettingsPage
                  key={`settings-global-${settingsNavigation}`}
                  activeProjectPath={activeProject?.path ?? null}
                  initialModule={settingsInitialModule}
                  projects={projects}
                  sessionIndices={sessionIndices}
                  onRestoreArchivedSession={handleRestoreArchivedSession}
                  onDeleteArchivedSession={handleDeleteSession}
                  isMac={isMac}
                  isFullscreen={isFullscreen}
                  onBack={() => setViewMode("chat")}
                  onOpenDigitalHumans={() => setViewMode("digital_humans")}
                  onOpenMimiSettings={({ section, fromModule }) =>
                    openMimiSettings({
                      section,
                      origin: { view: "settings_page", settingsModule: fromModule },
                    })
                  }
                  onOpenLink={openLinkCredentials}
                  onOpenCompanionPanel={openCompanionPanel}
                />
              ) : activeProject ? (
                // project_config: the same settings center, preselected to the
                // project's scope (SettingsPage opens on its project overview).
                <SettingsPage
                  // key forces a remount when hopping between the global route and
                  // a project-config route — initialProjectPath is mount-time only.
                  key={`settings-project-${activeProject.path}`}
                  activeProjectPath={activeProject.path}
                  initialProjectPath={activeProject.path}
                  projects={projects}
                  sessionIndices={sessionIndices}
                  onRestoreArchivedSession={handleRestoreArchivedSession}
                  onDeleteArchivedSession={handleDeleteSession}
                  isMac={isMac}
                  isFullscreen={isFullscreen}
                  onBack={() => setViewMode("chat")}
                  onOpenDigitalHumans={() => setViewMode("digital_humans")}
                  onOpenMimiSettings={({ section }) =>
                    openMimiSettings({ section, origin: { view: "project_config" } })
                  }
                  onOpenLink={openLinkCredentials}
                  onOpenCompanionPanel={openCompanionPanel}
                />
              ) : null}
            </React.Suspense>
          </div>
        </div>
      )}
    </AppShell>
  );
}

export { App };
export default App;
