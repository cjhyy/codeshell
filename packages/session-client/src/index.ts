import type {
  BotCatalog,
  SessionDirectoryEntry,
  SessionInput,
  SessionInputKey,
  SessionTurn,
  SessionV3Params,
  SessionV3Result,
  TeamRunView,
} from "@cjhyy/code-shell-core/session-v2";
import {
  check,
  code,
  Connection,
  type ClientOptions,
  type SessionTransport,
  type Receiver,
  type Hello,
} from "./protocol.js";
import { chatReplyExcerpt } from "./chat-preview.js";
export { teamMessagePreview } from "./chat-preview.js";
import { Directory, type DirectoryOptions, type DirectoryView } from "./directory.js";
import { Session, readSessionRow, type SessionView } from "./session.js";
import { Inputs } from "./inputs.js";
import { readDecision, type DecisionState } from "./decisions.js";
import { QuickChatViews, type QuickChatParent } from "./quick-chat.js";
import { address, type History, turnOrder } from "./history.js";
import type { QueueAction, QueueSnapshot } from "./queue.js";
import { RevokedSessions } from "./revoked.js";
import { sessionStopTarget, stopOutcome, type StopOutcome } from "./stop.js";
export { sessionStopTarget, type StopOutcome } from "./stop.js";
export { inputNotSent } from "./inputs.js";
export { sessionApproval, approvalRouteKey, approvalMatchesRoute, type ApprovalRoute, type SessionApprovalAnswer } from "./approvals.js";
import { TeamRuns, type KnownTeamRun } from "./team-run.js";
export { TeamRunWatch, type KnownTeamRun } from "./team-run.js";
export {
  memberDelivery,
  teamEntries,
  teamProgress,
  teamReasonDetail,
  type DispatchStatus,
  type ReportStatus,
  type TeamActor,
  type TeamDetail,
  type TeamDispatch,
  type TeamEntries,
  type TeamEntry,
  type TeamProgress,
  type TeamReport,
  type TeamScope,
} from "./team-view.js";
export { QueueRetries } from "./queue-retries.js";
export { SessionQueue, type QueueAction, type QueueItem, type QueueSnapshot } from "./queue.js";

export type { SessionView, SessionState } from "./session.js";
export { missingReplies } from "./history.js";
export {
  stepCounts,
  stepsElapsed,
  stepsLine,
  turnParts,
  unplacedSteps,
  type StepsPart,
  type StepWord,
  type StepsText,
  type TurnPart,
} from "./turn-parts.js";
export { sourceRows, type SourceRow } from "./sources.js";
export { shortDuration, turnLine, turnModelLabel, turnState, type TurnState } from "./turn-line.js";
export type { QuickChatDraftSettings } from "./quick-chat.js";
export type { DirectoryView, DirectoryOptions } from "./directory.js";
export {
  watchQuickChat,
  quickChatBusy,
  quickChatRunId,
  type QuickChatView,
} from "./quick-chat-view.js";
export { isSessionOperationUnsupported } from "./protocol.js";
export { SessionLifecycle } from "./lifecycle.js";
export { SessionInputFeatures } from "./input-features.js";
export { RevokedSessions } from "./revoked.js";
export type { OptimisticInput } from "./inputs.js";
export {
  subAgentState,
  subAgentStates,
  type SubAgentItem,
  type SubAgentList,
  type SubAgentState,
} from "./sub-agents.js";
export { decisionUnconfirmed, type DecisionState } from "./decisions.js";
export type { ClientOptions, Receiver, SessionTransport, Notice, Hello } from "./protocol.js";

type Write = "session-v2/sessions/updateSettings" | "session-v2/sessions/updateMeta";

export class SessionClient {
  private link?: Connection;
  private wire?: SessionTransport;
  private detach?: () => void;
  private attempt = 0;
  private access?: string;
  private host?: string;
  private bound?: symbol;
  private authority = Symbol();
  private disposed = false;
  private listeners = new Set<() => void>();
  private queueListeners = new Map<string, Set<() => void>>();
  private readonly teamListeners = new Set<(change: SessionDirectoryEntry | undefined) => void>();
  private readonly teamRuns = new TeamRuns();
  /** Connections whose Host has answered a team read, so that it knows the request. */
  private readonly teamHosts = new WeakSet<Connection>();
  private sessions = new Map<string, Session>();
  private cache = new Map<string, History>();
  private directories = new Set<Directory>();
  private selected?: string;
  private readers = new Set<Session>();
  // A Session or project stays refused until a later list or grant names it.
  private readonly blocked = new RevokedSessions();
  private readonly deniedProjects = new Set<string>();
  private readonly botReads = new Set<{ projectId: string; sessionId?: string }>();
  private inputs = new Inputs(
    () => this.connection(),
    () => this.changed(),
    (id) => {
      // The Host gives the same refusal for a new Session until it registers the first
      // input. That one can be late, and there is no access yet that could be revoked.
      const listed = [...this.directories].some((d) => d.project(id));
      if (listed || this.sessions.has(id) || this.cache.has(id)) this.revoke(id);
    },
  );
  private readonly quickChats = new QuickChatViews(
    this,
    () => this.link,
    ({ projectId, sessionId }) => {
      this.inScope(projectId);
      check(
        !this.deniedProjects.has(projectId) &&
          !this.blocked.has(sessionId) &&
          !this.hidden.has(sessionId) &&
          !sessionId.startsWith("qchat-"),
        "Invalid Quick Chat parent",
      );
      const row = this.snapshot(sessionId)?.session;
      check(!row || row.projectId === projectId, "Quick Chat project changed");
    },
    (id) => {
      this.forget(id);
      this.changed();
    },
    this.blocked,
  );
  private confirmations = new WeakMap<
    History,
    { row: SessionDirectoryEntry; scope?: symbol; settled: boolean }
  >();
  private writes = new Map<symbol, string>();
  private hidden = new Set<string>();
  // The newest project scope from the Host, if a caller applies one.
  private scope?: Set<string>;
  private projectsSeen = new Set<string>();
  private active = true;
  constructor(private options: ClientOptions) {}
  get selectedSessionId() {
    return this.selected;
  }
  get current(): SessionView | undefined {
    return this.selected ? this.sessions.get(this.selected) : undefined;
  }
  /** Every Session with a live view: the selected one and those shown beside it. */
  get watched(): Iterable<SessionView> {
    return this.sessions.values();
  }
  /** Opaque identity for local UI state. Survives transport loss, never
   * a new Host, access binding or explicit unbind. It grants no access. */
  get authorityEpoch(): symbol {
    return this.authority;
  }
  get hello(): Hello | undefined {
    return this.link?.hello;
  }
  observe(callback: () => void) {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }
  private changed() {
    for (const listener of [...this.listeners]) listener();
  }
  private connection() {
    check(this.link, "Session Host disconnected");
    return this.link;
  }
  async connect(wire: SessionTransport, access: string): Promise<Hello> {
    check(!this.disposed && access, "Invalid Session binding");
    if (this.wire !== wire || access !== this.access) {
      this.disconnect();
      if (this.access !== access) this.clear();
      this.access = access;
      const bound = (this.bound = Symbol());
      this.wire = wire;
      const current = () => this.bound === bound;
      const receiver: Receiver = {
        notice: (event) => {
          if (!current()) return;
          if (event.method === "session-v2/accessRevoked") {
            if (event.params.sessionId) this.revoke(event.params.sessionId);
            else this.unbind();
          } else if (event.method === "host/streamResync") {
            if (!this.link) return;
            for (const s of this.sessions.values()) s.resync();
            for (const d of this.directories) d.restart();
          } else {
            this.link?.deliver(event);
            if (event.method === "session-v2/session/upserted") {
              const row = event.params.session;
              if (row.hostId === this.link?.hostId) {
                for (const notify of this.queueListeners.get(row.sessionId) ?? []) notify();
                for (const notify of [...this.teamListeners]) notify(row);
              }
            } else if (event.method === "session-v2/session/removed")
              for (const notify of [...this.teamListeners]) notify(undefined);
          }
        },
        disconnected: () => {
          if (current()) this.disconnect();
        },
        unbound: () => {
          if (current()) this.unbind();
        },
        foreground: (active) => {
          if (current()) this.setForeground(active);
        },
      };
      const detach = wire.listen(receiver);
      if (!current()) {
        detach();
        throw Error("Disconnected while binding");
      }
      this.detach = detach;
    }
    const attempt = ++this.attempt;
    const reply: Hello = await wire.request("initialize", {
      sessionVersions: [4, 3],
      inputReceipts: true,
      ordinaryInput: true,
    });
    check(this.attempt === attempt);
    check(reply.sessionVersion === 4 || reply.sessionVersion === 3, "Session v3 required");
    this.pause();
    if (this.host !== reply.hostId) this.clear();
    this.host = reply.hostId;
    this.link = new Connection(wire, reply);
    if (!this.link.has("session-v2/sessions/open")) {
      for (const s of this.sessions.values()) s.release();
      this.sessions.clear();
      this.selected = undefined;
      this.cache.clear();
    }
    if (!this.link.has("session-v2/sessions/list")) for (const d of this.directories) d.close();
    const suspended = await this.quickChats.restore(this.link);
    check(this.attempt === attempt);
    const failure = await this.resume(suspended);
    check(this.attempt === attempt);
    if (failure) throw failure.reason;
    return reply;
  }
  // Every restore settles before the connection reports back, even when one
  // fails early. The first failure is returned; each view keeps its own error.
  private async resume(suspended: ReadonlySet<string>) {
    const jobs = [
      ...[...this.sessions.values()].filter((s) => !suspended.has(s.id)).map((s) => s.refresh()),
      ...[...this.directories].map((d) => d.refresh()),
      this.inputs.reconcile(suspended),
    ];
    const results = await Promise.allSettled(jobs);
    this.changed();
    return results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  }
  setForeground(active: boolean) {
    if (this.active === active) return;
    this.active = active;
    if (this.link) for (const s of this.sessions.values()) s.foreground(active);
    this.changed();
  }
  private pause() {
    for (const reader of this.readers) reader.release();
    this.readers.clear();
    this.writes.clear();
    this.inputs.disconnect();
    for (const d of this.directories) d.disconnect();
    for (const s of this.sessions.values()) s.disconnect();
    this.link = undefined;
  }
  disconnect() {
    this.attempt++;
    this.bound = undefined;
    this.detach?.();
    this.detach = undefined;
    this.wire = undefined;
    this.pause();
    this.changed();
  }
  private clear() {
    this.authority = Symbol();
    this.quickChats.clear();
    for (const s of this.sessions.values()) s.release();
    this.sessions.clear();
    this.selected = undefined;
    for (const d of this.directories) d.close();
    this.cache.clear();
    this.inputs.clear();
    this.teamRuns.retire(() => true);
    this.blocked.clear();
    this.deniedProjects.clear();
    this.hidden.clear();
    this.writes.clear();
    this.scope = undefined;
    this.projectsSeen.clear();
  }
  unbind() {
    this.disconnect();
    this.clear();
    this.host = undefined;
    this.access = undefined;
    this.changed();
  }
  dispose() {
    this.disposed = true;
    this.unbind();
    this.listeners.clear();
  }
  /** Access to these leads or projects ended: drop what is known, and what is still being read. */
  private retireBots(lost: (read: { projectId: string; sessionId?: string }) => boolean) {
    for (const read of this.botReads) if (lost(read)) this.botReads.delete(read);
    this.teamRuns.retire(lost);
  }
  private invalidate(id: string, keepUnanswered = false) {
    this.inputs.clear(id, keepUnanswered);
    for (const [token, sessionId] of this.writes) if (sessionId === id) this.writes.delete(token);
  }
  private forget(id: string, keepUnanswered = false) {
    this.quickChats.forget(id);
    for (const reader of this.readers)
      if (reader.id === id) {
        this.readers.delete(reader);
        reader.release();
      }
    this.sessions.get(id)?.release();
    this.sessions.delete(id);
    if (this.selected === id) this.selected = undefined;
    this.cache.delete(id);
    this.invalidate(id, keepUnanswered);
  }
  /** The history goes. A message without an answer stays, or it would just vanish. */
  revoke(id: string) {
    this.retireBots((read) => read.sessionId === id);
    this.blocked.add(id);
    this.forget(id, true);
    for (const d of this.directories) d.drop(id);
    this.changed();
  }
  private removed(id: string) {
    this.retireBots((read) => read.sessionId === id);
    // Visibility can be lost temporarily. A future authorized open may
    // start again, but cannot reuse any previous snapshot or pending data.
    this.hidden.add(id);
    this.forget(id);
  }
  private denyProject(projectId: string) {
    this.retireBots((read) => read.projectId === projectId);
    this.deniedProjects.add(projectId);
    const ids = this.inputs.projectSessions(projectId);
    for (const reader of this.readers) if (reader.projectId === projectId) ids.add(reader.id);
    for (const [id, s] of this.sessions) if (s.projectId === projectId) ids.add(id);
    for (const [id, h] of this.cache) if (h.session.projectId === projectId) ids.add(id);
    for (const d of this.directories) for (const id of d.deny(projectId)) ids.add(id);
    for (const id of ids) {
      this.blocked.add(id);
      this.forget(id);
    }
    this.changed();
  }
  private authorize(row: SessionDirectoryEntry) {
    if (this.deniedProjects.has(row.projectId) || this.blocked.has(row.sessionId))
      throw Object.assign(Error("Session access revoked"), { code: -32010 });
    this.inScope(row.projectId);
    this.hidden.delete(row.sessionId);
  }
  // Out of scope is not a denial: no -32010, nothing is blocked.
  private inScope(projectId: string) {
    check(!this.scope || this.scope.has(projectId), "Session project outside the current scope");
  }
  /**
   * Apply a newer project scope, typically a fresh `projects/list`. Open,
   * closed and pending Sessions, their inputs and every directory that
   * reads a project outside the scope are discarded at once; later replies
   * and notices for them are ignored. Unlike a denial nothing is blocked:
   * once a project is back in scope it is read again from the Host.
   */
  retainProjects(projects: Iterable<string>) {
    const scope = new Set(projects);
    this.scope = scope;
    this.retireBots((read) => !scope.has(read.projectId));
    this.quickChats.retainProjects(scope);
    const ids = new Set<string>();
    const outside = new Set([...this.projectsSeen].filter((p) => !scope.has(p)));
    for (const r of this.readers)
      if (r.projectId !== undefined && !scope.has(r.projectId)) ids.add(r.id);
    for (const [id, s] of this.sessions)
      if (s.projectId !== undefined && !scope.has(s.projectId)) ids.add(id);
    for (const [id, h] of this.cache) if (!scope.has(h.session.projectId)) ids.add(id);
    for (const d of [...this.directories])
      if (d.ids.some((p) => !scope.has(p))) {
        for (const p of d.ids) if (!scope.has(p)) outside.add(p);
        d.close();
      }
    for (const p of outside) for (const id of this.inputs.projectSessions(p)) ids.add(id);
    for (const id of ids) this.forget(id);
    this.changed();
  }
  close(id: string) {
    const history = this.sessions.get(id)?.release();
    this.sessions.delete(id);
    if (this.selected === id) this.selected = undefined;
    if (history) {
      this.cache.set(id, history);
      this.trimCache();
    }
    this.changed();
  }
  private trimCache() {
    while (this.cache.size + this.sessions.size > 8 && this.cache.size) {
      const id = this.cache.keys().next().value!;
      this.cache.delete(id);
      this.inputs.forgetHistory(id);
    }
  }
  openQuickChat(parent: QuickChatParent) {
    return this.quickChats.open(parent);
  }
  open(id: string): Promise<SessionView> {
    this.connection();
    if (this.selected && this.selected !== id) this.close(this.selected);
    this.selected = id;
    return this.watch(id);
  }
  async watch(id: string): Promise<SessionView> {
    this.connection();
    check(!this.blocked.has(id), "Session access revoked");
    const prior = this.sessions.get(id);
    if (prior) {
      await prior.refresh();
      return prior;
    }

    const session = new Session(
      id,
      {
        options: this.options,
        inputs: this.inputs,
        connection: () => this.connection(),
        foreground: () => this.active,
        authorize: (row) => this.authorize(row),
        resumeRow: (h, synchronized) => this.resumeConfirmation(h, synchronized),
        pendingRead: (h) => {
          // The normal foreground read already verifies this address.
          const prior = this.confirmations.get(h);
          return () => {
            if (this.confirmations.get(h) !== prior) return false;
            this.confirmations.delete(h);
            return true;
          };
        },
        observed: (row) => {
          for (const d of this.directories) d.observed(row);
        },
        changed: () => this.changed(),
        retire: () => this.link?.wire.retireSession?.(id),
        revoke: (id) => this.revoke(id),
        evict: (id) => this.sessions.get(id)?.limit(),
        replaced: (id) => {
          this.invalidate(id);
        },
      },
      this.cache.get(id),
    );
    this.cache.delete(id);
    this.sessions.set(id, session);
    this.trimCache();
    await session.start();
    check(this.sessions.get(id) === session);
    return session;
  }
  /** An explicitly refreshed, uncached view. No stream slot, selection,
   * optimistic inputs, or mutable scroll anchor shared with a live watch. */
  inspect(id: string, projectId: string): { view: SessionView; close(): void } {
    this.connection();
    this.inScope(projectId);
    check(!this.blocked.has(id) && !this.hidden.has(id) && !this.deniedProjects.has(projectId));
    const reader = new Session(
      id,
      {
        options: this.options,
        connection: () => this.connection(),
        foreground: () => true,
        authorize: (row) => {
          check(!this.hidden.has(id));
          this.authorize(row);
        },
        changed: () => this.changed(),
        revoke: (id) => this.revoke(id),
        retire: () => {
          if (!this.sessions.has(id) && ![...this.readers].some((r) => r !== reader && r.id === id))
            this.link?.wire.retireSession?.(id);
        },
        pendingRead: () => () => true,
        observed: () => {},
        replaced: () => {},
        resumeRow: () => {},
        evict: () => {},
      },
      undefined,
      projectId,
    );
    this.readers.add(reader);
    return {
      view: reader,
      close: () => {
        if (this.readers.delete(reader)) reader.release();
      },
    };
  }
  observeQueue(sessionId: string, notify: () => void) {
    const group = this.queueListeners.get(sessionId) ?? new Set();
    this.queueListeners.set(sessionId, group);
    group.add(notify);
    // Read-only reconciliation also covers links without directory push.
    let cancel: () => void;
    const tick = () => {
      cancel = this.options.clock.schedule(5000, tick);
      if (this.active && this.link) notify();
    };
    cancel = this.options.clock.schedule(5000, tick);
    return () => {
      cancel();
      group.delete(notify);
      if (!group.size) this.queueListeners.delete(sessionId);
    };
  }
  /** Directory updates after which the record of this lead's team can read differently. */
  observeTeam(lead: SessionDirectoryEntry, notify: () => void) {
    const listen = (change: SessionDirectoryEntry | undefined) => {
      if (change?.sessionId !== lead.sessionId) {
        // A member came or went. Its ordinary activity says nothing about the team.
        const hidden = this.teamRuns.get(lead)?.members.some((m) => m.state === "unavailable");
        if (change && (!hidden || change.team?.id !== lead.team?.id)) return;
      }
      notify();
    };
    this.teamListeners.add(listen);
    let cancel: () => void;
    const tick = () => {
      cancel = this.options.clock.schedule(5000, tick);
      if (this.active && this.link && !this.link.push(true)) notify();
    };
    cancel = this.options.clock.schedule(5000, tick);
    return () => {
      cancel();
      this.teamListeners.delete(listen);
    };
  }
  /** Only a live work Session can offer writer recovery. CLI rooms have
   * their own observe/control flow. An absent live link clears a stale open. */
  occupiedSession(id: string | undefined) {
    const state = this.current?.state;
    const row = state?.session;
    if (
      !row ||
      row.sessionId !== id ||
      row.source.origin === "cli-room" ||
      row.archivedAt !== undefined ||
      row.parentSessionId
    )
      return;
    return (state.status ? state.status.link : row.link) === "occupied" ? row : undefined;
  }

  async resolveWriter(source: SessionDirectoryEntry, action: "retry" | "fork") {
    const c = this.connection();
    const { hostId, sessionId, createdAt } = source;
    check(
      hostId === c.hostId &&
        !this.isRevoked(sessionId) &&
        this.occupiedSession(sessionId)?.createdAt === createdAt &&
        c.has("session-v2/sessions/updateSettings"),
    );
    const result = await c.wire.request("session-v2/sessions/resolveWriter", {
      hostId,
      sessionId,
      createdAt,
      action,
      operationId: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2),
    });
    const { outcome } = result;
    check(
      c === this.link &&
        !this.isRevoked(sessionId) &&
        result.hostId === hostId &&
        result.sessionId === sessionId &&
        (outcome.kind === "failed" ||
          (outcome.kind === "forked"
            ? action === "fork" && outcome.sessionId !== sessionId
            : action === "retry")),
    );
    if (outcome.kind === "available" && this.selected === sessionId)
      await this.current?.refresh({ reopen: true });
    return outcome;
  }

  private queueDispatch = new WeakSet<Connection>();
  private queueAccess = new WeakSet<Connection>();
  private queueWait = new WeakSet<Connection>();
  /** `resend` marks an enqueue as a person sending a missing input again. */
  async queue(sessionId: string, action: QueueAction, resend = false): Promise<QueueSnapshot> {
    const c = this.connection();
    check(!this.isRevoked(sessionId) && c.has("session-v2/sessions/updateSettings"));
    const settle = this.inputs.queueing(c.hostId, sessionId, action, resend);
    const request = { hostId: c.hostId, sessionId, action };
    // Probe on a read only. Never repeat a mutation against an older Host.
    let result: QueueSnapshot;
    try {
      result = await c.wire.request("session-v2/sessions/queue", {
        ...request,
        ...((action.kind === "read" || this.queueDispatch.has(c)) && { dispatchInfo: 1 as const }),
        ...((action.kind === "read" || this.queueAccess.has(c)) && { accessInfo: 1 as const }),
        ...((action.kind === "read" || this.queueWait.has(c)) && { waitInfo: 1 as const }),
      });
    } catch (error) {
      if (
        action.kind !== "read" ||
        c !== this.link ||
        (error as { code?: number })?.code !== -32602
      )
        throw error;
      // What each older Host knew, newest first.
      const known = [{ dispatchInfo: 1, accessInfo: 1 }, { accessInfo: 1 }, {}] as const;
      for (let n = 0; ; n++) {
        try {
          result = await c.wire.request("session-v2/sessions/queue", { ...request, ...known[n] });
          break;
        } catch (legacy) {
          if (
            n === known.length - 1 ||
            c !== this.link ||
            (legacy as { code?: number })?.code !== -32602
          )
            throw legacy;
        }
      }
    }
    if (result.dispatchInfo === 1) this.queueDispatch.add(c);
    if (result.accessInfo === 1) this.queueAccess.add(c);
    if (result.waitInfo === 1) this.queueWait.add(c);
    check(
      c === this.link &&
        !this.isRevoked(sessionId) &&
        result.hostId === c.hostId &&
        result.sessionId === sessionId,
      "Queue binding changed",
    );
    settle(result);
    return result;
  }
  /** Binding-dependent reads are intentionally independent of model discovery. */
  async runtimeCapabilities(
    request: Omit<SessionV3Params<"session-v2/sessions/runtimeCapabilities">, "hostId">,
  ): Promise<SessionV3Result<"session-v2/sessions/runtimeCapabilities">["capabilities"]> {
    const c = this.connection();
    const current = () => {
      check(c === this.link, "Session binding changed");
      if ("sessionId" in request.target) check(!this.blocked.has(request.target.sessionId));
      if ("projectId" in request.target) check(!this.deniedProjects.has(request.target.projectId));
    };
    current();
    const result = await c.wire.request("session-v2/sessions/runtimeCapabilities", {
      ...request,
      hostId: c.hostId,
    });
    current();
    check(result.hostId === c.hostId, "Wrong capability owner");
    return result.capabilities;
  }

  async control(
    sessionId: string,
    action: SessionV3Params<"session-v2/sessions/control">["action"],
  ): Promise<SessionV3Result<"session-v2/sessions/control">> {
    const c = this.connection();
    check(!this.blocked.has(sessionId));
    const reply = await c.wire.request("session-v2/sessions/control", {
      hostId: c.hostId,
      sessionId,
      action,
    });
    check(c === this.link && !this.blocked.has(sessionId), "Session binding changed");
    if ("turnId" in reply)
      check(
        action.kind === "append" && reply.turnId === action.expectedRunId,
        "Unexpected append turn",
      );
    return reply;
  }

  /** What became of an answer that got no reply, or of a request that disappeared. */
  async decision(
    sessionId: string,
    request: Parameters<typeof readDecision>[1],
  ): Promise<DecisionState> {
    const c = this.connection();
    const view = this.sessions.get(sessionId);
    check(view && !this.blocked.has(sessionId), "Session is not open");
    const result = await readDecision(view, request);
    check(c === this.link && this.sessions.get(sessionId) === view, "Session binding changed");
    return result;
  }

  /** Stop the turn on screen, or the one this window's accepted input started. */
  async stopTurn(sessionId: string, acceptedTurnId?: string): Promise<StopOutcome> {
    const view = this.current;
    const target = sessionStopTarget(
      sessionId,
      this.selectedSessionId,
      view?.state.turns.at(-1),
      acceptedTurnId,
    );
    if (!target) {
      if (view && this.selectedSessionId === sessionId) void view.refresh().catch(() => {});
      return "stale";
    }
    return stopOutcome(
      await this.control(sessionId, { kind: "stop", expectedRunId: target.expectedRunId }),
    );
  }

  /**
   * A bounded excerpt for a visible directory row. Never opens a Session,
   * selects a thread, expands an item or retains text beyond the normal cache.
   * A cached answer is a reading aid, never evidence of current run state.
   */
  cachedReplyExcerpt(row: SessionDirectoryEntry): string | undefined {
    const { sessionId, projectId } = row;
    if (
      this.link?.hostId !== row.hostId ||
      this.blocked.has(sessionId) ||
      this.hidden.has(sessionId) ||
      this.deniedProjects.has(projectId) ||
      (this.scope && !this.scope.has(projectId)) ||
      row.archivedAt !== undefined ||
      row.parentSessionId
    )
      return;
    const history = this.snapshot(sessionId);
    if (
      !history ||
      history.edges.asc ||
      history.session.projectId !== projectId ||
      history.session.createdAt !== row.createdAt ||
      history.session.archivedAt !== undefined ||
      history.session.parentSessionId
    )
      return;
    let last: SessionTurn | undefined;
    for (const turn of history.turns.values()) {
      if (!last || turnOrder(turn, last) > 0) last = turn;
    }
    if (!last?.finalAgentItemId || last.status !== "completed") return;
    const item = history.items.get(address({ turnId: last.turnId, itemId: last.finalAgentItemId }));
    if (item?.type !== "agentMessage" || item.parentItemId || item.status !== "completed") return;
    return chatReplyExcerpt(item.text.text);
  }

  /** Whether this Session was revoked on the current binding. */
  /** Temporary directory loss is distinct from an explicit access revocation. */
  isDelisted(id: string) {
    return this.hidden.has(id) && !this.blocked.has(id);
  }
  isRevoked(id: string) {
    return this.blocked.has(id);
  }
  /** An optional directory extension. Old v3 Hosts keep their original
   * handshake and may refuse the extension without losing the Session. */
  private async readBots<T>(
    projectId: string,
    sessionId: string | undefined,
    read: (
      request: (
        params:
          | { kind: "catalog"; offset: number; revision?: string }
          | { kind: "run"; sessionId: string; before?: string }
          | { kind: "group"; sessionId: string; relayFor?: { teamId: string; sessionId: string } },
      ) => Promise<SessionV3Result<"session-v2/sessions/bots">>,
    ) => Promise<T>,
  ): Promise<T> {
    const c = this.connection();
    const scope = { projectId, sessionId };
    const current = () => {
      this.inScope(projectId);
      check(this.botReads.has(scope) && c === this.link && !this.deniedProjects.has(projectId));
      if (sessionId) check(!this.blocked.has(sessionId) && !this.hidden.has(sessionId));
    };
    check(c.has("session-v2/sessions/list"), "Unavailable directory");
    this.botReads.add(scope);
    try {
      const value = await read(async (query) => {
        current();
        const result = await c.wire.request("session-v2/sessions/bots", {
          ...query,
          hostId: c.hostId,
          projectId,
        });
        current();
        check(result.hostId === c.hostId && result.projectId === projectId, "Wrong Bot directory");
        return result;
      });
      current();
      return value;
    } finally {
      this.botReads.delete(scope);
    }
  }
  botCatalog(projectId: string): Promise<BotCatalog> {
    return this.readBots(projectId, undefined, async (request) => {
      const catalog: BotCatalog = { contacts: [], teams: [] };
      let offset = 0;
      let revision: string | undefined;
      for (;;) {
        const page = await request({ kind: "catalog", offset, ...(revision && { revision }) });
        check(
          page.kind === "catalog" && (!revision || page.revision === revision),
          "Bot directory changed",
        );
        revision = page.revision;
        catalog.contacts.push(...page.contacts);
        catalog.teams.push(...page.teams);
        if (page.next === undefined) break;
        check(
          page.next > offset &&
            page.next <= 100_000 &&
            page.next === offset + Math.max(page.contacts.length, page.teams.length),
          "Invalid Bot directory cursor",
        );
        offset = page.next;
      }
      const names = new Set(catalog.contacts.map((c) => c.name));
      check(
        names.size === catalog.contacts.length &&
          new Set(catalog.teams.map((t) => t.id)).size === catalog.teams.length &&
          catalog.teams.every(
            (team) =>
              team.members.includes(team.lead) &&
              team.members.length === new Set(team.members).size &&
              team.members.every((id) => names.has(id)),
          ),
        "Invalid Bot directory",
      );
      return catalog;
    });
  }
  botGroup(row: SessionDirectoryEntry, relay?: SessionDirectoryEntry) {
    const { projectId, sessionId, team, hostId } = row;
    check(
      hostId === this.connection().hostId &&
        team?.role === "lead" &&
        !row.parentSessionId &&
        row.archivedAt === undefined,
      "Invalid group",
    );
    return this.readBots(projectId, sessionId, async (request) => {
      if (relay)
        check(
          this.selectedSessionId === sessionId &&
            relay.team?.id === team.id &&
            relay.team.role === "member" &&
            relay.projectId === projectId &&
            relay.hostId === hostId &&
            !relay.parentSessionId &&
            relay.archivedAt === undefined &&
            !this.isRevoked(relay.sessionId),
          "Invalid member request",
        );
      const result = await request({
        kind: "group",
        sessionId,
        ...(relay && { relayFor: { teamId: team.id, sessionId: relay.sessionId } }),
      });
      check(
        result.kind === "group" && result.sessionId === sessionId && result.teamId === team.id,
        "Wrong group",
      );
      return result;
    });
  }
  /** The last answer of `teamRun` on this access binding. Undefined before the first one. */
  knownTeamRun(row: SessionDirectoryEntry): KnownTeamRun {
    return this.teamRuns.get(row);
  }
  /**
   * The Host's record of this lead's team. Null when it has none, or is too old
   * to keep one. `before` is a prior answer's cursor and reads older orders.
   */
  async teamRun(row: SessionDirectoryEntry, before?: string): Promise<TeamRunView | null> {
    const c = this.connection();
    const { projectId, sessionId, team, hostId } = row;
    check(
      hostId === c.hostId &&
        team?.role === "lead" &&
        !row.parentSessionId &&
        row.archivedAt === undefined,
      "Invalid team",
    );
    const run = await this.readBots(projectId, sessionId, async (request) => {
      try {
        const result = await request({ kind: "run", sessionId, ...(before && { before }) });
        check(
          result.kind === "run" && result.sessionId === sessionId && result.teamId === team.id,
          "Wrong team",
        );
        this.teamHosts.add(c);
        return result.run;
      } catch (error) {
        if (c === this.link && code(error) === -32010) {
          this.retireBots((read) => read.sessionId === sessionId);
          this.changed();
        }
        // An older Host refuses the unknown kind as invalid, or the whole method.
        const old = code(error) === -32602 || code(error) === -32601;
        if (old && !before && !this.teamHosts.has(c)) return null;
        throw error;
      }
    });
    if (!before && this.teamRuns.set(row, run)) this.changed();
    return run;
  }
  async projects() {
    const c = this.connection();
    const result = await c.rpc("session-v2/projects/list", { hostId: c.hostId });
    check(this.link === c && result.hostId === c.hostId);
    return result.projects;
  }
  /** Acquire synchronously so a caller can release even an outstanding first list. */
  createDirectory(projects: string[], options: DirectoryOptions = {}): DirectoryView {
    this.connection();
    for (const p of projects) this.inScope(p);
    for (const p of projects) this.projectsSeen.add(p);
    const view = new Directory(
      {
        connection: () => this.connection(),
        changed: () => this.changed(),
        row: (r) => this.row(r),
        blocked: this.blocked,
        denied: (id) => this.deniedProjects.has(id),
        deny: (id) => this.denyProject(id),
        granted: (id) => void this.deniedProjects.delete(id),
        removed: (id) => this.removed(id),
        peers: () => this.directories,
        snapshot: (id) => this.snapshot(id)?.session,
        project: (id) => this.sessions.get(id)?.projectId ?? this.cache.get(id)?.session.projectId,
        forget: (d) => this.directories.delete(d),
        subscribed: () => {
          for (const notify of [...this.teamListeners]) notify(undefined);
        },
      },
      [...projects],
      options,
    );
    this.directories.add(view);
    return view;
  }
  async directory(projects: string[], options: DirectoryOptions = {}): Promise<DirectoryView> {
    const view = this.createDirectory(projects, options);
    try {
      await view.refresh();
      return view;
    } catch (e) {
      view.close();
      throw e;
    }
  }
  private row(r: SessionDirectoryEntry) {
    this.authorize(r);
    const snapshot = this.snapshot(r.sessionId);
    if (snapshot?.session.projectId === r.projectId) this.confirmations.delete(snapshot);
    this.sessions.get(r.sessionId)?.updateRow(r);
    const h = this.cache.get(r.sessionId);
    if (h && h.session.projectId === r.projectId) h.session = r;
  }
  private snapshot(id: string) {
    return this.sessions.get(id)?.snapshot ?? this.cache.get(id);
  }
  // Without a project-versioned row, a successful write may equally be
  // the replay of a much older operation. Verify only a conflicting row.
  private async confirmWrite(
    c: Connection,
    id: string,
    token: symbol,
    result: SessionV3Result<Write>,
  ) {
    const h = this.snapshot(id);
    if (!h) {
      this.sessions.get(id)?.written();
      return;
    }
    const row = h.session;
    const candidate =
      "session" in result
        ? result.session
        : { ...row, settings: result.settings, effective: result.effective };
    check(candidate.projectId === row.projectId);
    if (!this.confirmations.has(h) && JSON.stringify(candidate) === JSON.stringify(row)) return;
    await this.checkRow(c, h, token);
  }
  // A barrier proves that the new subscription caught up, but carries
  // no session row. Claim a pending check once per active generation.
  private resumeConfirmation(h: History, synchronized = false) {
    const pending = this.confirmations.get(h);
    if (!pending || pending.row !== h.session || !this.link) return;
    if (!synchronized && !pending.settled) return;
    const id = h.session.sessionId;
    const s = this.sessions.get(id);
    if (!s?.subscribed || s.snapshot !== h || s.rowScope === pending.scope) return;
    void this.checkRow(this.link, h).then(() => this.changed());
  }
  private async checkRow(c: Connection, h: History, token?: symbol) {
    const row = h.session,
      id = row.sessionId;
    const attempt = { row, scope: this.sessions.get(id)?.rowScope, settled: false };
    this.confirmations.set(h, attempt);
    const owns = () => {
      const current = this.sessions.get(id);
      return (
        this.link === c &&
        (!token || this.writes.has(token)) &&
        this.snapshot(id) === h &&
        current?.rowScope === attempt.scope
      );
    };
    const current = () => owns() && this.confirmations.get(h) === attempt && h.session === row;
    try {
      const checked = await readSessionRow(c, id);
      if (!current()) {
        // The old request may finish before the first barrier. Its result
        // never supplies data or authority to the replacement view.
        attempt.settled = true;
        if (this.confirmations.get(h) === attempt) this.resumeConfirmation(h);
        return;
      }
      check(
        checked.session.hostId === c.hostId &&
          checked.session.projectId === row.projectId &&
          checked.session.sessionId === id,
      );
      if (checked.incarnation !== h.incarnation) {
        this.forget(id);
        this.changed();
        return;
      }
      this.row(checked.session);
      for (const d of this.directories) d.observed(checked.session);
    } catch (e) {
      if (owns() && code(e) === -32010) {
        if (token) throw e;
        this.revoke(id);
        return;
      }
      if (!current()) return;
      // The Host already committed the write. A failed read must not
      // convert its receipt into a failed operation or seed a stale cache.
      this.cache.delete(id);
      this.sessions.get(id)?.invalidateRow();
    } finally {
      attempt.settled = true;
      if (owns() && this.confirmations.get(h) === attempt) this.confirmations.delete(h);
    }
  }
  private async write<M extends Write>(
    method: M,
    params: SessionV3Params<M>,
  ): Promise<SessionV3Result<M>> {
    const c = this.connection(),
      token = Symbol();
    check(!this.blocked.has(params.sessionId));
    this.writes.set(token, params.sessionId);
    try {
      const result = await c.rpc(method, params);
      check(this.writes.has(token));
      if ("session" in result)
        check(result.session.hostId === c.hostId && result.session.sessionId === params.sessionId);
      if ("session" in result) check(!this.deniedProjects.has(result.session.projectId));
      const handled = new Set<string>();
      await Promise.all(
        [...this.directories].map((d) => d.write(params.sessionId, result, handled)),
      );
      check(this.writes.has(token));
      if (!handled.size) await this.confirmWrite(c, params.sessionId, token, result);
      check(this.writes.has(token));
      this.changed();
      return result;
    } catch (e) {
      if (this.writes.has(token) && code(e) === -32010) this.revoke(params.sessionId);
      throw e;
    } finally {
      this.writes.delete(token);
    }
  }
  updateMeta(
    p: SessionV3Params<"session-v2/sessions/updateMeta">,
  ): Promise<SessionV3Result<"session-v2/sessions/updateMeta">> {
    return this.write("session-v2/sessions/updateMeta", p);
  }
  /** The Session's row as the Host has it now, past anything still on its way here. */
  async readRow(sessionId: string): Promise<SessionDirectoryEntry> {
    return (await this.readOpened(sessionId, 1)).session;
  }
  /** The Session's newest turns as the Host has them now, in order and without items.
   * Shows how a run ended that no view or event reported here. */
  async readNewestTurns(sessionId: string): Promise<SessionTurn[]> {
    return (await this.readOpened(sessionId, 20)).turns.reverse();
  }
  private async readOpened(sessionId: string, turns: number) {
    const c = this.connection();
    check(!this.isRevoked(sessionId));
    const opened = await readSessionRow(c, sessionId, turns);
    const { session } = opened;
    check(
      c === this.link &&
        !this.isRevoked(sessionId) &&
        session.hostId === c.hostId &&
        session.sessionId === sessionId,
    );
    return opened;
  }
  updateSettings(
    p: SessionV3Params<"session-v2/sessions/updateSettings">,
  ): Promise<SessionV3Result<"session-v2/sessions/updateSettings">> {
    return this.write("session-v2/sessions/updateSettings", p);
  }
  localInputs(sessionId: string, projectId: string) {
    return this.inputs.visible(sessionId, [], projectId);
  }
  retryInput(key: SessionInputKey): SessionInput | undefined {
    if (this.hello?.hostId === key.hostId && !this.blocked.has(key.sessionId))
      return this.inputs.retry(key);
  }
  /** The person took back a message the Host has no record of. */
  withdrawInput(key: SessionInputKey): boolean {
    return this.inputs.withdraw(key);
  }
  stageInput(p: SessionInput) {
    this.inScope(p.projectId);
    this.projectsSeen.add(p.projectId);
    check(
      this.connection().hostId === p.hostId &&
        !this.blocked.has(p.sessionId) &&
        !this.deniedProjects.has(p.projectId) &&
        !this.hidden.has(p.sessionId),
    );
    const h = this.snapshot(p.sessionId);
    check(!h || h.session.projectId === p.projectId);
    return this.inputs.stage(p, () => this.delivered(p));
  }
  private delivered(p: SessionInput) {
    const known = this.sessions.get(p.sessionId)?.state.items ?? [
      ...(this.cache.get(p.sessionId)?.items.values() ?? []),
    ];
    return known.some((i) => i.type === "userMessage" && i.clientMessageId === p.inputId);
  }
  async submitInput(
    p: SessionInput,
    options?: { previouslyPosted: boolean; resend?: boolean },
  ): Promise<SessionV3Result<"session-v2/sessions/submitInput">> {
    this.inScope(p.projectId);
    this.projectsSeen.add(p.projectId);
    check(
      !this.blocked.has(p.sessionId) &&
        !this.deniedProjects.has(p.projectId) &&
        !this.hidden.has(p.sessionId),
    );
    // Reload the tail independently of the write. A failed read cannot
    // change the input receipt or cause a second submission.
    const result = this.inputs.submit(
      p,
      () => this.delivered(p),
      !!options?.previouslyPosted,
      options?.resend,
    );
    void this.sessions
      .get(p.sessionId)
      ?.latest()
      .catch(() => {});
    return result;
  }
  /** Consult the verified receipt already reconciled on this binding, without another RPC. */
  knownInputReceipt(p: SessionV3Params<"session-v2/sessions/getInputReceipt">) {
    if (
      !this.link ||
      this.link.hello.hostId !== p.hostId ||
      this.blocked.has(p.sessionId) ||
      this.deniedProjects.has(p.projectId) ||
      this.hidden.has(p.sessionId)
    )
      return;
    this.inScope(p.projectId);
    return this.inputs.known(p);
  }
  async getInputReceipt(
    p: SessionV3Params<"session-v2/sessions/getInputReceipt">,
  ): Promise<SessionV3Result<"session-v2/sessions/getInputReceipt">> {
    this.inScope(p.projectId);
    this.projectsSeen.add(p.projectId);
    check(
      !this.blocked.has(p.sessionId) &&
        !this.deniedProjects.has(p.projectId) &&
        !this.hidden.has(p.sessionId),
    );
    return this.inputs.lookup(p);
  }
}
export { connectLocalSession, type LocalSession } from "./local.js";
export { RoomRecovery, type WriterCheck } from "./room-recovery.js";
export { SessionRooms, invokeRoomQueueControl } from "./room-queue.js";
export { approvalDetails, approvalText, type ApprovalDetails } from "./approval-details.js";
