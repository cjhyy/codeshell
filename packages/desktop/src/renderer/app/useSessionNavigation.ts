import { useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import { workbenchDirectory } from "../workbenchDirectory";
import type { DiskSessionMeta } from "../automation/rebuildFromDisk";
import { findNotificationSession } from "./notificationSessionNavigation";
import { emptyPanelBucketState, type PanelBucketState } from "./appUtils";
import {
  bucketKey,
  clearBucketOverride,
  clearPanelState,
  deleteSessionLocal,
  projectBucketSegment,
  setActiveSession,
  type SessionIndex,
} from "../transcripts";
import {
  markProjectPathRemoved,
  unmarkProjectPathRemoved,
  trackedProjectFromRegistry,
  type TrackedProject,
} from "../projects";
import { planSessionDeletion } from "../sessionDeletionPlan";
import type { PermissionMode } from "../chat/PermissionPill";
import type { RunSummary } from "../../preload/types";
import type { ViewState } from "../view";
import { revealSidebarProject } from "../sidebarSessionVisibility";
import { forgetExternalRuntimeSession } from "../externalRuntimeRun";
import { forgetSessionTerminals } from "../panels/terminalLifecycle";

import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";

interface Params {
  projects: TrackedProject[];
  setProjects: Dispatch<SetStateAction<TrackedProject[]>>;
  activeProjectId: string | null;
  setActiveProjectId: Dispatch<SetStateAction<string | null>>;
  sessionIndices: Record<string, SessionIndex>;

  setCollapsedProjects: Dispatch<SetStateAction<Set<string>>>;
  setUnreadBuckets: Dispatch<SetStateAction<Set<string>>>;
  setPermissionOverrides: Dispatch<SetStateAction<Record<string, PermissionMode>>>;
  setModelOverrides: Dispatch<SetStateAction<Record<string, string>>>;
  setGoalOverrides: Dispatch<SetStateAction<Record<string, boolean>>>;
  panelByBucket: Record<string, PanelBucketState>;
  setPanelByBucket: Dispatch<SetStateAction<Record<string, PanelBucketState>>>;
  activeBucketRef: MutableRefObject<string>;
  setView: Dispatch<SetStateAction<ViewState>>;
  onOpenTrace: (sessionId?: string, traceId?: string) => void;
  /** Persist the local runtime before any local history row becomes active. */
  beforeSelectLocalSession?: (projectId: string | null) => Promise<boolean>;
}

export function useSessionNavigation({
  projects,
  setProjects,
  activeProjectId,
  setActiveProjectId,
  sessionIndices,
  setCollapsedProjects,
  setUnreadBuckets,
  setPermissionOverrides,
  setModelOverrides,
  setGoalOverrides,
  setPanelByBucket,
  activeBucketRef,
  setView,
  onOpenTrace,
  beforeSelectLocalSession,
}: Params) {
  const { t } = useT();
  const toast = useToast();
  const selectionRequest = useRef(0);
  // Latest archive/restore per Session; an older failure must not undo a newer choice.
  const archiveRequests = useRef(new Map<string, number>());
  const archiveOperations = useRef(new Map<string, Promise<void>>());
  const selectSession = async (
    projectId: string | null,
    sessionId: string,
    isCurrent?: () => boolean,
    selectionVersion?: number,
    onSelected?: () => void,
  ): Promise<void> => {
    if (isCurrent && !isCurrent()) return;
    const request = selectionVersion ?? ++selectionRequest.current;
    if (request !== selectionRequest.current) return;
    if (beforeSelectLocalSession) {
      try {
        if (!(await beforeSelectLocalSession(projectId))) return;
      } catch (error) {
        window.codeshell.log("session.select.runtime_failed", { projectId, error: String(error) });
        return;
      }
    }
    if (request !== selectionRequest.current || (isCurrent && !isCurrent())) return;
    if (
      !workbenchDirectory
        .project(projectId)
        .sessions.some((row) => row.id === sessionId && !row.archived)
    )
      return;
    const selectedBucket = bucketKey(projectId, sessionId);
    setUnreadBuckets((prev) => {
      if (!prev.has(selectedBucket)) return prev;
      const next = new Set(prev);
      next.delete(selectedBucket);
      return next;
    });
    setActiveProjectId(projectId);
    setCollapsedProjects((current) => revealSidebarProject(current, projectId));
    const nextIndex = setActiveSession(projectId, sessionId);
    const nextBucket = nextIndex.activeSessionId ? selectedBucket : bucketKey(projectId, null);
    activeBucketRef.current = nextBucket;
    window.codeshell.log("session.select", {
      repoId: projectId,
      requestedSessionId: sessionId,
      activeSessionId: nextIndex.activeSessionId,
      bucket: nextBucket,
    });
    onSelected?.();
    setView((view) => ({ ...view, viewMode: "chat" }));
  };

  const addProject = async (): Promise<void> => {
    window.codeshell.log("sidebar.add_clicked", {});
    const created = await window.codeshell.projectRegistry.createFromPicker();
    if (!created) return;
    // Reopening a registered folder reuses its project ID, which may still
    // select a legacy cloud binding. The explicit local picker owns this choice.
    if (beforeSelectLocalSession && !(await beforeSelectLocalSession(created.id))) return;
    const next = trackedProjectFromRegistry(created);
    unmarkProjectPathRemoved(next.path);
    // Main broadcasts the registry before the picker call returns. Check the
    // latest state so the broadcast and picker result cannot add the same id twice.
    setProjects((prev) =>
      prev.some((project) => project.id === next.id) ? prev : [...prev, next],
    );
    setActiveProjectId(next.id);
    void workbenchDirectory.refresh();
    window.codeshell.log("repo.added", { id: next.id, path: next.path });
  };

  const removeProject = async (id: string): Promise<void> => {
    const project = projects.find((candidate) => candidate.id === id);
    if (project) {
      try {
        await archiveAllProjectSessions(id);
        await window.codeshell.projectRegistry.remove(project.id);
      } catch (error) {
        window.codeshell.log("repo.remove_failed", { id, error: String(error) });
        toast({
          message: t("sidebar.removeProjectFailed"),
          detail: String(error),
          variant: "error",
        });
        return;
      }
      markProjectPathRemoved(project.path);
    }
    workbenchDirectory.hideProject(id);
    setProjects((prev) => prev.filter((candidate) => candidate.id !== id));
    if (activeProjectId === id) setActiveProjectId(null);
    window.codeshell.log("repo.removed", { id });
  };

  const toggleProject = (id: string): void => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const pinProject = (id: string, pinned: boolean): void => {
    const project = projects.find((candidate) => candidate.id === id);
    setProjects((prev) =>
      prev.map((candidate) => (candidate.id === id ? { ...candidate, pinned } : candidate)),
    );
    if (project) void window.codeshell.projectRegistry.setPinned(project.id, pinned);
  };

  const renameProject = async (id: string, name: string): Promise<void> => {
    const previous = projects.find((project) => project.id === id)?.displayName;
    setProjects((prev) =>
      prev.map((project) => (project.id === id ? { ...project, displayName: name } : project)),
    );
    try {
      await window.codeshell.projectRegistry.rename(id, name);
    } catch (error) {
      window.codeshell.log("repo.rename_failed", { id, error: String(error) });
      // Roll back only this request's optimistic name; a newer rename wins.
      setProjects((prev) =>
        prev.map((project) =>
          project.id === id && project.displayName === name
            ? { ...project, displayName: previous }
            : project,
        ),
      );
      toast({ message: t("sidebar.renameProjectFailed"), detail: String(error), variant: "error" });
    }
  };

  const archiveAllProjectSessions = async (id: string): Promise<void> => {
    for (const row of workbenchDirectory.project(id).sessions) {
      if (!row.archived && !row.pendingFirstRun)
        await workbenchDirectory.meta(id, row.id, { archived: true });
    }
  };

  const resetDraft = (projectId: string | null, clearOverrides: boolean): void => {
    // New conversation is a selection too: a pending history activation must
    // not replace this draft when its runtime persistence finishes later.
    selectionRequest.current += 1;
    if (activeProjectId !== projectId) setActiveProjectId(projectId);
    setCollapsedProjects((current) => revealSidebarProject(current, projectId));
    const draftBucket = bucketKey(projectId, null);
    const previousBucket = activeBucketRef.current;
    activeBucketRef.current = draftBucket;
    setActiveSession(projectId, null);
    window.codeshell.log("session.new_draft", {
      repoId: projectId,
      previousBucket,
      bucket: draftBucket,
      source: clearOverrides ? "repo" : "global",
    });
    if (clearOverrides) {
      setPermissionOverrides((prev) => clearBucketOverride(prev, draftBucket));
      setGoalOverrides((prev) => clearBucketOverride(prev, draftBucket));
      setModelOverrides((prev) => clearBucketOverride(prev, draftBucket));
    }
    void forgetSessionTerminals(draftBucket);
    clearPanelState(draftBucket);
    setPanelByBucket((prev) => ({ ...prev, [draftBucket]: emptyPanelBucketState() }));
    setView((view) => ({ ...view, viewMode: "chat" }));
  };

  const change = (
    projectId: string | null,
    sessionId: string,
    patch: import("@cjhyy/code-shell-core/session-v2").SessionMetaPatch,
  ) => {
    void workbenchDirectory
      .meta(projectId, sessionId, patch)
      .catch((error) =>
        toast({ message: t("misc.session.saveFailed"), detail: String(error), variant: "error" }),
      );
  };
  const renameSession = (projectId: string | null, id: string, title: string) =>
    change(projectId, id, { customTitle: title.trim() || null });
  const pinSession = (projectId: string | null, id: string, pinned: boolean) =>
    change(projectId, id, { pinned });

  const setSessionArchived = async (
    projectId: string | null,
    sessionId: string,
    archived: boolean,
  ): Promise<void> => {
    const request = (archiveRequests.current.get(sessionId) ?? 0) + 1;
    archiveRequests.current.set(sessionId, request);
    // Hiding a row is safe before Core agrees. The worker release round trip
    // waits behind a busy worker for up to 5s, so the row must not wait on it.
    // A restore still waits: a visible row must already be live in Core.
    if (archived) workbenchDirectory.archivePending(projectId, sessionId, true);
    // Serialize the complete release + Core marker update, not only the local
    // catalog writes. A restore must not overtake an archive's delayed release.
    const operation = (archiveOperations.current.get(sessionId) ?? Promise.resolve()).then(
      async () => {
        try {
          await workbenchDirectory.meta(projectId, sessionId, { archived });
        } catch (error) {
          // Core still holds the old marker; leave the catalog matching it.
          window.codeshell.log("session.archive.failed", {
            sessionId,
            archived,
            error: String(error),
          });
          toast({
            message: t("sidebar.archiveSessionFailed"),
            detail: String(error),
            variant: "error",
          });
        } finally {
          if (archiveRequests.current.get(sessionId) === request)
            workbenchDirectory.archivePending(projectId, sessionId, false);
        }
      },
    );
    archiveOperations.current.set(sessionId, operation);
    try {
      await operation;
    } finally {
      if (archiveOperations.current.get(sessionId) === operation) {
        archiveOperations.current.delete(sessionId);
      }
    }
  };

  const deleteSession = async (projectId: string | null, sessionId: string): Promise<void> => {
    const summary = sessionIndices[projectBucketSegment(projectId)]?.sessions.find(
      (session) => session.id === sessionId,
    );
    const plan = planSessionDeletion(
      summary ?? { id: sessionId, title: "", createdAt: 0, updatedAt: 0 },
    );
    if (summary?.source === "automation" && !plan.deleteRunId) {
      const runs = await window.codeshell.listRuns().catch(() => []);
      plan.deleteRunId = runs.find((run) => run.sessionId === sessionId)?.runId;
      if (!workbenchDirectory.project(projectId).sessions.some((row) => row.id === sessionId))
        return;
    }
    if (plan.cancelCronJobId) {
      await window.codeshell.cancelAutomationRun(plan.cancelCronJobId).catch((error) =>
        window.codeshell.log("session.delete.cancel.failed", {
          cronJobId: plan.cancelCronJobId,
          error: String(error),
        }),
      );
    }
    // A draft can already own a private child. Keep the row on a refused discard.
    try {
      if (summary?.pendingFirstRun) await window.codeshell.sessionV3?.discardDraft(sessionId);
      else await window.codeshell.deleteSession(plan.deleteEngineId);
    } catch (error) {
      window.codeshell.log("session.delete.session.failed", {
        engineId: plan.deleteEngineId,
        error: String(error),
      });
      toast({ message: t("sidebar.deleteSessionFailed"), detail: String(error), variant: "error" });
      return;
    }
    deleteSessionLocal(projectId, sessionId);
    const deletedBucket = bucketKey(projectId, sessionId);
    void forgetSessionTerminals(deletedBucket);
    clearPanelState(deletedBucket);
    setPanelByBucket((prev) => {
      if (!(deletedBucket in prev)) return prev;
      const rest = { ...prev };
      delete rest[deletedBucket];
      return rest;
    });
    // Drop the renderer's "already started on this runtime" binding. Main
    // stops the runtime itself, but a stale binding here would make a future
    // session reusing this id skip start() and send into nothing.
    forgetExternalRuntimeSession(plan.deleteEngineId);
    if (plan.deleteRunId) {
      await window.codeshell.deleteRun(plan.deleteRunId).catch((error) =>
        window.codeshell.log("session.delete.run.failed", {
          runId: plan.deleteRunId,
          error: String(error),
        }),
      );
    }
  };

  const openHistorySession = async (
    id: string,
    current: () => boolean = () => true,
  ): Promise<"opened" | "unavailable" | "cancelled"> => {
    const request = ++selectionRequest.current;
    const valid = () => request === selectionRequest.current && current();
    const lookup = () => findNotificationSession(workbenchDirectory.snapshot(), id);
    if (!lookup()) await workbenchDirectory.refresh();
    if (!valid()) return "cancelled";
    const found = lookup();
    if (!found || found.session.archived || found.session.pendingFirstRun) return "unavailable";
    let selected = false;
    await selectSession(found.projectId, found.session.id, valid, request, () => {
      selected = true;
    });
    return selected ? "opened" : valid() ? "unavailable" : "cancelled";
  };
  const openAutomationRunSession = async (run: RunSummary) => {
    if (!run.sessionId || (await openHistorySession(run.sessionId)) === "unavailable")
      onOpenTrace(run.sessionId ?? undefined, run.runId);
  };
  const openAutomationDiskSession = async (session: DiskSessionMeta) => {
    // Without a word, a Session the directory does not hold looks like a dead click.
    if ((await openHistorySession(session.engineSessionId)) === "unavailable")
      toast({ message: t("pet.navigation.notFound"), variant: "error" });
  };

  return {
    handleAddProject: addProject,
    handleRemoveProject: removeProject,
    handleToggleProject: toggleProject,
    handlePinProject: pinProject,
    handleRenameProject: renameProject,
    handleArchiveAllSessions: archiveAllProjectSessions,
    handleNewConversationForProject: (projectId: string | null) => resetDraft(projectId, true),
    handleNewConversation: () => resetDraft(activeProjectId, false),
    handleSelectSession: selectSession,
    handleRenameSession: renameSession,
    handlePinSession: pinSession,
    handleArchiveSession: setSessionArchived,
    /** Settings "Restore" goes through Core's durable archive marker too. */
    handleRestoreArchivedSession: (projectId: string | null, sessionId: string) =>
      setSessionArchived(projectId, sessionId, false),
    handleDeleteSession: deleteSession,
    handleOpenAutomationRunSession: openAutomationRunSession,
    handleOpenAutomationDiskSession: openAutomationDiskSession,
    handleOpenHistorySession: openHistorySession,
  };
}
