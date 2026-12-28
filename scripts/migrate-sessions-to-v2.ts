/** Manual migration only. Run with Bun after shutting down the Host. */
import { copyFileSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { codeShellHome, sessionsRoot } from "@cjhyy/code-shell-core";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { scanSessionDirectoriesSync } from "@cjhyy/code-shell-host/session-files";
import { SESSION_HISTORY_FILE, SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { readLegacy } from "./session-migration/legacy.js";
import {
  checkState,
  checkTranscript,
  provenCreation,
  readState,
  sessionBytes,
  sourceFor,
  targetProject,
} from "./session-migration/source.js";

const help = `Close Desktop and any Host using this data directory first.
bun scripts/migrate-sessions-to-v2.ts [--session ID ... | --project DIR | --since YYYY-MM-DD | --all]
    [--dry-run | --apply] [--rebuild] [--local-storage FILE]
Reads CODE_SHELL_HOME (default ~/.code-shell). Repeat --session for more ids.
Filters intersect. --project matches the main root, --since includes that local creation date.
Without a selector, preview all. Writing requires --apply and an explicit selection.
--rebuild replaces only the selected registered histories, never their settings.
--local-storage takes a trusted JSON export containing codeshell.overrides.permission
and/or codeshell.overrides.model (localStorage strings or decoded maps).
Output is JSON Lines. Each session includes the total bytes of its regular files.
`;

function options(args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      session: { type: "string", multiple: true },
      project: { type: "string" },
      since: { type: "string" },
      all: { type: "boolean" },
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      rebuild: { type: "boolean" },
      "local-storage": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (v.help) return;
  if (v.apply && v["dry-run"]) throw Error("Choose either --dry-run or --apply");
  const filtered = v.session || v.project !== undefined || v.since !== undefined;
  if (v.all && filtered) throw Error("--all cannot be combined with filters");
  if (v.apply && !v.all && !filtered) throw Error("--apply requires an explicit selection");
  if (v.rebuild && v["local-storage"] !== undefined)
    throw Error("--rebuild cannot be combined with --local-storage");
  if (v.project === "" || v["local-storage"] === "") throw Error("Missing path");
  const since = v.since === undefined ? undefined : new Date(v.since + "T00:00:00");
  if (
    since &&
    (!Number.isFinite(+since) ||
      new Date(+since - since.getTimezoneOffset() * 60000).toISOString().slice(0, 10) !== v.since)
  )
    throw Error("--since requires a valid YYYY-MM-DD date");
  return {
    ids: v.session && [...new Set(v.session)],
    project: v.project && realpathSync(v.project),
    since: since?.getTime(),
    apply: !!v.apply,
    rebuild: !!v.rebuild,
    exportPath: v["local-storage"],
  };
}

// With all writers stopped, a private copy also lets the Host upgrade old
// directory schemas without creating locks or SQLite sidecars at the source.
function prepareLedger(store: string, scratch: string, copy: boolean) {
  for (const database of ["directory.sqlite", SESSION_HISTORY_FILE]) {
    for (const suffix of ["", "-wal", "-journal", "-shm"]) {
      const name = database + suffix;
      const path = join(store, name);
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (!file) continue;
      if (!file.isFile() || file.nlink !== 1) throw Error("Unsafe database file: " + name);
      if (copy && database === "directory.sqlite" && suffix !== "-shm")
        copyFileSync(path, join(scratch, name));
    }
  }
  return copy ? scratch : store;
}

export async function migrate(args: string[], log = (line: string) => console.log(line)) {
  const opt = options(args);
  if (!opt) return log(help);
  const home = resolve(codeShellHome());
  const root = resolve(sessionsRoot(home));
  const noRepo = join(home, "no-repo");
  const store = join(home, "session-v2");
  for (const dir of [root, store]) {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw Error("Expected an ordinary directory for " + dir);
  }
  const ids =
    opt.ids ??
    scanSessionDirectoriesSync(root)
      .map((row) => row.id)
      .sort();
  const legacy = opt.rebuild ? undefined : readLegacy(home, opt.exportPath);
  const scratch = mkdtempSync(join(tmpdir(), "codeshell-migration-"));
  const counts = { migrate: 0, rebuild: 0, skipped: 0, failed: 0 };
  const mode = opt.apply ? "apply" : "dry-run";
  let directory: SessionV2Directory | undefined;
  try {
    const ledger = prepareLedger(store, scratch, !opt.apply || opt.rebuild);
    directory = new SessionV2Directory(ledger, root, noRepo, Date.now, {
      historyDirectory: opt.apply ? store : undefined,
    });
    for (const sessionId of ids) {
      let bytes = 0;
      let projectId: string | null = null;
      let mainRoot: string | null = null;
      const report = (action: keyof typeof counts, reason?: string) => {
        counts[action]++;
        log(JSON.stringify({ mode, sessionId, bytes, projectId, mainRoot, action, reason }));
      };
      let writing = false;
      try {
        const registered = directory.registeredProject(sessionId);
        projectId = registered ?? null;
        bytes = sessionBytes(root, sessionId);
        const state = readState(root, sessionId);
        if (typeof state.cwd === "string") mainRoot = state.cwd;
        if (!registered && typeof state.project?.projectId === "string")
          projectId = state.project.projectId;
        if (opt.project && mainRoot && realpathSync(mainRoot) !== opt.project) continue;
        if (
          opt.since !== undefined &&
          Number.isSafeInteger(state.startedAt) &&
          state.startedAt < opt.since
        )
          continue;
        if (registered && !opt.rebuild) {
          report("skipped", "Already registered");
          continue;
        }
        if (!registered && opt.rebuild) {
          report("skipped", "Not registered");
          continue;
        }
        if (!registered && directory.ownsSession(sessionId)) {
          report("skipped", "Reserved by a pending first input");
          continue;
        }
        checkState(state, sessionId, !opt.rebuild && provenCreation(root, sessionId, noRepo));
        projectId = targetProject(state, noRepo);
        const previous = legacy?.(state, projectId);
        if (previous?.automation && projectId === unassignedSessionProject)
          throw Error("Automation has no project binding");
        if (!opt.rebuild) await checkTranscript(root, state);
        writing = true;
        const result = directory.importHistory({
          sessionId,
          projectId,
          createdAt: state.startedAt,
          revision: state.stateRevision!,
          cwd: state.cwd,
          rootId: state.project?.mainRootId ?? unassignedSessionProject,
          coverage: state.outputJournalBinding!.coverageIdentity,
          source: sourceFor(state, !!previous?.automation),
          settings: previous?.settings,
          meta: previous?.meta,
          rebuild: opt.rebuild,
        });
        if (result.status !== "ok") report("skipped", result.status + ": " + result.reason);
        else report(opt.rebuild ? "rebuild" : "migrate");
      } catch (error) {
        report(
          writing ? "failed" : "skipped",
          error instanceof Error ? error.message : "Session unavailable",
        );
      }
    }
  } finally {
    try {
      directory?.close();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  log(JSON.stringify({ mode, counts }));
  return counts;
}

if (import.meta.main) {
  try {
    const counts = await migrate(process.argv.slice(2));
    if (counts?.failed) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Migration failed");
    process.exitCode = 1;
  }
}
