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
import type { FocusDigestRequest, FocusDigests } from "../../shared/focus-log.js";
import { readFocusDigests } from "./focus-digests.js";
import type { FocusNativeSession } from "./focus-native-sessions.js";
import { readMimiRecentSessions } from "./mimi-recent-sessions.js";

/** One organize run's read: the request, and the CodeShell sessions the Host listed for it. */
export interface FocusDigestWork {
  request: FocusDigestRequest;
  native: readonly FocusNativeSession[];
}

/**
 * Lives in the history worker. External Claude Code / Codex sessions are read
 * only when the Mimi workbench asks for them: nothing here watches, polls or
 * tails a transcript, and the live projection carries no external rows.
 */
export function createMimiExternalActivity(
  options: {
    readRecent?: typeof readMimiRecentSessions;
    readDigests?: typeof readFocusDigests;
  } = {},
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
  /** Which external sessions the owner chose to see; the same answer for every reader here. */
  const scopes = () =>
    resolveExternalDiscoveryScopes(
      settings(resolveNoRepoCwd(), "user"),
      new Map(projectCwds.map((cwd) => [cwd, settings(cwd, "project")] as const)),
    );
  return {
    /** Keeps the project list the projection reports; returns no projection rows. */
    async snapshot(input: { projectCwds?: string[] }): Promise<DesktopPetSession[]> {
      if (input.projectCwds) projectCwds = [...input.projectCwds];
      return [];
    },
    recent(input: { sinceDays: MimiRecentRange }): Promise<MimiRecentSessionsSnapshot> {
      return (options.readRecent ?? readMimiRecentSessions)({
        sinceDays: input.sinceDays,
        scopes: scopes(),
      });
    },
    /** Session excerpts for one Focus organize run, under the visibility `recent` uses. */
    digests(input: FocusDigestWork, sessionsDir: string): Promise<FocusDigests> {
      return (options.readDigests ?? readFocusDigests)({
        ...input.request,
        sessionsDir,
        native: input.native,
        scopes: scopes(),
      });
    },
    close() {},
  };
}
