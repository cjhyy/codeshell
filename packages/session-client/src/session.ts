import type { SessionItem, SessionTurn, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import {
  bytes,
  check,
  code,
  type Connection,
  type Notice,
  type Opened,
  type Options,
  type Status,
  type ClientOptions,
} from "./protocol.js";
import {
  History,
  emptyBatch,
  address,
  visibleItems,
  type ChangeSet,
  type Direction,
  type TurnRequest,
  turnOrder,
} from "./history.js";
import { checkImage, imageRequest } from "./images.js";
import { Overlay } from "./live.js";
import type { Inputs, OptimisticInput } from "./inputs.js";
import type { SubAgentItem, SubAgentList } from "./sub-agents.js";

type Read = Options<"session-v2/items/read">;
type Detail = SessionV3Result<"session-v2/items/read">;
type Address = { turnId: string; itemId: string };
type Owner = {
  options: ClientOptions;
  inputs?: Inputs;
  connection(): Connection;
  foreground(): boolean;
  authorize(row: Opened["session"]): void;
  observed(row: Opened["session"]): void;
  resumeRow(history: History, synchronized: boolean): void;
  pendingRead(history: History): () => boolean;
  changed(): void;
  retire(): void;
  revoke(id: string): void;
  evict(id: string): void;
  replaced(id: string): void;
};
export type SessionState = ChangeSet & {
  phase: "empty" | "loading" | "failed" | "unpublished" | "ready";
  error?: unknown;
  session?: Opened["session"];
  incarnation?: string;
  watermark?: number;
  status?: Status;
  pending?: Opened["pending"];
  syncing: boolean;
  expanded: string[];
  olderCursor?: string;
  newerCursor?: string;
  hasOlder: boolean;
  hasNewer: boolean;
  evicted: boolean;
  anchor?: Address | { turnId: string };
  visibleItems: SessionItem[];
  optimistic: OptimisticInput[];
  suppressed: ReadonlyMap<string, number>;
};
export type SessionView = Pick<
  Session,
  | "id"
  | "state"
  | "newestTurns"
  | "listTurns"
  | "latest"
  | "older"
  | "newer"
  | "listItems"
  | "subAgents"
  | "readItems"
  | "expand"
  | "collapse"
  | "setAnchor"
  | "action"
  | "refresh"
  | "readRange"
>;

export function readSessionRow(c: Connection, sessionId: string, limit = 1): Promise<Opened> {
  return c.rpc("session-v2/sessions/open", {
    hostId: c.hostId,
    sessionId,
    initialTurnsPage: { itemsView: "notLoaded", limit },
  });
}

/** Wait before a failed view reads again by itself. The last value repeats. */
const RECOVERY_DELAYS = [2000, 5000, 15_000, 30_000];
/** Bounds what one tap can read; a turn has far fewer items than this many pages hold. */
const MAX_TURN_PAGES = 50;
/** The same for a Host that cannot list sub-agents alone: a live list reads them again and again. */
const MAX_MIXED_PAGES = 5;
/** Connections whose Host cannot list sub-agents alone. */
const unfiltered = new WeakSet<Connection>();
/** Asking again cannot help: access is gone, the request is invalid, or the page is too large. */
const PERMANENT = [-32010, -32602, -32023];

type Opening = { row?: Opened["session"]; written?: boolean };

export class Session {
  private opening?: Opening;
  private staleRow = false;
  private generation = 0;
  rowScope = Symbol();
  private stop?: () => void;
  private cancel?: () => void;
  private overlay = new Overlay();
  // What the last completed read showed. A reconnect, a renewed grant or a
  // replaced stream keeps showing it until the next read takes its place.
  // Display only: nothing here can be answered, paged or written to.
  private held?: { history: History; overlay: Overlay };
  private pending?: Opened["pending"];
  private status?: Status;
  // A copied card is valid only for the waiter set that presented it.
  private cards = new WeakMap<SessionItem, { source: SessionItem; pending: Opened["pending"] }>();
  private error?: unknown;
  private busy = false;
  private closed = false;
  private polling = false;
  private limited = false;
  private restarts = 0;
  private recoveries = 0;
  private expanded = new Set<string>();
  private repairing?: Promise<void>;
  private queue: Notice[] = [];
  private history?: History;
  // Retain the identity fence even when a reset invalidates all visible rows
  // and the replacement open has to be retried.
  private previousIncarnation?: string;
  private mobile: boolean;
  constructor(
    readonly id: string,
    private owner: Owner,
    history?: History,
    private readonly inspectionProject?: string,
  ) {
    this.history = history;
    this.previousIncarnation = history?.incarnation;
    this.project = history?.session.projectId ?? inspectionProject;
    this.mobile = owner.options.profile === "mobile";
  }
  private project?: string;
  get projectId() {
    return this.history?.session.projectId ?? this.project;
  }
  private observeInputs(items: SessionItem[]) {
    this.owner.inputs?.observe(this.id, items, this.projectId);
  }
  get state(): SessionState {
    const h = this.history ?? this.held?.history;
    const overlay = this.held?.overlay ?? this.overlay;
    const view = h?.view(overlay.batch, overlay.live) ?? emptyBatch();
    const pending = this.pending;
    if (pending)
      view.items = view.items.map((source) => {
        if (source.type !== "approval" && source.type !== "question") return source;
        const item = { ...source };
        this.cards.set(item, { source, pending });
        return item;
      });
    return {
      ...view,
      visibleItems: this.mobile ? visibleItems(view, this.full) : view.items,
      phase:
        this.error !== undefined
          ? "failed"
          : h
            ? view.turns.length || view.items.length
              ? "ready"
              : h.watermark === 0
                ? "unpublished"
                : "empty"
            : this.busy
              ? "loading"
              : "empty",
      syncing: this.busy,
      error: this.error,
      session: h?.session,
      incarnation: h?.incarnation,
      watermark: h?.watermark,
      status: this.status,
      pending: this.pending,
      expanded: [...this.expanded],
      anchor: h?.anchor,
      olderCursor: h?.olderCursor,
      newerCursor: h?.newerCursor,
      hasOlder: !!h?.edges.desc,
      hasNewer: !!h?.edges.asc,
      evicted: !!h?.evicted,
      optimistic: this.closed
        ? []
        : (this.owner.inputs?.visible(this.id, view.items, this.projectId) ?? []),
      suppressed: new Map(overlay.suppressed),
    };
  }
  /** The loaded turns in order, without building any item, for observers that
   * only follow runs. Undefined while they may not include the newest one. */
  get newestTurns(): readonly SessionTurn[] | undefined {
    const h = this.history ?? this.held?.history;
    if (!h || this.busy || this.error !== undefined || h.edges.asc) return;
    return h.turnView((this.held?.overlay ?? this.overlay).batch);
  }
  action(card: SessionItem) {
    if (this.inspectionProject) return;
    const binding = this.cards.get(card);
    if (
      !binding ||
      !this.pending ||
      binding.pending !== this.pending ||
      !this.owner.foreground() ||
      this.closed
    )
      return;
    const item = binding.source;
    if (
      item.completedAt !== undefined ||
      !this.history?.view(this.overlay.batch, this.overlay.live).items.includes(item)
    )
      return;
    const choices =
      item.type === "approval" && item.status === "waiting" && !item.decision
        ? this.pending.approvals
        : item.type === "question" &&
            !item.outcome &&
            (item.asynchronous
              ? item.status === "waiting" && !!item.requestId
              : item.status === "inProgress" && !!item.toolCallId && !item.requestId)
          ? this.pending.questions
          : [];
    return choices.find(
      (p) =>
        p.turnId === item.turnId &&
        p.itemId === item.itemId &&
        (!("requestId" in item) || item.requestId === undefined || p.requestId === item.requestId),
    );
  }
  private full = (id: string) => !this.mobile || this.expanded.has(id);
  private current = (generation: number) => !this.closed && generation === this.generation;
  private address(c: Connection) {
    return { hostId: c.hostId, sessionId: this.id };
  }
  private checkpoint() {
    const generation = this.generation;
    const h = this.history;
    check(!this.closed && h);
    const revision = h.revision;
    return {
      c: this.owner.connection(),
      h,
      authority: () => check(this.current(generation) && h === this.history),
      guard: () => check(this.current(generation) && h === this.history && h.revision === revision),
    };
  }
  private retire() {
    this.opening = undefined;
    this.cards = new WeakMap();
    this.generation++;
    this.rowScope = Symbol();
    this.owner.retire();
    this.stop?.();
    this.stop = undefined;
    this.cancel?.();
    this.cancel = undefined;
    if (this.history && !this.held && !this.inspectionProject)
      this.held = { history: this.history, overlay: this.overlay };
    this.overlay = new Overlay();
    this.queue = [];
    this.repairing = undefined;
    this.pending = undefined;
    this.status = undefined;
    this.busy = false;
    this.polling = false;
  }
  disconnect() {
    this.retire();
    this.limited = false;
    this.restarts = 0;
    this.recoveries = 0;
  }
  release() {
    this.retire();
    this.closed = true;
    this.held = undefined;
    this.expanded.clear();
    const h = this.history;
    this.history = undefined;
    if (!h && this.previousIncarnation) this.owner.replaced(this.id);
    return this.staleRow ? undefined : h;
  }
  invalidateRow() {
    this.staleRow = true;
  }
  get subscribed() {
    return !!this.stop;
  }
  get snapshot() {
    return this.history;
  }
  written() {
    if (this.opening) this.opening.written = true;
  }
  updateRow(row: Opened["session"]) {
    if (this.opening) this.opening.row = row;
    if (this.history && this.history.session.projectId === row.projectId) {
      this.staleRow = false;
      this.history.session = row;
    }
  }
  foreground(active: boolean) {
    if (!active) {
      if (this.polling) this.retire();
      this.pending = undefined;
      this.status = undefined;
    } else this.restart();
  }
  limit() {
    if (this.limited) return;
    this.limited = true;
    this.restart();
  }
  private fail(err: unknown) {
    this.retire();
    if (code(err) === -32010) this.owner.revoke(this.id);
    else {
      // The Host answered: a stream it no longer serves is not a fallback.
      // A request that never got an answer says nothing about the content.
      if (!this.history && code(err) !== undefined) this.held = undefined;
      this.error = err;
      this.recoverLater(err);
      this.owner.changed();
    }
  }
  /** Most failures pass: the Host was busy or restarting. Read again without
   * being asked, and keep showing the failure until a read succeeds. */
  private recoverLater(err: unknown) {
    if (
      this.closed ||
      this.inspectionProject ||
      !this.owner.foreground() ||
      PERMANENT.includes(code(err) as number)
    )
      return;
    const delay = RECOVERY_DELAYS[Math.min(this.recoveries++, RECOVERY_DELAYS.length - 1)]!;
    const gen = this.generation;
    this.cancel = this.owner.options.clock.schedule(delay, () => {
      if (!this.current(gen) || !this.owner.foreground()) return;
      this.restarts = 0;
      void this.start(false, undefined, undefined, true).catch(() => {
        /* state exposes the failure */
      });
    });
  }
  private restart(reopen = false, fault = false) {
    if (this.closed) return;
    if (fault && ++this.restarts > 2) {
      this.fail(Error("Repeated Session stream reset"));
      return;
    }
    void this.start(reopen).catch(() => {
      /* state exposes the failure */
    });
  }
  resync() {
    this.restart(false, true);
  }
  refresh(options?: { reopen?: boolean; retryWhile?: () => boolean }) {
    this.restarts = 0;
    this.recoveries = 0;
    return this.start(options?.reopen, undefined, options?.retryWhile);
  }
  async start(reopen = false, expanding?: string, retryWhile?: () => boolean, recovering = false) {
    check(!this.closed);
    const c = this.owner.connection();
    this.retire();
    const gen = this.generation;
    // Publication can invalidate the first page or subscription snapshot.
    // Share one budget across this watch. A refused offer has already closed
    // its listener, so only repeat the failed read at the committed watermark.
    const delays = [50, 100, 200];
    const read = async <T>(request: () => Promise<T>): Promise<T> => {
      for (;;) {
        try {
          return await request();
        } catch (error) {
          if (!this.current(gen) || this.inspectionProject || code(error) !== -32012) throw error;
          const delay = delays.shift();
          if (!delay || retryWhile?.() === false) throw error;
          await new Promise<void>((resolve) => {
            const cancel = this.owner.options.clock.schedule(delay, resolve);
            this.cancel = () => {
              cancel();
              resolve();
            };
          });
          check(this.current(gen));
          this.cancel = undefined;
          if (retryWhile?.() === false) throw error;
        }
      }
    };
    this.busy = true;
    if (!recovering) this.error = undefined;
    this.owner.changed();
    try {
      const push = c.push() && !this.limited;
      let opened = false;
      for (let attempt = 0; ; attempt++) {
        check(this.current(gen));
        try {
          let pending: ReturnType<Session["prefetchPending"]> | undefined;
          if (!this.history || reopen || !c.has("session-v2/sessions/changes")) {
            await read(() => this.open(c, gen, expanding, !!this.inspectionProject && !reopen));
            opened = true;
          } else {
            // A transport restore reports its first failed changes read.
            // An explicitly bound refresh can wait while its selection holds.
            const recover = () => this.recover(c, gen);
            const changes = retryWhile ? read(recover) : recover();
            if (this.mobile && !push && !this.inspectionProject && this.owner.foreground())
              pending = this.prefetchPending(c, gen);
            if (!(await changes)) {
              reopen = true;
              continue;
            }
          }
          check(this.current(gen));
          if (push && !opened && this.staleRow) {
            await read(() => this.readPending(c, gen));
            check(this.current(gen));
          }
          if (this.inspectionProject) {
            if (!opened) await this.readPending(c, gen);
          } else if (push) await read(() => this.subscribe(c, gen));
          else {
            this.polling = true;
            if (!opened && this.owner.foreground())
              await read(() => {
                const first = pending;
                pending = undefined; // A busy response needs a new request on retry.
                return this.readPending(c, gen, first);
              });
            this.schedule(gen);
          }
          break;
        } catch (err) {
          if (!this.current(gen) || code(err) !== -32021 || attempt >= 1) throw err;
          reopen = true;
        }
      }
      if (this.current(gen)) {
        // A gap in the same offer retires gen. Its initial barrier alone
        // cannot reset the retry budget.
        this.restarts = 0;
        this.recoveries = 0;
        this.error = undefined;
        this.busy = false;
        this.held = undefined;
        this.owner.changed();
        this.readOpenSteps();
      }
    } catch (err) {
      if (this.current(gen)) this.fail(err);
      throw err;
    }
  }
  private async open(c: Connection, gen: number, expanding?: string, retain = false) {
    const old = this.history ?? this.held?.history;
    // An expired stream is not a fallback if the new open fails.
    if (!retain) this.history = undefined;
    this.pending = undefined;
    this.owner.changed();
    check(this.current(gen));
    const initialTurnsPage = {
      itemsView: this.mobile ? ("summary" as const) : ("full" as const),
      limit: Math.min(this.mobile ? 20 : 10, c.hello.capabilities.maxTurnsPage),
    };
    const opening: Opening = {};
    this.opening = opening;
    const answer = await c.rpc("session-v2/sessions/open", {
      ...this.address(c),
      initialTurnsPage,
    });
    check(
      this.current(gen) &&
        answer.session.sessionId === this.id &&
        answer.session.hostId === c.hostId,
    );
    this.checkInspection(answer.session);
    this.owner.authorize(answer.session);
    this.project = answer.session.projectId;
    const raced = opening.row;
    let row = answer.session;
    if (
      opening.written ||
      (raced?.projectId === row.projectId && JSON.stringify(raced) !== JSON.stringify(row))
    ) {
      // The open may lie on either side of an update. Read just this
      // address after both deliveries, retaining the original history,
      // subscription barrier and waiters.
      const checked = await readSessionRow(c, this.id);
      check(
        this.current(gen) &&
          checked.session.hostId === c.hostId &&
          checked.session.sessionId === this.id &&
          checked.session.projectId === row.projectId,
      );
      if (checked.incarnation !== answer.incarnation)
        throw Object.assign(Error("Stream changed"), { code: -32021 });
      row =
        opening.row && opening.row !== raced && opening.row.projectId === row.projectId
          ? opening.row
          : checked.session;
    }
    this.opening = undefined;
    const h = new History({ ...answer, session: row }, this.owner.options);
    if (this.previousIncarnation && this.previousIncarnation !== answer.incarnation) {
      this.expanded.clear();
      this.owner.replaced(this.id);
    } else if (old?.anchor) {
      h.anchor = old.anchor;
    }
    this.history = h;
    this.staleRow = false;
    this.owner.observed(row);
    this.previousIncarnation = h.incarnation;
    this.pending = this.owner.foreground() ? answer.pending : undefined;
    this.observeInputs([...h.items.values()]);
    this.owner.changed();
    if (h.anchor && !h.turns.has(h.anchor.turnId))
      await this.restoreAnchor(c, h, gen, old?.origins.get(h.anchor.turnId));
    if (this.mobile && c.has("session-v2/items/list")) {
      for (const id of this.expanded) {
        const turn = h.turns.get(id);
        if (!turn || turn.itemsView === "full" || id === expanding) continue;
        check(this.current(gen));
        await this.wholeTurn(id, c, h, () => check(this.current(gen)));
      }
    }
    const { turnId, itemId } = h.anchor ?? {};
    if (turnId && itemId && !h.items.has(address({ turnId, itemId })) && this.full(turnId)) {
      check(this.current(gen));
      const answer = await c.rpc("session-v2/items/read", {
        ...this.address(c),
        turnId,
        itemIds: [itemId],
      });
      check(this.current(gen));
      for (const i of answer.data) if (i.turnId === turnId && i.itemId === itemId) h.putItem(i, 4);
      h.trim(turnId);
    }
  }
  private async restoreAnchor(
    c: Connection,
    h: History,
    gen: number,
    origin?: Options<"session-v2/turns/list">,
  ) {
    // Re-read the anchored page directly. A worker restart may invalidate
    // its signed cursor even when the stream identity is unchanged.
    if (origin) {
      try {
        const page = await c.rpc("session-v2/turns/list", { ...origin, ...this.address(c) });
        check(this.current(gen));
        if (page.data.some((t) => t.turnId === h.anchor?.turnId)) {
          h.ingest(page, origin, origin.sortDirection ?? "desc", "seek");
          return;
        }
      } catch (err) {
        if (!this.current(gen) || !origin.cursor || code(err) !== -32602) throw err;
      }
    }
    const seen = new Set<string>();
    while (h.edges.desc && h.anchor && !h.turns.has(h.anchor.turnId)) {
      const edge = h.edge("desc")?.turnId;
      check(edge && !seen.has(edge), "Repeated turns cursor");
      seen.add(edge);
      await this.navigate("desc", c, h, () => check(this.current(gen)));
    }
  }
  private checkInspection(row: Opened["session"]) {
    if (
      this.inspectionProject &&
      (row.projectId !== this.inspectionProject || row.parentSessionId !== undefined)
    ) {
      this.history = undefined;
      throw Error("Session outside inspection scope");
    }
  }
  // Capture the row fence at issue time. Changes and the minimal open are
  // independent; only changes may advance the transcript watermark.
  private prefetchPending(c: Connection, gen?: number) {
    const history = this.history!;
    const prior = history.session;
    const accept = this.owner.pendingRead(history);
    const response = readSessionRow(c, this.id);
    // A reset or failed changes page can retire the view before we join it.
    let waiting = true;
    const done = () => {
      waiting = false;
    };
    void response.then(done, (err) => {
      done();
      // An explicit denial must not wait for (or be lost to) a stalled delta.
      if (
        gen !== undefined &&
        code(err) === -32010 &&
        this.current(gen) &&
        this.history === history
      )
        this.owner.revoke(this.id);
    });
    return { prior, accept, response, waiting: () => waiting };
  }
  private async readPending(c: Connection, gen: number, read = this.prefetchPending(c)) {
    const { prior, accept } = read;
    const answer = await read.response;
    check(
      this.current(gen) &&
        answer.session.hostId === c.hostId &&
        answer.session.sessionId === this.id,
    );
    this.checkInspection(answer.session);
    if (answer.incarnation !== this.history?.incarnation)
      throw Object.assign(Error("Stream changed"), { code: -32021 });
    this.staleRow = false;
    const pending = this.owner.foreground() ? answer.pending : undefined;
    const changed = JSON.stringify(this.pending) !== JSON.stringify(pending);
    if (changed) this.pending = pending;
    if (
      this.history.session !== prior ||
      !accept() ||
      JSON.stringify(this.history.session) === JSON.stringify(answer.session)
    )
      return changed;
    check(answer.session.projectId === this.history.session.projectId);
    this.history.session = answer.session;
    this.owner.observed(answer.session);
    return true;
  }
  private async recover(c: Connection, gen: number) {
    const h = this.history!;
    let since: number | string = h.watermark;
    const seen = new Set<string>();
    let batch = emptyBatch(),
      retried = false;
    for (;;) {
      check(this.current(gen));
      let page: SessionV3Result<"session-v2/sessions/changes">;
      try {
        page = await c.rpc("session-v2/sessions/changes", {
          ...this.address(c),
          incarnation: h.incarnation,
          since,
        });
      } catch (e) {
        if (!retried && typeof since === "string" && code(e) === -32602) {
          retried = true;
          since = h.watermark;
          seen.clear();
          batch = emptyBatch();
          continue;
        }
        throw e;
      }
      check(this.current(gen));
      if (page.reset) return false;
      batch.items.push(...page.items);
      batch.turns.push(...page.turns);
      batch.removed.push(...page.removed);
      if (page.more) {
        check(
          typeof page.next === "string" && !seen.has(page.next) && seen.size < 500,
          "Invalid changes cursor",
        );
        seen.add(page.next);
        since = page.next;
        continue;
      }
      check(typeof page.next === "number" && page.next >= h.watermark, "Invalid changes watermark");
      h.apply(batch, this.full);
      h.watermark = page.next;
      this.observeInputs(batch.items);
      return true;
    }
  }
  private schedule(gen: number, started?: number) {
    if (
      !this.current(gen) ||
      !this.owner.foreground() ||
      !this.owner.connection().has("session-v2/sessions/changes")
    )
      return;
    // While a turn is running, count the network wait toward the foreground
    // interval. A slow connection never overlaps two polls or spins on errors.
    const clock = this.owner.options.clock;
    const active = started !== undefined && this.history?.edge("asc")?.status === "inProgress";
    const elapsed = active && clock.now ? Math.max(0, clock.now() - started) : 0;
    this.cancel = clock.schedule(Math.max(250, 1500 - elapsed), () => {
      if (this.current(gen)) void this.poll(gen);
    });
  }
  private async poll(gen: number) {
    const before = this.history?.watermark;
    const started = this.mobile ? this.owner.options.clock.now?.() : undefined;
    let painted = false;
    try {
      const c = this.owner.connection();
      const changes = this.recover(c, gen);
      const pending = this.mobile ? this.prefetchPending(c, gen) : undefined;
      const recovered = await changes;
      check(this.current(gen));
      if (!recovered) {
        this.restart(true, true);
        return;
      }
      if (pending?.waiting() && before !== this.history?.watermark && this.error === undefined) {
        // Show checked output now. New cards cannot be acted on using the
        // previous poll's pending actions, even if the row read is delayed.
        this.pending = undefined;
        this.owner.changed();
        check(this.current(gen));
        painted = true;
      }
      const changed = await this.readPending(c, gen, pending);
      check(this.current(gen));
      this.restarts = 0;
      if (!changed && (painted || before === this.history?.watermark) && this.error === undefined) {
        this.schedule(gen, started);
        return;
      }
      this.error = undefined;
    } catch (err) {
      if (!this.current(gen)) return;
      if (code(err) === -32021) {
        this.restart(true, true);
        return;
      }
      if (code(err) === -32010) {
        this.fail(err);
        return;
      }
      this.pending = undefined;
      this.error = err;
    }
    this.owner.changed();
    this.schedule(gen, this.error === undefined ? started : undefined);
  }
  private async subscribe(c: Connection, gen: number) {
    const h = this.history!;
    const fullTurnIds = [...this.expanded];
    const offer = c.offer(
      false,
      () =>
        c.rpc("session-v2/sessions/subscribe", {
          ...this.address(c),
          incarnation: h.incarnation,
          since: h.watermark,
          view: this.mobile ? "summary" : "full",
          ...(this.mobile && fullTurnIds.length ? { fullTurnIds } : {}),
        }),
      (event) => this.notice(event, gen),
      () => this.restart(false, true),
    );
    this.stop = offer.close;
    const reply = await offer.ready.catch((error: unknown) => {
      if (this.stop === offer.close) this.stop = undefined;
      throw error;
    });
    check(this.current(gen));
    if (reply.evicted) this.owner.evict(reply.evicted);
    offer.flush();
    // A retired read may have settled while changes was in flight.
    if (this.current(gen)) this.owner.resumeRow(h, false);
  }
  private notice(n: Notice, gen: number) {
    if (!this.current(gen)) return;
    if (n.method === "session-v2/session/unsubscribed") {
      if (n.params.sessionId !== this.id) return;
      if (n.params.reason === "revoked") this.owner.revoke(this.id);
      else if (n.params.reason === "limit") this.limit();
      else this.restart(true, true);
      return;
    }
    if (this.repairing && n.method !== "session-v2/session/status") {
      if (this.queue.length >= 4096) this.restart(false, true);
      else this.queue.push(n);
      return;
    }
    const h = this.history!,
      o = this.overlay;
    switch (n.method) {
      case "session-v2/session/status":
        if (n.params.status.sessionId !== this.id || !this.owner.foreground()) return;
        this.status = n.params.status;
        this.pending = this.status.pending;
        break;
      case "session-v2/turn/started":
      case "session-v2/turn/completed":
        o.batch.turns.push(n.params.turn);
        break;
      case "session-v2/item/started":
      case "session-v2/item/updated":
      case "session-v2/item/completed":
        o.item(n.params.item, h.watermark, n.method === "session-v2/item/started");
        break;
      case "session-v2/item/removed":
        for (const id of n.params.itemIds) o.remove(n.params.turnId, id, n.params.removedOrdinal);
        break;
      case "session-v2/synchronized": {
        const items = o.batch.items;
        if (!o.commit(h, n.params.watermark, this.full)) {
          this.restart(false, true);
          return;
        }
        this.observeInputs(items);
        this.owner.resumeRow(h, true);
        if (!this.busy) this.restarts = 0;
        this.readOpenSteps();
        break;
      }
      default:
        if ("itemId" in n.params) {
          const { turnId } = n.params;
          if (!h.tracks(turnId) && !o.batch.turns.some((t) => t.turnId === turnId)) return;
          if (!this.full(n.params.turnId) && n.method !== "session-v2/item/agentMessage/delta")
            return;
          if (!o.delta(n, h)) this.repair(n, gen, n.params);
        }
    }
    this.owner.changed();
  }
  private repair(n: Notice, gen: number, { turnId, itemId }: Address) {
    const o = this.overlay;
    this.repairing = this.readItems({ turnId, itemIds: [itemId] })
      .then(() => {
        if (!this.current(gen)) return;
        o.live.delete(address({ turnId, itemId }));
        o.delta(n, this.history!, true);
        this.repairing = undefined;
        const rest = this.queue;
        this.queue = [];
        for (const event of rest) this.notice(event, gen);
        this.owner.changed();
      })
      .catch((error) => {
        if (!this.current(gen)) return;
        if (code(error) === -32023) this.fail(error);
        else this.restart(false, true);
      });
  }

  setAnchor(anchor?: { turnId: string; itemId?: string }) {
    // The reading position belongs to what is shown, also while a reconnect or
    // a replacement open is under way. The next open takes it over.
    const h = this.history ?? this.held?.history;
    check(!this.closed && h);
    h.anchor = anchor;
  }
  async expand(turnId: string): Promise<SessionV3Result<"session-v2/items/list">> {
    this.checkpoint();
    check(this.expanded.has(turnId) || this.expanded.size < 100, "Too many expanded turns");
    this.expanded.add(turnId);
    if (!this.inspectionProject && this.mobile && this.owner.connection().push() && !this.limited) {
      const ready = this.start(false, turnId);
      const gen = this.generation;
      await ready;
      check(this.current(gen) && this.expanded.has(turnId));
    }
    return this.page(undefined, (c, h, guard) => this.wholeTurn(turnId, c, h, guard));
  }
  async collapse(turnId: string) {
    const expanded = this.expanded.delete(turnId);
    // Later changes of this turn come without their contents again.
    if (expanded && this.mobile) this.history?.whole(turnId, false);
    if (
      expanded &&
      !this.inspectionProject &&
      this.mobile &&
      this.owner.connection().push() &&
      !this.limited
    )
      await this.start();
    this.owner.changed();
  }
  private async page<T>(
    cursor: string | undefined,
    work: (c: Connection, h: History, guard: () => void) => Promise<T>,
  ) {
    const { c, h, guard, authority } = this.checkpoint();
    try {
      return await work(c, h, guard);
    } catch (e) {
      // Eviction may retire page data, but never an authority decision
      // from the still-current connection and session generation.
      authority();
      if (code(e) === -32010) this.owner.revoke(this.id);
      else if (code(e) === -32021 || (cursor && code(e) === -32602)) await this.start(true);
      throw e;
    }
  }
  /** A bounded window can have dropped its tail. A regular refresh keeps the old anchor. */
  async latest(): Promise<void> {
    if (!this.history?.edges.asc) return;
    this.setAnchor();
    await this.refresh({ reopen: true });
  }

  older(): Promise<SessionV3Result<"session-v2/turns/list">> {
    return this.move("desc");
  }
  newer(): Promise<SessionV3Result<"session-v2/turns/list">> {
    return this.move("asc");
  }
  private move(dir: Direction): Promise<SessionV3Result<"session-v2/turns/list">> {
    const h = this.checkpoint().h;
    if (!h.edges[dir]) return Promise.resolve({ data: [] });
    return this.page(h.edges[dir]?.cursor, (c, h, guard) => this.navigate(dir, c, h, guard));
  }
  private async navigate(
    dir: Direction,
    c: Connection,
    h: History,
    guard: () => void,
  ): Promise<SessionV3Result<"session-v2/turns/list">> {
    const edge = h.edge(dir),
      sign = dir === "asc" ? 1 : -1;
    const seen = new Set<string>();
    let params = h.edges[dir]!;
    let previous: SessionTurn | undefined;
    const limit = Math.max(
      1,
      Math.min(25, this.owner.options.historyTurns ?? 80, c.hello.capabilities.maxTurnsPage),
    );
    for (;;) {
      guard();
      const request = {
        ...params,
        itemsView: this.mobile ? ("summary" as const) : ("full" as const),
        limit,
      };
      const outside = h.outsideRevision;
      let page = await c.rpc("session-v2/turns/list", { ...request, ...this.address(c) });
      guard();
      if (h.outsideRevision !== outside) {
        const current = h.outsideRevision;
        page = await c.rpc("session-v2/turns/list", { ...request, ...this.address(c) });
        guard();
        check(current === h.outsideRevision, "History changed during page read");
      }
      check(h.edge(dir)?.turnId === edge?.turnId, "Reading window moved");
      const first = page.data[0];
      if (first && previous)
        check(turnOrder(first, previous) * sign > 0, "Nonadvancing turns page");
      const data = page.data.filter((t) => !edge || turnOrder(t, edge) * sign > 0);
      if (data.length || !page.nextCursor) {
        h.ingest(
          { ...page, data, backwardsCursor: first === data[0] ? page.backwardsCursor : undefined },
          request,
          dir,
        );
        this.observeInputs(page.data.flatMap((t) => t.items ?? []));
        this.owner.changed();
        this.readOpenSteps();
        return {
          ...page,
          data: data.filter((t) => h.turns.has(t.turnId)),
          nextCursor: h.edges[dir]?.cursor,
        };
      }
      check(first && !seen.has(page.nextCursor), "Repeated turns cursor");
      seen.add(page.nextCursor);
      previous = page.data.at(-1);
      params = { cursor: page.nextCursor, sortDirection: dir };
    }
  }
  listTurns(options: TurnRequest = {}): Promise<SessionV3Result<"session-v2/turns/list">> {
    return this.page(options.cursor, async (c, h, guard) => {
      const request = {
        itemsView: this.mobile ? ("summary" as const) : ("full" as const),
        ...options,
        limit: Math.min(options.limit ?? 25, c.hello.capabilities.maxTurnsPage),
      };
      const outside = h.outsideRevision;
      const page = await c.rpc("session-v2/turns/list", { ...request, ...this.address(c) });
      guard();
      check(outside === h.outsideRevision);
      const dir =
        options.sortDirection ??
        (options.cursor && options.cursor === h.newerCursor ? "asc" : "desc");
      const adjacent =
        h.edges[dir] && options.cursor !== undefined && h.edges[dir]?.cursor === options.cursor;
      const overlap = page.data.some((t) => h.turns.has(t.turnId));
      if (adjacent || !h.turns.size) h.ingest(page, request, dir);
      else if (overlap) h.ingest(page, request, dir, "overlap");
      else if (page.data.length && !h.anchor) {
        // A direct seek from a different boundary is a new window. Never
        // splice disconnected ranges or silently displace a pinned anchor.
        h.ingest(page, request, dir, "seek");
      }
      this.observeInputs(page.data.flatMap((t) => t.items ?? []));
      this.owner.changed();
      return page;
    });
  }
  listItems(
    options: Options<"session-v2/items/list"> = {},
  ): Promise<SessionV3Result<"session-v2/items/list">> {
    return this.page(options.cursor, (c, h, guard) => this.itemPage(options, c, h, guard));
  }
  /** The sub-agents of one place, all of them, however many steps lie between. */
  async subAgents(
    place: Pick<Options<"session-v2/items/list">, "turnId" | "parentItemId"> = {},
  ): Promise<SubAgentList> {
    return this.page(undefined, async (c, h, guard) => {
      const request = { ...place, deferOutput: true, limit: c.hello.capabilities.maxItemsPage };
      const found = new Map<string, SubAgentItem>();
      let type = unfiltered.has(c) ? undefined : ("subAgent" as const);
      let cursor: string | undefined;
      for (let n = 0; n < (type ? MAX_TURN_PAGES : MAX_MIXED_PAGES); n++) {
        let page: SessionV3Result<"session-v2/items/list">;
        try {
          page = await this.itemPage({ ...request, type, cursor }, c, h, guard);
        } catch (error) {
          // A Host from before the filter refuses the whole request.
          if (!type || cursor || code(error) !== -32602) throw error;
          unfiltered.add(c);
          type = undefined;
          n--;
          continue;
        }
        for (const item of page.data) if (item.type === "subAgent") found.set(address(item), item);
        if (!page.nextCursor) return { items: [...found.values()], complete: true };
        check(page.nextCursor !== cursor, "Repeated item cursor");
        cursor = page.nextCursor;
      }
      return { items: [...found.values()], complete: false };
    });
  }
  /** Every page of one turn: the end of a long one is as much part of it as its start. */
  private async wholeTurn(turnId: string, c: Connection, h: History, guard: () => void) {
    const limit = c.hello.capabilities.maxItemsPage;
    const request = { turnId, deferOutput: true, limit };
    let page = await this.itemPage(request, c, h, guard);
    for (let n = 1; page.nextCursor && n < MAX_TURN_PAGES; n++)
      page = await this.itemPage({ ...request, cursor: page.nextCursor }, c, h, guard);
    if (!page.nextCursor) h.whole(turnId, true);
    this.owner.changed();
    return page;
  }
  private async itemPage(
    options: Options<"session-v2/items/list">,
    c: Connection,
    h: History,
    guard: () => void,
  ): Promise<SessionV3Result<"session-v2/items/list">> {
    const deferOutput = options.deferOutput ?? this.mobile;
    const page = await c.rpc("session-v2/items/list", {
      ...options,
      ...this.address(c),
      deferOutput,
      limit: Math.min(options.limit ?? 50, c.hello.capabilities.maxItemsPage),
    });
    guard();
    for (const item of page.data) {
      check(
        (!options.turnId || item.turnId === options.turnId) &&
          item.parentItemId === options.parentItemId,
        "Wrong item scope",
      );
      h.putItem(item, deferOutput ? 2 : 3);
    }
    h.trim(options.turnId);
    this.observeInputs(page.data);
    this.owner.changed();
    return page;
  }
  /**
   * A turn can finish while one of its steps still waits for somebody, such as
   * a browser handed over. A summary only names that step, so it is read here
   * and shown in its place instead of staying folded.
   */
  private readOpenSteps() {
    const h = this.history;
    if (!this.mobile || !h || !this.owner.connection().has("session-v2/items/read")) return;
    for (const { turnId, status, itemsView, steps } of h.turns.values()) {
      if (status === "inProgress" || itemsView === "full") continue;
      const itemIds = (steps?.groups ?? [])
        .flatMap((group) => group.open ?? [])
        .filter((itemId) => {
          const key = address({ turnId, itemId });
          return !h.items.has(key) && !h.openRead.has(key);
        })
        .slice(0, 50);
      if (!itemIds.length) continue;
      for (const itemId of itemIds) h.openRead.add(address({ turnId, itemId }));
      // The group still counts the step when this fails.
      this.readItems({ turnId, itemIds }).catch(() => {});
    }
  }
  readItems(options: Read): Promise<Detail> {
    return this.page(undefined, async (c, h, guard) => {
      const read = async (ids: string[]): Promise<Detail> => {
        guard();
        try {
          return await c.rpc("session-v2/items/read", {
            ...options,
            ...this.address(c),
            itemIds: ids,
          });
        } catch (e) {
          if (code(e) !== -32023 || ids.length < 2 || options.range) throw e;
          const mid = Math.floor(ids.length / 2);
          const left = await read(ids.slice(0, mid)),
            right = await read(ids.slice(mid));
          return {
            data: left.data.concat(right.data),
            missing: left.missing.concat(right.missing),
          };
        }
      };
      const selected = () => {
        if (!options.filePage && !options.range && !options.imagePage) return;
        return h
          .view(this.overlay.batch, this.overlay.live)
          .items.find((i) => i.turnId === options.turnId && i.itemId === options.itemIds[0]);
      };
      const before = selected();
      imageRequest(options, before);
      const answer = await read(options.itemIds);
      guard();
      const current = selected();
      checkImage(options, answer, current);
      // A continuation is display detail, never a replacement for the row.
      // Recheck the live overlay too: a notice can precede its durable watermark.
      const page = options.filePage;
      if (page || options.range || options.imagePage) {
        const i = answer.data[0];
        check(before?.updatedOrdinal === current?.updatedOrdinal, "Item changed");
        if (!page && !i) return answer;
        check(
          answer.data.length === 1 &&
            !answer.missing.length &&
            i?.turnId === options.turnId &&
            i.itemId === options.itemIds[0] &&
            (!before ||
              (before.type === i.type &&
                before.parentItemId === i.parentItemId &&
                (before.type !== "fileChange" ||
                  (i.type === "fileChange" && before.scope === i.scope)) &&
                before.updatedOrdinal === i.updatedOrdinal)),
          "Wrong item revision",
        );
        if (page) {
          check(
            i.type === "fileChange" &&
              i.scope === "turn" &&
              (!before || (before.type === "fileChange" && before.scope === "turn")),
            "Wrong capture",
          );
          const count =
            (i.files?.length ?? 0) +
            (i.trackedPaths?.length ?? 0) +
            (i.omissions?.length ?? 0) +
            (i.toolCallIds?.length ?? 0);
          check(
            !answer.range &&
              i.updatedOrdinal === page.updatedOrdinal &&
              i.fileWindow?.offset === page.offset &&
              (!before?.fileWindow || i.fileWindow.total === before.fileWindow.total) &&
              count > 0 &&
              page.offset + count <= i.fileWindow.total &&
              !i.files?.some((f) => f.diff),
            "Invalid capture window",
          );
        }
        return answer;
      }
      for (const i of answer.data) {
        check(
          i.turnId === options.turnId && options.itemIds.includes(i.itemId),
          "Wrong item address",
        );
        h.putItem(i, 4);
      }
      h.trim(options.turnId);
      this.observeInputs(answer.data);
      this.owner.changed();
      return answer;
    });
  }
  async readRange(turnId: string, itemId: string, range: NonNullable<Read["range"]>) {
    const answer = await this.readItems({ turnId, itemIds: [itemId], range });
    const part = answer.range;
    check(part, "Missing range");
    if (part.status !== "ok") return { part };
    check(
      part.offset === range.offset &&
        part.field === range.field &&
        (part.end || part.text.length > 0),
      "Invalid range",
    );
    return {
      part,
      next: part.end ? undefined : { ...range, offset: part.offset + bytes(part.text) },
    };
  }
}
