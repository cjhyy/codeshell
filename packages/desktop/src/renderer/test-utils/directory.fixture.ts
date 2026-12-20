import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
export function directoryRow(sessionId: string, projectId = "p"): SessionDirectoryEntry {
  return {
    hostId: "host",
    projectId,
    sessionId,
    title: sessionId,
    titleSource: "generated",
    createdAt: 1,
    lastActivityAt: 2,
    kind: "work",
    source: { origin: "desktop", runtime: "native" },
    runState: "idle",
    settings: {},
    effective: {},
    pendingQuestions: 0,
    pendingApprovals: 0,
  };
}
import { workbenchDirectory } from "../workbenchDirectory";
import type { SessionIndex, SessionSummary } from "../../shared/workbench-session";
export const directoryProject = (id: string | null) => workbenchDirectory.project(id);
export function seedDirectory(id: string | null, index: SessionIndex) {
  for (const row of [...directoryProject(id).sessions]) workbenchDirectory.forget(id, row.id);
  for (const row of [...index.sessions].reverse()) workbenchDirectory.addDraft(id, row, false);
  return workbenchDirectory.select(id, index.activeSessionId);
}
export function addFixtureRow(id: string | null, row: SessionSummary) {
  return workbenchDirectory.addDraft(id, row, false);
}

import { spyOn } from "bun:test";
export function mockDirectoryModel(read: (id: string) => string | null | Promise<string | null>) {
  const spy = spyOn(workbenchDirectory, "inspectModel").mockImplementation(async (id) => read(id));
  return () => spy.mockRestore();
}
