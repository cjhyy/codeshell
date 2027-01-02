import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";

export const DIRECTORY_FILE = "directory.sqlite";

/** Which file is at the ledger's path now. An open connection stays on the file
 * it opened, even after a replacement took the place of a damaged ledger. */
export function directoryFileId(directory: string): string | undefined {
  const file = lstatSync(join(directory, DIRECTORY_FILE), { bigint: true, throwIfNoEntry: false });
  return file && `${file.dev}:${file.ino}`;
}

/**
 * Every table of `directory.sqlite`. The first six predate the settings
 * tables and keep their columns: older releases insert into them by position,
 * and they hold the hostId, drafts, input receipts and offsets an upgrade must
 * keep. New facts only ever arrive as new tables, never as new columns, and
 * nothing here reads or converts data written before a table existed.
 */
const TABLES = `
  CREATE TABLE IF NOT EXISTS directory_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    hostId TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_versions (
    projectId TEXT PRIMARY KEY, version INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_deletions (
    sessionId TEXT PRIMARY KEY, incarnation TEXT
  );
  CREATE TABLE IF NOT EXISTS registered_sessions (
    sessionId TEXT PRIMARY KEY, projectId TEXT NOT NULL,
    createdAt INTEGER NOT NULL, incarnation TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mobile_session_drafts (
    sessionId TEXT PRIMARY KEY, projectId TEXT NOT NULL, principal TEXT NOT NULL,
    rootId TEXT NOT NULL, identity TEXT NOT NULL, incarnation TEXT NOT NULL
  );
  -- Unsubmitted drafts live alongside receipts, never in the acceptance ledger.
  CREATE TABLE IF NOT EXISTS session_turn_queue (
    sessionId TEXT PRIMARY KEY, incarnation TEXT NOT NULL, version INTEGER NOT NULL,
    paused INTEGER NOT NULL, entries TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_queue_keys (
    sessionId TEXT NOT NULL, incarnation TEXT NOT NULL, id TEXT NOT NULL, inputId TEXT NOT NULL,
    PRIMARY KEY(sessionId, incarnation, id), UNIQUE(sessionId, incarnation, inputId)
  );
  -- Where the text of a queued input went when it was combined into another.
  -- Its own key never runs, so its receipt is the receipt of targetId.
  CREATE TABLE IF NOT EXISTS session_queue_merges (
    sessionId TEXT NOT NULL, incarnation TEXT NOT NULL, inputId TEXT NOT NULL,
    principal TEXT NOT NULL, targetId TEXT NOT NULL,
    PRIMARY KEY(sessionId, incarnation, inputId)
  );
  CREATE TABLE IF NOT EXISTS session_inputs (
    sessionId TEXT NOT NULL, operationId TEXT NOT NULL, inputId TEXT NOT NULL,
    principal TEXT NOT NULL, digest TEXT NOT NULL, token TEXT NOT NULL,
    incarnation TEXT NOT NULL, turnId TEXT, rejection TEXT,
    PRIMARY KEY (sessionId, operationId),
    UNIQUE (sessionId, inputId)
  );
  -- Separate table: older releases keep writing session_inputs unchanged.
  CREATE TABLE IF NOT EXISTS session_input_offsets (
    token TEXT PRIMARY KEY, transcriptOffset INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS registered_project
    ON registered_sessions (projectId, sessionId);

  -- The Session's own choices. NULL follows the defaults; a value equal to
  -- the current default is still an explicit choice.
  CREATE TABLE IF NOT EXISTS session_settings (
    sessionId TEXT PRIMARY KEY, permission TEXT, model TEXT, effort TEXT,
    updatedAt INTEGER NOT NULL, written INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_meta (
    sessionId TEXT PRIMARY KEY, customTitle TEXT, pinnedAt INTEGER, archivedAt INTEGER,
    updatedAt INTEGER NOT NULL
  );
  -- A one-to-one extension of session_meta. Existing five-column inserts stay valid.
  CREATE TABLE IF NOT EXISTS session_meta_context (
    sessionId TEXT PRIMARY KEY, teamId TEXT, teamRole TEXT, modelSource TEXT
  );
  -- What a prepared turn of this one Session depends on. A new random value at
  -- registration and at every change of its choices or archive mark, so neither
  -- a value put back nor a recreated id matches an earlier one. The project's
  -- version cannot serve: any activity in the project moves it. No row means
  -- nothing has changed since the table exists.
  CREATE TABLE IF NOT EXISTS session_revisions (
    sessionId TEXT PRIMARY KEY, revision TEXT NOT NULL
  );
  -- Origin is fixed at creation. Runtime follows confirmed provider switches.
  -- A registered Session without a row has an origin that cannot be proven.
  CREATE TABLE IF NOT EXISTS session_sources (
    sessionId TEXT PRIMARY KEY, incarnation TEXT NOT NULL,
    origin TEXT NOT NULL, runtime TEXT NOT NULL, runtimeName TEXT
  );
  -- Immutable evidence for a creation retry, distinct from input receipts.
  CREATE TABLE IF NOT EXISTS session_creation_receipts (
    sessionId TEXT PRIMARY KEY, incarnation TEXT NOT NULL, proofId TEXT NOT NULL, hiddenV2 INTEGER NOT NULL
  );
  -- Keep the reservation through physical cleanup. Old closes identify only
  -- their own generation, even if a new side chat is already open.
  CREATE TABLE IF NOT EXISTS quick_chat_links (
    sessionId TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, proofId TEXT NOT NULL UNIQUE,
    projectId TEXT NOT NULL, parentId TEXT NOT NULL, parentIncarnation TEXT NOT NULL,
    rootId TEXT NOT NULL, identity TEXT NOT NULL, mount TEXT NOT NULL,
    fromDraft INTEGER NOT NULL, childIncarnation TEXT, throughEventId TEXT,
    state TEXT NOT NULL CHECK(state IN ('creating', 'open', 'closing'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_active_quick_chat
    ON quick_chat_links(projectId, parentId, parentIncarnation) WHERE state <> 'closing';
  CREATE TABLE IF NOT EXISTS draft_creations (
    token TEXT PRIMARY KEY, incarnation TEXT NOT NULL, origin TEXT NOT NULL,
    mount TEXT, settings TEXT NOT NULL
  );
  -- The creating worker's private proof is distinct from the input token.
  CREATE TABLE IF NOT EXISTS desktop_draft_proofs (
    token TEXT PRIMARY KEY, proofId TEXT NOT NULL UNIQUE, runtime TEXT NOT NULL
  );
  -- An unstarted group member may be materialized by a Host message once.
  -- Deleting that member must not make its id a fresh draft again. Retain
  -- the first incarnation with the lead until the lead itself is deleted.
  CREATE TABLE IF NOT EXISTS session_bot_peers (
    sessionId TEXT NOT NULL, incarnation TEXT NOT NULL, peerId TEXT NOT NULL,
    firstIncarnation TEXT, PRIMARY KEY(sessionId, incarnation, peerId)
  );
  CREATE INDEX IF NOT EXISTS session_bot_member ON session_bot_peers(peerId);
  CREATE TABLE IF NOT EXISTS session_title_attempts (
    sessionId TEXT NOT NULL, incarnation TEXT NOT NULL, runId TEXT NOT NULL,
    PRIMARY KEY (sessionId, incarnation)
  );
  -- Replay receipts of settings and metadata writes. Input receipts stay in
  -- session_inputs; the two never share rows.
  CREATE TABLE IF NOT EXISTS directory_clock (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), sequence INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO directory_clock VALUES(1, 0);
  CREATE TABLE IF NOT EXISTS directory_activity (
    sessionId TEXT PRIMARY KEY, coverage TEXT NOT NULL, incarnation TEXT NOT NULL,
    watermark INTEGER NOT NULL, head TEXT NOT NULL, activity INTEGER, firstMessage TEXT
  );
  DROP TABLE IF EXISTS directory_order;
  -- What the list needs from state.json, proved when that file is written,
  -- published, opened, or at Host startup. Lists trust this row and never
  -- open the Session's files. The facts column is JSON of DirectoryFacts.
  CREATE TABLE IF NOT EXISTS directory_state (
    sessionId TEXT PRIMARY KEY, incarnation TEXT NOT NULL, projectId TEXT NOT NULL,
    rootId TEXT NOT NULL, mainRoot TEXT NOT NULL, cwd TEXT NOT NULL,
    listed INTEGER NOT NULL, facts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS directory_state_project ON directory_state(projectId, sessionId);
  CREATE TABLE IF NOT EXISTS directory_archives (
    sessionId TEXT PRIMARY KEY, incarnation TEXT NOT NULL, token TEXT NOT NULL,
    committed INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS directory_writes (
    sessionId TEXT NOT NULL, incarnation TEXT NOT NULL, principal TEXT NOT NULL,
    method TEXT NOT NULL, operationId TEXT NOT NULL,
    digest TEXT NOT NULL, result TEXT NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY (sessionId, incarnation, principal, method, operationId)
  );
  CREATE INDEX IF NOT EXISTS directory_receipt_age ON directory_writes(createdAt);
  -- An explicitly accepted history checkpoint, prepared under its write fence
  -- while this registration still matched. Settled only by the same recovery.
  CREATE TABLE IF NOT EXISTS directory_recovery_rebinds (
    sessionId TEXT PRIMARY KEY, incarnation TEXT NOT NULL, planId TEXT NOT NULL
  );
  -- A native child Session reachable only from one subAgent item of its parent,
  -- under the parent's registration identity. Written by the trusted run
  -- lifecycle, never by a read. The child has no registered_sessions row.
  CREATE TABLE IF NOT EXISTS session_child_links (
    sessionId TEXT NOT NULL, incarnation TEXT NOT NULL, turnId TEXT NOT NULL,
    itemId TEXT NOT NULL, childSessionId TEXT NOT NULL, childIncarnation TEXT NOT NULL,
    childCreatedAt INTEGER NOT NULL, projectId TEXT NOT NULL, rootId TEXT NOT NULL,
    cwd TEXT NOT NULL,
    PRIMARY KEY (sessionId, incarnation, turnId, itemId)
  );
  -- Written once, when this file is created. A ledger from an older release has
  -- none, so its Sessions are never looked up on disk. source is the folder a
  -- damaged ledger was set aside in, and lost the JSON list of its tables that
  -- could not be read to the end. scanned: the Sessions on disk are queued below.
  CREATE TABLE IF NOT EXISTS directory_restore (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), createdAt INTEGER NOT NULL,
    source TEXT, lost TEXT NOT NULL, versionFloor INTEGER NOT NULL, scanned INTEGER NOT NULL
  );
  -- Sessions found on disk, in the order they are registered again. One with a
  -- reason was tried and is not registered. The others still wait.
  CREATE TABLE IF NOT EXISTS directory_restore_sessions (
    sessionId TEXT PRIMARY KEY, reason TEXT
  );
  -- One team per lead, written with its first registration and never rebuilt
  -- from files. groupJson is the public roster and steps of that moment.
  -- allowedJson lists the positions this round may address; NULL is everyone.
  CREATE TABLE IF NOT EXISTS team_runs (
    teamId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, incarnation TEXT NOT NULL,
    projectId TEXT NOT NULL, groupJson TEXT NOT NULL, round INTEGER NOT NULL,
    allowedJson TEXT, repliedAt INTEGER, version INTEGER NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS team_run_lead ON team_runs(sessionId, incarnation);
  -- position follows the roster: 0 is the lead.
  CREATE TABLE IF NOT EXISTS team_run_members (
    teamId TEXT NOT NULL, position INTEGER NOT NULL,
    memberId TEXT NOT NULL, profileName TEXT NOT NULL,
    PRIMARY KEY(teamId, position), UNIQUE(teamId, memberId)
  );
  -- One dispatch each, decided before it is sent. Never holds message text,
  -- error text, paths or models. workerEpoch names the process that sends it.
  CREATE TABLE IF NOT EXISTS work_orders (
    messageId TEXT PRIMARY KEY, issuer TEXT NOT NULL,
    sourceSessionId TEXT NOT NULL, sourceRunId TEXT, toolCallId TEXT,
    targetSessionId TEXT NOT NULL, targetRunId TEXT,
    teamId TEXT, round INTEGER, step INTEGER,
    status TEXT NOT NULL, reason TEXT, workerEpoch TEXT,
    createdAt INTEGER NOT NULL, queuedAt INTEGER, startedAt INTEGER,
    finishedAt INTEGER, reportedAt INTEGER
  );
  CREATE INDEX IF NOT EXISTS work_order_team ON work_orders(teamId, round, createdAt);
  CREATE INDEX IF NOT EXISTS work_order_source ON work_orders(sourceSessionId);
  CREATE INDEX IF NOT EXISTS work_order_target ON work_orders(targetSessionId, status);
  -- A row while the member of a started order waits for its lead's answer. Not
  -- a column: older releases insert work_orders by position. One of them can
  -- end the order and leave the row, so readers also check the order's status.
  CREATE TABLE IF NOT EXISTS work_order_questions (
    messageId TEXT PRIMARY KEY, askedAt INTEGER NOT NULL
  );
`;

/** Create what is missing and return the Host's stable id. Run inside one transaction. */
export function prepareDirectorySchema(db: StorageDatabase, now: number): string {
  const existing = db.get("SELECT 1 FROM sqlite_master WHERE name='directory_meta'");
  db.exec(TABLES);
  db.run("INSERT OR IGNORE INTO directory_meta VALUES (1, ?)", [randomUUID()]);
  if (!existing) db.run("INSERT INTO directory_restore VALUES (1, ?, NULL, '[]', 0, 0)", [now]);
  return db.get<{ hostId: string }>("SELECT hostId FROM directory_meta")!.hostId;
}

/** A ledger that replaces a damaged one keeps the Host's id, and a client of that
 * Host ignores versions below one it has seen. The floor is above all of them. */
const VERSION_FLOOR = "coalesce((SELECT versionFloor FROM directory_restore), 0)";

export function projectVersion(db: StorageDatabase, projectId: string): number {
  return db.get<{ version: number }>(
    `SELECT coalesce((SELECT version FROM project_versions WHERE projectId = ?), ${VERSION_FLOOR}) AS version`,
    [projectId],
  )!.version;
}

export function advanceSessionRevision(db: StorageDatabase, sessionId: string): void {
  db.run("INSERT OR REPLACE INTO session_revisions VALUES (?, ?)", [sessionId, randomUUID()]);
}

/** Opaque. Equal only while the registration, its choices and its archive mark are untouched. */
export function sessionRevision(
  db: StorageDatabase,
  { sessionId, incarnation }: { sessionId: string; incarnation: string },
): string {
  const row = db.get<{ revision: string }>(
    "SELECT revision FROM session_revisions WHERE sessionId = ?",
    [sessionId],
  );
  return JSON.stringify([incarnation, row?.revision ?? null]);
}

/** One logical directory change moves its project's version exactly once. */
export function advanceProjectVersion(db: StorageDatabase, projectId: string): number {
  db.run("UPDATE directory_clock SET sequence=sequence+1 WHERE singleton=1", []);
  db.run(
    `INSERT INTO project_versions VALUES (?, ${VERSION_FLOOR} + 1) ON CONFLICT(projectId) DO UPDATE SET version = version + 1`,
    [projectId],
  );
  return projectVersion(db, projectId);
}
