import type {
  PetOpenSessionRequest,
  PetProjectionSnapshot,
  PetSessionSummaryRow,
  PetWorkInboxSnapshot,
  PetWorkInboxUpdate,
} from "../../preload/types";
import React from "react";
import { isPetFollowUpStateId } from "../../shared/pet-work-item-id";
import type { MimiRecentExternalSession } from "../../shared/mimi-recent-sessions";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";
import type { ModelOption } from "../chat/ModelPill";
import { useOptionalPetState } from "./PetStateProvider";
import { isVisiblePetFollowUp } from "./PetFollowUpSection";
import {
  loadDismissedPetWorkItemIds,
  newerPetWorkInboxSnapshot,
  updateDismissedPetWorkItemIds,
} from "./petWorkInbox";
import { petExternalSessionLocator } from "./petExternalSession";
import { PetProgressOverview } from "./PetProgressOverview";
import { buildPetProgress } from "./petProgress";
import { PetProgressCountsContext, countProgressRows } from "./petProgressCounts";
import { PetRecentSessions } from "./PetRecentSessions";
import { FocusPane } from "./focus/FocusPane";
import type { FocusOpenTarget } from "./focus/focusSessions";
import { buildPetWorkMap, type PetWorkItem } from "./petWorkMap";
import { selectPetOverview } from "./petSelectors";
import type { PetProjectionStatus } from "./petStateReducer";
import { useFollowUps } from "./useFollowUps";

/** The workbench's tabs and their labels. */
const RAIL_VIEWS = {
  progress: "pet.progress.title",
  recent: "pet.recent.title",
  focus: "focus.tab",
} as const;
type RailView = keyof typeof RAIL_VIEWS;

export function selectVisibleFollowUps(
  rows: readonly PetSessionSummaryRow[],
  dismissedIds: ReadonlySet<string>,
) {
  return rows.filter((row) => isVisiblePetFollowUp(row, dismissedIds));
}

export function PetWorldPane({
  projection,
  status,
  now: fixedNow,
  onNavigate,
  focusPending = false,
  selectedLongTaskId,
  excludedSessionIds,
  modelOptions,
  onOpenFocusSettings,
}: {
  projection: PetProjectionSnapshot | null;
  status: PetProjectionStatus;
  now?: number;
  onNavigate?: (request: PetOpenSessionRequest) => void;
  focusPending?: boolean;
  selectedLongTaskId?: string | null;
  excludedSessionIds?: ReadonlySet<string>;
  /** Names the model the Focus tab's daily organize uses. */
  modelOptions?: readonly ModelOption[];
  /** Mimi settings › 记忆, where the daily Focus organize is set. */
  onOpenFocusSettings?: () => void;
}) {
  const { t } = useT();
  const { longTasks, longTaskError, delegationReceipts } = useOptionalPetState();
  const [view, setView] = React.useState<RailView>("progress");
  const selected = selectPetOverview(projection, status, fixedNow);
  const [dismissedIds, setDismissedIds] = React.useState<Set<string>>(() => new Set());
  const dismissedIdsRef = React.useRef(dismissedIds);
  const dismissedRevisionRef = React.useRef(-1);
  const dismissedActiveRef = React.useRef(true);
  const dismissedPendingMutationsRef = React.useRef(0);
  const dismissedDeferredSnapshotRef = React.useRef<PetWorkInboxSnapshot | null>(null);
  const dismissedMutationQueueRef = React.useRef(Promise.resolve());
  const applyDismissedSnapshot = React.useCallback((value: unknown) => {
    const snapshot = newerPetWorkInboxSnapshot(value, dismissedRevisionRef.current);
    if (!snapshot || !dismissedActiveRef.current) return;
    dismissedRevisionRef.current = snapshot.revision;
    const next = new Set(snapshot.dismissedIds);
    dismissedIdsRef.current = next;
    setDismissedIds(next);
  }, []);
  const receiveDismissedSnapshot = React.useCallback(
    (value: unknown) => {
      const snapshot = newerPetWorkInboxSnapshot(value, dismissedRevisionRef.current);
      if (!snapshot) return;
      if (dismissedPendingMutationsRef.current > 0) {
        if (
          !dismissedDeferredSnapshotRef.current ||
          snapshot.revision > dismissedDeferredSnapshotRef.current.revision
        ) {
          dismissedDeferredSnapshotRef.current = snapshot;
        }
        return;
      }
      applyDismissedSnapshot(snapshot);
    },
    [applyDismissedSnapshot],
  );
  const enqueueDismissedMutation = React.useCallback(
    (update: PetWorkInboxUpdate, fallbackIds: ReadonlySet<string>) => {
      dismissedPendingMutationsRef.current += 1;
      dismissedMutationQueueRef.current = dismissedMutationQueueRef.current
        .then(async () => {
          const snapshot = await updateDismissedPetWorkItemIds(
            window.codeshell.pet,
            update,
            fallbackIds,
          );
          if (snapshot) receiveDismissedSnapshot(snapshot);
        })
        .finally(() => {
          dismissedPendingMutationsRef.current -= 1;
          if (dismissedPendingMutationsRef.current !== 0) return;
          const deferred = dismissedDeferredSnapshotRef.current;
          dismissedDeferredSnapshotRef.current = null;
          if (deferred) applyDismissedSnapshot(deferred);
        });
    },
    [applyDismissedSnapshot, receiveDismissedSnapshot],
  );
  const workMap = buildPetWorkMap(selected.sessions, selected.pending, {
    dismissedIds,
    excludedSessionIds,
  });
  const openItem = (item: PetWorkItem | undefined) => {
    if (!item || !projection || (item.external && !item.navigation.external)) return;
    onNavigate?.({
      ...item.navigation,
      snapshotVersion: projection.version,
      generation: projection.generation,
    });
  };
  const followUps = useFollowUps(projection ? projection.version : null);
  const visibleFollowUps = React.useMemo(
    () => selectVisibleFollowUps(followUps, dismissedIds),
    [followUps, dismissedIds],
  );
  const dismissItems = React.useCallback(
    (ids: readonly string[]) => {
      const next = new Set(dismissedIdsRef.current);
      for (const id of ids) next.add(id);
      dismissedIdsRef.current = next;
      setDismissedIds(next);
      enqueueDismissedMutation({ action: "add", ids: [...ids] }, next);
    },
    [enqueueDismissedMutation],
  );
  const restoreDismissed = React.useCallback(() => {
    // 只还原会话行；follow-up:* 是已处理跟进的持久回执，主进程的 clear 也会
    // 保留它们，本地乐观状态必须一致，否则回包前已处理的跟进会闪现复活。
    const next = new Set([...dismissedIdsRef.current].filter(isPetFollowUpStateId));
    dismissedIdsRef.current = next;
    setDismissedIds(next);
    enqueueDismissedMutation({ action: "clear" }, next);
  }, [enqueueDismissedMutation]);
  React.useEffect(() => {
    let disposed = false;
    dismissedActiveRef.current = true;
    const api = window.codeshell.pet;
    const unsubscribe = api.onDismissedWorkItemIdsChanged((snapshot) => {
      if (!disposed) receiveDismissedSnapshot(snapshot);
    });
    void loadDismissedPetWorkItemIds(api).then((snapshot) => {
      if (!disposed) receiveDismissedSnapshot(snapshot);
    });
    return () => {
      disposed = true;
      dismissedActiveRef.current = false;
      unsubscribe();
    };
  }, [receiveDismissedSnapshot]);
  // Every summary on the Mimi page counts the overview's own rows.
  const reportProgress = React.useContext(PetProgressCountsContext);
  const progressCounts = React.useMemo(
    () =>
      countProgressRows(
        buildPetProgress(
          longTasks.tasks,
          delegationReceipts,
          workMap.allItems ?? [],
          selected.sessions,
          visibleFollowUps,
        ),
      ),
    [longTasks.tasks, delegationReceipts, workMap.allItems, selected.sessions, visibleFollowUps],
  );
  React.useEffect(() => {
    reportProgress?.(progressCounts);
  }, [reportProgress, progressCounts]);
  // An incoming deep link opens the overview, which focuses its target.
  const [lastTarget, setLastTarget] = React.useState({ focusPending, selectedLongTaskId });
  if (
    lastTarget.focusPending !== focusPending ||
    lastTarget.selectedLongTaskId !== selectedLongTaskId
  ) {
    setLastTarget({ focusPending, selectedLongTaskId });
    if (selectedLongTaskId || focusPending) setView("progress");
  }
  const openExternal = (session: MimiRecentExternalSession) => {
    if (!projection) return;
    onNavigate?.({
      agentSessionId: session.sessionId,
      external: { cli: session.source, cwd: session.cwd, sessionId: session.sessionId },
      snapshotVersion: projection.version,
      generation: projection.generation,
    });
  };
  const openFocusSession = (target: FocusOpenTarget) => {
    if (!projection) return;
    onNavigate?.({
      ...target,
      snapshotVersion: projection.version,
      generation: projection.generation,
    });
  };
  const archive = async (item: PetWorkItem) => {
    const archiveSession = window.codeshell.pet.archiveSession;
    if (!archiveSession) throw new Error("Session archive is unavailable");
    await archiveSession(item.navigation.agentSessionId);
  };
  return (
    <section
      data-pet-world-pane="deterministic"
      className="mimi-surface @container/work-pane flex min-h-0 flex-col self-stretch overflow-visible rounded-2xl @min-[1100px]/pet-page:col-start-2 @min-[1100px]/pet-page:row-start-1 @min-[1100px]/pet-page:max-h-full @min-[1100px]/pet-page:h-full @min-[1100px]/pet-page:overflow-hidden"
    >
      <div
        role="group"
        aria-label={t("pet.overview.regionLabel")}
        className="flex shrink-0 gap-1 border-b border-border/50 p-2"
      >
        {(Object.keys(RAIL_VIEWS) as RailView[]).map((mode) => (
          <Button
            key={mode}
            type="button"
            size="sm"
            variant={view === mode ? "secondary" : "ghost"}
            aria-pressed={view === mode}
            data-pet-rail-view={mode}
            onClick={() => setView(mode)}
          >
            {t(RAIL_VIEWS[mode])}
          </Button>
        ))}
      </div>
      {view === "progress" && (
        <div className="min-h-0 flex-1 overflow-visible @min-[1100px]/pet-page:overflow-y-auto">
          {status !== "ready" && (
            <p role="status" className="px-4 pt-3 text-xs text-muted-foreground">
              {t(
                status === "error"
                  ? "pet.overview.retrying"
                  : status === "loading"
                    ? "pet.overview.loading"
                    : "pet.overview.reconciling",
              )}
            </p>
          )}
          {(projection || status === "ready" || longTasks.tasks.length > 0 || longTaskError) && (
            <PetProgressOverview
              sessions={selected.sessions}
              items={workMap.allItems ?? []}
              followUps={visibleFollowUps}
              onDismiss={(id) => dismissItems([id])}
              onOpenItem={openItem}
              focusPending={focusPending}
              selectedLongTaskId={selectedLongTaskId}
              restorableCount={workMap.dismissedCount}
              onRestoreDismissed={restoreDismissed}
              onDismissMany={dismissItems}
              onArchive={archive}
              now={fixedNow}
              onOpenSession={
                projection
                  ? (sessionId) => {
                      const source = selected.sessions.find((s) => s.agentSessionId === sessionId);
                      const external = source?.external ? petExternalSessionLocator(source) : null;
                      if (source?.external && !external) return;
                      onNavigate?.({
                        agentSessionId: sessionId,
                        ...(external ? { external } : {}),
                        snapshotVersion: projection.version,
                        generation: projection.generation,
                      });
                    }
                  : undefined
              }
            />
          )}
        </div>
      )}
      {view === "recent" && (
        <PetRecentSessions
          items={workMap.allItems ?? []}
          active={view === "recent"}
          now={fixedNow}
          onOpenItem={openItem}
          onOpenExternal={openExternal}
          onArchive={archive}
          onShowFocus={() => setView("focus")}
        />
      )}
      {view === "focus" && (
        <FocusPane
          active={view === "focus"}
          items={workMap.allItems ?? []}
          now={fixedNow}
          onOpen={openFocusSession}
          modelOptions={modelOptions}
          onOpenOrganizeSettings={onOpenFocusSettings}
        />
      )}
    </section>
  );
}
