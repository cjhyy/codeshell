import { validSessionMessagePlan } from "@cjhyy/code-shell-core/session-v2";
import type { SessionState } from "@cjhyy/code-shell-core";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  directoryEntry,
  unassignedSessionProject,
  type SessionDirectoryEntry,
  type SessionSettingChoices,
} from "@cjhyy/code-shell-core/session-v2";
import { advanceProjectVersion } from "./session-directory-schema.js";
import { resolveSessionSettings, type SessionSettingDefaults } from "./session-settings.js";
import type { DirectorySource, storedSessionMeta } from "./session-directory-writes.js";

type Registration = {
  sessionId: string;
  projectId: string;
  createdAt: number;
  incarnation: string;
};

/** The listed part of one verified state.json. Never read from a request. */
export type DirectoryFacts = {
  title?: string;
  provider: string;
  status: string;
  running: boolean;
  workspaceKind: "main" | "worktree";
  branch?: string;
  profileChoice?: SessionDirectoryEntry["profileChoice"];
  /** Output recording failed; the Session stays listed and marked failed. */
  outputRecoveryIncomplete?: true;
};

type StateRow = {
  sessionId: string;
  incarnation: string;
  projectId: string;
  rootId: string;
  mainRoot: string;
  cwd: string;
  listed: number;
  facts: string;
};

function stateRow(row: Registration, state: SessionState): StateRow {
  const branch = state.workspace?.worktree?.branch;
  const profileChoice =
    state.profileChoice ??
    (state.workspaceProfile
      ? { kind: "profile" as const, name: state.workspaceProfile }
      : undefined);
  const facts: DirectoryFacts = {
    ...((state.sessionMessagePlan?.group?.name ?? state.title) !== undefined && {
      title: state.sessionMessagePlan?.group?.name ?? state.title,
    }),
    provider: state.provider,
    status: state.status,
    running: state.status === "active" && !!state.runId,
    workspaceKind: state.workspace?.kind === "worktree" ? "worktree" : "main",
    ...(branch && { branch }),
    ...(profileChoice && { profileChoice }),
    ...(state.outputRecoveryIncomplete && { outputRecoveryIncomplete: true as const }),
  };
  return {
    sessionId: row.sessionId,
    incarnation: row.incarnation,
    projectId: row.projectId,
    rootId: state.project?.mainRootId ?? unassignedSessionProject,
    mainRoot: state.cwd,
    cwd: state.workspace?.root ?? state.cwd,
    // A whole-project list never shows an ephemeral Quick Chat; open may.
    listed: state.ephemeral ? 0 : 1,
    facts: JSON.stringify(facts),
  };
}

const same = (left: StateRow | undefined, right: StateRow | undefined) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

export function readDirectoryState(db: StorageDatabase, sessionId: string) {
  return db.get<StateRow>("SELECT * FROM directory_state WHERE sessionId=?", [sessionId]);
}

/**
 * Only first registration can issue addresses. Rebuilding a directory from a
 * lead's old files cannot prove which members were already run and deleted.
 * A later refresh may restore titles and team membership, never this grant.
 */
export function registerBotPeers(db: StorageDatabase, row: Registration, state: SessionState) {
  const { sessionId, incarnation } = row;
  const plan = state.sessionMessagePlan;
  if (!state.ephemeral && plan?.group && validSessionMessagePlan(plan, sessionId)) {
    // Empty slots have no profile or addressable membership. issuedBotMember
    // still requires a committed roster entry and the exact first incarnation.
    for (const id of [...plan.members, ...(plan.inviteSlots ?? [])]) {
      db.run(
        `INSERT OR IGNORE INTO session_bot_peers VALUES (?,?,?,
         (SELECT incarnation FROM registered_sessions WHERE sessionId=?))`,
        [sessionId, incarnation, id, id],
      );
    }
  }
  db.run(
    "UPDATE session_bot_peers SET firstIncarnation=? WHERE firstIncarnation IS NULL AND peerId=?",
    [incarnation, sessionId],
  );
}

/**
 * Prove one Session's state.json against its registration and store the
 * listed facts. Inside the caller's transaction. A change moves the project
 * version once, unless the caller moves it itself (`advance` false).
 * `state` is the file-verified state, or undefined when it no longer proves
 * the registration (missing, replaced). A Session whose output recovery is
 * incomplete is still the registered Session: it stays listed, marked failed,
 * like a thread that shows its error instead of disappearing.
 */
export function recordDirectoryState(
  db: StorageDatabase,
  sessionId: string,
  current: (row: Registration) => SessionState | undefined,
  advance = true,
  recover?: (row: Registration) => SessionState | "unverified" | undefined,
  migrateRoot?: (state: SessionState) => boolean,
): string | undefined {
  const prior = readDirectoryState(db, sessionId);
  const row = db.get<Registration>("SELECT * FROM registered_sessions WHERE sessionId=?", [
    sessionId,
  ]);
  let state = row ? (current(row) ?? recover?.(row)) : undefined;
  if (row && state && state !== "unverified" && migrateRoot?.(state)) state = current(row);
  const next =
    state === "unverified"
      ? prior && prior.incarnation === row?.incarnation && prior.projectId === row.projectId
        ? {
            ...prior,
            facts: JSON.stringify({
              ...JSON.parse(prior.facts),
              running: false,
              outputRecoveryIncomplete: true,
            }),
          }
        : undefined
      : row && state
        ? stateRow(row, state)
        : undefined;
  // A worker can start from a host message, without a desktop ever submitting
  // a first turn. Seed the ordinary metadata once, using only a verified
  // registration. A later explicit removal (including a null team) wins.
  const lead = state && state !== "unverified" ? state.sessionMessagePlan?.teamId : undefined;
  const teamId =
    state && state !== "unverified" && !state.ephemeral
      ? (lead ?? state.sessionMessageTeamId)
      : undefined;
  const seedTeam =
    next &&
    typeof teamId === "string" &&
    /^[a-zA-Z0-9_.-]{1,128}$/.test(teamId) &&
    !db.get("SELECT 1 FROM session_meta_context WHERE sessionId=?", [sessionId]);
  if (seedTeam)
    db.run(
      "INSERT INTO session_meta_context(sessionId,teamId,teamRole,modelSource) VALUES (?,?,?,NULL)",
      [sessionId, teamId, lead ? "lead" : "member"],
    );
  if (same(prior, next) && !seedTeam) return;
  db.run("DELETE FROM directory_state WHERE sessionId=?", [sessionId]);
  if (next) db.run("INSERT INTO directory_state VALUES(?,?,?,?,?,?,?,?)", Object.values(next));
  const projects = new Set([prior?.projectId, row?.projectId].filter((id) => id !== undefined));
  if (advance) for (const project of projects) advanceProjectVersion(db, project);
  return row?.projectId ?? prior?.projectId;
}

/** Committed directory facts of one registration, or undefined when unproven. */
export function directoryState(db: StorageDatabase, row: Registration) {
  const stored = readDirectoryState(db, row.sessionId);
  if (!stored || stored.incarnation !== row.incarnation || stored.projectId !== row.projectId)
    return;
  return {
    rootId: stored.rootId,
    mainRoot: stored.mainRoot,
    cwd: stored.cwd,
    listed: stored.listed === 1,
    facts: JSON.parse(stored.facts) as DirectoryFacts,
  };
}

export function directorySource(
  stored: DirectorySource,
  provider: string,
): SessionDirectoryEntry["source"] {
  if (stored.origin !== "unknown") return stored;
  if (
    provider === "native" ||
    provider === "codex" ||
    provider === "claude-code" ||
    provider === "acp"
  )
    return { origin: "unknown", runtime: provider };
  return { origin: "unknown", runtime: "other", runtimeName: provider };
}

function titleFor(id: string, custom?: string, generated?: string, first?: string | null) {
  if (custom?.trim()) return { title: custom, titleSource: "custom" as const };
  if (generated?.trim())
    return { title: generated.slice(0, 512), titleSource: "generated" as const };
  if (first?.trim()) return { title: first, titleSource: "firstMessage" as const };
  return { title: id, titleSource: "sessionId" as const };
}

type Presented = {
  sessionId: string;
  projectId: string;
  createdAt: number;
  cwd: string;
  defaults: SessionSettingDefaults;
  unavailableModels?: string[];
  pendingQuestions: number;
  pendingApprovals: number;
  running?: boolean;
  link?: SessionDirectoryEntry["link"];
};

export function effectiveSettings(settings: SessionSettingChoices, view: Presented) {
  const { effective } = resolveSessionSettings(settings, view.defaults);
  if (effective.model && view.unavailableModels?.includes(effective.model)) {
    delete effective.model;
    delete effective.effort;
  }
  return effective;
}

const failed = [
  "model_error",
  "image_error",
  "replay_incomplete",
  "unverified_write",
  "batch_incomplete",
  "prompt_too_long",
];

/** One directory row from committed facts and the Host's own presentation. */
export function directoryRowEntry(
  hostId: string,
  view: Presented,
  row: {
    facts: DirectoryFacts;
    meta: ReturnType<typeof storedSessionMeta>;
    settings: SessionSettingChoices;
    source: SessionDirectoryEntry["source"];
    activity: { activity: number | null; firstMessage: string | null };
  },
): SessionDirectoryEntry {
  const { sessionId, projectId, createdAt, pendingQuestions, pendingApprovals, link } = view;
  const { facts, meta, settings, source, activity } = row;
  const { customTitle, pinnedAt, archivedAt, team, modelSource } = meta;
  return directoryEntry.parse({
    hostId,
    sessionId,
    projectId,
    createdAt,
    kind: "work",
    source,
    ...(team && { team }),
    ...(modelSource && { modelSource }),
    ...(facts.profileChoice && { profileChoice: facts.profileChoice }),
    ...titleFor(sessionId, customTitle, facts.title, activity.firstMessage),
    lastActivityAt: activity.activity ?? createdAt,
    settings,
    effective: effectiveSettings(settings, view),
    pendingQuestions,
    pendingApprovals,
    // A fenced output failure is reported as a failed run on the existing wire
    // enum, so older strict clients keep parsing the row.
    runState: facts.outputRecoveryIncomplete
      ? "failed"
      : pendingQuestions + pendingApprovals
        ? "waiting"
        : (view.running ?? facts.running)
          ? "running"
          : failed.includes(facts.status)
            ? "failed"
            : "idle",
    workspace: {
      root: view.cwd,
      kind: facts.workspaceKind,
      ...(facts.branch && { branch: facts.branch }),
    },
    ...(link && { link }),
    ...(pinnedAt !== undefined && { pinnedAt }),
    ...(archivedAt !== undefined && { archivedAt }),
  });
}
