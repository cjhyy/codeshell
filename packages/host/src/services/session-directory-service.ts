import { botCatalogPage, prepareBotTurn, type BotParticipants, type BotTurn } from "./session-bots.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { unavailableDirectoryModels } from "@cjhyy/code-shell-core/internal";
import {
  sessionV3,
  unassignedSessionProject,
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionInputConflict,
  type SessionDirectoryEntry,
  type SessionV3Params,
  type TeamRunView,
} from "@cjhyy/code-shell-core/session-v2";
import type {
  DirectoryCandidate,
  DirectoryAnswer,
  DirectoryChanged,
  DirectoryCommand,
  DirectoryChange,
  DirectorySnapshot,
  DirectoryView,
  UnsettledRun,
} from "./session-directory-query.js";
import type { RestoreProgress } from "./session-directory-restore.js";
import { directoryRowEntry } from "./session-directory-state.js";
import type { QueueDecision } from "./session-turn-queue.js";

export class DirectoryError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
const busy = () => new DirectoryError(-32012, "会话目录尚未就绪，请稍后重试");
const denied = () => new DirectoryError(sessionAccessRevoked, "会话访问已失效");
const invalid = () => new DirectoryError(-32602, "会话目录参数无效");

export interface DirectoryAuthority {
  /** Targeted interrupt, preserving Goal and the waiting queue. Never a Session-wide stop. */
  interrupt?(sessionId: string, expectedRunId: string): Promise<boolean>;
  /** Only the Host's own sender can ask the local runtime about an interrupted turn. */
  verifyIdle?(sessionId: string): Promise<boolean>;
  /** Retain already staged files after the queue writer accepts their input. */
  retainQueuedAttachments?(
    cwd: string,
    sessionId: string,
    attachments: readonly unknown[],
    assertCurrent: () => void,
  ): Promise<void>;
  /** Private transport binding, never taken from a queue RPC. */
  dispatchId?: string;
  hostClaim?: true;
  queueGrant?: string;
  principal: string;
  /** Physical port, socket or selected phone view, never an individual RPC. */
  connection?: AbortSignal;
  permit?: Int32Array;
  assertCurrent(): void;
  projects(id?: string): Promise<{ ids: string[]; scope: string }>;
  authorize(
    candidate: DirectoryCandidate,
    write: boolean,
    model?: string,
  ): Promise<
    | {
        view: DirectoryView;
        assertCurrent(): void;
      }
    | undefined
  >;
  /**
   * A committed row for a list. Project grant, visibility and presentation
   * only: never a Session file. Revocation hides the row on the next call.
   */
  present(candidate: DirectoryCandidate): Promise<DirectoryView | undefined>;
  release(view: DirectoryView): Promise<void>;
}

export function directoryModels(
  mainRoot: string,
  models: (string | null | undefined)[],
  external?: (key: string) => boolean,
) {
  const keys = [...new Set(models)].filter(
    (model): model is string => !!model && !external?.(model),
  );
  return unavailableDirectoryModels(mainRoot, keys);
}

export const directoryMethods = {
  bots: "session-v2/sessions/bots",
  list: "session-v2/sessions/list",
  queue: "session-v2/sessions/queue",
  settings: "session-v2/sessions/updateSettings",
  meta: "session-v2/sessions/updateMeta",
  subscribe: "session-v2/sessions/subscribeDirectory",
  unsubscribe: "session-v2/sessions/unsubscribeDirectory",
} as const;

export type DirectoryRead =
  | typeof directoryMethods.bots
  | typeof directoryMethods.list
  | typeof directoryMethods.queue
  | typeof directoryMethods.settings
  | typeof directoryMethods.meta;
type List = SessionV3Params<typeof directoryMethods.list>;

// Process-local hints carry no row data. A listener always re-authorizes against
// its own physical connection. Other processes converge via reconciliation.
const listeners = new Map<string, Set<(projectId: string) => void>>();
export function observeDirectory(hostId: string, listener: (projectId: string) => void) {
  const group = listeners.get(hostId) ?? new Set<typeof listener>();
  group.add(listener);
  listeners.set(hostId, group);
  return () => {
    group.delete(listener);
    if (!group.size) listeners.delete(hostId);
  };
}

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const pinnedFirst = (a: SessionDirectoryEntry, b: SessionDirectoryEntry) =>
  Number(b.pinnedAt !== undefined) - Number(a.pinnedAt !== undefined) ||
  b.lastActivityAt - a.lastActivityAt ||
  (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);

/**
 * Shared admission and completion checks for direct and worker-backed Hosts.
 * A list or snapshot reads only the committed directory and the caller's
 * project grants. Open and write prove the Session's files and repair the
 * directory; a repair is announced so lists follow.
 */
export class SessionDirectoryService {
  // Signed cursors and the snapshot epoch belong to this Host process, not
  // to whichever storage thread served the rows.
  private readonly secret = randomBytes(32);
  private readonly epoch = randomUUID();
  private readonly holders = new WeakMap<AbortSignal, string>();
  private readonly active = new Set<string>([this.epoch]);
  /** Queue changes on their way to storage, by Session. */
  private readonly arriving = new Map<string, Set<Promise<unknown>>>();

  private queueOwnership(connection?: AbortSignal) {
    let owner: string = this.epoch;
    if (connection) {
      if (connection.aborted) throw denied();
      owner = this.holders.get(connection) ?? randomUUID();
      if (!this.active.has(owner)) {
        this.active.add(owner);
        this.holders.set(connection, owner);
        connection.addEventListener("abort", () => this.active.delete(owner), { once: true });
      }
    }
    // Old processes cannot reconstitute a live owner from a stored token.
    return { owner, active: [...this.active] };
  }

  constructor(
    private readonly deps: {
      gatewayAccess?(): { grant: string; principal: string }[];
      hostId(): Promise<string>;
      project(sessionId: string): Promise<string | null>;
      request(command: DirectoryCommand): Promise<DirectoryAnswer | null | undefined>;
      repair(ids: string[]): Promise<void>;
      changed?(sessionId: string): void;
      /** A model choice is committed. The Host lets go of a runtime it no longer names. */
      modelSaved?(sessionId: string, model: string | undefined): Promise<void>;
      /**
       * Whether this Host is certain that it runs nothing for the Session, a run it is
       * only starting included. Without that word a Session recorded as running stays so.
       */
      idle?(sessionId: string): Promise<boolean>;
      /** The run that raised a request still waiting here. Without it nothing is relayed. */
      waitingRun?(sessionId: string, requestId: string): string | undefined;
    },
  ) {}

  /** A trusted Host change outside `run`, such as a recovered registration. */
  announce(hostId: string, projectId: string, sessionId: string, notifyIndex = true) {
    for (const notify of listeners.get(hostId) ?? []) notify(projectId);
    if (notifyIndex) this.deps.changed?.(sessionId);
  }

  private announceAll(hostId: string, changed: DirectoryChanged[]) {
    const projects = new Set(changed.map((c) => c.projectId));
    for (const projectId of projects)
      for (const notify of listeners.get(hostId) ?? []) notify(projectId);
  }

  /** Rows that the Host's own writers moved, which subscribers then get again. */
  async follow(changed: DirectoryChanged[]) {
    if (changed.length) this.announceAll(await this.deps.hostId(), changed);
  }

  /** A change of the Host's own, which clients then follow. */
  private async apply(command: Extract<DirectoryCommand, { kind: "queue" }>) {
    const answer = await this.deps.request(command);
    if (answer?.kind === "refreshed") await this.follow(answer.changed);
  }

  /** After state.json commits: prove those Sessions and move their rows. */
  async refresh(ids: string[]) {
    for (let i = 0; i < ids.length; i += 64)
      await this.settle(await this.prove(ids.slice(i, i + 64)));
  }

  private async prove(ids: string[], stoppedRunId?: string) {
    const answer = await this.deps.request({ kind: "refresh", ids, stoppedRunId });
    if (answer?.kind !== "refreshed") return [];
    if (answer.changed.length) this.announceAll(await this.deps.hostId(), answer.changed);
    return answer.unsettled;
  }

  /**
   * A process that stopped after its output failed leaves its run recorded as active. The
   * run id was read before the Host is asked whether anything runs, so a run that starts
   * meanwhile is another one and is left alone.
   */
  private async settle(runs: UnsettledRun[]) {
    for (const { sessionId, runId } of runs)
      if (await this.deps.idle?.(sessionId).catch(() => false))
        await this.prove([sessionId], runId);
  }

  private converging?: Promise<void>;
  /** When the last startup pass ended, whether or not it got through. */
  private converged = Infinity;
  private readonly restoreListeners = new Set<(progress: RestoreProgress) => void>();
  /** What there is to tell, until a listener has heard how it ended. */
  private restoreNotice?: RestoreProgress;

  /** What a Stop or an ending run means for the messages waiting in this Session. */
  async decideQueue(sessionId: string, decision: QueueDecision) {
    const earlier = [...(this.arriving.get(sessionId) ?? [])];
    await this.apply({ kind: "queue", sessionId, decision });
    if (decision !== "hold" || !earlier.length) return;
    // A message sent before the Stop may have been stored only now.
    await Promise.allSettled(earlier);
    await this.apply({ kind: "queue", sessionId, decision });
  }

  /**
   * For the user to see: Sessions that a new ledger did not hold are listed
   * again. Called once at the end, and at most once before, with `more`, when
   * that takes a while. A listener that comes late still hears about it.
   */
  onRestore(listener: (progress: RestoreProgress) => void): () => void {
    this.restoreListeners.add(listener);
    if (this.restoreNotice) this.notifyRestore(this.restoreNotice, [listener]);
    return () => void this.restoreListeners.delete(listener);
  }

  private notifyRestore(progress: RestoreProgress, to = [...this.restoreListeners]) {
    this.restoreNotice = progress.more || !to.length ? progress : undefined;
    for (const listener of to) listener(progress);
  }

  /**
   * Once at Host startup: register the Sessions a new ledger does not hold,
   * prove every registered Session's facts and project any publication a
   * notification missed, then announce what moved.
   */
  reconcile(): Promise<void> {
    return (this.converging ??= this.converge().finally(() => {
      this.converging = undefined;
      this.converged = Date.now();
    }));
  }

  private async converge() {
    const restored = await this.restore();
    try {
      await this.reconcileRows(!!restored);
    } finally {
      // Counted again: only now is it known which histories verify.
      const progress = restored && (await this.restoreBatch())?.progress;
      if (progress) this.notifyRestore(progress);
    }
  }

  private async restoreBatch() {
    const answer = await this.deps.request({ kind: "restore" });
    return answer?.kind === "restored" ? answer : undefined;
  }

  /** Batches leave room for other requests, and lists fill up meanwhile. True
   * when the user should hear how it ended. */
  private async restore() {
    for (let count = 0; ; ) {
      const batch = await this.restoreBatch();
      if (!batch?.progress) return false;
      const { progress, changed } = batch;
      const { refused, first, replaced } = progress;
      count += changed.length;
      this.announceAll(await this.deps.hostId(), changed);
      // Any folder can be unreadable. The other reasons need a creation record,
      // so an earlier ledger held that Session.
      const lost = first && (replaced || refused.some(({ reason }) => reason !== "unreadable"));
      if (!progress.more) return !!this.restoreNotice || count > 0 || (lost && refused.length > 0);
      if (!this.restoreNotice && first && (count || lost)) this.notifyRestore(progress);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  private async reconcileRows(rebuilding: boolean) {
    const copies: RestoreProgress = {
      restored: 0,
      refused: [],
      legacy: 0,
      replaced: false,
      first: false,
      more: false,
      physical: true,
    };
    let after: string | undefined;
    for (;;) {
      const answer = await this.deps.request({ kind: "reconcile", after });
      if (answer?.kind !== "reconciled") return;
      if (answer.reclaimed && !rebuilding) {
        copies.restored += answer.reclaimed.restored;
        for (const sessionId of answer.reclaimed.failed)
          copies.refused.push({ sessionId, reason: "damaged" });
      }
      for (let i = 0; i < answer.dirty.length; i += 8)
        await this.deps.repair(answer.dirty.slice(i, i + 8));
      const hostId = await this.deps.hostId();
      this.announceAll(hostId, answer.changed);
      for (const sessionId of answer.dirty) {
        const projectId = await this.deps.project(sessionId);
        if (projectId) this.announce(hostId, projectId, sessionId, false);
      }
      await this.settle(answer.unsettled);
      if (!answer.next) {
        if (copies.restored || copies.refused.length) this.notifyRestore(copies);
        return;
      }
      if (answer.reclaimed) await new Promise((resolve) => setImmediate(resolve));
      after = answer.next;
    }
  }

  async dispatchHeads() {
    const reply = await this.deps.request({ kind: "dispatchHeads" });
    if (reply?.kind !== "dispatchHeads") throw busy();
    return reply.heads;
  }

  async pendingQueues(principal: string): Promise<string[]> {
    const reply = await this.deps.request({ kind: "pendingQueues", principal });
    if (reply?.kind !== "pendingQueues") throw busy();
    return reply.sessionIds;
  }

  async snapshot(authority: DirectoryAuthority, projectId?: string): Promise<DirectorySnapshot> {
    return (await this.listing(authority, projectId)) as DirectorySnapshot;
  }

  /** Open never enumerates a project or touches another session's activity. */
  async single(authority: DirectoryAuthority, sessionId: string, coverage: string) {
    const projectId = await this.deps.project(sessionId);
    if (!projectId) throw denied();
    const result = (await this.run(authority, projectId, undefined, {
      sessionId,
      coverage,
    })) as Extract<DirectoryAnswer, { kind: "single" }>;
    if (
      result.kind !== "single" ||
      result.session.projectId !== projectId ||
      result.activity.sessionId !== sessionId ||
      result.activity.coverage !== coverage
    )
      throw denied();
    return result;
  }

  /** `use.page` also reads the team's record, before the grants are checked again.
   * That read starts over when they moved, like a list: a change elsewhere is
   * not a revocation, and clients drop what they know on one. */
  private async group(
    authority: DirectoryAuthority,
    projectId: string,
    sessionId: string,
    use: { page?: { before?: string }; relay?: { sessionId: string; runId: string } } = {},
    attempt = 0,
  ): Promise<{
    teamId: string;
    conversation?: BotParticipants;
    registered?: DirectoryCandidate[];
    run: TeamRunView | null;
  }> {
    const { page, relay } = use;
    authority.assertCurrent();
    const { ids, scope } = await authority.projects(projectId);
    if (!ids.includes(projectId) || projectId === unassignedSessionProject) throw denied();
    const answer = await this.deps.request({
      kind: "botGroup", projectId, sessionId, ...(relay && { relay }),
    });
    if (answer?.kind !== "botGroup" || !answer.lead || !answer.teamId ||
        answer.lead.projectId !== projectId || answer.lead.sessionId !== sessionId ||
        !(await authority.present(answer.lead))) throw denied();
    const { conversation, teamId } = answer;
    for (const peer of answer.registered ?? []) {
      if (peer.projectId === projectId && await authority.present(peer)) continue;
      const slot = conversation?.peers.find((member) => member.id === peer.sessionId);
      if (slot) slot.available = false;
    }
    let run: TeamRunView | null = null;
    if (page && conversation) {
      const record = await this.deps.request({
        kind: "teamRun",
        ...{ projectId, sessionId, teamId, incarnation: answer.lead.incarnation },
        hidden: conversation.peers.flatMap(({ id, available, starting }) =>
          available || starting ? [] : [id],
        ),
        ...page,
      });
      if (record?.kind === "invalid") throw invalid();
      if (record?.kind !== "teamRun") throw busy();
      run = record.run;
    }
    if ((await authority.projects(projectId)).scope !== scope) {
      if (!page) throw denied();
      if (attempt === 2) throw busy();
      return this.group(authority, projectId, sessionId, use, attempt + 1);
    }
    authority.assertCurrent();
    return { teamId, conversation, registered: answer.registered, run };
  }

  /** The caller has already reserved this exact input and checked its draft
   * proof or existing binding. No caller-supplied model or Session address. */
  async botTurn(authority: DirectoryAuthority, turn: BotTurn, legacyWorkbench = false) {
    const { projectId, sessionId, creating } = turn;
    authority.assertCurrent();
    const conversation = creating ? undefined : (await this.group(authority, projectId, sessionId)).conversation;
    authority.assertCurrent();
    // A pre-upgrade workbench may still have the original local snapshot.
    // Its existing plan remains a hard ceiling on the legacy peer list.
    if (legacyWorkbench && !creating && !conversation) return {};
    return prepareBotTurn(turn, conversation);
  }

  private async bots(
    input: SessionV3Params<typeof directoryMethods.bots>,
    authority: DirectoryAuthority,
  ): Promise<import("@cjhyy/code-shell-core/session-v2").SessionV3Result<typeof directoryMethods.bots>> {
    const { projectId, hostId } = input;
    if (projectId === unassignedSessionProject || hostId !== await this.deps.hostId()) throw denied();
    if (input.kind === "group") {
      const target = input.relayFor;
      const { requestId } = target ?? {};
      // The Host's own copy of the waiting request names its run, never the caller.
      const runId = target && requestId && this.deps.waitingRun?.(target.sessionId, requestId);
      if (requestId && !runId) throw denied();
      const { teamId, conversation, registered } = await this.group(
        authority, projectId, input.sessionId,
        target && runId ? { relay: { sessionId: target.sessionId, runId } } : {});
      if (target && (
        teamId !== target.teamId || !conversation?.group.leadOnly ||
        !registered?.some((row) => row.sessionId === target.sessionId && row.projectId === projectId) ||
        !conversation.peers.some((peer) => peer.id === target.sessionId && peer.available)
      )) throw denied();
      return {
        kind: "group", sessionId: input.sessionId, hostId, projectId, teamId, group: conversation?.group ?? null,
        unavailable: conversation?.peers.flatMap((p, i) =>
          p.available ? [] : [conversation.group.roster[i + 1]!.profileName]) ?? [],
      };
    }
    if (input.kind === "run") {
      const { sessionId, before } = input;
      const { teamId, run } = await this.group(authority, projectId, sessionId, {
        page: before === undefined ? {} : { before },
      });
      return { kind: "run", hostId, projectId, sessionId, teamId, run };
    }
    const grant = await authority.projects(projectId);
    authority.assertCurrent();
    if (!grant.ids.includes(projectId)) throw denied();
    let result: ReturnType<typeof botCatalogPage>;
    try {
      result = botCatalogPage(input);
    } catch {
      throw new DirectoryError(-32012, "数字人目录暂不可用");
    }
    if (!result) throw new DirectoryError(sessionDirectoryChanged, "数字人目录已更新，请刷新");
    if ((await authority.projects(projectId)).scope !== grant.scope) throw denied();
    authority.assertCurrent();
    return result;
  }

  async read(method: DirectoryRead, params: unknown, authority: DirectoryAuthority) {
    const parsed = sessionV3[method].params.safeParse(params);
    if (!parsed.success) throw invalid();
    const input = parsed.data;
    if ("kind" in input) return this.bots(input, authority);
    const answer = this.answer(method, input, authority);
    if ("action" in input && input.action.kind !== "read") this.track(input.sessionId, answer);
    return answer;
  }

  private track(sessionId: string, change: Promise<unknown>) {
    const changes = this.arriving.get(sessionId) ?? new Set();
    this.arriving.set(sessionId, changes.add(change));
    const settled = () => {
      changes.delete(change);
      if (!changes.size && this.arriving.get(sessionId) === changes) this.arriving.delete(sessionId);
    };
    void change.then(settled, settled);
  }

  private async answer(
    method: DirectoryRead,
    input: SessionV3Params<Exclude<DirectoryRead, typeof directoryMethods.bots>>,
    authority: DirectoryAuthority,
  ) {
    if (input.hostId !== (await this.deps.hostId())) throw denied();
    authority.assertCurrent();
    if ("projectId" in input) return this.listing(authority, input.projectId, input);
    const projectId = await this.deps.project(input.sessionId);
    if (!projectId) throw denied();
    if ("action" in input) return this.run(authority, projectId, { method: "queue", input });
    const change: DirectoryChange =
      method === directoryMethods.settings
        ? {
            method: "updateSettings",
            input: sessionV3[directoryMethods.settings].params.parse(input),
          }
        : { method: "updateMeta", input: sessionV3[directoryMethods.meta].params.parse(input) };
    return this.run(authority, projectId, change);
  }

  /** Committed rows plus the caller's current grants. No Session file is opened. */
  private async listing(
    authority: DirectoryAuthority,
    projectId?: string,
    list?: List,
    attempt = 0,
  ): Promise<unknown> {
    authority.assertCurrent();
    const { ids: projects, scope } = await authority.projects(projectId);
    if (projectId !== undefined && !projects.includes(projectId)) throw denied();
    const answer = await this.deps.request({ kind: "rows", projects });
    if (answer?.kind !== "rows") throw busy();
    // The startup pass failed before it was through. Lists try again, not too often.
    if (answer.restoring && Date.now() - this.converged > 5_000)
      void this.reconcile().catch(() => {});
    const { hostId, versions, sequence } = answer;
    const queueVersions: Record<string, number> = Object.create(null);
    const teamVersions: Record<string, number> = Object.create(null);
    const byProject = new Map<string, SessionDirectoryEntry[]>(projects.map((id) => [id, []]));
    for (const row of answer.rows) {
      authority.assertCurrent();
      const view = await authority.present(row.candidate);
      if (view && row.queueVersion) queueVersions[row.candidate.sessionId] = row.queueVersion;
      if (view && row.teamVersion) teamVersions[row.candidate.sessionId] = row.teamVersion;
      if (view) byProject.get(row.candidate.projectId)?.push(directoryRowEntry(hostId, view, row));
    }
    // Something moved while the rows were read, perhaps in another project.
    // Read them again under the current grants, which deny what is gone.
    if ((await authority.projects(projectId)).scope !== scope) {
      if (attempt === 2) throw busy();
      return this.listing(authority, projectId, list, attempt + 1);
    }
    authority.assertCurrent();
    const sessions = [...byProject.values()].flatMap((rows) => rows.sort(pinnedFirst));
    if (!list)
      return {
        ...{ hostId, epoch: this.epoch, scope, sequence, versions, sessions },
        ...{ queueVersions, teamVersions },
      };
    const { projectId: id, limit = 64, includeArchived = false, cursor } = list;
    if (list.hostId !== hostId || projects.length !== 1 || projects[0] !== id) throw denied();
    const directoryVersion = versions[id]!;
    const domain = hash([
      hostId,
      id,
      directoryVersion,
      scope,
      includeArchived,
      sessions.map((s) => s.sessionId),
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
      throw new DirectoryError(sessionDirectoryChanged, "目录已变化，请重新读取");
    const filtered = includeArchived
      ? sessions
      : sessions.filter((s) => s.archivedAt === undefined);
    const page = filtered.slice(start, start + limit);
    const result = () => ({
      hostId,
      projectId: id,
      directoryVersion,
      sessions: page,
      ...(start + page.length < filtered.length && { nextCursor: sign(start + page.length) }),
    });
    while (page.length && Buffer.byteLength(JSON.stringify(result())) > 1024 * 1024 - 1024)
      page.pop();
    if (!page.length && start < filtered.length) throw busy();
    return result();
  }

  /** Open and write: one Session, proved against its files on the writer. */
  private async run(
    authority: DirectoryAuthority,
    projectId: string,
    change?: DirectoryChange,
    focus?: { sessionId: string; coverage: string },
  ): Promise<unknown> {
    let token: string | undefined;
    let repaired = false;
    let retried = false;
    let registration: string | undefined;
    let idleRunId: string | undefined;
    const sessionId = (focus?.sessionId ?? change?.input.sessionId)!;
    try {
      for (;;) {
        authority.assertCurrent();
        // Only this project: what happens to another one ends nothing here.
        const granted = async () => {
          if (!(await authority.projects(projectId)).ids.includes(projectId)) throw denied();
        };
        await granted();
        const inventory = await this.deps.request({
          kind: "inventory",
          projects: [projectId],
          sessionId,
        });
        if (inventory?.kind !== "inventory") throw busy();
        if (inventory.changed.length) this.announceAll(await this.deps.hostId(), inventory.changed);
        await this.settle(inventory.unsettled);
        const row = inventory.rows[0];
        if (
          !row ||
          inventory.rows.length !== 1 ||
          row.sessionId !== sessionId ||
          row.projectId !== projectId ||
          (focus && row.incarnation !== focus.coverage)
        )
          throw denied();
        authority.assertCurrent();
        const model =
          change?.method === "updateSettings" ? (change.input.model ?? undefined) : undefined;
        const action = change?.method === "queue" ? change.input.action : undefined;
        const guideRunId = action?.kind === "guide" ? action.expectedRunId :
          action?.kind === "enqueue" ? action.guideRunId : undefined;
        if (guideRunId && !authority.interrupt) throw invalid();
        const inspecting = change?.method === "queue" && change.input.action.kind === "read";
        const grant = await authority.authorize(row, !!change && !inspecting, model);
        if (!grant) throw denied();
        if (change) {
          registration ??= row.incarnation;
          if (registration !== row.incarnation) throw denied();
        }
        const view = grant.view;
        if (authority.verifyIdle) view.idleRunId = idleRunId ?? null;
        const check = async () => {
          await granted();
          authority.assertCurrent();
          grant.assertCurrent();
        };
        await check();
        const result = await this.deps.request(
          change
            ? {
                kind: "write",
                view,
                change,
                principal: authority.principal,
                ...(change.method === "queue" && {
                  ownership: {
                    ...this.queueOwnership(authority.connection),
                    dispatchId: authority.dispatchId,
                    hostClaim: authority.hostClaim,
                    grant: authority.queueGrant,
                    access: this.deps.gatewayAccess?.(),
                  },
                }),
                token,
                permit: authority.permit,
              }
            : { kind: "open", view },
        );
        if (result?.kind === "release") token = result.token;
        await check();
        switch (result?.kind) {
          case "checkIdle":
            if (idleRunId || !(await authority.verifyIdle?.(sessionId))) throw busy();
            idleRunId = result.runId;
            continue; // Repeat the grant and the claim against the same registration.
          case "release":
            if (change?.method !== "updateMeta") throw denied();
            if (change.input.archived) await authority.release(view);
            continue; // Reacquire the workspace after release.
          case "dirty":
            // Open found a publication the notification missed. Repair it
            // here and tell lists, which trust the directory.
            if (repaired) throw busy();
            repaired = true;
            await this.deps.repair(result.ids);
            this.announce(await this.deps.hostId(), projectId, sessionId, false);
            continue;
          case "changed":
            if (!retried) {
              retried = true;
              continue;
            }
            throw new DirectoryError(sessionDirectoryChanged, "目录已变化，请重新读取");
          case "conflict":
            throw new DirectoryError(sessionInputConflict, "操作标识已用于另一项修改");
          case "invalid":
            throw invalid();
          case "unreadable":
            throw new DirectoryError(-32603, "会话输出记录不完整，暂时无法读取历史");
          case "denied":
            throw denied();
          case "single":
            return result;
          case "result":
            token = undefined;
            if (change?.method === "queue" && change.input.action.kind === "enqueue") {
              const files = change.input.action.item.payload?.attachments;
              if (Array.isArray(files) && files.length && authority.retainQueuedAttachments) {
                await authority.retainQueuedAttachments(view.cwd, sessionId, files, () => {
                  authority.assertCurrent();
                  grant.assertCurrent();
                });
                await check();
              }
            }
            if (change && !inspecting) {
              for (const notify of listeners.get(change.input.hostId) ?? []) notify(projectId);
              if (change.method !== "queue") this.deps.changed?.(change.input.sessionId);
              if (change.method === "updateSettings" && change.input.model !== undefined)
                await this.deps.modelSaved?.(
                  sessionId,
                  sessionV3[directoryMethods.settings].result.parse(result.result).effective.model,
                );
            }
            if (guideRunId) {
              // The versioned write must win before an interrupt. A lost reply leaves
              // the input on the durable queue. Never retry against a later turn.
              authority.assertCurrent();
              grant.assertCurrent();
              if (!(await authority.interrupt!(sessionId, guideRunId)))
                throw new DirectoryError(-32012, "引导未确认，请核对待发队列");
              await check();
            }
            return result.result;
          default:
            throw busy();
        }
      }
    } finally {
      if (token) await this.deps.request({ kind: "cancel", token });
    }
  }
}
