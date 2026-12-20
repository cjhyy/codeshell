import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import type { TrackedProject } from "../projects";
import { isQuickChatSessionId } from "../quickChatSession";

export interface AutomationConversation {
  sessionId: string;
  title: string;
  projectLabel: string;
  updatedAt: number;
  projectId: string | null;
  archived: boolean;
}

// An archived row can resolve an existing binding. The picker excludes it for new ones.
export function buildAutomationConversations(
  rows: readonly SessionDirectoryEntry[],
  projects: TrackedProject[],
  options: { unassignedProject?: string; noProjectLabel: string; unknownProjectLabel: string },
): AutomationConversation[] {
  const labels = new Map(projects.map((p) => [p.id, p.displayName?.trim() || p.name]));
  return rows
    .filter(
      (row) =>
        row.sessionId.trim() &&
        !row.parentSessionId &&
        row.source.origin !== "cli-room" &&
        !isQuickChatSessionId(row.sessionId) &&
        !row.sessionId.startsWith("panel-task-"),
    )
    .map((row) => {
      const projectId = row.projectId === options.unassignedProject ? null : row.projectId;
      return {
        sessionId: row.sessionId,
        projectId,
        title: row.title || row.sessionId,
        projectLabel:
          projectId === null
            ? options.noProjectLabel
            : (labels.get(projectId) ?? options.unknownProjectLabel),
        updatedAt: row.lastActivityAt,
        archived: row.archivedAt !== undefined,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
}
