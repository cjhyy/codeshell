import React, { memo, useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { useAnchoredPopover } from "./chat/useAnchoredPopover";
import { StatusDot } from "./ui/StatusDot";
import { IconButton } from "./ui/IconButton";
import { CirclePause, Forward, PanelLeft, PanelRight, SquareTerminal, Target } from "lucide-react";
import { StatusPopover } from "./topbar/StatusPopover";
import {
  WorkspaceAuthorityNotice,
  WorkspaceIndicator,
  type WorkspaceAuthorityNoticeProps,
} from "./topbar/WorkspaceIndicator";
import {
  SessionDigitalHumanControl,
  type SessionDigitalHumanProfile,
} from "./topbar/SessionDigitalHumanControl";
import type { LiveActivity } from "./topbar/liveActivity";
import type { ActiveGoal, TaskListMessage } from "./types";
import { useT } from "./i18n";
import { sessionProfileChoiceKey, type SessionProfileChoice } from "./sessionProfileChoice";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { NotificationHistory } from "./ui/NotificationHistory";
import { SessionNoticeBell } from "./topbar/SessionNoticeBell";
import { useWindowTitleBar } from "./app/useWindowTitleBar";

interface Props {
  projectName: string | null;
  projectPath?: string | null;
  workspaceAuthority?: WorkspaceAuthorityNoticeProps;
  sessionId?: string | null;
  sessionTitle: string | null;
  workspaceProfile?: string | null;
  workspaceActiveProfileLabel?: string | null;
  workspaceProfiles?: ReadonlyArray<SessionDigitalHumanProfile>;
  workspaceProfileSwitchDisabled?: boolean;
  onWorkspaceProfileChange?: (profileName: string) => void;
  /** Three-state Session choice; `undefined` is project inheritance. */
  workspaceProfileChoice?: SessionProfileChoice;
  onWorkspaceProfileChoiceChange?: (choice: SessionProfileChoice) => void;
  busy: boolean;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  sidebarToggleRef?: React.Ref<HTMLButtonElement>;
  sidebarControlsId?: string;
  sidebarIsDialog?: boolean;
  /** Right-side panel dock (files/browser/review/terminal) open state + toggle. */
  panelOpen: boolean;
  onTogglePanel: () => void;
  panelToggleRef?: React.Ref<HTMLButtonElement>;
  isMac: boolean;
  isFullscreen: boolean;
  /** Whether the panel dock can be opened on the current surface. Draft chats
   *  may expose it because the opening action materializes their session. */
  panelAvailable?: boolean;
  /** Hide session-owned status UI on first-class non-session pages. */
  statusAvailable?: boolean;
  /** Show the compact context-selection action for the active chat. */
  contextSelectionAvailable?: boolean;
  onSelectContext?: () => void;
  /**
   * Snapshot of what the agent is doing right now. Only used to
   * populate the hover popover; the dot itself only needs `busy`.
   */
  activity?: LiveActivity;
  /** Latest TaskList snapshot. When present the popover shows the
   *  numbered task overview instead of the tool/elapsed summary. */
  tasks?: TaskListMessage | null;
  /** The session's active persistent goal (CC /goal). When present the dot
   *  shows a ◎ marker and the popover surfaces Goal controls. */
  activeGoal?: ActiveGoal | null;
  /** Legacy clear callback retained for compatibility. */
  onClearGoal?: () => void;
  /** Edit the active goal objective. */
  onUpdateGoal?: (objective: string) => void;
  /** Pause or resume active Goal driving. */
  onGoalPausedChange?: (paused: boolean) => void;
  /** Delete the active goal (agent/goalDelete). */
  onDeleteGoal?: () => void;
}

/**
 * Slim TopBar — Codex-style single-row header: macOS traffic-light
 * gutter, sidebar toggle, identity (project / session title), status.
 * Model selector, permission mode, and context token count live in
 * the composer (see ChatView). Settings access is in the sidebar's
 * pinned bottom row.
 *
 * The right-edge status dot now opens a hover popover showing the
 * current tool / step count / elapsed time, mirroring Codex's "what
 * is the agent doing right now" affordance.
 */
function TopBarImpl({
  projectName,
  projectPath,
  workspaceAuthority,
  sessionId,
  sessionTitle,
  workspaceProfile,
  workspaceProfiles = [],
  workspaceActiveProfileLabel,
  workspaceProfileSwitchDisabled = false,
  onWorkspaceProfileChange,
  workspaceProfileChoice,
  onWorkspaceProfileChoiceChange,
  busy,
  sidebarCollapsed,
  onToggleSidebar,
  sidebarToggleRef,
  sidebarControlsId,
  sidebarIsDialog,
  panelOpen,
  onTogglePanel,
  panelToggleRef,
  isMac,
  isFullscreen,
  panelAvailable = true,
  statusAvailable = true,
  contextSelectionAvailable = false,
  onSelectContext,
  activity,
  tasks,
  activeGoal,
  onClearGoal,
  onUpdateGoal,
  onGoalPausedChange,
  onDeleteGoal,
}: Props) {
  const { t } = useT();
  const headerRef = useRef<HTMLElement | null>(null);
  const workspaceNotice = workspaceAuthority?.rootStatus === "ok" ? undefined : workspaceAuthority;
  useWindowTitleBar(headerRef);
  return (
    // macOS and Windows share the app's header with native window controls,
    // so the surface that lets the user drag it is a
    // -webkit-app-region: drag surface. Tailwind v4 has no utility for
    // that property, so set it inline on the header. Interactive
    // children (the sidebar toggle, the status badge) must opt back out
    // with `no-drag`, otherwise the drag region swallows their clicks.
    <header
      ref={headerRef}
      className="flex h-[var(--cs-titlebar-height,2.75rem)] shrink-0 flex-col border-b border-border/70 text-[13px]"
      data-window-titlebar
      data-theme-surface="titlebar"
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      <div
        data-window-titlebar-content
        className="flex min-h-0 min-w-0 flex-1 items-center justify-between gap-2"
      >
        <div className="flex h-full min-w-0 flex-1 items-center">
          <div
            data-titlebar-sidebar
            className={cn(
              "flex h-full min-w-0 items-center gap-2 px-3",
              !sidebarCollapsed &&
                !sidebarIsDialog &&
                "w-[calc(var(--cs-sidebar-width,15rem)-var(--cs-titlebar-safe-start,0px))] shrink-0 border-r border-border/70",
            )}
          >
            {isMac && !isFullscreen && (
              <span data-native-controls-gutter className="w-[68px] shrink-0" aria-hidden="true" />
            )}
            <span
              className="shrink-0"
              style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
            >
              <IconButton
                ref={sidebarToggleRef}
                label={sidebarCollapsed ? t("topbar.expandSidebar") : t("topbar.collapseSidebar")}
                active={!sidebarCollapsed}
                aria-expanded={!sidebarCollapsed}
                aria-controls={sidebarControlsId}
                aria-haspopup={sidebarIsDialog ? "dialog" : undefined}
                data-sidebar-action="toggle"
                onClick={onToggleSidebar}
              >
                <PanelLeft size={14} />
              </IconButton>
            </span>
            <span
              data-window-titlebar-brand
              className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold tracking-tight"
            >
              <SquareTerminal size={17} aria-hidden="true" className="shrink-0 text-primary" />
              <span className="truncate">CodeShell</span>
            </span>
          </div>
          <div data-titlebar-identity className="min-w-0 flex-1 items-center gap-2 px-3">
            {projectName && (
              <span
                className="min-w-0 max-w-[18vw] truncate font-medium text-foreground"
                title={projectName}
              >
                {projectName}
              </span>
            )}
            {sessionId && workspaceNotice && <WorkspaceAuthorityNotice {...workspaceNotice} />}
            {projectName && sessionId && projectPath && !workspaceNotice && (
              <span
                className="shrink-0"
                style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
              >
                <WorkspaceIndicator
                  sessionId={sessionId}
                  projectPath={projectPath}
                  projectName={projectName}
                  sharedProfileLabel={workspaceActiveProfileLabel}
                  sessionBusy={busy}
                  includeProjectNameInLabel={false}
                  iconOnly
                />
              </span>
            )}
            {sessionTitle && <span className="shrink-0 text-border">/</span>}
            {/* Both identity labels may shrink so long project names leave room
            for the session title and the fixed right-side controls. */}
            {sessionTitle && (
              <span className="min-w-0 truncate text-muted-foreground" title={sessionTitle}>
                {sessionTitle}
              </span>
            )}
            <span className="min-w-0" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
              <SessionDigitalHumanControl
                sessionId={sessionId}
                profile={workspaceProfile}
                profiles={workspaceProfiles}
                disabled={workspaceProfileSwitchDisabled}
                onProfileChange={onWorkspaceProfileChange}
                choice={workspaceProfileChoice}
                onChoiceChange={onWorkspaceProfileChoiceChange}
              />
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 border-l border-border/60 pl-2">
          <NotificationHistory />
          {/* Mimi's own chat has no work-Session id here; main hides the rest. */}
          {statusAvailable && <SessionNoticeBell sessionId={sessionId} refreshKey={busy} />}
          {contextSelectionAvailable && onSelectContext && (
            <span style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
              <IconButton
                label={t("chat.contextPackage.select")}
                data-context-action="open"
                onClick={onSelectContext}
              >
                <Forward size={14} />
              </IconButton>
            </span>
          )}
          {statusAvailable && (
            <StatusBadge
              busy={busy}
              activity={activity}
              tasks={tasks ?? null}
              activeGoal={activeGoal ?? null}
              onClearGoal={onClearGoal}
              onUpdateGoal={onUpdateGoal}
              onGoalPausedChange={onGoalPausedChange}
              onDeleteGoal={onDeleteGoal}
            />
          )}
          {panelAvailable && (
            <span style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
              <IconButton
                ref={panelToggleRef}
                label={panelOpen ? t("topbar.closePanel") : t("topbar.openPanel")}
                data-panel-action="toggle"
                onClick={onTogglePanel}
                active={panelOpen}
              >
                <PanelRight size={14} />
              </IconButton>
            </span>
          )}
        </div>
      </div>
    </header>
  );
}

/**
 * Hoverable wrapper around the dot. We can't reuse pure CSS :hover
 * because the popover needs to stay visible while the cursor crosses
 * the gap between the dot and the panel — track open state in JS so
 * the panel can extend its own hover zone.
 */
function StatusBadge({
  busy,
  activity,
  tasks,
  activeGoal,
  onClearGoal,
  onUpdateGoal,
  onGoalPausedChange,
  onDeleteGoal,
}: {
  busy: boolean;
  activity?: LiveActivity;
  tasks: TaskListMessage | null;
  activeGoal: ActiveGoal | null;
  onClearGoal?: () => void;
  onUpdateGoal?: (objective: string) => void;
  onGoalPausedChange?: (paused: boolean) => void;
  onDeleteGoal?: () => void;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hasStatusDetail = Boolean(activeGoal) || (tasks?.tasks.length ?? 0) > 0 || busy;
  const popoverStyle = useAnchoredPopover(open && hasStatusDetail, anchorRef, popoverRef, {
    preferredSide: "bottom",
    align: "end",
    gap: 4,
  });
  const cancelClose = (): void => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const scheduleClose = (): void => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      // Keep the popover mounted while its inline Goal editor has focus, even
      // if the pointer temporarily leaves the hover zone.
      if (
        containerRef.current?.contains(document.activeElement) ||
        popoverRef.current?.contains(document.activeElement)
      )
        return;
      setOpen(false);
    }, 120);
  };
  useEffect(() => () => cancelClose(), []);

  /**
   * Is there anything worth opening the popover for?
   *
   * With no goal, no tasks and nothing running, StatusPopover falls back to a
   * bare "空闲" card — hovering the dot popped up a box that told you nothing.
   * The dot itself already carries that state via its colour and tooltip, so
   * skip the panel entirely instead of showing an empty one.
   */
  return (
    <div
      ref={containerRef}
      className="relative flex items-center"
      // Opt out of the header's drag region so hover/focus reach the dot.
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          const restoreFocus = popoverRef.current?.contains(document.activeElement);
          if (restoreFocus) anchorRef.current?.focus({ preventScroll: true });
          setOpen(false);
        }
      }}
      onMouseEnter={() => {
        cancelClose();
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
      onFocus={() => setOpen(true)}
      onBlur={scheduleClose}
    >
      <Button
        ref={anchorRef}
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 gap-1.5 rounded-full px-1.5"
        aria-haspopup={hasStatusDetail ? "dialog" : undefined}
        aria-expanded={hasStatusDetail ? open && hasStatusDetail : undefined}
        aria-label={t("topbar.statusDetails")}
        onClick={() => setOpen((current) => !current)}
      >
        {activeGoal &&
          // Goal marker: a target while it drives, a pause badge once it stopped
          // driving, so a paused Goal no longer looks like a running one.
          (activeGoal.paused ? (
            <CirclePause
              size={13}
              className="text-status-warn"
              data-goal-marker="paused"
              aria-label={`${t("topbar.hasActiveGoal")} · ${t("misc.status.paused")}`}
            />
          ) : (
            <Target
              size={13}
              className="text-status-running"
              data-goal-marker="active"
              aria-label={t("topbar.hasActiveGoal")}
            />
          ))}
        {/* Persistent task indicator: TodoWrite tasks used to be visible ONLY on
            hover (the popover), so users kept missing them. Show a compact
            done/total chip inline whenever tasks exist — hover still opens the
            full list. Hidden when there are no tasks. */}
        {tasks && tasks.tasks.length > 0 && (
          <span
            data-titlebar-task-count
            className="items-center gap-0.5 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground"
            title={t("topbar.tasksTip")}
          >
            <span className="text-status-ok">☑</span>
            {tasks.tasks.filter((tk) => tk.status === "completed").length}/{tasks.tasks.length}
          </span>
        )}
        <StatusDot
          status={busy ? "running" : "idle"}
          title={t(busy ? "misc.status.running" : "misc.status.idle")}
        />
      </Button>
      {open &&
        hasStatusDetail &&
        createPortal(
          <div
            ref={popoverRef}
            style={popoverStyle}
            className="w-max"
            data-status-popover="true"
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleClose}
            onFocus={cancelClose}
            onBlur={scheduleClose}
          >
            <StatusPopover
              activity={
                activity ?? {
                  lastToolName: "",
                  lastTool: null,
                  toolCount: 0,
                  turnStartedAt: 0,
                  toolInFlight: false,
                }
              }
              busy={busy}
              tasks={tasks}
              activeGoal={activeGoal}
              onClearGoal={onClearGoal}
              onUpdateGoal={onUpdateGoal}
              onGoalPausedChange={onGoalPausedChange}
              onDeleteGoal={onDeleteGoal}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * Memoized with a value-based comparator. App recomputes `activity` (and the
 * `messages`-derived `tasks`) on EVERY streamed token, handing TopBar a fresh
 * object each time — which, unmemoized, re-rendered this header ~30×/sec during
 * streaming at ~10ms a pop (the dominant non-MessageStream cost behind the
 * freeze: perf showed commit.TopBar ≈ commit.App ≫ commit.MessageStream).
 *
 * The visible header only depends on busy/projectName/sessionTitle/sidebar; the
 * `activity`/`tasks` objects feed only the hover popover. So we re-render only
 * when a *meaningful* field changes — the activity's current tool / in-flight /
 * count, or the task list identity — not on every token that merely grows the
 * streaming text. The popover, when open, still shows the latest tool because
 * those fields ARE in the comparator. (perf: topbar-rerender-per-token)
 */
function topBarPropsEqual(a: Props, b: Props): boolean {
  return (
    a.projectName === b.projectName &&
    a.projectPath === b.projectPath &&
    a.workspaceAuthority === b.workspaceAuthority &&
    a.sessionId === b.sessionId &&
    a.sessionTitle === b.sessionTitle &&
    a.workspaceProfile === b.workspaceProfile &&
    a.workspaceProfiles === b.workspaceProfiles &&
    a.workspaceActiveProfileLabel === b.workspaceActiveProfileLabel &&
    a.workspaceProfileSwitchDisabled === b.workspaceProfileSwitchDisabled &&
    a.onWorkspaceProfileChange === b.onWorkspaceProfileChange &&
    sessionProfileChoiceKey(a.workspaceProfileChoice) ===
      sessionProfileChoiceKey(b.workspaceProfileChoice) &&
    a.onWorkspaceProfileChoiceChange === b.onWorkspaceProfileChoiceChange &&
    a.busy === b.busy &&
    a.sidebarCollapsed === b.sidebarCollapsed &&
    a.isMac === b.isMac &&
    a.isFullscreen === b.isFullscreen &&
    a.onToggleSidebar === b.onToggleSidebar &&
    a.sidebarToggleRef === b.sidebarToggleRef &&
    a.sidebarControlsId === b.sidebarControlsId &&
    a.sidebarIsDialog === b.sidebarIsDialog &&
    a.panelOpen === b.panelOpen &&
    a.panelAvailable === b.panelAvailable &&
    a.onTogglePanel === b.onTogglePanel &&
    a.panelToggleRef === b.panelToggleRef &&
    a.statusAvailable === b.statusAvailable &&
    a.contextSelectionAvailable === b.contextSelectionAvailable &&
    a.onSelectContext === b.onSelectContext &&
    a.tasks === b.tasks &&
    a.activity?.lastToolName === b.activity?.lastToolName &&
    a.activity?.toolInFlight === b.activity?.toolInFlight &&
    a.activity?.toolCount === b.activity?.toolCount &&
    a.activity?.lastTool?.id === b.activity?.lastTool?.id &&
    a.activity?.lastTool?.status === b.activity?.lastTool?.status &&
    a.onClearGoal === b.onClearGoal &&
    a.onUpdateGoal === b.onUpdateGoal &&
    a.onGoalPausedChange === b.onGoalPausedChange &&
    a.onDeleteGoal === b.onDeleteGoal &&
    // Active goal drives the ◎ marker + popover Goal block, so changes must
    // re-render. Compare both value and callback identity so replacing a Goal
    // with the same objective cannot retain controls closed over the old id.
    a.activeGoal?.goalId === b.activeGoal?.goalId &&
    a.activeGoal?.revision === b.activeGoal?.revision &&
    a.activeGoal?.objective === b.activeGoal?.objective &&
    a.activeGoal?.round === b.activeGoal?.round &&
    a.activeGoal?.paused === b.activeGoal?.paused
  );
}

export const TopBar = memo(TopBarImpl, topBarPropsEqual);
