import { SettingsManager } from "@cjhyy/code-shell-core";
import { resolveNoRepoCwd } from "../../main/no-repo-cwd.js";
import {
  resolveExternalDiscoveryScopes,
  type SettingsRecord,
} from "../../main/pet/external-session-visibility.js";
import type { DesktopPetSession } from "../../main/pet/pet-state-aggregator.js";
import type {
  MimiRecentRange,
  MimiRecentSessionsSnapshot,
} from "../../shared/mimi-recent-sessions.js";
import { readMimiRecentSessions } from "./mimi-recent-sessions.js";

/**
 * Lives in the history worker. External Claude Code / Codex sessions are read
 * only when the Mimi workbench asks for them: nothing here watches, polls or
 * tails a transcript, and the live projection carries no external rows.
 */
export function createMimiExternalActivity(
  options: { readRecent?: typeof readMimiRecentSessions } = {},
) {
  let projectCwds: string[] = [];
  const settings = (cwd: string, scope: "user" | "project"): SettingsRecord => {
    try {
      return new SettingsManager(cwd, "full").getForScope(
        scope,
        scope === "project" ? cwd : undefined,
      ) as SettingsRecord;
    } catch {
      return {};
    }
  };
  return {
    /** Keeps the project list the projection reports; returns no projection rows. */
    async snapshot(input: { projectCwds?: string[] }): Promise<DesktopPetSession[]> {
      if (input.projectCwds) projectCwds = [...input.projectCwds];
      return [];
    },
    recent(input: { sinceDays: MimiRecentRange }): Promise<MimiRecentSessionsSnapshot> {
      const scopes = resolveExternalDiscoveryScopes(
        settings(resolveNoRepoCwd(), "user"),
        new Map(projectCwds.map((cwd) => [cwd, settings(cwd, "project")] as const)),
      );
      return (options.readRecent ?? readMimiRecentSessions)({
        sinceDays: input.sinceDays,
        scopes,
      });
    },
    close() {},
  };
}
