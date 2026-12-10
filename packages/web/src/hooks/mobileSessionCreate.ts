import { useEffect, useRef } from "react";
import type {
  MobileClientEvent,
  MobileProjectMeta,
  MobileRemotePermissionMode,
} from "@cjhyy/code-shell-core";

export type MobileSessionCreateEvent = Extract<MobileClientEvent, { type: "session.create" }>;

/** Where a fresh native session is created (see MobileSessionCreateTarget). */
type Target = { projectId: string; rootId?: string } | { projectId: null } | string | null;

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
