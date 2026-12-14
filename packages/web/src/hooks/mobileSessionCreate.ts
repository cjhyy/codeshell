import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type {
  MobileClientEvent,
  MobileProjectMeta,
  MobileRemotePermissionMode,
  MobileServerEvent,
} from "@cjhyy/code-shell-core";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import type { MobileOutputClient } from "./mobileOutputClient.js";
import type { MobileSessionReads, RegisteredWorkRead, WorkDraftRoot } from "./mobileSessionReads.js";
import type { RemoteApp } from "./remoteAppTypes.js";

export type MobileSessionCreateEvent = Extract<MobileClientEvent, { type: "session.create" }>;

/** Where a fresh native session is created (see MobileSessionCreateTarget). */
type Target = { projectId: string; rootId?: string } | { projectId: null } | string | null;

type Accepted = Extract<MobileServerEvent, { type: "chat.accepted" }>;
type RequestedWorkTarget = Pick<MobileSessionCreateEvent, "projectId" | "rootId">;
type UnusedSession = {
  sessionId: string;
  generation: number;
  target: Target;
  cwd?: string | null;
  authority?: string;
};

export function acceptedSessionTarget(event: Accepted, requested: Target): Target {
  if (event.projectId === null) return { projectId: null };
  if (event.projectId !== undefined)
    return { projectId: event.projectId, ...(event.rootId ? { rootId: event.rootId } : {}) };
  return "cwd" in event ? (event.cwd ?? null) : requested;
}

function matchesWorkTarget(
  event: Accepted,
  { projectId, rootId }: RequestedWorkTarget,
): boolean {
  if (event.projectId !== projectId) return false;
  if (projectId === null) return event.rootId === undefined && event.cwd == null;
  // For an omitted rootId, the Host reports the project's current primary root.
  return (
    !!projectId && !!event.cwd && !!event.rootId &&
    (rootId === undefined || rootId === event.rootId)
  );
}

export function workDraftRoot({ target, cwd }: Pick<UnusedSession, "target" | "cwd">): WorkDraftRoot | undefined {
  if (!target || typeof target !== "object") return;
  if (target.projectId === null) return { projectId: unassignedSessionProject };
  if (cwd) return { projectId: target.projectId, cwd };
}

export function confirmsWorkCreation(
  event: Accepted,
  { request, replacesSessionId }: {
    request: RequestedWorkTarget;
    replacesSessionId?: string;
  },
  source: UnusedSession | null,
  authority?: string,
): boolean {
  if (!authority || !matchesWorkTarget(event, request)) return false;
  if (!replacesSessionId) return true;
  return source?.authority === authority && source.sessionId === replacesSessionId &&
    (event.cwd ?? null) === (source.cwd ?? null);
}

export function useUnusedSessionReplacement() {
  const unsentCreatedSessionRef = useRef<UnusedSession | null>(null);
  const replacementSourceRef = useRef<UnusedSession | null>(null);
  const [emptySessionReplacement, setState] = useState<RemoteApp["emptySessionReplacement"]>();
  const emptySessionReplacementRef = useRef<RemoteApp["emptySessionReplacement"]>(undefined);
  const setEmptySessionReplacement = useCallback((value: RemoteApp["emptySessionReplacement"]) => {
    emptySessionReplacementRef.current = value;
    setState(value);
  }, []);
  return {
    unsentCreatedSessionRef,
    replacementSourceRef,
    emptySessionReplacement,
    emptySessionReplacementRef,
    setEmptySessionReplacement,
  };
}

export function useWorkSessionSelection({
  sessionReads,
  outputClient,
  requestSessionHistory,
  pendingCreateRef,
  boundSessionRef,
  unsentCreatedSessionRef,
  sendRef,
}: {
  sessionReads?: MobileSessionReads;
  outputClient: MobileOutputClient;
  requestSessionHistory(sessionId: string, select: boolean): boolean;
  pendingCreateRef: RefObject<object | null>;
  boundSessionRef: RefObject<string | undefined>;
  unsentCreatedSessionRef: RefObject<UnusedSession | null>;
  sendRef: RefObject<((event: MobileClientEvent) => boolean) | null>;
}) {
  return useCallback((sessionId: string, force = false, registered?: RegisteredWorkRead) => {
    const legacy = () => {
      if (!outputClient.begin(sessionId)) requestSessionHistory(sessionId, true);
    };
    if (!sessionReads) {
      legacy();
      return;
    }
    if (pendingCreateRef.current || boundSessionRef.current !== sessionId) return;
    if (force || sessionReads.getSnapshot().selection?.sessionId !== sessionId)
      outputClient.cancel(false);
    void sessionReads.select(sessionId, legacy, () => {
      outputClient.cancel(false);
      if (unsentCreatedSessionRef.current?.sessionId === sessionId) return;
      const sent = sendRef.current?.({ type: "session.select", sessionId });
      if (registered) return sent === true;
    }, force, registered);
  }, [
    boundSessionRef, outputClient, pendingCreateRef, requestSessionHistory,
    sendRef, sessionReads, unsentCreatedSessionRef,
  ]);
}

/** The session.create a new conversation sends; undefined target = the Host's current one. */
export function sessionCreateEvent(
  clientRequestId: string,
  target: Target | undefined,
  permissionMode: MobileRemotePermissionMode,
  inheritDesktopPermission = false,
  name?: string,
): MobileSessionCreateEvent {
  return {
    type: "session.create",
    clientRequestId,
    permissionMode,
    ...(inheritDesktopPermission ? { inheritDesktopPermission: true as const } : {}),
    ...(target && typeof target === "object"
      ? target
      : target === undefined
        ? {}
        : { cwd: target }),
    ...(name ? { name } : {}),
  };
}

/** The project and working folder a new session's target selects. */
export function sessionCreateCwd(
  target: Target | undefined,
  projects: MobileProjectMeta[],
  activeCwd: string | null | undefined,
): { project?: MobileProjectMeta; cwd: string | null | undefined } {
  if (!target || typeof target !== "object")
    return { cwd: target === undefined ? activeCwd : target };
  if (target.projectId === null) return { cwd: null };
  const project = projects.find((candidate) => candidate.id === target.projectId);
  const rootId = ("rootId" in target && target.rootId) || project?.primaryRootId;
  const root = project?.roots?.find((candidate) => candidate.id === rootId);
  return { project, cwd: root?.path ?? project?.path };
}

/** How long a CLI open / mode switch may stay unanswered before the phone stops waiting. */
export const CC_MODE_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Stop showing a CLI open / mode switch as pending once the Host has not answered
 * for a while; a pending Host mode card the user still has to decide keeps it open.
 */
export function useCcModeRequestTimeout(
  pending: unknown,
  options: { awaitingDecision(): boolean; expire(): void },
  timeoutMs = CC_MODE_REQUEST_TIMEOUT_MS,
) {
  const current = useRef(options);
  current.current = options;
  useEffect(() => {
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      if (current.current.awaitingDecision()) timer = setTimeout(check, timeoutMs);
      else current.current.expire();
    };
    timer = setTimeout(check, timeoutMs);
    return () => clearTimeout(timer);
  }, [pending, timeoutMs]);
}
