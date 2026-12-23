import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";

import type { RendererConfigurationTarget, SessionWorkspaceAuthority } from "../preload/types";
import type { TrackedProject } from "./projects";
import type { SessionIndex } from "./transcripts";

export interface SessionUiAuthority {
  configurationTarget: RendererConfigurationTarget;
  configurationAvailable: boolean;
  mainRoot: string | null;
  mainRootId: string | null;
  workspaceRoot: string | null;
  projectId: string | null;
  rootStatus: SessionWorkspaceAuthority["rootStatus"] | "loading" | "unavailable";
  rootStatusMessage?: string;
  /** Only a failed Session lookup has a target to retry. */
  retryWorkspaceAuthority?: () => Promise<void>;
}

interface Params {
  sessionId: string | null;
  projectId: string | null;
  projectPrimaryRoot: string | null;
  projectPrimaryRootId: string | null;
  projectAuthorityVersion: string;
  noRepoCwd: string | null;
  allowProjectFallback: boolean;
  /** Persisted UI draft marker; the host must still confirm the Session is absent. */
  pendingFirstRun?: boolean;
}

interface LoadedAuthority {
  requestKey: string;
  authority: SessionWorkspaceAuthority | null;
  error?: string;
}

function unavailableSessionAuthority(
  sessionId: string,
  status: "loading" | "unavailable",
  message?: string,
): SessionUiAuthority {
  return {
    configurationTarget: { sessionId },
    configurationAvailable: false,
    mainRoot: null,
    mainRootId: null,
    workspaceRoot: null,
    projectId: null,
    rootStatus: status,
    ...(message ? { rootStatusMessage: message } : {}),
  };
}

/**
 * The single renderer authority projection for the active conversation.
 *
 * Existing Sessions never inherit a renderer project path: Main resolves the
 * persisted Session binding and workspace. Drafts deliberately use the current
 * project primary (or Main-provided no-repo cwd) until a Session exists.
 */
export function useSessionUiAuthority({
  sessionId,
  projectId,
  projectPrimaryRoot,
  projectPrimaryRootId,
  projectAuthorityVersion,
  noRepoCwd,
  allowProjectFallback,
  pendingFirstRun = false,
}: Params): SessionUiAuthority {
  const requestKey = sessionId ? `${sessionId}\0${projectAuthorityVersion}` : "";
  const [loaded, setLoaded] = useState<LoadedAuthority | null>(null);
  const requestIdRef = useRef(0);
  const requestKeyRef = useRef(requestKey);

  // Invalidate the old request during render. An earlier authority promise can
  // otherwise settle after the new target renders but before its effect runs.
  if (requestKeyRef.current !== requestKey) {
    requestKeyRef.current = requestKey;
    requestIdRef.current += 1;
  }

  const refresh = useCallback(async (): Promise<void> => {
    // A previous Session's subscription can still fire between the next
    // render and passive effect cleanup. Never attach its lookup to a new key.
    if (!sessionId || requestKeyRef.current !== requestKey) return;
    const requestId = ++requestIdRef.current;
    const requestTargetKey = requestKeyRef.current;
    try {
      const authority = await window.codeshell.getSessionWorkspaceAuthority(sessionId);
      if (requestIdRef.current !== requestId || requestKeyRef.current !== requestTargetKey) return;
      setLoaded({ requestKey: requestTargetKey, authority });
    } catch (error) {
      if (requestIdRef.current !== requestId || requestKeyRef.current !== requestTargetKey) return;
      setLoaded({
        requestKey: requestTargetKey,
        authority: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [requestKey, sessionId]);

  useEffect(() => {
    if (!sessionId) {
      requestIdRef.current += 1;
      setLoaded(null);
      return;
    }
    void refresh();
    return () => {
      requestIdRef.current += 1;
    };
  }, [refresh, sessionId]);

  useEffect(() => {
    const subscribe = window.codeshell.onWorkspaceChanged;
    if (!sessionId || typeof subscribe !== "function") return;
    return subscribe((event) => {
      if (event.sessionId === sessionId) void refresh();
    });
  }, [refresh, sessionId]);

  useEffect(() => {
    const subscribe = window.codeshell.onStreamEvent;
    if (!sessionId || typeof subscribe !== "function") return;
    return subscribe((envelope) => {
      const event = envelope.event;
      if (
        envelope.sessionId !== sessionId ||
        event.type !== "session_started" ||
        event.sessionId !== sessionId ||
        ("agentId" in event && event.agentId !== undefined)
      ) {
        return;
      }
      // A local tab can exist before its first run persists the Session.
      // session_started is the first chance to recover an unknown lookup.
      void refresh();
    });
  }, [refresh, sessionId]);

  return useMemo(() => {
    const projectFallback = (): SessionUiAuthority => {
      if (projectId) {
        return {
          configurationTarget: { projectId },
          configurationAvailable: Boolean(projectPrimaryRoot),
          mainRoot: projectPrimaryRoot,
          mainRootId: projectPrimaryRootId,
          workspaceRoot: projectPrimaryRoot,
          projectId,
          rootStatus: projectPrimaryRoot ? "loading" : "unavailable",
        };
      }
      return {
        configurationTarget: { noRepo: true },
        configurationAvailable: Boolean(noRepoCwd),
        mainRoot: noRepoCwd,
        mainRootId: null,
        workspaceRoot: noRepoCwd,
        projectId: null,
        rootStatus: noRepoCwd ? "loading" : "unavailable",
      };
    };

    if (!sessionId) {
      if (projectId) {
        return {
          configurationTarget: { projectId },
          configurationAvailable: Boolean(projectPrimaryRoot),
          mainRoot: projectPrimaryRoot,
          mainRootId: projectPrimaryRootId,
          workspaceRoot: projectPrimaryRoot,
          projectId,
          rootStatus: projectPrimaryRoot ? "ok" : "unavailable",
        };
      }
      return {
        configurationTarget: { noRepo: true },
        configurationAvailable: Boolean(noRepoCwd),
        mainRoot: noRepoCwd,
        mainRootId: null,
        workspaceRoot: noRepoCwd,
        projectId: null,
        rootStatus: noRepoCwd ? "ok" : "loading",
      };
    }

    if (!loaded || loaded.requestKey !== requestKey) {
      if (allowProjectFallback) return projectFallback();
      return unavailableSessionAuthority(sessionId, "loading");
    }
    if (!loaded.authority) {
      const missingSession = `unknown session: ${sessionId}`;
      // Electron wraps invoke failures. Match only the absent-Session error,
      // never a corrupt state, transport failure or unavailable workspace.
      const confirmedAbsent =
        loaded.error === missingSession ||
        loaded.error ===
          `Error invoking remote method 'workspace:authority': Error: ${missingSession}`;
      if ((allowProjectFallback || pendingFirstRun) && confirmedAbsent) return projectFallback();
      return {
        ...unavailableSessionAuthority(sessionId, "unavailable", loaded.error),
        retryWorkspaceAuthority: refresh,
      };
    }
    const authority = loaded.authority;
    if (authority.rootStatus !== "ok") {
      return {
        configurationTarget: { sessionId },
        configurationAvailable: false,
        mainRoot: null,
        mainRootId: authority.mainRootId,
        workspaceRoot: null,
        projectId: authority.projectId,
        rootStatus: authority.rootStatus,
        rootStatusMessage: authority.rootStatusMessage,
      };
    }
    return {
      configurationTarget: { sessionId },
      configurationAvailable: true,
      mainRoot: authority.mainRoot,
      mainRootId: authority.mainRootId,
      workspaceRoot: authority.workspace.root,
      projectId: authority.projectId,
      rootStatus: authority.rootStatus,
      rootStatusMessage: authority.rootStatusMessage,
    };
  }, [
    allowProjectFallback,
    pendingFirstRun,
    loaded,
    noRepoCwd,
    projectId,
    projectPrimaryRoot,
    projectPrimaryRootId,
    requestKey,
    refresh,
    sessionId,
  ]);
}

interface ActiveSessionAuthorityParams {
  activeProject: TrackedProject | null;
  activeProjectId: string | null;
  activeSessionId: string | null;
  sessions: SessionIndex["sessions"];
  noRepoCwd: string | null;
  locallyCreatedSessionIds: MutableRefObject<Set<string>>;
}

export function useActiveSessionUiAuthority({
  activeProject,
  activeProjectId,
  activeSessionId,
  sessions,
  noRepoCwd,
  locallyCreatedSessionIds,
}: ActiveSessionAuthorityParams) {
  const activeSessionSummary = sessions.find((session) => session.id === activeSessionId) ?? null;
  const activeEngineSessionId = activeSessionId
    ? (activeSessionSummary?.engineSessionId ?? activeSessionId)
    : null;
  const projectAuthorityVersion = activeProject
    ? `${activeProject.primaryRootId}\0${activeProject.roots
        .map((root) => `${root.id}\0${root.path}`)
        .join("\0")}`
    : "";
  // A draft can become registered while the first stream notification is
  // in flight or absent. Invalidate its lookup on the committed row itself.
  const registered = activeSessionSummary?.directory;
  const sessionUiAuthority = useSessionUiAuthority({
    sessionId: activeEngineSessionId,
    projectId: activeProjectId,
    projectPrimaryRoot: activeProject?.path ?? null,
    projectPrimaryRootId: activeProject?.primaryRootId ?? null,
    projectAuthorityVersion: registered
      ? JSON.stringify([projectAuthorityVersion, registered.hostId, registered.createdAt])
      : projectAuthorityVersion,
    noRepoCwd,
    allowProjectFallback: !registered && activeEngineSessionId
      ? locallyCreatedSessionIds.current.has(activeEngineSessionId)
      : false,
    pendingFirstRun:
      !registered && activeSessionSummary?.pendingFirstRun === true && !activeSessionSummary.engineSessionId,
  });
  useEffect(() => {
    if (activeEngineSessionId && sessionUiAuthority.rootStatus === "ok") {
      locallyCreatedSessionIds.current.delete(activeEngineSessionId);
    }
  }, [activeEngineSessionId, locallyCreatedSessionIds, sessionUiAuthority.rootStatus]);
  return { activeSessionSummary, activeEngineSessionId, sessionUiAuthority };
}
