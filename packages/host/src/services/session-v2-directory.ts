import { mobileActivityRow, mobileSteps, mobileMedia } from "./mobile-session-activity.js";
import type { MobileActivity } from "@cjhyy/code-shell-core/session-v2";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  unassignedSessionProject,
  type SessionInputKey,
  type SessionMetaPatch,
  type SessionSettingsPatch,
} from "@cjhyy/code-shell-core/session-v2";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { SessionState } from "@cjhyy/code-shell-core";
import {
  outputCoverageIncarnation,
  parseHistoryAttachmentInput,
  readOutputJournal,
  readOutputJournalLegacyBase,
  type OutputJournalFrame,
} from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import type {
  SessionAttachmentParams,
  SessionV2Params,
  SessionV2Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  readSessionFileRangeSync,
  readSessionFileSync,
  readSessionListStateSync,
  statSessionFileSync,
} from "./session-files.js";
import {
  advanceProjectVersion,
  prepareDirectorySchema,
  projectVersion,
} from "./session-directory-schema.js";
import {
  recordSessionSource,
  storedSessionMeta,
  storedSessionSettings,
  storedSessionSource,
  writeSessionMeta,
  writeSessionSettings,
  type DirectoryWrite,
  type DirectoryWriteTarget,
  type RegisteredSource,
} from "./session-directory-writes.js";
import {
  itemId,
  itemText,
  journalFailure,
  projectJournal,
  projectWorkbenchInputs,
  recoverWorkbenchInputs,
  sessionState,
  workbenchInputLimit,
  workbenchTranscriptBytes,
} from "./session-v2-output.js";

type DirectoryAccess = {
  mobile?: boolean;
  rootIds: readonly string[];
  scope: string;
  cwd?: string;
};
const DIRECTORY_PAGE_SIZE = 64;
const SESSION_ID = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
/** Whole-record confirmation bound, kept for reservations without an offset. */
const LEGACY_CONFIRM_BYTES = 16 * 1024 * 1024;
/** Bytes scanned after a reservation's recorded transcript offset. */
const INPUT_CONFIRM_WINDOW_BYTES = 16 * 1024 * 1024;

type SessionList = SessionV2Result<"session-v2/sessions/list">;
type Registration = {
  sessionId: string;
  projectId: string;
  createdAt: number;
  incarnation: string;
};
type DraftScope = { rootId: string; identity: string };
type Draft = DraftScope & { projectId: string; principal: string; incarnation: string };
export type SessionV2Registration = Omit<Registration, "incarnation"> & {
  /** Recorded with the registration when the creating event proves it. */
  source?: RegisteredSource;
};
/** Who writes, and the roots that principal is authorized for right now. */
export type SessionDirectoryWriteAccess = {
  principal: string;
  rootIds: readonly string[];
  cwd?: string;
};
type DirectoryWriteKey = { hostId: string; sessionId: string; operationId: string };

function sameDirectory(cwd: string, expected: string) {
  try {
    return realpathSync(cwd) === realpathSync(expected);
  } catch {
    return false;
  }
}

export type SessionInputReservation = {
  inputId: string;
  principal: string;
  digest: string;
  token: string;
  turnId: string | null;
  rejection: string | null;
};

/** Owned by the Host storage worker. Opening a directory creates an empty
 * registration ledger. Reads never consult the legacy catalog or enumerate disk. */
export class SessionV2Directory {
  private readonly db: StorageDatabase;
  readonly hostId: string;
  private readonly cursorKey = randomBytes(32);

  constructor(
    directory: string,
    private readonly root: string,
    private readonly unassignedRoot?: string,
    private readonly now: () => number = Date.now,
  ) {
    const open = sqliteDriver();
    if (!open) throw new Error("Session v2 requires SQLite");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = open(join(directory, "directory.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout=100; PRAGMA synchronous=FULL");
      this.hostId = db.transaction(() => prepareDirectorySchema(db));
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  close() {
    this.db.close();
  }

  register({ sessionId, projectId, createdAt, source }: SessionV2Registration): boolean {
    const current = this.readSession(sessionId);
    if (!current || this.project(current.state) !== projectId || current.state.startedAt !== createdAt)
      return false;
    return this.db.transaction(() => {
      if (this.draft(sessionId)) return false; // First mobile input still awaits durable proof.
      if (this.db.get("SELECT 1 FROM registered_sessions WHERE sessionId = ?", [sessionId]))
        return false;
      this.insert({ sessionId, projectId, createdAt, incarnation: current.incarnation }, source);
      return true;
    });
  }

  /** Registration, source and version are one change inside the caller's transaction. */
  private insert(
    { sessionId, projectId, createdAt, incarnation }: Registration,
    source?: RegisteredSource,
  ) {
    this.db.run("INSERT INTO registered_sessions VALUES (?, ?, ?, ?)", [
      sessionId, projectId, createdAt, incarnation,
    ]);
    if (source) recordSessionSource(this.db, sessionId, incarnation, source);
    advanceProjectVersion(this.db, projectId);
  }

  /**
   * The Session's own choices, metadata and recorded source in one snapshot,
   * for a registered Session the caller may still read. Defaults are resolved
   * by the caller: this store never reads settings files.
   */
  sessionRecord(
    { hostId, sessionId }: Pick<DirectoryWriteKey, "hostId" | "sessionId">,
    rootIds: readonly string[],
    cwd?: string,
  ) {
    return this.db.transaction(() => {
      const row = this.admitted(hostId, sessionId, rootIds, cwd);
      if (!row) return null;
      return {
        projectId: row.projectId,
        createdAt: row.createdAt,
        directoryVersion: projectVersion(this.db, row.projectId),
        settings: storedSessionSettings(this.db, sessionId),
        meta: storedSessionMeta(this.db, sessionId),
        source: storedSessionSource(this.db, sessionId, row.incarnation),
      };
    });
  }

  /** Null when the Session is not registered, was replaced on disk, or the
   * writer lost its root. A replay is admitted the same way before it is answered. */
  updateSettings(key: DirectoryWriteKey, patch: SessionSettingsPatch, access: SessionDirectoryWriteAccess) {
    return this.write(key, access, (target) =>
      writeSessionSettings(this.db, target, patch, this.now()),
    );
  }

  updateMeta(key: DirectoryWriteKey, patch: SessionMetaPatch, access: SessionDirectoryWriteAccess) {
    return this.write(key, access, (target) => writeSessionMeta(this.db, target, patch, this.now()));
  }

  private write<T>(
    { hostId, sessionId, operationId }: DirectoryWriteKey,
    { principal, rootIds, cwd }: SessionDirectoryWriteAccess,
    apply: (target: DirectoryWriteTarget) => DirectoryWrite<T>,
  ): DirectoryWrite<T> | null {
    if (typeof principal !== "string" || !principal || typeof operationId !== "string" || !operationId)
      return null;
    // The identity check and the write share one transaction, so the
    // registration cannot change between them.
    return this.db.transaction(() => {
      const row = this.admitted(hostId, sessionId, rootIds, cwd);
      if (!row) return null;
      const { projectId, incarnation } = row;
      return apply({ sessionId, projectId, incarnation, principal, operationId });
    });
  }

  private admitted(hostId: string, sessionId: string, rootIds: readonly string[], cwd?: string) {
    if (hostId !== this.hostId || !SESSION_ID.test(sessionId)) return undefined;
    if (!Array.isArray(rootIds) || !rootIds.length) return undefined;
    const row = this.db.get<Registration>(
      "SELECT * FROM registered_sessions WHERE sessionId = ?",
      [sessionId],
    );
    return row && this.current(row, rootIds, cwd) ? row : undefined;
  }

  private draft(sessionId: string) {
    return this.db.get<Draft>("SELECT * FROM mobile_session_drafts WHERE sessionId = ?", [
      sessionId,
    ]);
  }

  /** Recovery is tied to the same admitted workbench Session, even after its
   * journal prefix ages out. Older Session state has no creation proof. */
  recover({ sessionId, projectId }: Omit<SessionV2Registration, "createdAt">): boolean {
    if (this.lookup({ hostId: this.hostId, projectId, sessionId })) return true;
    const current = this.readSession(sessionId);
    if (
      current?.state.project?.projectId !== projectId ||
      current.state.sessionV2CreatedAt !== current.state.startedAt
    )
      return false;
    return this.register({ sessionId, projectId, createdAt: current.state.startedAt });
  }

  registeredProject(sessionId: string): string | undefined {
    if (!SESSION_ID.test(sessionId)) return undefined;
    return this.db.get<{ projectId: string }>(
      "SELECT projectId FROM registered_sessions WHERE sessionId = ?",
      [sessionId],
    )?.projectId;
  }

  /** Pending first inputs and registered Sessions both belong to v2. */
  ownsSession(sessionId: string) {
    return !!(this.registeredProject(sessionId) || this.draft(sessionId));
  }

  inputReservation(
    key: SessionInputKey,
    rootIds: readonly string[],
    principal: string,
    digest?: string,
    reserve = digest !== undefined,
    draftScope?: DraftScope,
    authorizedRoots?: readonly DraftScope[],
    hub?: { allowFresh: boolean },
  ) {
    return this.db.transaction(() => {
      if (key.hostId !== this.hostId || !SESSION_ID.test(key.sessionId)) return null;
      const registration = this.lookup(key);
      const state = registration && this.current(registration, rootIds);
      let incarnation: string;
      if (registration) {
        if (!state || state.archivedAt !== undefined || state.outputRecoveryIncomplete) return null;
        incarnation = registration.incarnation;
      } else {
        if (!principal.startsWith(hub ? "hub:" : "mobile:")) return null;
        const draft = this.draft(key.sessionId);
        const root = draft ?? draftScope;
        if (!root || !authorizedRoots?.some(
          ({ rootId, identity }) => rootId === root.rootId && identity === root.identity,
        )) return null;
        if (draft) {
          if (draft.projectId !== key.projectId || draft.principal !== principal ||
              (draftScope && (draftScope.rootId !== draft.rootId || draftScope.identity !== draft.identity)))
            return null;
          incarnation = draft.incarnation;
        } else {
          // Only an existing selected, Host-minted ID can reach this private input.
          if ((hub && !hub.allowFresh) || this.readSession(key.sessionId)) return null;
          if (!reserve) return { kind: "missing" as const };
          if (digest === undefined) return null;
          incarnation = randomUUID();
          this.db.run("INSERT INTO mobile_session_drafts VALUES (?, ?, ?, ?, ?, ?)", [
            key.sessionId, key.projectId, principal, root.rootId, root.identity, incarnation,
          ]);
        }
      }
      const rows = this.db.all<SessionInputReservation & { operationId: string }>(
        "SELECT operationId, inputId, principal, digest, token, turnId, rejection FROM session_inputs " +
          "WHERE sessionId = ? AND incarnation = ? AND (operationId = ? OR inputId = ?)",
        [key.sessionId, incarnation, key.operationId, key.inputId],
      );
      if (rows.length) {
        const [row] = rows;
        if (
          rows.length !== 1 ||
          row.operationId !== key.operationId ||
          row.inputId !== key.inputId ||
          row.principal !== principal ||
          (digest !== undefined && row.digest !== digest)
        )
          return { kind: "conflict" as const };
        return {
          kind: "existing" as const,
          token: row.token,
          turnId: row.turnId,
          rejection: row.rejection,
        };
      }
      if (!reserve || digest === undefined) return { kind: "missing" as const };
      if (!registration) {
        if (!draftScope) return null;
        if (this.db.get(
          "SELECT 1 FROM session_inputs WHERE sessionId = ? AND incarnation = ? AND rejection IS NULL",
          [key.sessionId, incarnation],
        )) return { kind: "conflict" as const };
      }
      const token = randomUUID();
      this.db.run("INSERT INTO session_inputs VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)", [
        key.sessionId,
        key.operationId,
        key.inputId,
        principal,
        digest,
        token,
        incarnation,
      ]);
      // The token is new, so its durable row can only follow the current end.
      const offset = this.transcriptSize(key.sessionId);
      if (offset !== undefined)
        this.db.run("INSERT INTO session_input_offsets VALUES (?, ?)", [token, offset]);
      return { kind: "reserved" as const, token };
    });
  }

  /** The recorder proves the first durable row once. Moving output cannot
   * make that acceptance disappear from subsequent queries. */
  rememberInput(key: SessionInputKey, token: string, turnId: string | null): string | null {
    return this.saveInputReceipt(key, token, turnId);
  }

  private saveInputReceipt(
    key: SessionInputKey,
    token: string,
    turnId: string | null,
    readProof?: () => ReturnType<SessionV2Directory["readSession"]>,
  ): string | null {
    const args = [key.sessionId, key.operationId, key.inputId, token];
    return this.db.transaction(() => {
      const proof = readProof?.();
      if (readProof && !proof) return null;
      if (turnId) {
        this.db.run(
          "UPDATE session_inputs SET turnId = ? " +
            "WHERE sessionId = ? AND operationId = ? AND inputId = ? AND token = ? AND turnId IS NULL AND rejection IS NULL",
          [turnId, ...args],
        );
      }
      const accepted = this.db.get<{ turnId: string | null }>(
        "SELECT turnId FROM session_inputs WHERE sessionId = ? AND operationId = ? AND inputId = ? AND token = ?",
        args,
      )?.turnId ?? null;
      if (proof && accepted !== turnId) return null;
      if (accepted) this.publishDraft(key, proof);
      return accepted;
    });
  }

  /** Recover a Hub first input from the persisted reservation. A Worker hint
   * can trigger this without a browser, but only the reserved row can prove it. */
  recoverHubInput(
    { projectId, sessionId }: Pick<SessionInputKey, "projectId" | "sessionId">,
    root: DraftScope & { cwd: string },
    principal?: string,
  ): "registered" | "pending" | "denied" | "unclaimed" {
    if (!SESSION_ID.test(sessionId)) return "denied";
    const scope = { hostId: this.hostId, projectId, sessionId };
    const registration = this.lookup(scope);
    if (registration) {
      const state = this.current(registration, [root.rootId]);
      return state && state.archivedAt === undefined && !state.outputRecoveryIncomplete &&
        sameDirectory(state.cwd, root.cwd) ? "registered" : "denied";
    }
    if (this.registeredProject(sessionId)) return "denied";
    const draft = this.draft(sessionId);
    if (!draft) return "unclaimed";
    if (draft.projectId !== projectId || draft.rootId !== root.rootId || draft.identity !== root.identity ||
        !draft.principal.startsWith("hub:") || (principal !== undefined && draft.principal !== principal))
      return "denied";
    const rows = this.db.all<SessionInputReservation & { operationId: string }>(
      "SELECT operationId, inputId, principal, token FROM session_inputs " +
        "WHERE sessionId = ? AND incarnation = ? AND rejection IS NULL LIMIT 2",
      [sessionId, draft.incarnation],
    );
    if (!rows.length) return "unclaimed";
    const [row] = rows;
    if (rows.length !== 1 || row.principal !== draft.principal) return "denied";
    const key = { ...scope, operationId: row.operationId, inputId: row.inputId };
    return this.confirmInputFromTranscript(key, row.token, root.cwd) ? "registered" : "pending";
  }

  private transcriptSize(sessionId: string): number | undefined {
    try {
      return statSessionFileSync(this.root, sessionId, "transcript.jsonl").size;
    } catch (error) {
      // A Session without a record yet starts at zero; anything else keeps the
      // older whole-record proof.
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : undefined;
    }
  }

  /** Every line that can contain the reservation's row: the whole suffix after
   * its recorded offset (at most the window), or the whole record (bounded)
   * for older reservations. Uniqueness is only decided over a complete read.
   * A suffix longer than the window yields null: the receipt stays unknown
   * (never rejected or resent) instead of trusting a matching prefix. */
  private transcriptAfterReservation(sessionId: string, token: string): string | null {
    const offset = this.db.get<{ transcriptOffset: number }>(
      "SELECT transcriptOffset FROM session_input_offsets WHERE token = ?",
      [token],
    )?.transcriptOffset;
    if (offset !== undefined && Number.isSafeInteger(offset) && offset >= 0) {
      try {
        const range = readSessionFileRangeSync(
          this.root, sessionId, "transcript.jsonl", offset, INPUT_CONFIRM_WINDOW_BYTES, true,
        );
        if (range.lineStart) return range.complete ? range.text : null;
      } catch {
        // A shrunk or replaced record cannot use its offset.
      }
    }
    try {
      return readSessionFileSync(this.root, sessionId, "transcript.jsonl", LEGACY_CONFIRM_BYTES, true);
    } catch {
      return null;
    }
  }

  /** Consult only the reserved intent's durable user row, after the record
   * offset captured with the reservation. Incomplete history leaves the
   * original reservation unresolved. */
  confirmInputFromTranscript(key: SessionInputKey, token: string, cwd: string): string | null {
    const draft = this.draft(key.sessionId);
    const registered = this.lookup(key);
    const readProof = () => {
      const current = this.readSession(key.sessionId);
      if (!current || current.state.archivedAt !== undefined || current.state.outputRecoveryIncomplete ||
          this.project(current.state) !== key.projectId || !sameDirectory(current.state.cwd, cwd))
        return;
      if (draft) {
        if (draft.projectId === key.projectId && this.rootId(current.state) === draft.rootId &&
            current.state.sessionV2CreatedAt === current.state.startedAt) return current;
      } else if (registered?.incarnation === current.incarnation) return current;
    };
    const current = readProof();
    if (!current) return null;
    try {
      const transcript = this.transcriptAfterReservation(key.sessionId, token);
      if (transcript === null) return null;
      let turnId: string | undefined;
      for (const line of transcript.slice(0, transcript.lastIndexOf("\n") + 1).split("\n")) {
        if (!line) continue;
        const record = JSON.parse(line);
        const data = record?.data;
        if (record?.type !== "message" || data?.role !== "user" ||
            data.clientMessageId !== key.inputId || data.sessionInputToken !== token) continue;
        if (data.injected || ["system", "agent", "policy"].includes(data.authority) ||
            (typeof data.content !== "string" && !Array.isArray(data.content))) return null;
        if (turnId || typeof record.id !== "string" || record.id.length === 0 || record.id.length > 256)
          return null;
        turnId = record.id;
      }
      if (turnId) return this.saveInputReceipt(key, token, turnId, () => {
        const checked = readProof();
        if (checked?.incarnation === current.incarnation) return checked;
      });
    } catch {
      // An unavailable or changing transcript cannot prove non-delivery.
    }
    return null;
  }

  private publishDraft(
    { sessionId, projectId }: SessionInputKey,
    proof?: NonNullable<ReturnType<SessionV2Directory["readSession"]>>,
  ) {
    const draft = this.draft(sessionId);
    if (!draft || draft.projectId !== projectId) return;
    const current = proof ?? this.readSession(sessionId);
    if (!current || this.project(current.state) !== projectId ||
        this.rootId(current.state) !== draft.rootId || current.state.archivedAt !== undefined)
      return;
    const { incarnation, state } = current;
    this.insert({ sessionId, projectId, createdAt: state.startedAt, incarnation });
    this.db.run("UPDATE session_inputs SET incarnation = ? WHERE sessionId = ? AND incarnation = ?", [
      incarnation, sessionId, draft.incarnation,
    ]);
    this.db.run("DELETE FROM mobile_session_drafts WHERE sessionId = ?", [sessionId]);
  }

  rejectInput(key: SessionInputKey, token: string, message: string) {
    this.db.run(
      "UPDATE session_inputs SET rejection = ? WHERE sessionId = ? AND operationId = ? " +
        "AND inputId = ? AND token = ? AND turnId IS NULL AND rejection IS NULL",
      [message.slice(0, 1024), key.sessionId, key.operationId, key.inputId, token],
    );
  }

  list(
    params: SessionV2Params<"session-v2/sessions/list">,
    access?: DirectoryAccess,
  ): (SessionList & { activity?: MobileActivity }) | null {
    const { hostId, projectId, after } = params;
    if (hostId !== this.hostId) return null;
    const snapshot = this.db.transaction(() => {
      const version = projectVersion(this.db, projectId);
      const scope = Buffer.from(JSON.stringify([hostId, projectId, version, access?.scope]));
      const boundary = after === undefined ? "" : this.openCursor(after, scope);
      if (boundary === undefined) return null;
      const rows = this.db.all<Registration>(
        "SELECT * FROM registered_sessions WHERE projectId = ? AND sessionId > ? ORDER BY sessionId LIMIT ?",
        [projectId, boundary, DIRECTORY_PAGE_SIZE + 1],
      );
      return { version, scope, rows };
    });
    if (!snapshot) return null;
    const { version, scope, rows } = snapshot;
    const scanned = rows.slice(0, DIRECTORY_PAGE_SIZE);
    const next =
      rows.length > DIRECTORY_PAGE_SIZE
        ? this.sealCursor(scanned.at(-1)!.sessionId, scope)
        : undefined;
    const activity: NonNullable<MobileActivity["sessions"]> = [];
    const sessions = scanned.flatMap((row): SessionList["sessions"] => {
      const current = this.current(row, access?.rootIds, access?.cwd);
      if (current && access?.mobile) activity.push(mobileActivityRow(current));
      return current
        ? [
            {
              hostId,
              projectId,
              sessionId: row.sessionId,
              source: "native",
              createdAt: row.createdAt,
              title:
                typeof current.title === "string" ? current.title.slice(0, 512) : row.sessionId,
            },
          ]
        : [];
    });
    return {
      hostId,
      projectId,
      directoryVersion: version,
      sessions,
      ...(access?.mobile && { activity: { sessions: activity } }),
      ...(next && { next }),
    };
  }

  private sealCursor(boundary: string, scope: Buffer): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.cursorKey, nonce);
    cipher.setAAD(scope);
    // Fixed length keeps the size of a filtered scan boundary private, too.
    const body = Buffer.alloc(128);
    body.write(boundary, "ascii");
    return Buffer.concat([
      nonce,
      cipher.update(body),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64url");
  }

  private openCursor(token: string, scope: Buffer): string | undefined {
    if (!/^[A-Za-z0-9_-]{208}$/.test(token)) return undefined;
    try {
      const bytes = Buffer.from(token, "base64url");
      const cipher = createDecipheriv("aes-256-gcm", this.cursorKey, bytes.subarray(0, 12));
      cipher.setAAD(scope);
      cipher.setAuthTag(bytes.subarray(-16));
      const body = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
      const boundary = body.toString("ascii").replace(/\0+$/, "");
      return SESSION_ID.test(boundary) ? boundary : undefined;
    } catch {
      return undefined;
    }
  }

  output(
    params: SessionV2Params<"session-v2/sessions/readOutput">,
    rootIds?: readonly string[],
    cwd?: string,
    mobile = false,
  ): (SessionV2Result<"session-v2/sessions/readOutput"> & { activity?: MobileActivity }) | null {
    const output = this.outputPage(params, rootIds, cwd, true);
    if (!output) return null;
    return mobile
      ? { ...output.projection, activity: { steps: mobileSteps(output.page), media: mobileMedia(output.page) } }
      : output.projection;
  }

  /** The Workbench folds the original frames, including fragments and tool
   * results. Project those same verified bytes without another journal read. */
  outputPage(
    params: SessionV2Params<"session-v2/sessions/readOutput">,
    rootIds?: readonly string[],
    cwd?: string,
    restoreUserMessages = false,
  ) {
    const row = this.lookup(params);
    if (!row || !this.current(row, rootIds, cwd)) return null;
    const { hostId, projectId, sessionId, after, through, history, limit } = params;
    const page = readOutputJournal(this.root, sessionId, {
      after,
      through,
      backward: history,
      retainedStart: true,
      restoreUserMessages,
      maxFrames: limit ?? 64,
    });
    const current = this.current(row, rootIds, cwd);
    if (!current || (page.status === "ok" && page.coverageIdentity !== row.incarnation))
      return null;
    const scope = { hostId, projectId, sessionId };
    return { projection: { ...scope, state: sessionState(current), ...projectJournal(scope, page) }, page };
  }

  workbenchOutputPage(
    params: SessionV2Params<"session-v2/sessions/readOutput">,
    rootIds: readonly string[],
    cwd: string,
    principal: string,
  ) {
    const output = this.outputPage(params, rootIds, cwd);
    if (!output || params.after || params.through || params.history?.before) return output;
    const { page } = output;
    const anchor = page.legacyBaseThroughEventId;
    if (page.status !== "unavailable" && !(page.status === "ok" && anchor)) return output;
    const row = this.lookup(params);
    if (!row || !this.current(row, rootIds, cwd)) return null;
    const { sessionId } = params;
    const receipts = () =>
      this.db.all<Pick<SessionInputReservation, "inputId" | "token" | "turnId" | "rejection">>(
        "SELECT inputId, token, turnId, rejection FROM session_inputs " +
        "WHERE sessionId = ? AND incarnation = ? AND principal = ? ORDER BY rowid LIMIT ?",
        [sessionId, row.incarnation, principal, workbenchInputLimit],
      );
    if (page.status === "ok" && anchor) {
      if (page.coverageIdentity !== row.incarnation) return null;
      const base = readOutputJournalLegacyBase(this.root, sessionId, anchor, {
        maxBytes: workbenchTranscriptBytes,
      });
      const { items, complete } = projectWorkbenchInputs(base.events, receipts(), sessionId, cwd);
      // Reuse the frozen endpoint to recheck the journal identity without
      // rescanning the transcript or projecting a second page of frames.
      const checked = readOutputJournal(this.root, sessionId, {
        after: page.through, through: page.through, maxFrames: 1,
      });
      if (checked.status !== "ok" || checked.coverageStart !== page.coverageStart ||
          checked.coverageIdentity !== row.incarnation || checked.legacyBaseThroughEventId !== anchor ||
          !this.current(row, rootIds, cwd)) return null;
      return { ...output, historyPrefix: { anchor, complete: base.complete && complete, items } };
    }
    let inputRecovery: ReturnType<typeof recoverWorkbenchInputs> = { kind: "unavailable" };
    try {
      const transcript = readSessionFileSync(this.root, sessionId, "transcript.jsonl", workbenchTranscriptBytes);
      inputRecovery = recoverWorkbenchInputs(transcript, receipts(), sessionId, cwd);
    } catch {
      // Unknown or damaged storage does not represent an empty conversation.
    }
    return this.current(row, rootIds, cwd) ? { ...output, inputRecovery } : null;
  }

  canRead(
    scope: Pick<SessionInputKey, "hostId" | "projectId" | "sessionId">,
    rootIds: readonly string[],
    cwd: string,
  ): boolean {
    return this.historyIdentity(scope, rootIds, cwd) !== null;
  }

  /** The coverage identity of the registration a history read was admitted
   * under, for the storage worker to compare with the journal it then reads.
   * Null unless the registered row still matches the Session on disk. A read
   * never admits a draft, recovers or registers. Host-internal: not a response field. */
  historyIdentity(
    scope: Pick<SessionInputKey, "hostId" | "projectId" | "sessionId">,
    rootIds: readonly string[],
    cwd?: string,
  ): string | null {
    if (!Array.isArray(rootIds) || !rootIds.length) return null;
    const row = this.lookup(scope);
    return row && this.current(row, rootIds, cwd) ? row.incarnation : null;
  }

  item(
    params: SessionV2Params<"session-v2/sessions/readItem">,
    rootIds?: readonly string[],
    cwd?: string,
  ): SessionV2Result<"session-v2/sessions/readItem"> | null {
    const result = this.itemFrame(params, rootIds, cwd);
    if (!result) return null;
    const { hostId, projectId, sessionId, itemId } = params;
    const scope = { hostId, projectId, sessionId, itemId };
    if (result.status !== "ok") return { ...scope, status: result.status };
    const { frame } = result;
    const text = itemText(frame);
    return {
      ...scope,
      status: "ok",
      ...(text !== undefined && { text: text.slice(0, 65536), truncated: text.length > 65536 }),
      ...(frame.fragment && { truncated: true }),
    };
  }

  attachment(params: SessionAttachmentParams, rootIds: readonly string[]) {
    const result = this.itemFrame(params, rootIds);
    if (!result) return null;
    const event = result.status === "ok" ? result.frame.event : undefined;
    const file =
      event?.type === "session_user_message" && !event.injected
        ? parseHistoryAttachmentInput(event.historyAttachments)?.files.find(
            ({ attachmentId }) => attachmentId === params.attachmentId,
          )
        : undefined;
    return file ? { status: "ok" as const, file } : { status: "missing" as const };
  }

  private itemFrame(
    params: SessionV2Params<"session-v2/sessions/readItem">,
    rootIds?: readonly string[],
    cwd?: string,
  ):
    | { status: "ok"; frame: OutputJournalFrame }
    | { status: ReturnType<typeof journalFailure> | "missing" }
    | null {
    const row = this.lookup(params);
    if (!row || !this.current(row, rootIds, cwd)) return null;
    const page = readOutputJournal(this.root, params.sessionId, {
      after: params.after,
      restoreUserMessages: true,
      maxFrames: 1,
    });
    if (
      !this.current(row, rootIds, cwd) ||
      (page.status === "ok" && page.coverageIdentity !== row.incarnation)
    )
      return null;
    if (page.status !== "ok") return { status: journalFailure(page) };
    const frame = page.frames[0];
    if (!frame || itemId(frame) !== params.itemId) return { status: "missing" as const };
    return { status: "ok" as const, frame };
  }

  private lookup({
    hostId,
    projectId,
    sessionId,
  }: Pick<Registration, "projectId" | "sessionId"> & { hostId: string }) {
    if (hostId !== this.hostId) return undefined;
    return this.db.get<Registration>(
      "SELECT * FROM registered_sessions WHERE projectId = ? AND sessionId = ?",
      [projectId, sessionId],
    );
  }

  private current(row: Registration, rootIds?: readonly string[], cwd?: string): SessionState | undefined {
    const current = this.readSession(row.sessionId);
    return current?.incarnation === row.incarnation &&
      this.project(current.state) === row.projectId &&
      (!rootIds || rootIds.includes(this.rootId(current.state))) &&
      (cwd === undefined || sameDirectory(current.state.cwd, cwd)) &&
      current.state.startedAt === row.createdAt
      ? current.state
      : undefined;
  }

  private project(state: SessionState) {
    if (state.project?.projectId) return state.project.projectId;
    if (state.project || !this.unassignedRoot) return;
    try {
      if (realpathSync(state.cwd) === realpathSync(this.unassignedRoot)) return unassignedSessionProject;
    } catch {
      return;
    }
  }

  private rootId(state: SessionState) {
    return state.project?.mainRootId ?? unassignedSessionProject;
  }

  private readSession(sessionId: string) {
    if (!SESSION_ID.test(sessionId)) return undefined;
    try {
      const state = JSON.parse(
        readSessionListStateSync(this.root, sessionId, 1024 * 1024),
      ) as SessionState;
      if (
        state?.sessionId !== sessionId ||
        typeof state.cwd !== "string" ||
        state.kind !== "work" ||
        state.parentSessionId !== null ||
        state.ephemeral ||
        (state.project && typeof state.project.mainRootId !== "string") ||
        !this.project(state) ||
        !Number.isSafeInteger(state.startedAt) ||
        !Number.isSafeInteger(state.stateRevision) ||
        state.stateRevision! < 0
      )
        return undefined;
      return {
        state,
        incarnation: outputCoverageIncarnation(
          this.root,
          sessionId,
          state.startedAt,
          state.outputJournalBinding ?? null,
        ),
      };
    } catch {
      return undefined;
    }
  }
}
