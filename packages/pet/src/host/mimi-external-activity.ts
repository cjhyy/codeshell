import { codeShellHome, SettingsManager } from "@cjhyy/code-shell-core/extension";
import { join } from "node:path";
import { resolveExternalDiscoveryScopes, type SettingsRecord } from "./external-session-scopes.js";
import type { DesktopPetSession } from "./pet-state-aggregator.js";
import {
  type ExternalSessionPageRequest,
  type MimiRecentRange,
  type MimiRecentSessionsSnapshot,
} from "../browser/mimi-recent-sessions.js";
import { type FocusDigestRequest, type FocusDigests } from "../browser/focus-log.js";
import { externalSessionsHidden } from "../browser/external-session-visibility.js";
import type { ExternalSessionReaders } from "./mimi-external-readers.js";
import {
  externalSessionPage,
  readMimiRecentSessions,
  type MimiRecentScopes,
} from "./mimi-recent-sessions.js";
import {
  readMimiSessionDirectory,
  type MimiSessionDirectoryRead,
} from "./mimi-session-directory.js";

/** One organize run's read: the request, and the CodeShell sessions the Host listed for it. */
export interface FocusDigestWork<Native> {
  request: FocusDigestRequest;
  native: readonly Native[];
}

/** What the Host's digest reader gets; the listed sessions and its own notes pass through as they are. */
export interface FocusDigestReadInput<Native, Note> extends FocusDigestRequest {
  sessionsDir: string;
  permit?: Int32Array;
  native: readonly Native[];
  scopes: MimiRecentScopes;
  readBefore: Map<string, Note>;
}

/**
 * Lives in the history worker. External Claude Code / Codex sessions are read
 * only when the Mimi workbench asks for them: nothing here watches, polls or
 * tails a transcript, and the live projection carries no external rows.
 */
export function createMimiExternalActivity<Native, Note>(options: {
  readers: ExternalSessionReaders;
  readDigests: (input: FocusDigestReadInput<Native, Note>) => Promise<FocusDigests>;
  readRecent?: typeof readMimiRecentSessions;
  readSettings?: (cwd: string, scope: "user" | "project") => SettingsRecord;
  recentOptions?: Omit<
    Parameters<typeof readMimiRecentSessions>[0],
    "readers" | "scopes" | "sinceDays"
  >;
}) {
  const { readers, readDigests } = options;
  const reading = { ...options.recentOptions, readers };
  /**
   * The registered projects, as the projection last reported them. Unknown
   * until its first report: an organize read before then cannot honour a
   * project's own switch, so it reads no external session at all.
   */
  let projectCwds: string[] | undefined;
  /** What earlier organize reads saw, so a session the organizer has caught up with is not read again. */
  const readBefore = new Map<string, Note>();
  const settings =
    options.readSettings ??
    ((cwd: string, scope: "user" | "project"): SettingsRecord => {
      try {
        return new SettingsManager(cwd, "full").getForScope(
          scope,
          scope === "project" ? cwd : undefined,
        ) as SettingsRecord;
      } catch {
        return externalSessionsHidden(scope);
      }
    });
  /**
   * Which external sessions the owner chose to see under these project roots:
   * by default the ones the projection last reported, which every reader here
   * uses except a page, whose caller names its own roots.
   */
  const scopes = (roots: readonly string[] = projectCwds ?? []) =>
    resolveExternalDiscoveryScopes(
      readers,
      settings(join(codeShellHome(), "no-repo"), "user"),
      new Map(roots.map((cwd) => [cwd, settings(cwd, "project")] as const)),
    );
  return {
    /** Keeps the project list the projection reports; returns no projection rows. */
    async snapshot(input: { projectCwds?: string[] }): Promise<DesktopPetSession[]> {
      if (input.projectCwds) projectCwds = [...input.projectCwds];
      return [];
    },
    async recent(input: { sinceDays: MimiRecentRange }): Promise<MimiRecentSessionsSnapshot> {
      const read = options.readRecent ?? readMimiRecentSessions;
      const atStart = scopes();
      const known = projectCwds !== undefined;
      const result = await read({
        ...reading,
        ...input,
        scopes: atStart,
        projectScopeKnown: known,
      });
      const current = scopes();
      if (
        known === (projectCwds !== undefined) &&
        JSON.stringify(atStart) === JSON.stringify(current)
      )
        return result;
      // The workbench may be waiting on a status probe while visibility changes.
      // Do not deliver rows from a scope that was revoked during that wait.
      return read({
        ...reading,
        ...input,
        scopes: current,
        projectScopeKnown: projectCwds !== undefined,
        liveStatus: false,
      });
    },
    directory(input: MimiSessionDirectoryRead, sessionsDir: string) {
      return readMimiSessionDirectory(
        reading,
        () => (projectCwds ? scopes() : { claude: null, codex: null }),
        sessionsDir,
        input,
      );
    },
    /** Session excerpts for one Focus organize run, under the visibility `recent` uses. */
    async digests(
      input: FocusDigestWork<Native>,
      sessionsDir: string,
      permit?: Int32Array,
    ): Promise<FocusDigests> {
      const work = { ...input.request, sessionsDir, native: input.native, readBefore, permit };
      if (projectCwds) {
        const atStart = scopes();
        const result = await readDigests({ ...work, scopes: atStart });
        // A change while reading can revoke part of the material. Do not
        // hand it to a model or advance any cursor with the old scope.
        if (JSON.stringify(atStart) !== JSON.stringify(scopes()))
          throw Error("Focus session visibility changed");
        return result;
      }
      // Nothing is marked as read for a source that was not read, so the next run catches up.
      const digests = await readDigests({ ...work, scopes: { claude: null, codex: null } });
      const waiting = () => ({ enabled: true, error: "project list not loaded" });
      return { ...digests, sources: { claude: waiting(), codex: waiting() } };
    },
    page: ({ request, roots }: { request: ExternalSessionPageRequest; roots: string[] }) =>
      externalSessionPage(request, scopes(roots), reading),
    close() {},
  };
}
