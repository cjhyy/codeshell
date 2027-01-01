import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ModeSwitch } from "./digital-humans/BotSidebar";
import { createPortal } from "react-dom";
import { useAnchoredPopover } from "./chat/useAnchoredPopover";
import {
  MessageSquare,
  MessageCircle,
  ChevronRight,
  Search,
  Folder,
  FolderOpen,
  Plus,
  MoreHorizontal,
  PenSquare,
  Archive,
  Clock,
  GitBranch,
  Loader2,
  Bot,
  Pin,
  Star,
  Trash2,
  UsersRound,
  Wrench,
} from "lucide-react";
import { Badge } from "./ui/Badge";
import { ContextMenu, type ContextMenuItem } from "./ui/ContextMenu";
import { truncateTitle } from "./ui/ConfirmDialog";
import { useConfirm, usePrompt } from "./ui/DialogProvider";
import { useToast } from "./ui/ToastProvider";
import { copyText } from "./lib/clipboard";
import { SidebarUpdaterButton } from "./updater/UpdaterBanner";
import type { ViewMode } from "./view";
import { PAGE_REGISTRY, pageEntryTitle } from "./pages/PageRegistry";
import { projectLabel, sortProjects, type TrackedProject } from "./projects";
import { NO_REPO_KEY, bucketKey, type SessionIndex, type SessionSummary } from "./transcripts";
import type { SessionStatus } from "./sessionStatus";
import { useT } from "./i18n";
import { PetSidebarEntry } from "./pet/PetSidebarEntry";
import { AccountSidebarEntry } from "./account/AccountSidebarEntry";
import { sortSidebarSessions } from "./sidebarSessionVisibility";
import { teamSidebarLabels, type TeamSidebarLabel } from "./digital-humans/teamSessions";
import { teamSidebarRows, teamSidebarSignal } from "./digital-humans/teamSidebar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { SessionWorkspace, SessionWorkspaceAuthority } from "../preload/types";
import { readWhenHostBusy } from "./workspace-trust/readWhenHostBusy";
import { TrustGate } from "./workspace-trust/TrustGate";
import { formatModifierShortcut } from "./keyboardShortcutHints";

interface SidebarProps {
  botContent?: React.ReactNode;
  onModeChange?(bot: boolean): void;
  projects: TrackedProject[];
  sessions: Record<string, SessionIndex>;
  activeTeamLabels?: ReadonlyMap<string, TeamSidebarLabel>;
  teamShortcutOrder?: React.MutableRefObject<{ projectId: string; ids: string[] } | undefined>;
  activeProjectId: string | null;
  cloudProjectId?: string | null;
  activeSessionId: string | null;
  collapsedProjects: Set<string>;
  revealedSessionIds?: Record<string, string>;
  /** Per-bucket status mark, keyed by the shared bucketKey(projectId, sessionId). */
  sessionStatuses?: Record<string, SessionStatus>;
  /** Running background work by Session id. */
  backgroundCounts?: Readonly<Record<string, number>>;
  sidebarCollapsed?: boolean;
  petPendingCount: number;
  petRunningCount: number;
  petWidgetVisible: boolean;
  sessionHistoryLoading: boolean;
  hasMoreSessionHistory: boolean;

  onSelectProject: (id: string | null) => void;
  onSelectSession: (projectId: string | null, sessionId: string) => void;
  onToggleProject: (id: string) => void;
  onAddProject: () => void;
  onRemoveProject: (id: string) => void;
  onPinProject: (id: string, pinned: boolean) => void;
  onRenameProject: (id: string, name: string) => void;
  onArchiveAllSessions: (id: string) => void;
  onNewConversationForProject: (id: string | null) => void;

  onNewConversation: () => void;
  onOpenSearch: () => void;
  /** Navigate to a registry page from the sidebar or its settings menu. */
  onNavigate: (mode: ViewMode) => void;
  onOpenProjectConfig: (id: string) => void;
  onOpenSettingsPage: () => void;
  onOpenAccountSettings: () => void;
  onOpenPetPage: () => void;
  onTogglePetWidget: () => void;
  onLoadMoreSessionHistory: () => void;

  onRenameSession: (projectId: string | null, sessionId: string, title: string) => void;
  onPinSession: (projectId: string | null, sessionId: string, pinned: boolean) => void;
  onArchiveSession: (projectId: string | null, sessionId: string, archived: boolean) => void;
  onDeleteSession: (projectId: string | null, sessionId: string) => void;

  activeProjectPath: string | null;
  viewMode: ViewMode;
  taskInboxEnabled?: boolean;
  optimizationLabEnabled?: boolean;
}

const COMPACT_SESSION_LIMIT = 5;
const PROJECT_BRANCH_CACHE_MS = 2_000;
/**
 * Cap on per-Session worktree-branch lookups (one IPC each). Chosen to comfortably
 * cover a normally-sized expanded list while keeping a ~1000-Session project from
 * issuing ~1000 concurrent state-file reads.
 */
const WORKTREE_BRANCH_LOOKUP_LIMIT = 40;
/** Rows rendered per "show more" step, so expanding never mounts ~1000 at once. */
const EXPANDED_SESSION_PAGE = 60;

type MenuTarget =
  | { kind: "project"; x: number; y: number; project: TrackedProject }
  | { kind: "session"; x: number; y: number; projectId: string | null; session: SessionSummary };

type WorkspaceChangeListeners = Set<(sessionId: string) => void>;

export function shouldPromptForPrimaryTrust(level: "trusted" | "untrusted" | "unknown"): boolean {
  return level !== "trusted";
}

export function Sidebar({
  botContent,
  onModeChange,
  taskInboxEnabled = true,
  optimizationLabEnabled = false,
  projects,
  sessions,
  activeTeamLabels,
  teamShortcutOrder,
  activeProjectId,
  cloudProjectId,
  activeSessionId,
  collapsedProjects,
  revealedSessionIds,
  sessionStatuses,
  backgroundCounts,
  petPendingCount,
  petRunningCount,
  petWidgetVisible,
  sessionHistoryLoading,
  hasMoreSessionHistory,
  onSelectProject,
  onSelectSession,
  onToggleProject,
  onAddProject,
  onRemoveProject,
  onPinProject,
  onRenameProject,
  onArchiveAllSessions,
  onNewConversationForProject,
  onNewConversation,
  onOpenSearch,
  onNavigate,
  onOpenProjectConfig,
  onOpenSettingsPage,
  onOpenAccountSettings,
  onOpenPetPage,
  onTogglePetWidget,
  onLoadMoreSessionHistory,
  onRenameSession,
  onPinSession,
  onArchiveSession,
  onDeleteSession,
  viewMode,
}: SidebarProps) {
  const { t } = useT();
  const sidebarRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [pendingPrimary, setPendingPrimary] = useState<{
    projectId: string;
    rootId: string;
    path: string;
  } | null>(null);
  const [workspaceListeners] = useState<WorkspaceChangeListeners>(() => new Set());
  const closeMenu = (): void => setMenu(null);
  const confirm = useConfirm();
  const prompt = usePrompt();
  const toast = useToast();

  // Re-render when pages register/unregister (same idiom as panels/PanelArea.tsx:158).
  useSyncExternalStore(PAGE_REGISTRY.subscribe, PAGE_REGISTRY.snapshot, PAGE_REGISTRY.snapshot);
  const navPages = PAGE_REGISTRY.navEntries();

  // Pin sort (sortProjects: pinned first, then by addedAt asc).
  const orderedProjects = useMemo(() => sortProjects(projects), [projects]);
  const editingProject = projects.find((project) => project.id === editingProjectId) ?? null;

  const primaryRead = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => primaryRead.current?.abort(), [editingProject?.id]);

  const setPrimary = useCallback(
    async (projectId: string, rootId: string, path: string): Promise<void> => {
      primaryRead.current?.abort();
      const controller = new AbortController();
      primaryRead.current = controller;
      try {
        const trust = await readWhenHostBusy(
          () => window.codeshell.getTrust(path),
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (shouldPromptForPrimaryTrust(trust)) {
          setPendingPrimary({ projectId, rootId, path });
          return;
        }
        await window.codeshell.projectRegistry.setPrimary(projectId, rootId);
      } catch (error) {
        if (!controller.signal.aborted) toast({ message: String(error), variant: "error" });
      } finally {
        if (primaryRead.current === controller) primaryRead.current = null;
      }
    },
    [toast],
  );

  // Keep one workspace listener for the whole sidebar. Project groups use the
  // event to refresh only the visible session row that changed.
  useEffect(() => {
    const subscribe = window.codeshell.onWorkspaceChanged;
    if (typeof subscribe !== "function") return;
    return subscribe(({ sessionId }) => {
      for (const listener of workspaceListeners) listener(sessionId);
    });
  }, [workspaceListeners]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const ensureFocusedVisible = (): void => {
      const focused = document.activeElement;
      if (!(focused instanceof HTMLElement) || !content.contains(focused)) return;
      const bounds = content.getBoundingClientRect();
      const target = focused.getBoundingClientRect();
      if (bounds.height <= 0) return;
      if (target.top < bounds.top) content.scrollTop += target.top - bounds.top;
      else if (target.bottom > bounds.bottom) content.scrollTop += target.bottom - bounds.bottom;
    };
    const observer = new ResizeObserver(ensureFocusedVisible);
    observer.observe(content);
    content.addEventListener("focusin", ensureFocusedVisible);
    return () => {
      observer.disconnect();
      content.removeEventListener("focusin", ensureFocusedVisible);
    };
  }, [!!botContent]);

  // No-repo conversations live under the bottom 对话 section.
  const noRepoIndex = sessions[NO_REPO_KEY];
  const noRepoSessions = useMemo(
    () => sortSidebarSessions(noRepoIndex?.sessions.filter((s) => !s.archived) ?? []),
    [noRepoIndex?.sessions],
  );

  const projectMenu = (project: TrackedProject): ContextMenuItem[] => [
    {
      label: t("sidebar.editProjectFolders"),
      onClick: () => setEditingProjectId(project.id),
    },
    {
      label: t("projectConfig.open"),
      onClick: () => onOpenProjectConfig(project.id),
    },
    {
      label: project.pinned ? t("sidebar.unpinProject") : t("sidebar.pinProject"),
      onClick: () => onPinProject(project.id, !project.pinned),
    },
    {
      label: t("sidebar.revealInFinder"),
      onClick: () => {
        void window.codeshell.revealInFinder(project.path);
      },
    },
    {
      label: t("sidebar.renameProject"),
      onClick: () => {
        void prompt({
          title: t("sidebar.renameProjectTitle"),
          message: t("sidebar.renameProjectMessage"),
          defaultValue: projectLabel(project),
        }).then((next) => {
          if (next !== null && next.trim()) onRenameProject(project.id, next.trim());
        });
      },
    },
    {
      label: t("sidebar.archiveConversations"),
      onClick: () => {
        const live = sessions[project.id]?.sessions.filter((s) => !s.archived).length ?? 0;
        if (live === 0) return;
        void confirm({
          title: t("sidebar.archiveConversationsTitle"),
          message: t("sidebar.archiveConversationsMessage", {
            name: truncateTitle(projectLabel(project), 24),
            count: live,
          }),
          confirmLabel: t("common.archive"),
        }).then((ok) => {
          if (ok) onArchiveAllSessions(project.id);
        });
      },
    },
    {
      label: t("sidebar.removeProject"),
      danger: true,
      onClick: () => {
        void confirm({
          title: t("sidebar.removeProjectTitle"),
          message: t("sidebar.removeProjectMessage", {
            name: truncateTitle(projectLabel(project), 24),
          }),
          detail: t("sidebar.removeProjectDetail"),
          confirmLabel: t("common.remove"),
          destructive: true,
        }).then((ok) => {
          if (ok) onRemoveProject(project.id);
        });
      },
    },
  ];

  const sessionMenu = (projectId: string | null, s: SessionSummary): ContextMenuItem[] => [
    {
      label: s.pinned ? t("sidebar.unpinSession") : t("sidebar.pinSession"),
      onClick: () => onPinSession(projectId, s.id, !s.pinned),
    },
    {
      label: t("sidebar.renameSession"),
      onClick: () => {
        void prompt({
          title: t("sidebar.renameSessionTitle"),
          message: t("sidebar.renameSessionMessage"),
          defaultValue: s.title,
        }).then((next) => {
          if (next !== null && next.trim()) onRenameSession(projectId, s.id, next.trim());
        });
      },
    },
    {
      label: t("sidebar.copySessionId"),
      onClick: () => {
        void copyText(s.id).then((ok) =>
          toast({
            message: ok ? t("sidebar.sessionIdCopied") : t("sidebar.copyFailed"),
            variant: ok ? "success" : "error",
          }),
        );
      },
    },
    s.archived
      ? { label: t("common.restore"), onClick: () => onArchiveSession(projectId, s.id, false) }
      : { label: t("common.archive"), onClick: () => onArchiveSession(projectId, s.id, true) },
    {
      label: t("sidebar.deleteSession"),
      danger: true,
      onClick: () => {
        void confirm({
          title: t("sidebar.deleteSessionTitle"),
          message: t("sidebar.deleteSessionMessage", { name: truncateTitle(s.title, 28) }),
          confirmLabel: t("common.delete"),
          destructive: true,
        }).then((ok) => {
          if (ok) onDeleteSession(projectId, s.id);
        });
      },
    },
  ];

  return (
    <aside
      ref={sidebarRef}
      className="flex h-full min-h-0 w-[var(--cs-sidebar-width,15rem)] max-w-full shrink-0 flex-col overflow-hidden border-r border-border/70"
      data-theme-surface="sidebar"
    >
      {onModeChange && (
        <ModeSwitch
          bot={!!botContent}
          change={(next) => {
            closeMenu();
            onModeChange(next);
          }}
        />
      )}
      {botContent ?? <div
        ref={contentRef}
        role="region"
        aria-label={t("sidebar.navigation")}
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <nav className="flex flex-col gap-1 px-3 pb-2 pt-3">
          <div className="[&>button]:rounded-lg [&>button]:px-2 [&>button]:text-[13px]">
            <PetSidebarEntry
              active={
                viewMode === "pet" || viewMode === "pet_settings" || viewMode === "pet_memory"
              }
              pendingCount={petPendingCount}
              runningCount={petRunningCount}
              onOpen={onOpenPetPage}
            />
          </div>
          <div className="my-1 border-t border-border/70" aria-hidden="true" />
          <SidebarItem
            label={t("sidebar.newConversation")}
            Icon={PenSquare}
            onClick={onNewConversation}
            active={false}
            prominent
          />
          <SidebarItem
            label={t("sidebar.search")}
            Icon={Search}
            onClick={onOpenSearch}
            active={false}
          />
          {/* NOTE: this list used to be hardcoded; the GLOBAL pending-approvals
            badge history note from the automation item still applies — the
            per-session asking dot + dock badge (setBadgeCount) cover it. */}
          {navPages.map((entry) => (
            <SidebarItem
              key={entry.key}
              label={pageEntryTitle(entry, (key) => t(key as never))}
              Icon={entry.icon}
              onClick={() => onNavigate(entry.nav!.target)}
              active={entry.nav!.isActive(viewMode)}
            />
          ))}
        </nav>

        <div>
          <div className="flex items-center justify-between px-4 pb-1 pt-2">
            <span className="text-[11px] font-semibold tracking-wide text-muted-foreground">
              {t("sidebar.projects")}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 text-muted-foreground"
              onClick={onAddProject}
              aria-label={t("sidebar.addProject")}
              title={t("sidebar.addProject")}
            >
              <Plus size={16} strokeWidth={2.25} />
            </Button>
          </div>

          <div className="px-2 pb-2">
            {orderedProjects.length === 0 && noRepoSessions.length === 0 && (
              <div className="mt-1 rounded-xl border border-dashed border-border bg-card/60 px-3 py-5 text-center">
                <FolderOpen className="mx-auto size-5 text-muted-foreground" aria-hidden />
                <p className="mt-2 text-xs font-medium text-foreground">
                  {t("sidebar.emptyTitle")}
                </p>
                <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                  {t("sidebar.emptyHint")}
                </p>
                <div className="mt-3 flex flex-col gap-1.5">
                  <Button type="button" size="sm" variant="outline" onClick={onAddProject}>
                    <Plus className="size-3.5" aria-hidden />
                    {t("sidebar.addProject")}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={onNewConversation}>
                    <MessageSquare className="size-3.5" aria-hidden />
                    {t("sidebar.emptyNewChat")}
                  </Button>
                </div>
              </div>
            )}
            {orderedProjects.map((project) => (
              <ProjectGroup
                key={project.id}
                project={project}
                localRuntime={cloudProjectId !== project.id}
                index={sessions[project.id]}
                activeTeamLabels={activeProjectId === project.id ? activeTeamLabels : undefined}
                teamShortcutOrder={activeProjectId === project.id ? teamShortcutOrder : undefined}
                collapsed={collapsedProjects.has(project.id)}
                isActiveProject={activeProjectId === project.id}
                activeSessionId={activeSessionId}
                revealedSessionId={revealedSessionIds?.[project.id]}
                statusFor={(sid) => sessionStatuses?.[bucketKey(project.id, sid)]}
                backgroundCounts={backgroundCounts}
                onToggle={() => onToggleProject(project.id)}
                onSelectProject={() => onSelectProject(project.id)}
                onSelectSession={(sid) => onSelectSession(project.id, sid)}
                onMenuClick={(x, y) => setMenu({ kind: "project", x, y, project })}
                onNewChat={() => onNewConversationForProject(project.id)}
                onProjectContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ kind: "project", x: e.clientX, y: e.clientY, project });
                }}
                onSessionContextMenu={(e, s) => {
                  e.preventDefault();
                  setMenu({
                    kind: "session",
                    x: e.clientX,
                    y: e.clientY,
                    projectId: project.id,
                    session: s,
                  });
                }}
                onPinSession={(sid, pinned) => onPinSession(project.id, sid, pinned)}
                onArchiveSession={(sid) => onArchiveSession(project.id, sid, true)}
                workspaceListeners={workspaceListeners}
              />
            ))}

            {(orderedProjects.length > 0 || noRepoSessions.length > 0) && (
              <NoRepoSection
                sessions={noRepoSessions}
                onNewChat={() => onNewConversationForProject(null)}
                activeSessionId={activeProjectId === null ? activeSessionId : null}
                statusFor={(sid) => sessionStatuses?.[bucketKey(null, sid)]}
                backgroundCounts={backgroundCounts}
                onSelectSession={(sid) => onSelectSession(null, sid)}
                onSessionContextMenu={(e, s) => {
                  e.preventDefault();
                  setMenu({
                    kind: "session",
                    x: e.clientX,
                    y: e.clientY,
                    projectId: null,
                    session: s,
                  });
                }}
                onPinSession={(sid, pinned) => onPinSession(null, sid, pinned)}
                onArchiveSession={(sid) => onArchiveSession(null, sid, true)}
              />
            )}

            {(sessionHistoryLoading || hasMoreSessionHistory) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="my-2 w-full gap-1.5 text-muted-foreground disabled:cursor-wait"
                onClick={onLoadMoreSessionHistory}
                disabled={sessionHistoryLoading}
              >
                {sessionHistoryLoading && <Loader2 size={12} className="animate-spin" />}
                {t(
                  sessionHistoryLoading
                    ? "sidebar.loadingSessionHistory"
                    : "sidebar.loadSessionHistory",
                )}
              </Button>
            )}
          </div>
        </div>
      </div>}

      <div className="shrink-0 border-t border-border/70 bg-card/40 px-2 py-2">
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <AccountSidebarEntry
              onOpenSettingsPage={onOpenSettingsPage}
              onOpenAccountSettings={onOpenAccountSettings}
              onNavigate={onNavigate}
              taskInboxEnabled={taskInboxEnabled}
              optimizationLabEnabled={optimizationLabEnabled}
              petWidgetVisible={petWidgetVisible}
              onTogglePetWidget={onTogglePetWidget}
            />
          </div>
          <SidebarUpdaterButton />
        </div>
      </div>

      {menu && (
        <ContextMenu
          container={sidebarRef.current?.closest<HTMLElement>('[role="dialog"]')}
          x={menu.x}
          y={menu.y}
          onClose={closeMenu}
          items={
            menu.kind === "project"
              ? projectMenu(menu.project)
              : sessionMenu(menu.projectId, menu.session)
          }
        />
      )}
      {editingProject && (
        <ProjectFoldersDialog
          project={editingProject}
          onClose={() => setEditingProjectId(null)}
          onMakePrimary={(rootId, path) => void setPrimary(editingProject.id, rootId, path)}
        />
      )}
      <TrustGate
        projectPath={pendingPrimary?.path ?? null}
        promptWhenUntrusted
        onDecide={(level) => {
          const pending = pendingPrimary;
          setPendingPrimary(null);
          if (level === "trusted" && pending) {
            void window.codeshell.projectRegistry
              .setPrimary(pending.projectId, pending.rootId)
              .catch((error) => toast({ message: String(error), variant: "error" }));
          }
        }}
      />
    </aside>
  );
}

function ProjectFoldersDialog({
  project,
  onClose,
  onMakePrimary,
}: {
  project: TrackedProject;
  onClose: () => void;
  onMakePrimary: (rootId: string, path: string) => void;
}) {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  const [missing, setMissing] = useState<Set<string>>(() => new Set());
  const [sessionRoots, setSessionRoots] = useState<Record<string, string[]>>({});

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      window.codeshell.projectRegistry.sessionMainRoots(project.id),
      Promise.all(
        project.roots.map(async (root) => {
          try {
            await window.codeshell.readProjectDir(project.id, root.id);
            return null;
          } catch {
            return root.id;
          }
        }),
      ),
    ]).then(([usage, missingRoots]) => {
      if (cancelled) return;
      setSessionRoots(usage);
      setMissing(new Set(missingRoots.filter((rootId): rootId is string => rootId !== null)));
    });
    return () => {
      cancelled = true;
    };
  }, [project]);

  const action = async (key: string, operation: () => Promise<unknown>): Promise<void> => {
    setBusy(key);
    try {
      await operation();
    } catch (error) {
      toast({ message: String(error), variant: "error" });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("sidebar.projectFoldersTitle")}</DialogTitle>
          <DialogDescription>{t("sidebar.projectFoldersDescription")}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[55vh] space-y-2 overflow-y-auto">
          {project.roots.map((root) => {
            const primary = root.id === project.primaryRootId;
            const sessionCount = sessionRoots[root.id]?.length ?? 0;
            return (
              <div key={root.id} className="rounded-md border border-border p-3">
                <div className="flex items-start gap-3">
                  <Folder className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">{root.name}</span>
                      {primary && (
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                          {t("sidebar.primaryFolder")}
                        </span>
                      )}
                      {missing.has(root.id) && (
                        <span className="text-xs text-status-err">
                          {t("sidebar.missingFolder")}
                        </span>
                      )}
                      {sessionCount > 0 && (
                        <span className="text-xs text-muted-foreground">
                          {t("sidebar.sessionMainRoot", { count: sessionCount })}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 truncate font-mono text-xs text-muted-foreground">
                      {root.path}
                    </div>
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null || missing.has(root.id)}
                    onClick={() =>
                      void action(`open:${root.id}`, () =>
                        window.codeshell.projectRegistry.openRoot(project.id, root.id),
                      )
                    }
                  >
                    <FolderOpen className="size-3.5" />
                    {t("sidebar.openFolder")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null || missing.has(root.id)}
                    onClick={() =>
                      void action(`reveal:${root.id}`, () =>
                        window.codeshell.projectRegistry.revealRoot(project.id, root.id),
                      )
                    }
                  >
                    {t("sidebar.revealInFinder")}
                  </Button>
                  {!primary && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy !== null || missing.has(root.id)}
                      onClick={() => onMakePrimary(root.id, root.path)}
                    >
                      <Star className="size-3.5" />
                      {t("sidebar.makePrimary")}
                    </Button>
                  )}
                  {!primary && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="text-status-err"
                      disabled={busy !== null}
                      onClick={() => {
                        void confirm({
                          title: t("sidebar.removeFolderTitle"),
                          message: t("sidebar.removeFolderMessage", { name: root.name }),
                          confirmLabel: t("common.remove"),
                          destructive: true,
                        }).then((ok) => {
                          if (ok) {
                            void action(`remove:${root.id}`, () =>
                              window.codeshell.projectRegistry.removeRoot(project.id, root.id),
                            );
                          }
                        });
                      }}
                    >
                      <Trash2 className="size-3.5" />
                      {t("common.remove")}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy !== null}
            onClick={() =>
              void action("add", () =>
                window.codeshell.projectRegistry.addRootFromPicker(project.id),
              )
            }
          >
            <Plus className="size-4" />
            {t("sidebar.addFolder")}
          </Button>
          <Button type="button" variant="solid" onClick={onClose}>
            {t("common.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SidebarItem({
  label,
  Icon,
  onClick,
  active,
  badge,
  prominent = false,
}: {
  label: string;
  Icon: React.ComponentType<{ size?: number }>;
  onClick: () => void;
  active: boolean;
  badge?: number;
  prominent?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn(
        "h-8 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[13px] font-normal transition-colors",
        prominent
          ? "cs-sidebar-create mb-1 h-9 bg-primary font-medium text-primary-foreground shadow-sm hover:bg-primary/90 hover:text-primary-foreground"
          : active
            ? "bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary"
            : "text-foreground/80 hover:bg-accent/70 hover:text-foreground",
      )}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
    >
      <Icon size={16} />
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {badge !== undefined && badge > 0 && <Badge count={badge} />}
    </Button>
  );
}

export function worktreeBranchOf(workspace: SessionWorkspace | undefined): string | undefined {
  return workspace?.kind === "worktree" ? workspace.worktree?.branch : undefined;
}

export function sessionHoverBranch(
  worktreeBranch: string | undefined,
  projectBranch: string | undefined,
): string | undefined {
  return worktreeBranch ?? projectBranch;
}

export function sessionMainRootLabel(
  project: TrackedProject,
  authority: Pick<SessionWorkspaceAuthority, "mainRootId" | "mainRootName"> | undefined,
): string {
  if (!authority?.mainRootId) return project.name;
  return (
    project.roots.find((root) => root.id === authority.mainRootId)?.name ||
    authority.mainRootName ||
    project.name
  );
}

function useProjectBranch(
  projectId: string,
  projectPath: string,
  enabled = true,
): {
  branch: string | undefined;
  refresh: () => void;
} {
  const [branch, setBranch] = useState<string | undefined>();
  const requestVersion = useRef(0);
  const pending = useRef(false);
  const freshUntil = useRef(0);

  const refresh = useCallback(() => {
    if (!enabled || pending.current || performance.now() < freshUntil.current) return;
    const version = ++requestVersion.current;
    pending.current = true;
    void window.codeshell
      .getProjectGitStatus(projectId)
      .then((status) => {
        if (version !== requestVersion.current) return;
        freshUntil.current = performance.now() + PROJECT_BRANCH_CACHE_MS;
        setBranch(status.branch ?? undefined);
      })
      .catch(() => {
        if (version === requestVersion.current) setBranch(undefined);
      })
      .finally(() => {
        if (version === requestVersion.current) pending.current = false;
      });
  }, [projectId, enabled]);

  useEffect(() => {
    setBranch(undefined);
    const invalidate = () => {
      requestVersion.current++;
      freshUntil.current = 0;
      pending.current = false;
    };
    const onBranchesChanged = (event: Event) => {
      const changedPath = (event as CustomEvent<{ cwd?: string }>).detail?.cwd;
      if (changedPath && changedPath !== projectPath) return;
      const wasRequested = pending.current || freshUntil.current > 0;
      invalidate();
      if (wasRequested) refresh();
    };
    window.addEventListener("codeshell:git-branches-changed", onBranchesChanged);
    return () => {
      invalidate();
      window.removeEventListener("codeshell:git-branches-changed", onBranchesChanged);
    };
  }, [projectPath, refresh]);

  return { branch, refresh };
}

interface VisibleSessionWorkspace {
  workspace: SessionWorkspace;
  authority?: SessionWorkspaceAuthority;
  branch?: string;
}

function useVisibleSessionWorkspaces(
  projectPath: string,
  sessions: SessionSummary[],
  workspaceListeners?: WorkspaceChangeListeners,
): Record<string, VisibleSessionWorkspace> {
  const [workspaces, setWorkspaces] = useState<Record<string, VisibleSessionWorkspace>>({});
  // Session authority + Git decoration are bounded per visible Session.
  // Expanding ~1000 Sessions used to issue an unbounded state-read burst in
  // Main, so cap this decoration path and let the rest render without it.
  //
  // Keyed by a joined string rather than the array: the effect below calls
  // setBranches, which re-renders, which produced a fresh array identity and
  // re-ran the effect — "Maximum update depth exceeded".
  const engineSessionIdKey = sessions
    .flatMap((session) => (session.engineSessionId ? [session.engineSessionId] : []))
    .slice(0, WORKTREE_BRANCH_LOOKUP_LIMIT)
    .sort()
    .join("\u0000");
  const engineSessionIds = useMemo(
    () => (engineSessionIdKey ? engineSessionIdKey.split("\u0000") : []),
    [engineSessionIdKey],
  );

  useEffect(() => {
    let cancelled = false;
    const visible = new Set(engineSessionIds);
    // Return the SAME object when nothing is stale. Building a new one every run
    // made this setState unconditional, and each render fed the effect again.
    setWorkspaces((current) => {
      const stale = Object.keys(current).filter((sessionId) => !visible.has(sessionId));
      if (stale.length === 0) return current;
      const next = { ...current };
      for (const sessionId of stale) delete next[sessionId];
      return next;
    });

    const inFlight = new Set<string>();
    const changed = new Set<string>();
    const refreshSession = async (sessionId: string) => {
      if (!visible.has(sessionId)) return;
      if (inFlight.has(sessionId)) {
        changed.add(sessionId);
        return;
      }
      inFlight.add(sessionId);
      try {
        const authorityApi = window.codeshell.getSessionWorkspaceAuthority;
        const authority =
          typeof authorityApi === "function" ? await authorityApi(sessionId) : undefined;
        if (cancelled || changed.has(sessionId)) return;
        const workspace =
          authority?.workspace ??
          (await window.codeshell.getSessionWorkspace(sessionId, projectPath));
        if (cancelled || changed.has(sessionId)) return;
        const status =
          !authority || authority.rootStatus === "ok"
            ? await window.codeshell.getSessionGitStatus(sessionId)
            : undefined;
        if (cancelled || changed.has(sessionId)) return;
        const next = { workspace, authority, branch: status?.branch ?? undefined };
        setWorkspaces((current) => ({ ...current, [sessionId]: next }));
      } catch {
        // A failed refresh must not keep an obsolete branch or root repair action.
        if (!cancelled && !changed.has(sessionId)) {
          setWorkspaces((current) => {
            if (!Object.hasOwn(current, sessionId)) return current;
            const next = { ...current };
            delete next[sessionId];
            return next;
          });
        }
      } finally {
        inFlight.delete(sessionId);
        if (changed.delete(sessionId) && !cancelled) void refreshSession(sessionId);
      }
    };
    for (const sessionId of visible) refreshSession(sessionId);
    if (visible.size) workspaceListeners?.add(refreshSession);
    return () => {
      cancelled = true;
      workspaceListeners?.delete(refreshSession);
    };
  }, [engineSessionIds, projectPath, workspaceListeners]);

  return workspaces;
}

export function ProjectGroup({
  project,
  index,
  activeTeamLabels,
  teamShortcutOrder,
  collapsed,
  isActiveProject,
  activeSessionId,
  revealedSessionId,
  statusFor,
  backgroundCounts,
  onToggle,
  onSelectProject,
  onSelectSession,
  onMenuClick,
  onNewChat,
  onProjectContextMenu,
  onSessionContextMenu,
  onPinSession,
  onArchiveSession,
  workspaceListeners,
  localRuntime = true,
}: {
  localRuntime?: boolean;
  project: TrackedProject;
  index: SessionIndex | undefined;
  activeTeamLabels?: ReadonlyMap<string, TeamSidebarLabel>;
  teamShortcutOrder?: SidebarProps["teamShortcutOrder"];
  collapsed: boolean;
  isActiveProject: boolean;
  activeSessionId: string | null;
  revealedSessionId?: string;
  statusFor: (sid: string) => SessionStatus | undefined;
  backgroundCounts?: Readonly<Record<string, number>>;
  onToggle: () => void;
  onSelectProject: () => void;
  onSelectSession: (sid: string) => void;
  onMenuClick: (x: number, y: number) => void;
  onNewChat: () => void;
  onProjectContextMenu: (e: React.MouseEvent) => void;
  onSessionContextMenu: (e: React.MouseEvent, s: SessionSummary) => void;
  onPinSession: (sid: string, pinned: boolean) => void;
  onArchiveSession: (sid: string) => void;
  workspaceListeners?: WorkspaceChangeListeners;
}) {
  const { t } = useT();
  const toast = useToast();
  const [showMore, setShowMore] = useState(false);
  /** How many EXPANDED_SESSION_PAGE-sized pages of the expanded list to render. */
  const [expandedPage, setExpandedPage] = useState(1);

  const all = index?.sessions ?? [];
  const live = useMemo(() => sortSidebarSessions(all.filter((s) => !s.archived)), [all]);
  const teamLabels = useMemo(() => activeTeamLabels ?? teamSidebarLabels(live), [activeTeamLabels, live]);

  const [openTeams, setOpenTeams] = useState<ReadonlySet<string>>(() => new Set());
  const { rows: visibleLive, hidden: hiddenLiveCount, parents, groups } = useMemo(
    () =>
      teamSidebarRows({
        sessions: live, labels: teamLabels, open: openTeams,
        active: isActiveProject ? activeSessionId : null,
        revealed: revealedSessionId, more: showMore,
        limit: COMPACT_SESSION_LIMIT, expandedLimit: expandedPage * EXPANDED_SESSION_PAGE,
      }),
    [activeSessionId, expandedPage, isActiveProject, live, revealedSessionId, showMore, openTeams, teamLabels],
  );
  useLayoutEffect(() => {
    if (!teamShortcutOrder || !groups.size) return;
    const order = { projectId: project.id, ids: visibleLive.slice(0, 9).map((row) => row.id) };
    teamShortcutOrder.current = order;
    return () => {
      if (teamShortcutOrder.current === order) teamShortcutOrder.current = undefined;
    };
  }, [teamShortcutOrder, groups, visibleLive, project.id]);
  const workspaceSessions = useMemo(
    () => (collapsed || !localRuntime ? [] : visibleLive),
    [collapsed, localRuntime, visibleLive],
  );
  const sessionWorkspaces = useVisibleSessionWorkspaces(
    project.path,
    workspaceSessions,
    workspaceListeners,
  );
  const { branch: projectBranch, refresh: refreshProjectBranch } = useProjectBranch(
    project.id,
    project.path,
    localRuntime,
  );

  return (
    <div className="mb-2">
      <div
        className={cn(
          "group flex items-center gap-1 rounded-lg px-1 text-[13px] transition-colors",
          isActiveProject ? "bg-primary/5" : "hover:bg-accent/60",
        )}
        onContextMenu={localRuntime ? onProjectContextMenu : (event) => event.preventDefault()}
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 min-w-0 flex-1 justify-start gap-2 px-1 text-[13px] hover:bg-transparent"
          aria-expanded={!collapsed}
          onClick={() => {
            setShowMore(false);
            setExpandedPage(1);
            onSelectProject();
            onToggle();
          }}
        >
          {collapsed ? (
            <Folder size={16} className="shrink-0 fill-primary/10 text-primary/80" />
          ) : (
            <FolderOpen size={16} className="shrink-0 fill-primary/15 text-primary" />
          )}
          <span className="flex-1 truncate text-left font-medium">{projectLabel(project)}</span>
          {project.pinned && (
            <span className="text-primary" title={t("sidebar.pinned")}>
              ·
            </span>
          )}
        </Button>
        <span className="flex items-center gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 text-muted-foreground hover:bg-background"
            aria-label={t("common.more")}
            title={t("common.more")}
            onClick={(e) => {
              e.stopPropagation();
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              if (localRuntime) onMenuClick(r.left, r.bottom + 2);
            }}
          >
            <MoreHorizontal size={13} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 text-muted-foreground hover:bg-background"
            aria-label={t("sidebar.newChatIn", { name: projectLabel(project) })}
            title={t("sidebar.newChatIn", { name: projectLabel(project) })}
            onClick={(e) => {
              e.stopPropagation();
              onNewChat();
            }}
          >
            <PenSquare size={13} />
          </Button>
        </span>
      </div>

      {!collapsed && (
        <>
          {live.length > 0 && (
            <ul className="ml-3 mt-1 space-y-0.5 border-l border-border/70 pl-2">
              {visibleLive.map((s, i) => {
                const peers = groups.get(s.id);
                const sessionWorkspace =
                  localRuntime && s.engineSessionId
                    ? sessionWorkspaces[s.engineSessionId]
                    : undefined;
                const worktreeBranch = worktreeBranchOf(sessionWorkspace?.workspace);
                const rootStatus = sessionWorkspace?.authority?.rootStatus;
                const repairTarget =
                  rootStatus && rootStatus !== "ok"
                    ? (project.roots.find(
                        (root) =>
                          root.id === project.primaryRootId &&
                          root.id !== sessionWorkspace.authority?.mainRootId,
                      ) ??
                      project.roots.find(
                        (root) => root.id !== sessionWorkspace.authority?.mainRootId,
                      ))
                    : undefined;
                return (
                  <SessionRow
                    key={s.id}
                    s={s}
                    teamLabel={teamLabels.get(s.id)}
                    nested={parents.has(s.id)}
                    peerCount={peers?.length}
                    teamSignal={peers && teamSidebarSignal(peers, statusFor)}
                    expanded={peers && openTeams.has(s.id)}
                    onToggleTeam={peers ? () => setOpenTeams((current) => {
                      const next = new Set(current);
                      if (!next.delete(s.id)) next.add(s.id);
                      return next;
                    }) : undefined}
                    isActive={isActiveProject && activeSessionId === s.id}
                    status={statusFor(s.id)}
                    background={backgroundCounts?.[s.engineSessionId ?? s.id]}
                    worktreeBranch={worktreeBranch}
                    branch={sessionHoverBranch(
                      worktreeBranch,
                      sessionWorkspace?.branch ?? projectBranch,
                    )}
                    folderName={sessionMainRootLabel(project, sessionWorkspace?.authority)}
                    rootStatus={rootStatus}
                    rootStatusMessage={sessionWorkspace?.authority?.rootStatusMessage}
                    repairTargetRootId={repairTarget?.id}
                    showKbd={isActiveProject && i < 5}
                    kbdIndex={i + 1}
                    onClick={() => onSelectSession(s.id)}
                    onContextMenu={(e) => {
                      if (localRuntime) onSessionContextMenu(e, s);
                      else e.preventDefault();
                    }}
                    onPin={localRuntime ? () => onPinSession(s.id, !s.pinned) : undefined}
                    onArchive={localRuntime ? () => onArchiveSession(s.id) : undefined}
                    onRepair={
                      localRuntime && s.engineSessionId && repairTarget
                        ? () => {
                            void window.codeshell.projectRegistry
                              .migrateSessionMainRoot(s.engineSessionId!, repairTarget.id)
                              .then(() =>
                                toast({
                                  message: t("sidebar.sessionRootRepairComplete"),
                                  variant: "success",
                                }),
                              )
                              .catch((error) =>
                                toast({ message: String(error), variant: "error" }),
                              );
                          }
                        : undefined
                    }
                    onHover={
                      localRuntime && !worktreeBranch && !sessionWorkspace?.branch
                        ? refreshProjectBranch
                        : undefined
                    }
                  />
                );
              })}
              {hiddenLiveCount > 0 && (
                <li>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-full justify-between px-2 text-xs text-primary"
                    // Expanding reveals one page at a time. Rendering every
                    // Session at once is what made a large project's sidebar
                    // freeze, so "expand" becomes repeatable rather than total.
                    onClick={() => {
                      if (!showMore) setShowMore(true);
                      else setExpandedPage((current) => current + 1);
                    }}
                  >
                    <span>{t("common.expand")}</span>
                    <span className="text-muted-foreground">{hiddenLiveCount}</span>
                  </Button>
                </li>
              )}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/**
 * No-repo "对话" section pinned at the bottom of the projects list. It stays
 * when it is empty, so archiving the last one does not make the group vanish.
 * Sessions here ran without a cwd; we render them flat (no folder
 * chrome) so users distinguish them at a glance from project sessions.
 */
export function NoRepoSection({
  sessions,
  onNewChat,
  activeSessionId,
  statusFor,
  backgroundCounts,
  onSelectSession,
  onSessionContextMenu,
  onPinSession,
  onArchiveSession,
}: {
  sessions: SessionSummary[];
  onNewChat: () => void;
  activeSessionId: string | null;
  statusFor: (sid: string) => SessionStatus | undefined;
  backgroundCounts?: Readonly<Record<string, number>>;
  onSelectSession: (sid: string) => void;
  onSessionContextMenu: (e: React.MouseEvent, s: SessionSummary) => void;
  onPinSession: (sid: string, pinned: boolean) => void;
  onArchiveSession: (sid: string) => void;
}) {
  const { t } = useT();
  return (
    <div className="mt-2" data-no-repo-section="">
      <div className="flex items-center justify-between pb-1 pl-2">
        <span className="text-[11px] font-semibold tracking-wide text-muted-foreground">
          {t("sidebar.conversations")}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground"
          onClick={onNewChat}
          aria-label={t("sidebar.newWithoutProject")}
          title={t("sidebar.newWithoutProject")}
        >
          <PenSquare size={14} />
        </Button>
      </div>
      {sessions.length === 0 && (
        <p className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.noConversations")}</p>
      )}
      <ul className="space-y-0.5">
        {sessions.map((s) => (
          <SessionRow
            key={s.id}
            s={s}
            isActive={activeSessionId === s.id}
            status={statusFor(s.id)}
            background={backgroundCounts?.[s.engineSessionId ?? s.id]}
            folderName={t("sidebar.unboundFolder")}
            showKbd={false}
            kbdIndex={0}
            onClick={() => onSelectSession(s.id)}
            onContextMenu={(e) => onSessionContextMenu(e, s)}
            onPin={() => onPinSession(s.id, !s.pinned)}
            onArchive={() => onArchiveSession(s.id)}
          />
        ))}
      </ul>
    </div>
  );
}

function SessionHoverCard({
  id,
  open,
  anchorRef,
  title,
  relativeTime,
  folderName,
  branch,
  onMouseEnter,
  onMouseLeave,
}: {
  id: string;
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  title: string;
  relativeTime: string;
  folderName: string;
  branch?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const style = useAnchoredPopover(open, anchorRef, cardRef, {
    preferredSide: "right",
    gap: 10,
    padding: 12,
  });

  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={cardRef}
      id={id}
      role="tooltip"
      style={style}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className="w-60 animate-in rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg fade-in-0 zoom-in-95"
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="min-w-0 flex-1 break-words text-sm font-semibold leading-5">{title}</span>
        <span className="shrink-0 text-xs font-normal text-muted-foreground">{relativeTime}</span>
      </div>
      <div className="mt-2.5 space-y-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{folderName}</span>
        </div>
        {branch && (
          <div className="flex min-w-0 items-center gap-2">
            <GitBranch className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{branch}</span>
          </div>
        )}
      </div>
    </div>,
    // The narrow sidebar is a modal with pointer/focus isolation. Its content
    // has no fixed containing block, so keep the viewport-positioned tooltip
    // inside that boundary while desktop tooltips can escape to the body.
    anchorRef.current?.closest('[role="dialog"]') ?? document.body,
  );
}

function TeamSidebarTitle({
  title, teamLabel, nested, peerCount, teamSignal,
}: Pick<SessionRowProps, "nested" | "peerCount" | "teamSignal"> & {
  title: string; teamLabel: TeamSidebarLabel;
}) {
  const { t } = useT();
  const hint = teamSignal
    ? teamSignal.count + " " + t(`digitalHumans.chat.${teamSignal.kind}`)
    : peerCount && t("digitalHumans.chat.directCount", { count: peerCount });
  const ordinal = teamLabel.ordinal && (
    <span className="shrink-0 text-[11px] font-medium tabular-nums">#{teamLabel.ordinal}</span>
  );
  return (
    <>
      {teamLabel.lead ? (
        <UsersRound className="shrink-0 text-primary" aria-label={t("digitalHumans.chat.group")} />
      ) : (
        <MessageCircle className="shrink-0" aria-label={t("digitalHumans.chat.privateLabel")} />
      )}
      <span
        data-sidebar-team={teamLabel.lead ? "group" : "direct"}
        className={cn("flex min-w-0 flex-1 text-left", nested ? "items-center gap-1" : "flex-col")}
      >
        <span className="sr-only">{title}</span>
        <span aria-hidden className="truncate leading-[17px]">
          {teamLabel.lead ? teamLabel.name : teamLabel.role}
        </span>
        {nested ? ordinal : <span className="flex min-w-0 items-center gap-1 text-[11px] leading-4">
          {ordinal}
          {!teamSignal && <span aria-hidden className="truncate">
            {teamLabel.lead ? teamLabel.role : teamLabel.name}
          </span>}
          {hint && (
            <span
              data-team-signal={teamSignal?.kind}
              className={cn(
                "shrink-0 tabular-nums",
                teamSignal?.kind === "waiting" && "font-medium text-status-warn",
                teamSignal?.kind === "running" && "text-status-running",
                teamSignal?.kind === "unread" && "text-primary",
                teamSignal?.kind === "failed" && "font-medium text-destructive",
              )}
            >
              {!teamSignal && <span aria-hidden className="mr-1 opacity-60">·</span>}{hint}
            </span>
          )}
        </span>}
      </span>
    </>
  );
}

interface SessionRowProps {
  s: SessionSummary;
  teamLabel?: TeamSidebarLabel;
  nested?: boolean;
  expanded?: boolean;
  peerCount?: number;
  teamSignal?: ReturnType<typeof teamSidebarSignal>;
  onToggleTeam?: () => void;
  isActive: boolean;
  status?: SessionStatus;
  background?: number;
  worktreeBranch?: string;
  branch?: string;
  folderName: string;
  rootStatus?: SessionWorkspaceAuthority["rootStatus"];
  rootStatusMessage?: string;
  repairTargetRootId?: string;
  showKbd: boolean;
  kbdIndex: number;
  onClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onPin?: () => void;
  onArchive?: () => void;
  onRepair?: () => void;
  onHover?: () => void;
}

function SessionRow(props: SessionRowProps) {
  // A cold row can look unchanged while runtime readiness or authority changes.
  // Keep actions current without re-rendering its memoized view on every tick.
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const actions = useMemo(
    () => ({
      onClick: () => latest.current.onClick(),
      onToggleTeam: () => latest.current.onToggleTeam?.(),
      onContextMenu: (event: React.MouseEvent) => latest.current.onContextMenu(event),
      onPin: () => latest.current.onPin?.(),
      onArchive: () => latest.current.onArchive?.(),
      onRepair: () => latest.current.onRepair?.(),
      onHover: () => latest.current.onHover?.(),
    }),
    [],
  );
  return (
    <SessionRowView
      {...props}
      onClick={actions.onClick}
      onToggleTeam={props.onToggleTeam ? actions.onToggleTeam : undefined}
      onContextMenu={actions.onContextMenu}
      onPin={props.onPin ? actions.onPin : undefined}
      onArchive={props.onArchive ? actions.onArchive : undefined}
      onRepair={props.onRepair ? actions.onRepair : undefined}
      onHover={props.onHover ? actions.onHover : undefined}
    />
  );
}

const SessionRowView = React.memo(
  function SessionRowView({
    s,
    teamLabel,
    nested,
    expanded,
    peerCount,
    teamSignal,
    onToggleTeam,
    isActive,
    status,
    background,
    worktreeBranch,
    branch,
    folderName,
    rootStatus,
    rootStatusMessage,
    repairTargetRootId,
    showKbd,
    kbdIndex,
    onClick,
    onContextMenu,
    onPin,
    onArchive,
    onRepair,
    onHover,
  }: SessionRowProps) {
    const { t, lang } = useT();
    const [confirming, setConfirming] = useState(false);
    const [hoverCardOpen, setHoverCardOpen] = useState(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const rowRef = useRef<HTMLLIElement>(null);
    const hoverCardId = useId();
    const cancelHoverClose = (): void => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
    const scheduleHoverClose = (): void => {
      cancelHoverClose();
      hoverTimerRef.current = setTimeout(() => setHoverCardOpen(false), 120);
    };

    useEffect(() => {
      return () => {
        if (timerRef.current) clearTimeout(timerRef.current);
        if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      };
    }, []);

    useEffect(() => {
      if (!onArchive) {
        if (timerRef.current) clearTimeout(timerRef.current);
        setConfirming(false);
      }
    }, [onArchive]);

    const armConfirm = (e: React.MouseEvent): void => {
      e.stopPropagation();
      setConfirming(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      // Auto-revert if the user wanders off — same "tap twice or it cancels"
      // pattern as the screenshot reference.
      timerRef.current = setTimeout(() => setConfirming(false), 2500);
    };

    const fireArchive = (e: React.MouseEvent): void => {
      e.stopPropagation();
      if (timerRef.current) clearTimeout(timerRef.current);
      setConfirming(false);
      onArchive?.();
    };

    const togglePin = (e: React.MouseEvent): void => {
      e.stopPropagation();
      onPin?.();
    };

    return (
      <>
        <li
          ref={rowRef}
          aria-describedby={hoverCardOpen ? hoverCardId : undefined}
          className={cn(
            "group flex items-center gap-1 rounded-lg px-1 text-[13px] transition-colors",
            isActive
              ? "bg-primary/10 font-medium text-primary"
              : "text-muted-foreground hover:bg-accent/60",
            s.archived && "opacity-60",
            nested && "ml-5",
          )}
          onContextMenu={onContextMenu}
          onMouseEnter={(event) => {
            cancelHoverClose();
            if (event.target instanceof Element && event.target.closest("[data-toggle-team]")) return;
            hoverTimerRef.current = setTimeout(() => setHoverCardOpen(true), 350);
            onHover?.();
          }}
          onFocus={onHover}
          onMouseLeave={() => {
            scheduleHoverClose();
            if (confirming) {
              if (timerRef.current) clearTimeout(timerRef.current);
              setConfirming(false);
            }
          }}
        >
          {onToggleTeam && teamLabel && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="-mr-1.5 size-6 shrink-0 text-muted-foreground"
              data-toggle-team={s.id}
              aria-expanded={expanded}
              aria-label={t(expanded ? "digitalHumans.chat.foldGroup" : "digitalHumans.chat.unfoldGroup", {
                name: teamLabel.name + (teamLabel.ordinal ? " #" + teamLabel.ordinal : ""),
              })}
              onClick={() => {
                cancelHoverClose();
                setHoverCardOpen(false);
                onToggleTeam();
              }}
            >
              <ChevronRight className={cn("size-3.5 motion-safe:transition-transform", expanded && "rotate-90")} aria-hidden />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              "h-8 min-w-0 flex-1 justify-start gap-1.5 px-1.5 text-[13px] hover:bg-transparent",
              teamLabel && !nested && "h-11",
              isActive ? "font-medium" : "font-normal",
            )}
            aria-current={isActive ? "page" : undefined}
            onClick={onClick}
          >
            {s.source === "automation" && (
              <Clock
                className="h-3 w-3 shrink-0 text-muted-foreground"
                aria-label={t("sidebar.automationLabel")}
              />
            )}
            {worktreeBranch && (
              <GitBranch
                className="h-3 w-3 shrink-0 text-primary"
                aria-label={t("sidebar.worktreeBranch", { branch: worktreeBranch })}
              />
            )}
            {teamLabel && (
              <TeamSidebarTitle title={s.title} teamLabel={teamLabel} nested={nested}
                peerCount={peerCount} teamSignal={teamSignal} />
            )}
            {!teamLabel && s.teamId && (
              <UsersRound
                className={cn(
                  "h-3 w-3 shrink-0",
                  s.teamRole === "lead" ? "text-primary" : "text-muted-foreground",
                )}
                aria-label={t(
                  s.teamRole === "lead" ? "sidebar.teamLeadSession" : "sidebar.teamMemberSession",
                )}
              />
            )}
            {!teamLabel && <span className="flex-1 truncate text-left">{s.title}</span>}
            {rootStatus && rootStatus !== "ok" && (
              <span
                data-session-root-status={rootStatus}
                title={rootStatusMessage}
                className="shrink-0 rounded bg-destructive/10 px-1 py-0.5 text-[9px] font-medium text-destructive"
              >
                {t(
                  rootStatus === "dir_missing"
                    ? "sidebar.sessionRootDirMissing"
                    : "sidebar.sessionRootRemoved",
                )}
              </span>
            )}
            {s.pinned && (
              <Pin
                className="h-3 w-3 shrink-0 fill-current text-primary"
                aria-label={t("sidebar.pinnedSession")}
              />
            )}
            {/* Its turn is over but work it started is not. While a turn runs, the
              spinner already says so. */}
            {!!background && status !== "running" && (
              <span
                data-session-background={background}
                className="flex h-4 shrink-0 items-center gap-0.5 rounded-full bg-status-running/15 px-1.5 text-[10px] font-medium tabular-nums text-status-running"
                aria-label={t("sidebar.sessionBackground", { count: background })}
                title={t("sidebar.sessionBackground", { count: background })}
                role="img"
              >
                <Bot className="h-3 w-3 motion-safe:animate-pulse" aria-hidden />
                {background}
              </span>
            )}
            {status === "running" ? (
              <Loader2
                className="h-3 w-3 shrink-0 animate-spin text-status-running"
                aria-label={t("sidebar.sessionRunning")}
              />
            ) : status === "asking" ? (
              <span
                className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-primary"
                aria-label={t("sidebar.sessionAsking")}
                role="img"
              />
            ) : status === "unread" ? (
              <span
                className="h-2 w-2 shrink-0 rounded-full bg-primary"
                aria-label={t("sidebar.sessionUnread")}
                role="img"
              />
            ) : s.runStatus === "failed" ? (
              <span
                data-session-failed
                className="h-2 w-2 shrink-0 rounded-full bg-status-err"
                aria-label={t("sidebar.sessionFailed")}
                title={t("sidebar.sessionFailed")}
                role="img"
              />
            ) : null}
          </Button>
          {rootStatus && rootStatus !== "ok" && onRepair && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 shrink-0 gap-1 px-1.5 text-[10px] text-primary"
              title={rootStatusMessage}
              data-repair-target-root-id={repairTargetRootId}
              onClick={(event) => {
                event.stopPropagation();
                onRepair();
              }}
            >
              <Wrench size={11} />
              {t("sidebar.repairSessionRoot")}
            </Button>
          )}
          <span className="relative flex shrink-0 items-center">
            {confirming && onArchive ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-xs text-status-err hover:bg-background"
                onClick={fireArchive}
                aria-label={t("sidebar.confirmArchive")}
                title={t("sidebar.confirmArchive")}
              >
                {t("common.confirm")}
              </Button>
            ) : (
              <>
                {/* Shortcut / relative-time badge sits in normal flow and defines
                    the slot width. */}
                {showKbd ? (
                  <kbd className="rounded bg-muted px-1 text-[10px] text-muted-foreground">
                    {formatModifierShortcut(
                      globalThis.window?.codeshell?.platform,
                      String(kbdIndex),
                      "symbol",
                    )}
                  </kbd>
                ) : (
                  <span className="text-[10px] text-muted-foreground">
                    {formatRelative(s.updatedAt, lang)}
                  </span>
                )}
                <span className="absolute right-0 z-10 flex bg-accent opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                  {onPin && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className={cn(
                        "size-6 text-muted-foreground hover:bg-background",
                        s.pinned && "text-primary",
                      )}
                      onClick={togglePin}
                      aria-label={s.pinned ? t("sidebar.unpinSession") : t("sidebar.pinSession")}
                      title={s.pinned ? t("sidebar.unpinSession") : t("sidebar.pinSession")}
                    >
                      <Pin size={12} className={s.pinned ? "fill-current" : undefined} />
                    </Button>
                  )}
                  {onArchive && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-6 text-muted-foreground hover:bg-background"
                      onClick={armConfirm}
                      aria-label={t("common.archive")}
                      title={t("common.archive")}
                    >
                      <Archive size={12} />
                    </Button>
                  )}
                </span>
              </>
            )}
          </span>
        </li>
        <SessionHoverCard
          id={hoverCardId}
          open={hoverCardOpen}
          anchorRef={rowRef}
          title={s.title}
          relativeTime={formatRelative(s.updatedAt, lang)}
          folderName={folderName}
          branch={branch}
          onMouseEnter={cancelHoverClose}
          onMouseLeave={scheduleHoverClose}
        />
      </>
    );
  },
  /**
   * Re-render only when the row's own output changes. `s` is a new object on each
   * index write, so compare the fields the row actually renders instead of identity.
   */
  (prev, next) =>
    prev.s.id === next.s.id &&
    prev.s.title === next.s.title &&
    prev.s.pinned === next.s.pinned &&
    prev.s.archived === next.s.archived &&
    prev.s.updatedAt === next.s.updatedAt &&
    prev.s.source === next.s.source &&
    prev.s.teamId === next.s.teamId &&
    prev.s.teamRole === next.s.teamRole &&
    prev.teamLabel?.name === next.teamLabel?.name &&
    prev.teamLabel?.role === next.teamLabel?.role &&
    prev.teamLabel?.lead === next.teamLabel?.lead &&
    prev.teamLabel?.ordinal === next.teamLabel?.ordinal &&
    prev.expanded === next.expanded &&
    prev.nested === next.nested &&
    prev.peerCount === next.peerCount &&
    prev.teamSignal?.count === next.teamSignal?.count &&
    prev.teamSignal?.kind === next.teamSignal?.kind &&
    prev.onToggleTeam === next.onToggleTeam &&
    prev.s.workspaceProfile === next.s.workspaceProfile &&
    prev.s.runStatus === next.s.runStatus &&
    prev.isActive === next.isActive &&
    prev.status === next.status &&
    prev.background === next.background &&
    prev.worktreeBranch === next.worktreeBranch &&
    prev.branch === next.branch &&
    prev.folderName === next.folderName &&
    prev.rootStatus === next.rootStatus &&
    prev.rootStatusMessage === next.rootStatusMessage &&
    prev.repairTargetRootId === next.repairTargetRootId &&
    prev.showKbd === next.showKbd &&
    prev.kbdIndex === next.kbdIndex &&
    prev.onClick === next.onClick &&
    prev.onContextMenu === next.onContextMenu &&
    prev.onPin === next.onPin &&
    prev.onArchive === next.onArchive &&
    prev.onRepair === next.onRepair &&
    prev.onHover === next.onHover,
);

export function formatRelative(ts: number, lang: "zh" | "en", now = Date.now()): string {
  const delta = Math.max(0, now - ts);
  const sec = Math.floor(delta / 1000);
  const locale = lang === "zh" ? "zh-CN" : "en";
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" });
  if (sec < 60) return formatter.format(-sec, "second");
  const min = Math.floor(sec / 60);
  if (min < 60) return formatter.format(-min, "minute");
  const hr = Math.floor(min / 60);
  if (hr < 24) return formatter.format(-hr, "hour");
  const day = Math.floor(hr / 24);
  if (day < 30) return formatter.format(-day, "day");
  const month = Math.floor(day / 30);
  if (month < 12) return formatter.format(-month, "month");
  const year = Math.floor(day / 365);
  return formatter.format(-year, "year");
}
