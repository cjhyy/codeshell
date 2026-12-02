import { useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import { importAutomationRuns } from "../automation/importRuns";
import { isCaseInsensitivePlatform } from "../automation/pathMatch";
import { planDiskRebuild, type DiskSessionMeta } from "../automation/rebuildFromDisk";
import { emptyPanelBucketState, type PanelBucketState } from "./appUtils";
import {
  archiveAllSessions,
  archiveSession,
  bucketKey,
  clearBucketOverride,
  clearPanelState,
  deleteSessionLocal,
  loadSessionIndex,
  projectBucketSegment,
  renameSessionLocal,
  setActiveSession,
  setSessionPinnedLocal,
  upsertImportedSession,
  type SessionIndex,
  type SessionSummary,
} from "../transcripts";
import {
  loadProjects,
  makeCreateProjectForCwd,
  markProjectPathRemoved,
  projectLabel,
  unmarkProjectPathRemoved,
  trackedProjectFromRegistry,
  resolveProjectCwds,
  type TrackedProject,
} from "../projects";
import { planSessionDeletion } from "../sessionDeletionPlan";
import {
  releaseWorkspaceForArchive,
  releaseWorkspacesForArchiveMany,
} from "../workspaceArchiveRelease";
import type { PermissionMode } from "../chat/PermissionPill";
import type { RunSummary } from "../../preload/types";
import type { ViewState } from "../view";
import { revealSidebarProject } from "../sidebarSessionVisibility";
import { forgetExternalRuntimeSession } from "../externalRuntimeRun";
import { forgetSessionTerminals } from "../panels/terminalLifecycle";
import { openActivitySession } from "../activity/openActivitySession";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";

interface Params {
  projects: TrackedProject[];
  setProjects: Dispatch<SetStateAction<TrackedProject[]>>;
  activeProjectId: string | null;
  setActiveProjectId: Dispatch<SetStateAction<string | null>>;
  sessionIndices: Record<string, SessionIndex>;
  setSessionIndices: Dispatch<SetStateAction<Record<string, SessionIndex>>>;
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

export interface DiskSessionOpenGuard {
  isCurrent: () => boolean;
  /** Recheck disk/catalog availability after asynchronous workspace resolution. */
  validate: () => Promise<boolean>;
}

export function useSessionNavigation({
  projects,
  setProjects,
  activeProjectId,
  setActiveProjectId,
  sessionIndices,
  setSessionIndices,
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
    setSessionIndices((prev) => ({
      ...prev,
      [projectBucketSegment(projectId)]: nextIndex,
    }));
    window.codeshell.log("session.select", {
      repoId: projectId,
      requestedSessionId: sessionId,
      activeSessionId: nextIndex.activeSessionId,
      bucket: nextBucket,
    });
    onSelected?.();
    setView((view) => ({ ...view, viewMode: "chat" }));
  };

  const findSessionByEngineId = (
    engineSessionId: string,
  ): { projectId: string | null; session: SessionSummary } | null => {
    const projectsNow = loadProjects();
    for (const projectId of [null, ...projectsNow.map((project) => project.id)]) {
      const session = loadSessionIndex(projectId).sessions.find(
        (candidate) =>
          candidate.engineSessionId === engineSessionId || candidate.id === engineSessionId,
      );
      if (session) return { projectId, session };
    }
    return null;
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
    setSessionIndices((prev) =>
      prev[next.id] ? prev : { ...prev, [next.id]: loadSessionIndex(next.id) },
    );
    window.codeshell.log("repo.added", { id: next.id, path: next.path });
  };

  const removeProject = async (id: string): Promise<void> => {
    const project = projects.find((candidate) => candidate.id === id);
    const index = sessionIndices[projectBucketSegment(id)] ?? loadSessionIndex(id);
    if (project) {
      // Main releases a Session's worktree through its live project authority,
      // so detach and archive every Session before that authority is removed.
      await releaseWorkspacesForArchiveMany(index.sessions, window.codeshell);
      try {
        await window.codeshell.projectRegistry.remove(project.id);
      } catch (error) {
        window.codeshell.log("repo.remove_failed", { id, error: String(error) });
        toast({
          message: t("sidebar.removeProjectFailed"),
          detail: String(error),
          variant: "error",
        });
        // The Sessions are already archived in Core; keep the row's catalog in step.
        let working = loadSessionIndex(id);
        for (const session of working.sessions) {
          if (!session.archived) working = archiveSession(id, session.id, true);
        }
        setSessionIndices((prev) => ({ ...prev, [projectBucketSegment(id)]: working }));
        return;
      }
      markProjectPathRemoved(project.path);
    }
    const archived = project ? archiveAllSessions(id, projectLabel(project)) : undefined;
    setProjects((prev) => prev.filter((candidate) => candidate.id !== id));
    if (activeProjectId === id) setActiveProjectId(null);
    setSessionIndices((prev) => {
      if (archived) return { ...prev, [id]: archived };
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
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
    const index = sessionIndices[id];
    if (!index) return;
    await releaseWorkspacesForArchiveMany(index.sessions, window.codeshell);
    setSessionIndices((prev) => {
      const current = prev[id];
      if (!current) return prev;
      let working = current;
      for (const session of current.sessions) {
        if (!session.archived) working = archiveSession(id, session.id, true);
      }
      return { ...prev, [id]: working };
    });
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
    const nextIndex = setActiveSession(projectId, null);
    setSessionIndices((prev) => ({
      ...prev,
      [projectBucketSegment(projectId)]: nextIndex,
    }));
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

  const renameSession = (projectId: string | null, sessionId: string, title: string): void => {
    const next = renameSessionLocal(projectId, sessionId, title, true);
    setSessionIndices((prev) => ({
      ...prev,
      [projectBucketSegment(projectId)]: next,
    }));
  };

  const pinSession = (projectId: string | null, sessionId: string, pinned: boolean): void => {
    const next = setSessionPinnedLocal(projectId, sessionId, pinned);
    setSessionIndices((prev) => ({
      ...prev,
      [projectBucketSegment(projectId)]: next,
    }));
  };

  const setSessionArchived = async (
    projectId: string | null,
    sessionId: string,
    archived: boolean,
  ): Promise<void> => {
    const summary = sessionIndices[projectBucketSegment(projectId)]?.sessions.find(
      (session) => session.id === sessionId,
    );
    const request = (archiveRequests.current.get(sessionId) ?? 0) + 1;
    archiveRequests.current.set(sessionId, request);
    const commit = (value: boolean): void => {
      const next = archiveSession(projectId, sessionId, value);
      setSessionIndices((prev) => ({
        ...prev,
        [projectBucketSegment(projectId)]: next,
      }));
    };
    // Hiding a row is safe before Core agrees. The worker release round trip
    // waits behind a busy worker for up to 5s, so the row must not wait on it.
    // A restore still waits: a visible row must already be live in Core.
    if (archived) commit(true);
    // Serialize the complete release + Core marker update, not only the local
    // catalog writes. A restore must not overtake an archive's delayed release.
    const operation = (archiveOperations.current.get(sessionId) ?? Promise.resolve()).then(
      async () => {
        try {
          await releaseWorkspaceForArchive(summary, archived, window.codeshell);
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
          if (archived && archiveRequests.current.get(sessionId) === request) commit(false);
          return;
        }
        if (!archived && archiveRequests.current.get(sessionId) === request) commit(false);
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
    if (plan.cancelCronJobId) {
      await window.codeshell.cancelAutomationRun(plan.cancelCronJobId).catch((error) =>
        window.codeshell.log("session.delete.cancel.failed", {
          cronJobId: plan.cancelCronJobId,
          error: String(error),
        }),
      );
    }
    // The local delete writes a permanent catalog tombstone, so commit it only
    // after Main has deleted the Session. A refusal keeps the row for a retry.
    try {
      await window.codeshell.deleteSession(plan.deleteEngineId);
    } catch (error) {
      window.codeshell.log("session.delete.session.failed", {
        engineId: plan.deleteEngineId,
        error: String(error),
      });
      toast({ message: t("sidebar.deleteSessionFailed"), detail: String(error), variant: "error" });
      return;
    }
    const next = deleteSessionLocal(projectId, sessionId);
    setSessionIndices((prev) => ({
      ...prev,
      [projectBucketSegment(projectId)]: next,
    }));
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

  const openAutomationRunSession = async (run: RunSummary): Promise<void> => {
    // Reserve the navigation intent before importing/resolving its workspace.
    // A later direct selection or new draft must win during either await.
    const request = ++selectionRequest.current;
    const isCurrent = () => request === selectionRequest.current;
    if (!run.sessionId) {
      onOpenTrace(run.sessionId ?? undefined, run.runId);
      return;
    }
    const existing = findSessionByEngineId(run.sessionId);
    if (existing) {
      await selectSession(existing.projectId, existing.session.id, isCurrent, request);
      return;
    }
    const projectsNow = loadProjects();
    const touchedProjectIds = new Set<string | null>();
    const projectFactory = makeCreateProjectForCwd(projectsNow);
    const cwd = run.cwd;
    const resolvedForCwd = await resolveProjectCwds([cwd], "automation-import");
    if (!isCurrent()) return;
    await importAutomationRuns(
      [{ ...run, sessionId: run.sessionId, cwd, source: "automation" }],
      projectsNow,
      {
        caseInsensitive: isCaseInsensitivePlatform(),
        existingEngineSessionIds: new Set(),
        cap: 1,
        createProjectForCwd: projectFactory.createProjectForCwd,
        resolvedForCwd,
        writeImported: (projectId, summary) => {
          upsertImportedSession(projectId, summary);
          touchedProjectIds.add(projectId);
        },
      },
    );
    if (!isCurrent()) return;
    if (projectFactory.changed()) setProjects(projectsNow.slice());
    if (touchedProjectIds.size > 0) {
      setSessionIndices((prev) => {
        const next = { ...prev };
        for (const projectId of touchedProjectIds) {
          next[projectBucketSegment(projectId)] = loadSessionIndex(projectId);
        }
        return next;
      });
    }
    const imported = findSessionByEngineId(run.sessionId);
    if (imported) await selectSession(imported.projectId, imported.session.id, isCurrent, request);
    else {
      onOpenTrace(run.sessionId ?? undefined, run.runId);
    }
  };

  const openAutomationDiskSession = async (
    session: DiskSessionMeta,
    guard?: DiskSessionOpenGuard,
    selectionVersion?: number,
    onSelected?: () => void,
  ): Promise<void> => {
    if (guard && !guard.isCurrent()) return;
    const request = selectionVersion ?? ++selectionRequest.current;
    if (request !== selectionRequest.current) return;
    const isCurrent = () =>
      request === selectionRequest.current && (guard ? guard.isCurrent() : true);
    const existing = findSessionByEngineId(session.engineSessionId);
    if (existing) {
      if (guard && existing.session.archived) return;
      await selectSession(existing.projectId, existing.session.id, isCurrent, request, onSelected);
      return;
    }
    const projectsNow = loadProjects();
    const projectFactory = makeCreateProjectForCwd(projectsNow);
    const cwd = session.cwd;
    const resolvedForCwd = await resolveProjectCwds([cwd], "disk-rebuild");
    if (!isCurrent()) return;
    if (guard) {
      if (!(await guard.validate()) || !isCurrent()) return;
      // Another importer may have finished while roots or metadata were loading.
      const latest = findSessionByEngineId(session.engineSessionId);
      if (latest) {
        if (!latest.session.archived)
          await selectSession(latest.projectId, latest.session.id, isCurrent, request, onSelected);
        return;
      }
    }
    const [placement] = planDiskRebuild([{ ...session, cwd }], projectsNow, {
      caseInsensitive: isCaseInsensitivePlatform(),
      createProjectForCwd: projectFactory.createProjectForCwd,
      resolvedForCwd,
    });
    if (!placement) return;
    const nextIndex = upsertImportedSession(placement.projectId, placement.summary);
    if (projectFactory.changed()) setProjects(projectsNow.slice());
    setSessionIndices((prev) => ({
      ...prev,
      [projectBucketSegment(placement.projectId)]: nextIndex,
    }));
    await selectSession(placement.projectId, placement.summary.id, isCurrent, request, onSelected);
  };

  const openHistorySession = async (
    sessionId: string,
    isViewCurrent: () => boolean = () => true,
  ): Promise<"opened" | "unavailable" | "cancelled"> => {
    // Reserve before scanning disk: a later sidebar selection or new draft must
    // supersede this intent even when the target has not been resolved yet.
    const request = ++selectionRequest.current;
    const isCurrent = () => request === selectionRequest.current && isViewCurrent();
    let selected = false;
    const onSelected = () => {
      selected = true;
    };
    const opened = await openActivitySession(sessionId, {
      sessionIndices,
      isCurrent,
      selectSession: (projectId, id) =>
        selectSession(projectId, id, isCurrent, request, onSelected),
      listDiskSessions: (options) => window.codeshell.listDiskSessions(options),
      openDiskSession: (session) =>
        openAutomationDiskSession(
          session,
          { isCurrent, validate: async () => isCurrent() },
          request,
          onSelected,
        ),
    });
    if (!selected && !isCurrent()) return "cancelled";
    return opened && selected ? "opened" : "unavailable";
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
