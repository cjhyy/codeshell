import { workbenchDirectory } from "../workbenchDirectory";
import type { SessionIndex, SessionSummary } from "../../shared/workbench-session";

export const OPEN_NOTIFICATION_SESSION_EVENT = "codeshell:open-notification-session";

interface IndexedSession {
  projectId: string | null;
  session: SessionSummary;
}

export function findNotificationSession(
  indices: Record<string, SessionIndex>,
  sessionId: string,
): IndexedSession | null {
  for (const [projectKey, index] of Object.entries(indices)) {
    const session = index.sessions.find((candidate) => candidate.id === sessionId);
    if (session && !session.archived && !session.pendingFirstRun) {
      return { projectId: projectKey === "__no_repo__" ? null : projectKey, session };
    }
  }
  return null;
}

export async function resolveNotificationSession(sessionId: string, view = workbenchDirectory) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const find = () => findNotificationSession(view.snapshot(), sessionId);
  return find() ?? ((await view.refresh()) ? find() : null);
}
