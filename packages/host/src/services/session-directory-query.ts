import { decideQueue, sessionQueue, type QueueDecision } from "./session-turn-queue.js";
import { activeGoalStatus } from "./session-goal-status.js";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { validSessionMessagePlan } from "@cjhyy/code-shell-core/session-v2";
import type { BotParticipants } from "./session-bots.js";
import type { SessionState } from "@cjhyy/code-shell-core";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  sessionV3,
  type SessionDirectoryEntry,
  type SessionSettingChoices,
  type SessionV3Params,
  type TeamRunView,
} from "@cjhyy/code-shell-core/session-v2";
import {
  directorySummary,
  readDirectoryActivity,
  type DirectoryActivity,
} from "./session-directory-activity.js";
import type { DirectoryArchives } from "./session-directory-archive.js";
import {
  restorePending,
  type DirectoryRestore,
  type RestoreProgress,
  type Reclaimed,
} from "./session-directory-restore.js";
import { projectVersion } from "./session-directory-schema.js";
import {
  directoryRowEntry,
  directorySource,
  directoryState,
  effectiveSettings,
  recordDirectoryState,
  type DirectoryFacts,
} from "./session-directory-state.js";
import {
  storedSessionMeta,
  storedSessionSettings,
  storedSessionSource,
  writeSessionMeta,
  writeSessionSettings,
} from "./session-directory-writes.js";
import type { SessionSettingDefaults } from "./session-settings.js";
import { isAssignmentRun, readTeamRun, type TeamRunQuery } from "./team-run-read.js";

type Registration = {
  sessionId: string;
  projectId: string;
  createdAt: number;
  incarnation: string;
};
export type DirectoryCandidate = Registration & {
  rootId: string;
  mainRoot: string;
  cwd: string;
  model?: string;
};
export type DirectoryView = DirectoryCandidate & {
  defaults: SessionSettingDefaults;
  unavailableModels?: string[];
  pendingQuestions: number;
  pendingApprovals: number;
  running?: boolean;
  /** Its runtime starts only from an open window of this computer, and none is. */
  needsWindow?: boolean;
  /** An idle worker confirmed this particular persisted run did not survive. */
  idleRunId?: string | null;
  link?: SessionDirectoryEntry["link"];
};
/** One committed row. Listing trusts it; no Session file is opened. */
export type DirectoryRow = {
  queueVersion?: number;
  /** Of a lead with a team record. */
  teamVersion?: number;
  candidate: DirectoryCandidate;
  facts: DirectoryFacts;
  meta: ReturnType<typeof storedSessionMeta>;
  settings: SessionSettingChoices;
  source: SessionDirectoryEntry["source"];
  activity: { activity: number | null; firstMessage: string | null };
};
export type DirectorySnapshot = {
  queueVersions?: Record<string, number>;
  teamVersions?: Record<string, number>;
  epoch: string;
  hostId: string;
  sequence: number;
  versions: Record<string, number>;
  sessions: SessionDirectoryEntry[];
  scope: string;
};
type Settings = SessionV3Params<"session-v2/sessions/updateSettings">;
type Meta = SessionV3Params<"session-v2/sessions/updateMeta">;
export type DirectoryChange =
  | { method: "queue"; input: SessionV3Params<"session-v2/sessions/queue"> }
  | { method: "updateSettings"; input: Settings }
  | { method: "updateMeta"; input: Meta };
/** A Session whose committed directory facts just changed. */
export type DirectoryChanged = { projectId: string; sessionId: string };
/** A run still recorded as active although its output failed. Only the Host knows if it is over. */
export type UnsettledRun = { sessionId: string; runId: string };
export type DirectoryCommand =
  /** `relay` is for showing a member's requests in the lead's chat, and has a stricter rule. */
  | { kind: "botGroup"; projectId: string; sessionId: string;
      /** Refuse unless this run of this member is an assignment of the lead. */
      relay?: { sessionId: string; runId: string } }
  /** For a lead and members that the caller has just authorized. */
  | ({ kind: "teamRun" } & TeamRunQuery)
  | { kind: "dispatchHeads" }
  | { kind: "pendingQueues"; principal: string }
  | { kind: "rows"; projects: string[]; ids?: string[] }
  /** Proves and refreshes one Session before an open or write. */
  | { kind: "inventory"; projects: string[]; sessionId: string }
  | { kind: "open"; view: DirectoryView }
  /** After a state.json commit, or once the Host knows that a recorded run is over. */
  | { kind: "refresh"; ids: string[]; stoppedRunId?: string }
  /** Once at Host startup, in batches ordered by sessionId. */
  | { kind: "reconcile"; after?: string; limit?: number }
  /** Before that, in batches: Sessions on disk that a new ledger does not hold. */
  | { kind: "restore"; limit?: number }
  | { kind: "cancel"; token: string }
  /** The Host's own decision about one Session's queue. */
  | { kind: "queue"; sessionId: string; decision: QueueDecision }
  | {
      kind: "write";
      view: DirectoryView;
      change: DirectoryChange;
      principal: string;
      ownership?: {
        owner: string;
        active: string[];
        dispatchId?: string;
        hostClaim?: true;
        grant?: string;
        access?: { grant: string; principal: string }[];
      };
      token?: string;
      permit?: Int32Array;
    };
export type DirectoryAnswer =
  | { kind: "botGroup"; lead?: DirectoryCandidate; teamId?: string; conversation?: BotParticipants;
      registered?: DirectoryCandidate[] }
  | { kind: "teamRun"; run: TeamRunView | null }
  | { kind: "checkIdle"; runId: string }
  | { kind: "dispatchHeads"; heads: import("./session-queue-dispatch.js").DispatchHead[] }
  | { kind: "pendingQueues"; sessionIds: string[] }
  | {
      kind: "rows";
      hostId: string;
      sequence: number;
      versions: Record<string, number>;
      rows: DirectoryRow[];
      /** Sessions on disk still wait to be registered again. */
      restoring?: true;
    }
  | {
      kind: "inventory";
      rows: DirectoryCandidate[];
      changed: DirectoryChanged[];
      unsettled: UnsettledRun[];
    }
  | { kind: "refreshed"; changed: DirectoryChanged[]; unsettled: UnsettledRun[] }
  | {
      kind: "reconciled";
      reclaimed?: Reclaimed;
      changed: DirectoryChanged[];
      unsettled: UnsettledRun[];
      dirty: string[];
      next?: string;
    }
  /** Without `progress` this ledger never lost a row. */
  | { kind: "restored"; changed: DirectoryChanged[]; progress?: RestoreProgress }
  | {
      kind: "single";
      epoch: string;
      session: SessionDirectoryEntry;
      activity: DirectoryActivity;
      activeGoal?: ReturnType<typeof activeGoalStatus>;
    }
  | { kind: "dirty"; ids: string[] }
  | { kind: "release"; token: string }
  | { kind: "result"; result: unknown }
  | { kind: "denied" | "invalid" | "conflict" | "changed" | "busy" | "unreadable" };

/** One folder under two spellings. It need not exist to be the same folder. */
function sameRoot(left: string, right: string) {
  if (left === right) return true;
  try {
    return realpathSync.native(left) === realpathSync.native(right);
  } catch {
    return false;
  }
}

/** Private storage commands. A view is captured by the Host, never taken from
 * a request. Lists read only committed rows; file proofs happen on refresh,
 * reconcile, open and write. */
export class SessionDirectoryQuery {
  private readonly epoch = randomUUID();
  constructor(
    private readonly db: StorageDatabase,
    private readonly root: string,
    private readonly hostId: string,
    private readonly current: (row: Registration) => SessionState | undefined,
    private readonly archives: DirectoryArchives,
    private readonly now: () => number,
    /** Writer only: lift a verifiable output failure barrier before proving facts. */
    private readonly healOutput?: (
      sessionId: string,
      incarnation: string,
      stoppedRunId?: string,
    ) => void,
    private readonly deleting?: (id: string) => boolean,
    private readonly restore?: DirectoryRestore,
  ) {}

  private migrateRoot?: (state: SessionState) => boolean;
  /** Installed by a single-workspace Host before the initial reconcile. */
  onReconcileRoot(migrate: (state: SessionState) => boolean) {
    this.migrateRoot = migrate;
  }

  private registration(sessionId: string) {
    return this.db.get<Registration>("SELECT * FROM registered_sessions WHERE sessionId=?", [
      sessionId,
    ]);
  }

  /** Inside a writer transaction. Returns the project whose version moved. */
  refreshState(sessionId: string, advance = true, stoppedRunId?: string, reclaimed?: Reclaimed) {
    if (this.deleting?.(sessionId)) return;
    const row = this.healOutput && this.registration(sessionId);
    if (row) this.healOutput!(sessionId, row.incarnation, stoppedRunId);
    return recordDirectoryState(
      this.db,
      sessionId,
      this.current,
      advance,
      (registration) => this.restore?.recover(registration, reclaimed),
      reclaimed && this.migrateRoot,
    );
  }

  private refreshAll(ids: string[], stoppedRunId?: string, reclaimed?: Reclaimed) {
    const changed: DirectoryChanged[] = [];
    const unsettled: UnsettledRun[] = [];
    let processed = 0;
    for (const sessionId of ids) {
      processed++;
      const projectId = this.refreshState(sessionId, true, stoppedRunId, reclaimed);
      if (projectId) changed.push({ projectId, sessionId });
      const row = this.registration(sessionId);
      const facts = row && directoryState(this.db, row)?.facts;
      const runId = facts?.outputRecoveryIncomplete && facts.running && this.current(row!)?.runId;
      if (runId) unsettled.push({ sessionId, runId });
      // One expensive copy proof per transaction. Healthy rows retain the usual batch size.
      if (reclaimed && (reclaimed.restored || reclaimed.failed.length)) {
        ids.length = processed;
        break;
      }
    }
    return { changed, unsettled };
  }

  /** The committed facts behind a captured view, if they still match it. */
  private facts(view: DirectoryView) {
    const row = this.registration(view.sessionId);
    if (
      !row ||
      row.incarnation !== view.incarnation ||
      row.projectId !== view.projectId ||
      row.createdAt !== view.createdAt
    )
      return;
    const state = directoryState(this.db, row);
    if (
      !state ||
      state.rootId !== view.rootId ||
      !sameRoot(state.mainRoot, view.mainRoot) ||
      !sameRoot(state.cwd, view.cwd) ||
      storedSessionSettings(this.db, row.sessionId).settings.model !== view.model
    )
      return;
    return { row, facts: state.facts };
  }

  private parts(row: Registration, facts: DirectoryFacts) {
    return {
      facts,
      meta: storedSessionMeta(this.db, row.sessionId),
      settings: storedSessionSettings(this.db, row.sessionId).settings,
      source: directorySource(
        storedSessionSource(this.db, row.sessionId, row.incarnation),
        facts.provider,
      ),
    };
  }

  /**
   * Every Session registered in a project, or in one of its folders. A Session
   * whose folder is not proven belongs to each of them.
   */
  registered(projectId: string, rootId?: string): string[] {
    const folder = rootId ?? null;
    return this.db
      .all<{ sessionId: string }>(
        `SELECT r.sessionId FROM registered_sessions r
         LEFT JOIN directory_state d USING(sessionId, incarnation)
         WHERE r.projectId=? AND (? IS NULL OR d.rootId IS NULL OR d.rootId=?)
         ORDER BY r.sessionId`,
        [projectId, folder, folder],
      )
      .map((row) => row.sessionId);
  }

  private rows(projects: string[], ids?: string[]): DirectoryAnswer {
    const rows: DirectoryRow[] = [];
    // The Host can read an already disclosed set without listing every project.
    for (const key of ids ?? projects) {
      for (const { queueVersion, teamVersion, ...row } of this.db.all<
        Registration & { queueVersion: number | null; teamVersion: number | null }
      >(
        "SELECT r.*, q.version AS queueVersion, t.version AS teamVersion FROM registered_sessions r " +
          "LEFT JOIN session_turn_queue q USING(sessionId, incarnation) " +
          "LEFT JOIN team_runs t ON t.sessionId=r.sessionId AND t.incarnation=r.incarnation WHERE " +
          (ids ? "r.sessionId=?" : "r.projectId=? ORDER BY r.sessionId"),
        [key],
      )) {
        const state = directoryState(this.db, row);
        if (!state?.listed) continue;
        const stored = readDirectoryActivity(this.db, row.sessionId);
        const known = stored?.coverage === row.incarnation ? stored : undefined;
        // A rejected history stays hidden until a proof replaces it.
        if (known?.head.startsWith("damaged:")) continue;
        rows.push({
          ...(queueVersion != null && { queueVersion }),
          ...(teamVersion != null && { teamVersion }),
          candidate: {
            ...row,
            rootId: state.rootId,
            mainRoot: state.mainRoot,
            cwd: state.cwd,
            model: storedSessionSettings(this.db, row.sessionId).settings.model,
          },
          ...this.parts(row, state.facts),
          activity: {
            activity: known?.activity ?? null,
            firstMessage: known?.firstMessage ?? null,
          },
        });
      }
    }
    const versions = Object.fromEntries(projects.map((id) => [id, projectVersion(this.db, id)]));
    const sequence = this.db.get<{ sequence: number }>(
      "SELECT sequence FROM directory_clock",
    )!.sequence;
    return {
      kind: "rows",
      hostId: this.hostId,
      sequence,
      versions,
      rows,
      ...(restorePending(this.db) && { restoring: true }),
    };
  }

  /** Open proves the Session's files, repairs its facts, and never lists a project. */
  private open({ view }: Extract<DirectoryCommand, { kind: "open" }>): DirectoryAnswer {
    const found = this.facts(view);
    if (!found) return { kind: "changed" };
    const state = this.current(found.row);
    if (!state) return { kind: "changed" };
    // Listed and marked failed, but its output did not verify: a definite
    // read failure for the chat's failed state, never a retryable busy.
    if (state.outputRecoveryIncomplete) return { kind: "unreadable" };
    const activity = directorySummary(this.db, this.root, view.sessionId, view.incarnation);
    if (activity === "damaged" || activity === "busy") return { kind: "busy" };
    if (activity === "dirty") return { kind: "dirty", ids: [view.sessionId] };
    return {
      kind: "single",
      epoch: this.epoch,
      session: directoryRowEntry(this.hostId, view, {
        ...this.parts(found.row, found.facts),
        activity,
      }),
      activeGoal: activeGoalStatus(state.goalLifecycle),
      activity,
    };
  }

  /** A batch of the Host startup reconcile: facts and missed publications. */
  private reconcile({
    after,
    limit = 64,
  }: Extract<DirectoryCommand, { kind: "reconcile" }>): DirectoryAnswer {
    const ids = this.db
      .all<{ sessionId: string }>(
        `SELECT sessionId FROM registered_sessions WHERE sessionId>? UNION
         SELECT sessionId FROM directory_state WHERE sessionId>? ORDER BY sessionId LIMIT ?`,
        [after ?? "", after ?? "", limit],
      )
      .map((row) => row.sessionId);
    const full = ids.length === limit;
    const reclaimed: Reclaimed = { restored: 0, failed: [] };
    const refreshed = this.refreshAll(ids, undefined, reclaimed);
    const dirty: string[] = [];
    for (const sessionId of ids) {
      const row = this.registration(sessionId);
      if (!row || !directoryState(this.db, row)) continue;
      if (directorySummary(this.db, this.root, sessionId, row.incarnation) === "dirty")
        dirty.push(sessionId);
    }
    return {
      kind: "reconciled",
      ...refreshed,
      ...((reclaimed.restored || reclaimed.failed.length) && { reclaimed }),
      dirty,
      ...((full || reclaimed.restored || reclaimed.failed.length) && { next: ids.at(-1) }),
    };
  }

  private write({
    view,
    change,
    principal,
    ownership,
    token,
    permit,
  }: Extract<DirectoryCommand, { kind: "write" }>): DirectoryAnswer {
    const { projectId, sessionId, incarnation } = view;
    const { hostId } = change.input;
    if (this.deleting?.(sessionId)) return { kind: "busy" };
    if (
      !principal ||
      hostId !== this.hostId ||
      sessionId !== change.input.sessionId ||
      (permit && Atomics.load(permit, 0) < 0)
    )
      return { kind: "denied" };
    // A write proves the Session's files first, like an open. A view that no
    // longer matches is authorized again, never written with.
    this.refreshState(sessionId);
    const found = this.facts(view);
    if (!found) return { kind: "changed" };
    const activity = directorySummary(this.db, this.root, sessionId, incarnation);
    if (activity === "damaged") return { kind: "denied" };
    if (activity === "busy") return { kind: "busy" };
    const pending = this.archives.pending(sessionId);
    if (pending?.token !== token) return { kind: "busy" };
    if (change.method === "queue") {
      const { meta, source } = this.parts(found.row, found.facts);
      if (
        meta.archivedAt !== undefined ||
        source.origin === "cli-room" ||
        sessionId.startsWith("qchat-")
      )
        return { kind: "denied" };
      const { action } = change.input;
      let running = view.running ?? found.facts.running;
      const target = action.kind === "guide" ? action.expectedRunId :
        action.kind === "enqueue" ? action.guideRunId : undefined;
      if (target) {
        const state = this.current(found.row);
        const goal = activeGoalStatus(state?.goalLifecycle);
        if (!running || state?.runId !== target || view.pendingQuestions || view.pendingApprovals ||
            view.link === "occupied" || found.facts.outputRecoveryIncomplete ||
            goal?.openQuestion || goal?.waitingForUser) return { kind: "busy" };
      }
      if (
        view.idleRunId !== undefined &&
        action.kind === "claim" && action.mode === "send" &&
        running && view.running === undefined
      ) {
        const runId = this.current(found.row)?.runId;
        if (runId && runId !== view.idleRunId) return { kind: "checkIdle", runId };
        if (runId) running = false;
      }
      const busy = view.pendingQuestions || view.pendingApprovals || running;
      // Check the question at claim time, even if the previous run yielded
      // before the client saw it. A queued follow-up is never a Goal answer.
      const canSend = (goalReply: boolean) => {
        if (busy || view.link === "occupied" || found.facts.outputRecoveryIncomplete) return false;
        if (goalReply) return true; // The runtime still checks the question identity.
        const state = this.current(found.row);
        if (!state) return false;
        const goal = activeGoalStatus(state.goalLifecycle);
        return !goal?.openQuestion && !goal?.waitingForUser;
      };
      return sessionQueue(
        this.db,
        change.input,
        incarnation,
        principal,
        this.now(),
        canSend,
        () => {
          const state = this.current(found.row);
          return !!state && activeGoalStatus(state.goalLifecycle) === null;
        },
        ownership && { ...ownership, needsWindow: view.needsWindow },
        permit,
      );
    }
    const { operationId } = change.input;
    const target = { sessionId, projectId, incarnation, principal, operationId };
    const key = [sessionId, incarnation, principal, change.method, operationId];
    const where = "sessionId=? AND incarnation=? AND principal=? AND method=? AND operationId=?";
    const prior = this.db.get<{ result: string }>(
      "SELECT result FROM directory_writes WHERE " + where,
      key,
    );
    const archive = change.method === "updateMeta" ? change.input.archived : undefined;
    if (!prior) {
      if (change.method === "updateSettings") {
        const { permission, model } = change.input;
        if (
          this.parts(found.row, found.facts).source.origin === "cli-room" ||
          permission === "bypassPermissions"
        )
          return { kind: "denied" };
        if (model && view.unavailableModels?.includes(model)) return { kind: "invalid" };
      }
      if (archive && (view.running || view.pendingQuestions || view.pendingApprovals))
        return { kind: "busy" };
      if (change.method === "updateMeta" && activity === "dirty")
        return { kind: "dirty", ids: [sessionId] };
      if (archive !== undefined && !token) {
        const started = this.archives.begin(sessionId, incarnation);
        return started ? { kind: "release", token: started } : { kind: "busy" };
      }
      if (archive && found.facts.workspaceKind === "worktree") return { kind: "busy" };
    }
    if (permit && Atomics.compareExchange(permit, 0, 0, 1) !== 0) return { kind: "denied" };
    const written =
      change.method === "updateSettings"
        ? writeSessionSettings(this.db, target, change.input, this.now())
        : writeSessionMeta(this.db, target, change.input, this.now());
    if (written.kind !== "committed") return written;
    if (prior) {
      const response = JSON.parse(prior.result).response;
      // The first answer names a folder the Session has left since.
      if (
        !response ||
        (response.session?.workspace && !sameRoot(response.session.workspace.root, view.cwd))
      )
        return { kind: "changed" };
      return { kind: "result", result: response };
    }
    if (token) this.archives.commit(sessionId, token);
    const { directoryVersion } = written;
    const { settings } = storedSessionSettings(this.db, sessionId);
    const result =
      change.method === "updateSettings"
        ? { settings, effective: effectiveSettings(settings, view), directoryVersion }
        : {
            session: directoryRowEntry(this.hostId, view, {
              ...this.parts(found.row, found.facts),
              activity: activity as DirectoryActivity,
            }),
            directoryVersion,
          };
    sessionV3[`session-v2/sessions/${change.method}`].result.parse(result);
    this.db.run("UPDATE directory_writes SET result=? WHERE " + where, [
      JSON.stringify({ directoryVersion, value: written.value, response: result }),
      ...key,
    ]);
    return { kind: "result", result };
  }

  private decideQueue({
    sessionId,
    decision,
  }: Extract<DirectoryCommand, { kind: "queue" }>): DirectoryAnswer {
    const row = this.registration(sessionId);
    const changed = !!row && decideQueue(this.db, sessionId, row.incarnation, decision);
    return {
      kind: "refreshed",
      changed: changed ? [{ projectId: row.projectId, sessionId }] : [],
      unsettled: [],
    };
  }

  /** One Session for an open or write: refresh its facts from its files first. */
  private inventory(command: Extract<DirectoryCommand, { kind: "inventory" }>): DirectoryAnswer {
    const { sessionId, projects } = command;
    const refreshed = this.refreshAll([sessionId]);
    const row = this.registration(sessionId);
    const state = row && projects.includes(row.projectId) && directoryState(this.db, row);
    const rows: DirectoryCandidate[] = [];
    if (row && state)
      rows.push({
        ...row,
        rootId: state.rootId,
        mainRoot: state.mainRoot,
        cwd: state.cwd,
        model: storedSessionSettings(this.db, sessionId).settings.model,
      });
    return { kind: "inventory", rows, ...refreshed };
  }

  /** A fresh automatic turn has no client reservation. Only the immutable
   * roster of an active, registered lead may vouch for its first materialization. */
  issuedBotMember(projectId: string, rootId: string, peerId: string) {
    if (this.registration(peerId) || this.deleting?.(peerId) ||
        this.db.get("SELECT 1 FROM mobile_session_drafts WHERE sessionId=?", [peerId])) return;
    const rows = this.db.all<Registration>(
      `SELECT r.* FROM session_bot_peers b JOIN registered_sessions r USING(sessionId, incarnation)
       WHERE b.peerId=? AND b.firstIncarnation IS NULL AND r.projectId=? LIMIT 2`,
      [peerId, projectId],
    );
    if (rows.length !== 1 || this.deleting?.(rows[0]!.sessionId)) return;
    const lead = rows[0]!;
    const state = this.current(lead);
    const meta = storedSessionMeta(this.db, lead.sessionId);
    const plan = state?.sessionMessagePlan;
    if (!state || state.ephemeral || state.project?.mainRootId !== rootId ||
        meta.archivedAt !== undefined || !meta.team || meta.team.role !== "lead" ||
        !plan?.group || !validSessionMessagePlan(plan, lead.sessionId) ||
        plan.teamId !== meta.team.id) return;
    const index = plan.members.indexOf(peerId);
    if (index < 0) return;
    return { teamId: plan.teamId, leader: lead.sessionId, profile: plan.group.roster[index + 1]!.profileName };
  }

  /** A bounded, explicit roster lookup. The caller still has to authorize the
   * lead and every materialized peer. Never put peer addresses in a list. */
  botGroupInTransaction({ projectId, sessionId, relay }: Extract<DirectoryCommand, { kind: "botGroup" }>): DirectoryAnswer {
    const empty = { kind: "botGroup" as const };
    const read = (id: string, role: "lead" | "member") => {
      const registration = this.registration(id);
      if (!registration || registration.projectId !== projectId || this.deleting?.(id)) return;
      const page = this.rows([projectId], [id]);
      const row = page.kind === "rows" && page.rows[0];
      if (!row || row.meta.team?.role !== role || row.meta.archivedAt !== undefined) return;
      const state = this.current(registration);
      if (!state || state.ephemeral) return;
      return { candidate: row.candidate, state, teamId: row.meta.team.id };
    };
    const found = read(sessionId, "lead");
    if (!found) return empty;
    const { candidate: lead, state, teamId } = found;
    const plan = state.sessionMessagePlan;
    if (!plan || !validSessionMessagePlan(plan, sessionId) || plan.teamId !== teamId) return empty;
    const group = plan.group;
    if (!group) return { ...empty, lead, teamId };
    // A member also has turns of its own, with the user in its private chat or
    // after a background result. Only the order's run speaks for the team.
    if (relay && !isAssignmentRun(this.db, { ...lead, teamId }, relay))
      return { ...empty, lead, teamId };
    const identity = (state: SessionState) => state.profileChoice
      ? state.profileChoice.kind === "profile" ? state.profileChoice.name : undefined
      : state.workspaceProfile;
    if (group.roster[0]!.profileName !== identity(state)) return empty;
    const registered: DirectoryCandidate[] = [];
    const peers = plan.members.map((id, index) => {
      const missing = { id, available: false };
      const proof = this.db.get<{ firstIncarnation: string | null }>(
        "SELECT firstIncarnation FROM session_bot_peers WHERE sessionId=? AND incarnation=? AND peerId=?",
        [sessionId, lead.incarnation, id],
      );
      if (!proof || this.deleting?.(id)) return missing;
      if (proof.firstIncarnation === null) {
        if (this.registration(id) ||
          this.db.get("SELECT 1 FROM mobile_session_drafts WHERE sessionId=?", [id])) return missing;
        return lstatSync(join(this.root, id), { throwIfNoEntry: false })
          ? { ...missing, starting: true as const }
          : { id, available: true };
      }
      const peer = read(id, "member");
      if (!peer || peer.candidate.incarnation !== proof.firstIncarnation ||
          peer.teamId !== teamId || identity(peer.state) !== group.roster[index + 1]!.profileName)
        return missing;
      // Proven so far: this lead's first registration reserved the address, and
      // the first Session registered there is still the one in place, in this
      // project, with this team's metadata and the roster's profile. Only a
      // host message that starts a member binds it, so one the user opened in
      // a private chat first stays unbound. The binding carries no access
      // rights, and its absence does not exclude the member. A binding to
      // another team, or a plan of its own, does.
      const { sessionMessageTeamId: bound, sessionMessagePlan: own } = peer.state;
      if (bound !== teamId && (bound !== undefined || own)) return missing;
      registered.push(peer.candidate);
      return { id, available: true };
    });
    return { ...empty, lead, teamId, registered, conversation: { sessionId, teamId, group, peers } };
  }

  /** Committed rows through the WAL reader, which never writes or waits on a writer. */
  readRows(command: DirectoryCommand) {
    if (command.kind !== "rows") return null;
    this.db.exec("BEGIN DEFERRED");
    try {
      return this.rows(command.projects, command.ids);
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  run(command: DirectoryCommand): DirectoryAnswer {
    if (command.kind === "cancel") {
      this.archives.cancel(command.token);
      return { kind: "result", result: {} };
    }
    if (
      command.kind === "write" &&
      !command.token &&
      !this.archives.recover(command.view.sessionId)
    )
      return { kind: "busy" };
    const reply = this.db.transaction((): DirectoryAnswer => {
      switch (command.kind) {
        case "botGroup":
          return this.botGroupInTransaction(command);
        case "teamRun": {
          const run = readTeamRun(this.db, command);
          return run === undefined ? { kind: "invalid" } : { kind: "teamRun", run };
        }
        case "write":
          return this.write(command);
        case "open":
          return this.open(command);
        case "dispatchHeads": {
          // This private scan never returns the input. Only a fresh, authorized
          // queue read may reveal the payload and only a versioned claim can run it.
          const heads = this.db.all<import("./session-queue-dispatch.js").DispatchHead>(
            `SELECT q.sessionId, r.projectId, q.version,
                    json_extract(q.entries, '$[0].principal') AS principal,
                    json_extract(q.entries, '$[0].dispatchId') AS dispatchId,
                    json_extract(q.entries, '$[0].grant') AS grant
             FROM session_turn_queue q JOIN registered_sessions r USING(sessionId, incarnation)
             WHERE q.paused = 0 AND json_valid(q.entries)
               AND q.entries <> '[]'
               AND json_type(q.entries, '$[0].dispatchId') = 'text'
               AND json_extract(q.entries, '$[0].held') IS NULL
               AND (json_extract(q.entries, '$[0].status') = 'queued' OR EXISTS (
                 SELECT 1 FROM json_each(q.entries) e
                 WHERE json_extract(e.value, '$.deliver') = 'current'
                   AND json_extract(e.value, '$.status') = 'queued') OR EXISTS (
                 SELECT 1 FROM session_inputs i
                 WHERE i.sessionId = q.sessionId AND i.incarnation = q.incarnation
                   AND i.inputId = json_extract(q.entries, '$[0].inputId')
                   AND (i.turnId IS NOT NULL OR i.rejection IS NOT NULL)
                   AND json_extract(q.entries, '$[0].status') = 'unconfirmed'))`,
          );
          return { kind: "dispatchHeads", heads };
        }
        case "pendingQueues": {
          // Just wake the submitter. Every read and claim still needs current authority.
          // A read by another device may already have rejected a stale answer.
          // Only submitters tracking delivery in their private payload need that wakeup.
          const rows = this.db.all<{ sessionId: string }>(
            `SELECT q.sessionId FROM session_turn_queue q
             JOIN registered_sessions USING(sessionId, incarnation)
             WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(q.entries) THEN q.entries ELSE '[]' END) e
               WHERE e.type = 'object' AND json_extract(e.value, '$.principal') = ?
                 AND (json_extract(e.value, '$.status') = 'queued'
                   OR json_extract(e.value, '$.payload.lastNotice') <> json_extract(e.value, '$.status')))`,
            [command.principal],
          );
          return { kind: "pendingQueues", sessionIds: rows.map((row) => row.sessionId) };
        }
        case "rows":
          return this.rows(command.projects, command.ids);
        case "refresh":
          return { kind: "refreshed", ...this.refreshAll(command.ids, command.stoppedRunId) };
        case "reconcile":
          return this.reconcile(command);
        case "restore":
          return { kind: "restored", changed: [], ...this.restore?.run(command.limit) };
        case "queue":
          return this.decideQueue(command);
        default:
          return this.inventory(command);
      }
    });
    if (
      command.kind === "write" &&
      command.token &&
      reply.kind === "result" &&
      !this.archives.recover(command.view.sessionId)
    )
      return { kind: "busy" };
    return reply;
  }
}
