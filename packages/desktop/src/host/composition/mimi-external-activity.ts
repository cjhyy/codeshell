import { SettingsManager } from "@cjhyy/code-shell-core";
import { resolveNoRepoCwd } from "../../main/no-repo-cwd.js";
import {
  resolveExternalDiscoveryScopes,
  type SettingsRecord,
} from "../../main/pet/external-session-visibility.js";
import type { DesktopPetSession } from "../../main/pet/pet-state-aggregator.js";
import type {
  ExternalSessionPageRequest,
  MimiRecentRange,
  MimiRecentSessionsSnapshot,
} from "../../shared/mimi-recent-sessions.js";
import type { FocusDigestRequest } from "../../shared/focus-log.js";
import { readFocusDigests, type FocusDigestsRead, type FocusReadNote } from "./focus-digests.js";
import type { FocusNativeSession } from "./focus-native-sessions.js";
import { externalSessionPage, readMimiRecentSessions } from "./mimi-recent-sessions.js";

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
  /**
   * The registered projects, as the projection last reported them. Unknown
   * until its first report: an organize read before then cannot honour a
   * project's own switch, so it reads no external session at all.
   */
  let projectCwds: string[] | undefined;
  /** What earlier organize reads saw, so a session the organizer has caught up with is not read again. */
  const readBefore = new Map<string, FocusReadNote>();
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
  /**
   * Which external sessions the owner chose to see under these project roots:
   * by default the ones the projection last reported, which every reader here
   * uses except a page, whose caller names its own roots.
   */
  const scopes = (roots: readonly string[] = projectCwds ?? []) =>
    resolveExternalDiscoveryScopes(
      settings(resolveNoRepoCwd(), "user"),
      new Map(roots.map((cwd) => [cwd, settings(cwd, "project")] as const)),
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
    async digests(input: FocusDigestWork, sessionsDir: string): Promise<FocusDigestsRead> {
      const read = options.readDigests ?? readFocusDigests;
      const work = { ...input.request, sessionsDir, native: input.native, readBefore };
      if (projectCwds) return read({ ...work, scopes: scopes() });
      // Nothing is marked as read for a source that was not read, so the next run catches up.
      const digests = await read({ ...work, scopes: { claude: null, codex: null } });
      const waiting = () => ({ enabled: true, error: "project list not loaded" });
      return { ...digests, sources: { claude: waiting(), codex: waiting() } };
    },
    page: ({ request, roots }: { request: ExternalSessionPageRequest; roots: string[] }) =>
      externalSessionPage(request, scopes(roots)),
    close() {},
  };
}
