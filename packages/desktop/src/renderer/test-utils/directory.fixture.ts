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
import { clearDesktopModelChoices } from "../app/sessionModelRoute";
import {
  NO_REPO_KEY,
  type SessionIndex,
  type SessionSummary,
} from "../../shared/workbench-session";
export const directoryProject = (id: string | null) => workbenchDirectory.project(id);
export function seedDirectory(id: string | null, index: SessionIndex) {
  for (const row of [...directoryProject(id).sessions]) workbenchDirectory.forget(id, row.id);
  for (const row of [...index.sessions].reverse()) workbenchDirectory.addDraft(id, row, false);
  return workbenchDirectory.select(id, index.activeSessionId);
}
export function addFixtureRow(id: string | null, row: SessionSummary) {
  return workbenchDirectory.addDraft(id, row, false);
}

/**
 * Play the Host's part for Sessions a test seeded without a directory row:
 * once `read` (given the engine Session id) answers, the row is republished with that model in its Host
 * settings (`settings.model`), the renderer's only model authority. A `null`
 * answer publishes a row the Host has no model for.
 */
export function mockDirectoryModel(read: (id: string) => string | null | Promise<string | null>) {
  const asked = new Set<string>();
  let active = true;
  // A fresh Host: picks left unconfirmed by an earlier test are not its rows'.
  clearDesktopModelChoices();
  const sync = () => {
    for (const [key, index] of Object.entries(workbenchDirectory.snapshot())) {
      const project = key === NO_REPO_KEY ? null : key;
      for (const row of index.sessions) {
        if (row.directory || row.pendingFirstRun || asked.has(row.id)) continue;
        asked.add(row.id);
        // Asked after the current task, like the Host's own listing.
        void Promise.resolve()
          .then(() => read(row.engineSessionId ?? row.id))
          .then((model) => {
            asked.delete(row.id);
            if (!active) return;
            const current = workbenchDirectory
              .project(project)
              .sessions.find((s) => s.id === row.id);
            if (!current || current.directory) return;
            workbenchDirectory.edit(project, row.id, (s) => ({
              ...s,
              directory: {
                ...directoryRow(row.id, project ?? NO_REPO_KEY),
                settings: model ? { model } : {},
                effective: model ? { model } : {},
              },
            }));
          });
      }
    }
  };
  // A row re-seeded without its Host entry is asked again.
  const stop = workbenchDirectory.subscribe(sync);
  sync();
  return () => {
    active = false;
    stop();
  };
}

/** Withdraw a row's Host entry so `mockDirectoryModel` publishes it again. */
export function republishDirectoryModel(project: string | null, id: string) {
  workbenchDirectory.edit(project, id, ({ directory: _directory, ...row }) => row);
}
