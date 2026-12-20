import { activeGoalStatus } from "./session-goal-status.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { SessionState } from "@cjhyy/code-shell-core";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  directoryEntry,
  sessionV3,
  unassignedSessionProject,
  type SessionDirectoryEntry,
  type SessionSettingChoices,
  type SessionV3Params,
} from "@cjhyy/code-shell-core/session-v2";
import { directorySummary, type DirectoryActivity } from "./session-directory-activity.js";
import type { DirectoryArchives } from "./session-directory-archive.js";
import { advanceProjectVersion, projectVersion } from "./session-directory-schema.js";
import {
  storedSessionMeta,
  storedSessionSettings,
  storedSessionSource,
  writeSessionMeta,
  writeSessionSettings,
} from "./session-directory-writes.js";
import { resolveSessionSettings, type SessionSettingDefaults } from "./session-settings.js";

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
  link?: SessionDirectoryEntry["link"];
};
export type DirectorySnapshot = {
  epoch: string;
  hostId: string;
  sequence: number;
  versions: Record<string, number>;
  sessions: SessionDirectoryEntry[];
  scope: string;
};
type List = SessionV3Params<"session-v2/sessions/list">;
type Settings = SessionV3Params<"session-v2/sessions/updateSettings">;
type Meta = SessionV3Params<"session-v2/sessions/updateMeta">;
export type DirectoryChange =
  | { method: "updateSettings"; input: Settings }
  | { method: "updateMeta"; input: Meta };
export type DirectoryCommand =
  | { kind: "inventory"; projects: string[]; sessionId?: string }
  | {
      kind: "snapshot";
      versions: Record<string, number>;
      projects: string[];
      views: DirectoryView[];
      scope: string;
      list?: List;
      completeInventory?: boolean;
      single?: string;
    }
  | { kind: "cancel"; token: string }
  | {
      kind: "write";
      view: DirectoryView;
      change: DirectoryChange;
      principal: string;
      token?: string;
      permit?: Int32Array;
    };
export type DirectoryAnswer =
  | { kind: "inventory"; versions: Record<string, number>; rows: DirectoryCandidate[] }
  | { kind: "snapshot"; snapshot: DirectorySnapshot }
  | {
      kind: "single";
      epoch: string;
      scope: string;
      session: SessionDirectoryEntry;
      activity: DirectoryActivity;
      activeGoal?: ReturnType<typeof activeGoalStatus>;
    }
  | { kind: "dirty"; ids: string[] }
  | { kind: "release"; token: string }
  | { kind: "result"; result: unknown }
  | { kind: "denied" | "invalid" | "conflict" | "changed" | "busy" };

function sameRoot(left: string, right: string) {
  try {
    const actual = realpathSync.native(left);
    return left === right || actual === realpathSync.native(right);
  } catch {
    return false;
  }
}
function sourceFor(
  db: StorageDatabase,
  row: Registration,
  state: SessionState,
): SessionDirectoryEntry["source"] {
  const source = storedSessionSource(db, row.sessionId, row.incarnation);
  if (source.origin !== "unknown") return source;
  const provider = state.provider;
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

function effective(settings: SessionSettingChoices, view: DirectoryView) {
  const { effective } = resolveSessionSettings(settings, view.defaults);
  if (effective.model && view.unavailableModels?.includes(effective.model)) {
    delete effective.model;
    delete effective.effort;
  }
  return effective;
}

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

/** Private storage commands. A view is captured by the Host, never taken from
 * a request. Recheck it against both the registration and the execution root. */
export class SessionDirectoryQuery {
  private readonly secret = randomBytes(32);
  private readonly epoch = randomUUID();
  constructor(
    private readonly db: StorageDatabase,
    private readonly root: string,
    private readonly hostId: string,
    private readonly current: (row: Registration) => SessionState | undefined,
    private readonly archives: DirectoryArchives,
    private readonly now: () => number,
  ) {}

  /** `listing`: a whole-project inventory, which never shows an ephemeral Quick Chat. */
  private candidate(row: Registration, listing: boolean): DirectoryCandidate | undefined {
    const { sessionId } = row;
    if (sessionId.startsWith("pet-work-")) return;
    const state = this.current(row);
    if (!state || state.outputRecoveryIncomplete || (listing && state.ephemeral)) return;
    return {
      ...row,
      rootId: state.project?.mainRootId ?? unassignedSessionProject,
      mainRoot: state.cwd,
      cwd: state.workspace?.root ?? state.cwd,
      model: storedSessionSettings(this.db, sessionId).settings.model,
    };
  }

  private state(view: DirectoryView) {
    const row = this.db.get<Registration>("SELECT * FROM registered_sessions WHERE sessionId=?", [
      view.sessionId,
    ]);
    if (
      !row ||
      row.sessionId.startsWith("pet-work-") ||
      row.incarnation !== view.incarnation ||
      row.projectId !== view.projectId ||
      row.createdAt !== view.createdAt
    )
      return;
    const state = this.current(row);
    if (
      !state ||
      state.outputRecoveryIncomplete ||
      (state.project?.mainRootId ?? unassignedSessionProject) !== view.rootId ||
      !sameRoot(state.cwd, view.mainRoot) ||
      !sameRoot(state.workspace?.root ?? state.cwd, view.cwd) ||
      storedSessionSettings(this.db, row.sessionId).settings.model !== view.model
    )
      return;
    return state;
  }

  private entry(view: DirectoryView, state: SessionState, activity: DirectoryActivity) {
    const { sessionId, projectId, createdAt, pendingQuestions, pendingApprovals, link } = view;
    const { customTitle, pinnedAt, archivedAt, team, modelSource } = storedSessionMeta(
      this.db,
      sessionId,
    );
    const { settings } = storedSessionSettings(this.db, sessionId);
    const branch = state.workspace?.worktree?.branch;
    return directoryEntry.parse({
      hostId: this.hostId,
      sessionId,
      projectId,
      createdAt,
      kind: "work",
      source: sourceFor(this.db, view, state),
      ...(team && { team }),
      ...(modelSource && { modelSource }),
      ...(state.profileChoice || state.workspaceProfile
        ? {
            profileChoice: state.profileChoice ?? { kind: "profile", name: state.workspaceProfile },
          }
        : {}),
      ...titleFor(sessionId, customTitle, state.title, activity.firstMessage),
      lastActivityAt: activity.activity ?? createdAt,
      settings,
      effective: effective(settings, view),
      pendingQuestions,
      pendingApprovals,
      runState:
        pendingQuestions + pendingApprovals
          ? "waiting"
          : (view.running ?? (state.status === "active" && !!state.runId))
            ? "running"
            : [
                  "model_error",
                  "image_error",
                  "replay_incomplete",
                  "unverified_write",
                  "batch_incomplete",
                  "prompt_too_long",
                ].includes(state.status)
              ? "failed"
              : "idle",
      workspace: {
        root: view.cwd,
        kind: state.workspace?.kind ?? "main",
        ...(branch && { branch }),
      },
      ...(link && { link }),
      ...(pinnedAt !== undefined && { pinnedAt }),
      ...(archivedAt !== undefined && { archivedAt }),
    });
  }

  private materialize(row: SessionDirectoryEntry, readOnly: boolean) {
    const { sessionId, projectId, lastActivityAt } = row;
    const digest = hash(row);
    const before = this.db.get<{ digest: string }>(
      "SELECT digest FROM directory_order WHERE sessionId=?",
      [sessionId],
    );
    if (before?.digest === digest) return true;
    if (readOnly) return false;
    if (before) advanceProjectVersion(this.db, projectId);
    this.db.run("INSERT OR REPLACE INTO directory_order VALUES(?,?,?,?,?)", [
      sessionId,
      projectId,
      Number(row.pinnedAt !== undefined),
      lastActivityAt,
      digest,
    ]);
    return true;
  }

  private snapshot(
    {
      views,
      projects,
      scope,
      list,
      single,
      versions: expected,
      completeInventory,
    }: Extract<DirectoryCommand, { kind: "snapshot" }>,
    readOnly = false,
  ): DirectoryAnswer {
    // A single read rechecks the selected registration and row below.
    if (
      !single &&
      !completeInventory &&
      projects.some((id) => expected[id] !== projectVersion(this.db, id))
    )
      return { kind: "changed" };
    // A repeated page may bring the previous set of lookup keys. It is safe
    // only when it still covers every registration, with no hidden rows. The
    // regular state, incarnation, model and history checks still run below.
    if (
      completeInventory &&
      (!list ||
        list.cursor ||
        projects.length !== 1 ||
        new Set(views.map((v) => v.sessionId)).size !== views.length ||
        this.db.get<{ n: number }>("SELECT count(*) n FROM registered_sessions WHERE projectId=?", [
          list.projectId,
        ])?.n !== views.length)
    )
      return { kind: "changed" };
    const visible = new Map<string, SessionDirectoryEntry>();
    const dirty: string[] = [];
    for (const view of views) {
      const state = this.state(view);
      if (!state || (!single && state.ephemeral) || !projects.includes(view.projectId))
        return { kind: "changed" };
      const activity = directorySummary(
        this.db,
        this.root,
        view.sessionId,
        view.incarnation,
        readOnly,
      );
      if (activity === "damaged" && single) return { kind: "busy" };
      if (activity === "damaged") continue;
      if (activity === "busy") return { kind: "busy" };
      if (activity === "dirty") {
        if (dirty.length < 8) dirty.push(view.sessionId);
        continue;
      }
      const entry = this.entry(view, state, activity);
      if (!this.materialize(entry, readOnly)) return { kind: "changed" };
      if (single) {
        if (single !== entry.sessionId || views.length !== 1) return { kind: "denied" };
        return {
          kind: "single",
          epoch: this.epoch,
          scope,
          session: entry,
          activeGoal: activeGoalStatus(state.goalLifecycle),
          activity,
        };
      }
      visible.set(entry.sessionId, entry);
    }
    if (dirty.length) return { kind: "dirty", ids: dirty };
    if (single) return { kind: "denied" };
    const versions = Object.fromEntries(projects.map((id) => [id, projectVersion(this.db, id)]));
    const sessions: SessionDirectoryEntry[] = [];
    for (const project of projects) {
      for (const { sessionId } of this.db.all<{ sessionId: string }>(
        "SELECT sessionId FROM directory_order WHERE projectId=? ORDER BY pinned DESC,lastActivityAt DESC,sessionId",
        [project],
      )) {
        const row = visible.get(sessionId);
        if (row) sessions.push(row);
      }
    }
    if (list) {
      const { hostId, projectId, limit = 64, includeArchived = false, cursor } = list;
      if (hostId !== this.hostId || projects.length !== 1 || projects[0] !== projectId)
        return { kind: "denied" };
      const directoryVersion = versions[projectId]!;
      const domain = hash([
        hostId,
        projectId,
        directoryVersion,
        scope,
        includeArchived,
        Array.from(visible.keys()),
      ]);
      const sign = (offset: number) =>
        offset +
        "." +
        createHmac("sha256", this.secret)
          .update(domain + "." + offset)
          .digest("base64url");
      const start = cursor === undefined ? 0 : Number(cursor.split(".")[0]);
      if (
        cursor !== undefined &&
        (!Number.isSafeInteger(start) || start < 1 || cursor !== sign(start))
      )
        return { kind: "changed" };
      const filtered = includeArchived
        ? sessions
        : sessions.filter((s) => s.archivedAt === undefined);
      const page = filtered.slice(start, start + limit);
      const result = () => ({
        hostId,
        projectId,
        directoryVersion,
        sessions: page,
        ...(start + page.length < filtered.length && { nextCursor: sign(start + page.length) }),
      });
      while (page.length && Buffer.byteLength(JSON.stringify(result())) > 1024 * 1024 - 1024)
        page.pop();
      if (!page.length && start < filtered.length) return { kind: "busy" };
      return { kind: "result", result: result() };
    }
    const sequence = this.db.get<{ sequence: number }>(
      "SELECT sequence FROM directory_clock",
    )!.sequence;
    return {
      kind: "snapshot",
      snapshot: { hostId: this.hostId, epoch: this.epoch, scope, sequence, versions, sessions },
    };
  }

  private write({
    view,
    change,
    principal,
    token,
    permit,
  }: Extract<DirectoryCommand, { kind: "write" }>): DirectoryAnswer {
    const { projectId, sessionId, incarnation } = view;
    const { hostId, operationId } = change.input;
    const state = this.state(view);
    if (
      !state ||
      !principal ||
      hostId !== this.hostId ||
      sessionId !== change.input.sessionId ||
      (permit && Atomics.load(permit, 0) < 0)
    )
      return { kind: "denied" };
    const activity = directorySummary(this.db, this.root, sessionId, incarnation);
    if (activity === "damaged") return { kind: "denied" };
    if (activity === "busy") return { kind: "busy" };
    const pending = this.archives.pending(sessionId);
    if (pending?.token !== token) return { kind: "busy" };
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
          sourceFor(this.db, view, state).origin === "cli-room" ||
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
      if (archive && state.workspace?.kind === "worktree") return { kind: "busy" };
    }
    if (permit && Atomics.compareExchange(permit, 0, 0, 1) !== 0) return { kind: "denied" };
    const written =
      change.method === "updateSettings"
        ? writeSessionSettings(this.db, target, change.input, this.now())
        : writeSessionMeta(this.db, target, change.input, this.now());
    if (written.kind !== "committed") return written;
    if (prior) {
      const response = JSON.parse(prior.result).response;
      if (
        !response ||
        (response.session?.workspace && !sameRoot(response.session.workspace.root, view.cwd))
      )
        return { kind: "denied" };
      return { kind: "result", result: response };
    }
    if (token) this.archives.commit(sessionId, token);
    const { directoryVersion } = written;
    const { settings } = storedSessionSettings(this.db, sessionId);
    const result =
      change.method === "updateSettings"
        ? { settings, effective: effective(settings, view), directoryVersion }
        : { session: this.entry(view, state, activity as DirectoryActivity), directoryVersion };
    sessionV3[`session-v2/sessions/${change.method}`].result.parse(result);
    this.db.run("UPDATE directory_writes SET result=? WHERE " + where, [
      JSON.stringify({ directoryVersion, value: written.value, response: result }),
      ...key,
    ]);
    return { kind: "result", result };
  }

  private inventory(command: Extract<DirectoryCommand, { kind: "inventory" }>): DirectoryAnswer {
    const rows: DirectoryCandidate[] = [];
    for (const project of command.projects) {
      const query = command.sessionId ? " AND sessionId=?" : "";
      for (const row of this.db.all<Registration>(
        "SELECT * FROM registered_sessions WHERE projectId=?" + query + " ORDER BY sessionId",
        command.sessionId ? [project, command.sessionId] : [project],
      )) {
        const candidate = this.candidate(row, !command.sessionId);
        if (candidate) rows.push(candidate);
      }
    }
    const versions = Object.fromEntries(
      command.projects.map((id) => [id, projectVersion(this.db, id)]),
    );
    return { kind: "inventory", rows, versions };
  }

  /** A complete page with the exact committed order can use the WAL reader.
   * The writer owns all repairs, new order rows, and signed pagination cursors. */
  readPage(command: DirectoryCommand) {
    if (
      command.kind !== "inventory" &&
      (command.kind !== "snapshot" ||
        !command.list ||
        command.list.cursor ||
        command.single ||
        !command.completeInventory ||
        command.views.length > (command.list.limit ?? 64))
    )
      return null;
    this.db.exec("BEGIN DEFERRED");
    try {
      if (command.kind === "inventory") return this.inventory(command);
      const answer = this.snapshot(command, true);
      if (answer.kind === "dirty") return answer;
      if (
        answer.kind !== "result" ||
        !answer.result ||
        typeof answer.result !== "object" ||
        "nextCursor" in answer.result
      )
        return null;
      return answer;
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
      if (command.kind === "write") return this.write(command);
      if (command.kind === "snapshot") return this.snapshot(command);
      return this.inventory(command);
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
