import type {
  PetOpenSessionRequest,
  PetProjectionSnapshot,
  PetSessionSummaryRow,
  PetWorkInboxSnapshot,
  PetWorkInboxUpdate,
} from "../../preload/types";
import React from "react";
import { isPetFollowUpStateId } from "../../shared/pet-work-item-id";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";
import { useOptionalPetState } from "./PetStateProvider";
import { PetOverviewHeader, type PetActivityFilter } from "./PetOverviewHeader";
import { PetWorkTree, WorkTreeItem } from "./PetWorkTree";
import { PetLongTaskSection } from "./PetLongTaskSection";
import { PetFollowUpSection, isVisiblePetFollowUp } from "./PetFollowUpSection";
import {
  loadDismissedPetWorkItemIds,
  newerPetWorkInboxSnapshot,
  updateDismissedPetWorkItemIds,
} from "./petWorkInbox";
import { petExternalSessionLocator } from "./petExternalSession";
import { PetProgressOverview } from "./PetProgressOverview";
import { PendingDecisionSection } from "./PendingDecisionSection";
import { buildPetWorkMap, type PetWorkItem } from "./petWorkMap";
import { selectPetOverview } from "./petSelectors";
import type { PetProjectionStatus } from "./petStateReducer";
import { useFollowUps } from "./useFollowUps";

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
}: {
  projection: PetProjectionSnapshot | null;
  status: PetProjectionStatus;
  now?: number;
  onNavigate?: (request: PetOpenSessionRequest) => void;
  focusPending?: boolean;
  selectedLongTaskId?: string | null;
  excludedSessionIds?: ReadonlySet<string>;
}) {
  const { t } = useT();
  const { dispatch, longTasks, longTaskError } = useOptionalPetState();
  const [filter, setFilter] = React.useState<PetActivityFilter | null>(null);
  const [view, setView] = React.useState<"progress" | "activity">(
    focusPending || selectedLongTaskId ? "activity" : "progress",
  );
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
  const pendingItems = new Map(
    workMap.allItems?.filter((item) => item.group === "pending").map((item) => [item.id, item]),
  );
  const decisionKey = (decision: (typeof selected.pending)[number]) =>
    `pending:${decision.agentSessionId}:${decision.requestId}`;
  const decisions = selected.pending.filter((row) => pendingItems.has(decisionKey(row)));
  const nextDecisions = filter === "pending" ? decisions : decisions.slice(0, 5);
  const filteredSessionItems = workMap.allItems?.filter((item) =>
    filter === "running"
      ? item.group === "running"
      : filter === "pending" && item.group === "pending" && !item.navigation.requestId,
  );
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
  const visibleFollowUpCount = visibleFollowUps.length;
  const pendingRef = React.useRef<HTMLDivElement>(null);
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
  // An incoming deep link takes precedence over the category being browsed.
  const [lastTarget, setLastTarget] = React.useState({ focusPending, selectedLongTaskId });
  if (
    lastTarget.focusPending !== focusPending ||
    lastTarget.selectedLongTaskId !== selectedLongTaskId
  ) {
    setLastTarget({ focusPending, selectedLongTaskId });
    if (selectedLongTaskId || focusPending) {
      setFilter(null);
      setView("activity");
    }
  }
  React.useEffect(() => {
    if (!focusPending) return;
    pendingRef.current?.focus();
    pendingRef.current?.scrollIntoView({ block: "start" });
  }, [focusPending]);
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
        {(["progress", "activity"] as const).map((mode) => (
          <Button
            key={mode}
            type="button"
            size="sm"
            variant={view === mode ? "secondary" : "ghost"}
            aria-pressed={view === mode}
            data-pet-rail-view={mode}
            onClick={() => setView(mode)}
          >
            {t(mode === "progress" ? "pet.progress.title" : "pet.progress.activity")}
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
      {view === "activity" && (
        <>
          <PetOverviewHeader
            filter={filter}
            onFilter={(next) => {
              setFilter((current) => (current === next ? null : next));
              pendingRef.current?.parentElement?.scrollTo?.({ top: 0 });
            }}
            runningCount={workMap.counts.running}
            pendingCount={workMap.counts.pending}
            followUpCount={visibleFollowUpCount}
            observedAt={projection?.observedAt}
            now={fixedNow}
            loading={status === "loading"}
            reconciling={status === "reconciling"}
            retrying={status === "error"}
          />
          <div
            data-pet-world-scroll="true"
            className="min-h-0 flex-1 overflow-visible px-3 py-4 @min-[1100px]/pet-page:overflow-y-auto"
          >
            <div ref={pendingRef} tabIndex={-1} className="space-y-3 outline-none">
              {filter && (
                <Button type="button" size="sm" variant="outline" onClick={() => setFilter(null)}>
                  {t("pet.overview.allActivity")}
                </Button>
              )}
              {filter &&
                (filter === "follow-up" ? visibleFollowUpCount : workMap.counts[filter]) === 0 && (
                  <p role="status" className="px-2 py-3 text-sm text-muted-foreground">
                    {t("pet.overview.emptyFilter")}
                  </p>
                )}
              {(!filter || filter === "pending") && nextDecisions.length > 0 && (
                <PendingDecisionSection
                  pending={nextDecisions}
                  onAskMimi={(row) => {
                    dispatch({
                      type: "insert-chat-prompt",
                      draft: t("pet.pending.explainPrompt", {
                        title: row.title,
                        sessionId: row.agentSessionId,
                        requestId: row.requestId,
                      }),
                    });
                    window.dispatchEvent(new Event("codeshell:pet-compose"));
                  }}
                  canOpen={(row) => {
                    const item = pendingItems.get(decisionKey(row));
                    return Boolean(item && (!item.external || item.navigation.external));
                  }}
                  onOpen={(row) => openItem(pendingItems.get(decisionKey(row)))}
                />
              )}
              {filteredSessionItems && filteredSessionItems.length > 0 && (
                <ul className="divide-y divide-border/40">
                  {filteredSessionItems.map((item) => (
                    <WorkTreeItem key={item.id} item={item} onOpen={openItem} />
                  ))}
                </ul>
              )}
              {(!filter || filter === "follow-up") && (
                <PetFollowUpSection
                  limit={filter === "follow-up" ? followUps.length : 20}
                  rows={followUps}
                  dismissedIds={dismissedIds}
                  onDismiss={(id) => dismissItems([id])}
                  onOpen={(sessionId) => {
                    if (!projection) return;
                    onNavigate?.({
                      agentSessionId: sessionId,
                      snapshotVersion: projection.version,
                      generation: projection.generation,
                    });
                  }}
                />
              )}
              {/* Long tasks stay above the inbox: they are the most time-sensitive
              work, and the inbox opens expanded and can fill the rail. */}
              {!filter && (
                <>
                  <div data-pet-work-section="long-tasks">
                    <PetLongTaskSection
                      selectedTaskId={selectedLongTaskId}
                      onOpenSession={(sessionId) => {
                        if (!projection) return;
                        onNavigate?.({
                          agentSessionId: sessionId,
                          snapshotVersion: projection.version,
                          generation: projection.generation,
                        });
                      }}
                    />
                  </div>
                  <div data-pet-work-section="inbox">
                    <PetWorkTree
                      workMap={workMap}
                      emptyState={selected.emptyState}
                      focusPending={focusPending}
                      onDismiss={(item) => dismissItems([item.id])}
                      onArchive={async (item) => {
                        const archive = window.codeshell.pet.archiveSession;
                        if (!archive) throw new Error("Session archive is unavailable");
                        await archive(item.navigation.agentSessionId);
                      }}
                      onClearCompleted={() => dismissItems(workMap.itemIds.completed)}
                      onRestoreDismissed={restoreDismissed}
                      onOpen={openItem}
                    />
                  </div>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
