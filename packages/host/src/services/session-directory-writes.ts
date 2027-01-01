import { createHash } from "node:crypto";
import {
  sessionPermissionModes,
  sessionSource,
  type SessionMetaPatch,
  type SessionSettingChoices,
  type SessionSettingsPatch,
  type SessionSource,
} from "@cjhyy/code-shell-core/session-v2";
import type { SqlValue, StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  advanceProjectVersion,
  advanceSessionRevision,
  projectVersion,
} from "./session-directory-schema.js";

/** What a trusted creation event recorded. `unknown` is never stored. */
export type RegisteredSource = SessionSource & {
  origin: Exclude<SessionSource["origin"], "unknown">;
};
/** A registered Session with no creation record only states that fact. The
 * runtime comes from separate evidence; nothing here guesses either part. */
export type DirectorySource = RegisteredSource | { origin: "unknown" };
type Context = {
  team?: NonNullable<SessionMetaPatch["team"]>;
  modelSource?: NonNullable<SessionMetaPatch["modelSource"]>;
};
export type SessionMeta = Context & {
  customTitle?: string;
  pinnedAt?: number;
  archivedAt?: number;
};

/** The registration a write was admitted under, already checked against disk. */
export type DirectoryWriteTarget = {
  sessionId: string;
  projectId: string;
  incarnation: string;
  principal: string;
  operationId: string;
};
// Inside registration, explicit choices share its version and have no RPC receipt.
type WriteTarget = DirectoryWriteTarget | { sessionId: string; projectId: string; initial: true };
export type DirectoryWrite<T> =
  | {
      kind: "committed";
      /** False when the stored values already matched; the version did not move. */
      changed: boolean;
      /** True when this operation had committed before and nothing was applied now. */
      replayed: boolean;
      directoryVersion: number;
      value: T;
    }
  /** The operation id was already used for another intent. */
  | { kind: "conflict" }
  /** The Session no longer holds the model this change was made from. */
  | { kind: "changed" }
  | { kind: "invalid" };

const SETTING_LIMITS = { permission: 128, model: 512, effort: 64 } as const;
const SETTING_FIELDS = ["permission", "model", "effort"] as const;
type SettingField = (typeof SETTING_FIELDS)[number];
type SettingsRow = Record<SettingField, string | null>;
type MetaRow = { customTitle: string | null; pinnedAt: number | null; archivedAt: number | null };

function present<T extends Record<string, unknown>>(row: T) {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as {
    [K in keyof T]?: NonNullable<T[K]>;
  };
}

// A Host update owns each supplied field, even a clear or a same-value write.
// Registration alone supplies initial choices, with none of these bits set.
const WRITE_BITS = { permission: 1, model: 2, effort: 4 } as const;

export function storedSessionSettings(db: StorageDatabase, sessionId: string) {
  const { values, written } = settingsRow(db, sessionId);
  return {
    settings: present(values),
    ...(written !== undefined && {
      writtenSettings: SETTING_FIELDS.filter((field) => written & WRITE_BITS[field]),
    }),
  };
}

function settingsRow(db: StorageDatabase, sessionId: string) {
  const row = db.get<SettingsRow & { written: number; updatedAt: number }>(
    "SELECT permission, model, effort, written, updatedAt FROM session_settings WHERE sessionId = ?",
    [sessionId],
  );
  const values: SettingsRow = {
    permission: row?.permission ?? null,
    model: row?.model ?? null,
    effort: row?.effort ?? null,
  };
  return { values, written: row?.written, updatedAt: row?.updatedAt };
}

export function storedSessionMeta(db: StorageDatabase, sessionId: string): SessionMeta {
  return { ...present(metaRow(db, sessionId)), ...readContext(db, sessionId) };
}

function readContext(db: StorageDatabase, id: string): Context {
  const row = db.get<{
    teamId: string | null;
    teamRole: "lead" | "member" | null;
    modelSource: Context["modelSource"] | null;
  }>("SELECT teamId,teamRole,modelSource FROM session_meta_context WHERE sessionId=?", [id]);
  return {
    ...(row?.teamId && row.teamRole ? { team: { id: row.teamId, role: row.teamRole } } : {}),
    ...(row?.modelSource && { modelSource: row.modelSource }),
  };
}

function metaRow(db: StorageDatabase, sessionId: string): MetaRow {
  return (
    db.get<MetaRow>(
      "SELECT customTitle, pinnedAt, archivedAt FROM session_meta WHERE sessionId = ?",
      [sessionId],
    ) ?? { customTitle: null, pinnedAt: null, archivedAt: null }
  );
}

/** Part of the registering transaction. The registration's own INSERT is untouched. */
export function recordSessionSource(
  db: StorageDatabase,
  sessionId: string,
  incarnation: string,
  source: RegisteredSource,
) {
  const checked = sessionSource.safeParse(source);
  if (!checked.success || checked.data.origin === "unknown")
    throw new Error("A registration needs a proven source");
  const { origin, runtime, runtimeName } = checked.data;
  db.run("INSERT INTO session_sources VALUES (?, ?, ?, ?, ?)", [
    sessionId,
    incarnation,
    origin,
    runtime,
    runtimeName ?? null,
  ]);
}

export function storedSessionSource(
  db: StorageDatabase,
  sessionId: string,
  incarnation: string,
): DirectorySource {
  const row = db.get<{ origin: string; runtime: string; runtimeName: string | null }>(
    "SELECT origin, runtime, runtimeName FROM session_sources WHERE sessionId = ? AND incarnation = ?",
    [sessionId, incarnation],
  );
  const source = row && sessionSource.safeParse(present(row));
  // A row this build cannot read is not evidence of any origin.
  return source?.success && source.data.origin !== "unknown"
    ? (source.data as RegisteredSource)
    : { origin: "unknown" };
}

function validSetting(field: SettingField, value: unknown): value is string | null | undefined {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string" || !value.length || value.length > SETTING_LIMITS[field])
    return false;
  return field !== "permission" || sessionPermissionModes.some((mode) => mode === value);
}

/** In a damaged ledger one bad field must not discard a valid restriction,
 * or turn every Session without a settings row into a recovery case. */
export function salvageSettings(
  row: Record<string, SqlValue>,
  recoverPermission: (id: string) => string,
) {
  if (!validSetting("permission", row.permission))
    row.permission = typeof row.sessionId === "string" ? recoverPermission(row.sessionId) : "default";
  if (!validSetting("model", row.model)) {
    row.model = null;
    // Effort belongs to the model that supplied it.
    row.effort = null;
  } else if (!validSetting("effort", row.effort)) row.effort = null;
}

/** Initial choices share the registration version. Never import a client's cached defaults. */
export function recordInitialSettings(
  db: StorageDatabase,
  sessionId: string,
  settings: SessionSettingChoices,
  now: number,
) {
  if (!SETTING_FIELDS.some((key) => settings[key] !== undefined)) return;
  if (!SETTING_FIELDS.every((key) => validSetting(key, settings[key])))
    throw new Error("Invalid initial Session settings");
  db.run("INSERT INTO session_settings VALUES (?, ?, ?, ?, ?, 0)", [
    sessionId,
    settings.permission ?? null,
    settings.model ?? null,
    settings.effort ?? null,
    now,
  ]);
}

/**
 * Record the Session's choices for its next turns. An omitted field is left
 * alone and `null` returns it to the defaults. A new model without a new
 * effort drops the effort chosen for the previous model.
 */
export function writeSessionSettings(
  db: StorageDatabase,
  target: WriteTarget,
  { expectedModel, ...patch }: SessionSettingsPatch & { expectedModel?: string | null },
  now: number,
): DirectoryWrite<SessionSettingChoices> {
  if (
    !SETTING_FIELDS.some((field) => patch[field] !== undefined) ||
    !SETTING_FIELDS.every((field) => validSetting(field, patch[field]))
  )
    return { kind: "invalid" };
  const intent = SETTING_FIELDS.map((field) => [field, patch[field]] as const).filter(
    ([, value]) => value !== undefined,
  );
  return replayable(db, target, "updateSettings", intent, now, () => {
    const { values: before, written = 0, updatedAt } = settingsRow(db, target.sessionId);
    if (expectedModel !== undefined && expectedModel !== before.model) return;
    const next = intent.reduce((bits, [field]) => bits | WRITE_BITS[field], written);
    const after = { ...before };
    for (const [field, value] of intent) after[field] = value!;
    if (patch.model !== undefined && patch.model !== before.model && patch.effort === undefined)
      after.effort = null;
    const clearSource =
      patch.model !== undefined && !!readContext(db, target.sessionId).modelSource;
    if (clearSource)
      db.run("UPDATE session_meta_context SET modelSource=NULL WHERE sessionId=?", [
        target.sessionId,
      ]);
    const changed = clearSource || SETTING_FIELDS.some((field) => after[field] !== before[field]);
    if (changed || next !== written) {
      advanceSessionRevision(db, target.sessionId);
      db.run(
        "INSERT INTO session_settings VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(sessionId) DO UPDATE SET " +
          "permission = excluded.permission, model = excluded.model, effort = excluded.effort, " +
          "updatedAt = excluded.updatedAt, written = excluded.written",
        [
          target.sessionId,
          after.permission,
          after.model,
          after.effort,
          changed ? now : (updatedAt ?? now),
          next,
        ],
      );
    }
    return { changed, value: present(after) };
  });
}

/**
 * Rename, pin or archive. Pinning a pinned Session keeps its time; only
 * unpinning and pinning again takes a new one. The same holds for archiving.
 */
export function writeSessionMeta(
  db: StorageDatabase,
  target: WriteTarget,
  patch: SessionMetaPatch,
  now: number,
): DirectoryWrite<SessionMeta> {
  const { customTitle, pinned, archived, team, modelSource } = patch;
  if (
    (customTitle === undefined &&
      pinned === undefined &&
      archived === undefined &&
      team === undefined &&
      modelSource === undefined) ||
    (team != null &&
      (typeof team.id !== "string" ||
        !team.id ||
        team.id.length > 256 ||
        !["lead", "member"].includes(team.role))) ||
    (modelSource != null && !["profile", "session", "default"].includes(modelSource)) ||
    (customTitle != null &&
      (typeof customTitle !== "string" || !customTitle.length || customTitle.length > 512)) ||
    (pinned !== undefined && typeof pinned !== "boolean") ||
    (archived !== undefined && typeof archived !== "boolean")
  )
    return { kind: "invalid" };
  const intent = Object.entries({
    customTitle,
    pinned,
    archived,
    team: team ? [team.id, team.role] : team,
    modelSource,
  }).filter(([, value]) => value !== undefined);
  return replayable(db, target, "updateMeta", intent, now, () => {
    const before = metaRow(db, target.sessionId);
    const flag = (wanted: boolean | undefined, at: number | null) =>
      wanted === undefined ? at : wanted ? (at ?? now) : null;
    const after: MetaRow = {
      customTitle: customTitle === undefined ? before.customTitle : customTitle,
      pinnedAt: flag(pinned, before.pinnedAt),
      archivedAt: flag(archived, before.archivedAt),
    };
    const context = readContext(db, target.sessionId);
    const selection = team === undefined ? context.team : team;
    const source = modelSource === undefined ? context.modelSource : modelSource;
    const teamChanged =
      context.team?.id !== selection?.id || context.team?.role !== selection?.role;
    const contextChanged = teamChanged || context.modelSource !== (source ?? undefined);
    // A name, a pin or the label of where the model came from does not change what a
    // prepared turn runs with. The model itself is a setting and moves the revision there.
    if (teamChanged || after.archivedAt !== before.archivedAt)
      advanceSessionRevision(db, target.sessionId);
    if (contextChanged)
      db.run("INSERT OR REPLACE INTO session_meta_context VALUES (?,?,?,?)", [
        target.sessionId,
        selection?.id ?? null,
        selection?.role ?? null,
        source ?? null,
      ]);
    const changed =
      contextChanged ||
      after.customTitle !== before.customTitle ||
      after.pinnedAt !== before.pinnedAt ||
      after.archivedAt !== before.archivedAt;
    if (changed)
      db.run(
        "INSERT INTO session_meta VALUES (?, ?, ?, ?, ?) ON CONFLICT(sessionId) DO UPDATE SET " +
          "customTitle = excluded.customTitle, pinnedAt = excluded.pinnedAt, " +
          "archivedAt = excluded.archivedAt, updatedAt = excluded.updatedAt",
        [target.sessionId, after.customTitle, after.pinnedAt, after.archivedAt, now],
      );
    return { changed, value: storedSessionMeta(db, target.sessionId) };
  });
}

/**
 * Values, project version and receipt commit together, inside the caller's
 * transaction. A receipt is scoped to the registration, the principal and the
 * method, and holds the result it first committed: a replay returns that
 * result even after later writes, and never applies anything.
 */
function replayable<T>(
  db: StorageDatabase,
  target: WriteTarget,
  method: "updateSettings" | "updateMeta",
  intent: unknown,
  now: number,
  /** Nothing when the write no longer applies; it must not have written then. */
  apply: () => { changed: boolean; value: T } | undefined,
): DirectoryWrite<T> {
  const { sessionId, projectId } = target;
  if ("initial" in target) {
    const applied = apply();
    if (!applied) return { kind: "changed" };
    return {
      kind: "committed",
      ...applied,
      replayed: false,
      directoryVersion: projectVersion(db, projectId),
    };
  }
  const { incarnation, principal, operationId } = target;
  const scope = [sessionId, incarnation, principal, method, operationId];
  const digest = createHash("sha256").update(JSON.stringify(intent)).digest("hex");
  const prior = db.get<{ digest: string; result: string }>(
    "SELECT digest, result FROM directory_writes WHERE sessionId = ? AND incarnation = ? " +
      "AND principal = ? AND method = ? AND operationId = ?",
    scope,
  );
  if (prior) {
    if (prior.digest !== digest) return { kind: "conflict" };
    const stored = JSON.parse(prior.result) as { directoryVersion: number; value: T };
    return { kind: "committed", changed: false, replayed: true, ...stored };
  }
  const applied = apply();
  if (!applied) return { kind: "changed" };
  const { changed, value } = applied;
  const directoryVersion = changed
    ? advanceProjectVersion(db, projectId)
    : projectVersion(db, projectId);
  // Seven full days for transport retries, regardless of subsequent write rate.
  // Limit lock time even after an idle Host resumes with a large expired backlog.
  db.run(
    "DELETE FROM directory_writes WHERE rowid IN (SELECT rowid FROM directory_writes WHERE createdAt < ? ORDER BY createdAt LIMIT 64)",
    [now - 7 * 24 * 60 * 60 * 1000],
  );
  db.run("INSERT INTO directory_writes VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
    ...scope,
    digest,
    JSON.stringify({ directoryVersion, value }),
    now,
  ]);
  return { kind: "committed", changed, replayed: false, directoryVersion, value };
}
