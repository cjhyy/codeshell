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
import { History, emptyBatch, address, visibleItems, type ChangeSet } from "./history.js";
import { Overlay } from "./live.js";
import type { Inputs, OptimisticInput } from "./inputs.js";

type Read = Options<"session-v2/items/read">;
type Detail = SessionV3Result<"session-v2/items/read">;
type Address = { turnId: string; itemId: string };
type Owner = {
  options: ClientOptions;
  inputs: Inputs;
  connection(): Connection;
  foreground(): boolean;
  changed(): void;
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
  evicted: boolean;
  anchor?: Address | { turnId: string };
  visibleItems: SessionItem[];
  optimistic: OptimisticInput[];
  suppressed: ReadonlyMap<string, number>;
};
export type SessionView = Pick<
  Session,
  | "state"
  | "listTurns"
  | "older"
  | "listItems"
  | "readItems"
  | "expand"
  | "collapse"
  | "setAnchor"
  | "action"
  | "refresh"
  | "readRange"
>;

export class Session {
  private generation = 0;
  private stop?: () => void;
  private cancel?: () => void;
  private overlay = new Overlay();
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
  ) {
    this.history = history;
    this.previousIncarnation = history?.incarnation;
    this.mobile = owner.options.profile === "mobile";
  }
  get state(): SessionState {
    const h = this.history;
    const view = h?.view(this.overlay.batch, this.overlay.live) ?? emptyBatch();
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
      evicted: !!h?.evicted,
      optimistic: this.closed ? [] : this.owner.inputs.visible(this.id, view.items),
      suppressed: new Map(this.overlay.suppressed),
    };
  }
  action(card: SessionItem) {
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
      guard: () => check(this.current(generation) && h === this.history && h.revision === revision),
    };
  }
  private retire() {
    this.cards = new WeakMap();
    this.generation++;
    this.stop?.();
    this.stop = undefined;
    this.cancel?.();
    this.cancel = undefined;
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
  }
  release() {
    this.retire();
    this.closed = true;
    this.expanded.clear();
    const h = this.history;
    this.history = undefined;
    if (!h && this.previousIncarnation) this.owner.replaced(this.id);
    return h;
  }
  updateRow(row: Opened["session"]) {
    if (this.history && this.history.session.projectId === row.projectId)
      this.history.session = row;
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
      this.error = err;
      this.owner.changed();
    }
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
  refresh() {
    this.restarts = 0;
    return this.start();
  }
  async start(reopen = false, expanding?: string) {
    check(!this.closed);
    const c = this.owner.connection();
    this.retire();
    const gen = this.generation;
    this.busy = true;
    this.error = undefined;
    this.owner.changed();
    try {
      const push = c.push() && !this.limited;
      let opened = false;
      for (let attempt = 0; ; attempt++) {
        check(this.current(gen));
        try {
          if (!this.history || reopen || !c.has("session-v2/sessions/changes")) {
            await this.open(c, gen, expanding);
            opened = true;
          } else if (!(await this.recover(c, gen))) {
            reopen = true;
            continue;
          }
          check(this.current(gen));
          if (push) await this.subscribe(c, gen);
          else {
            this.polling = true;
            if (!opened && this.owner.foreground()) await this.readPending(c, gen);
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
        this.busy = false;
        this.owner.changed();
      }
    } catch (err) {
      if (this.current(gen)) this.fail(err);
      throw err;
    }
  }
  private async open(c: Connection, gen: number, expanding?: string) {
    const old = this.history;
    // An expired stream is not a fallback if the new open fails.
    this.history = undefined;
    this.pending = undefined;
    this.owner.changed();
    check(this.current(gen));
    const initialTurnsPage = {
      itemsView: this.mobile ? ("summary" as const) : ("full" as const),
      limit: Math.min(this.mobile ? 20 : 10, c.hello.capabilities.maxTurnsPage),
    };
    const answer = await c.rpc("session-v2/sessions/open", {
      ...this.address(c),
      initialTurnsPage,
    });
    check(
      this.current(gen) &&
        answer.session.sessionId === this.id &&
        answer.session.hostId === c.hostId,
    );
    const h = new History(answer, this.owner.options);
    if (this.previousIncarnation && this.previousIncarnation !== answer.incarnation) {
      this.expanded.clear();
      this.owner.replaced(this.id);
    } else if (old?.anchor) {
      h.anchor = old.anchor;
    }
    this.history = h;
    this.previousIncarnation = h.incarnation;
    this.pending = this.owner.foreground() ? answer.pending : undefined;
    this.owner.inputs.observe(this.id, [...h.items.values()]);
    this.owner.changed();
    if (h.anchor && !h.turns.has(h.anchor.turnId))
      await this.restoreAnchor(c, h, gen, old?.origins.get(h.anchor.turnId));
    if (this.mobile && c.has("session-v2/items/list")) {
      for (const id of this.expanded) {
        const turn = h.turns.get(id);
        if (!turn || turn.itemsView === "full" || id === expanding) continue;
        check(this.current(gen));
        await this.itemPage({ turnId: id, deferOutput: true }, c, h, () =>
          check(this.current(gen)),
        );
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
        for (const t of page.data) {
          h.putTurn(t);
          h.origins.set(t.turnId, origin);
        }
        h.trim();
      } catch (err) {
        if (!this.current(gen) || !origin.cursor || code(err) !== -32602) throw err;
      }
    }
    const seen = new Set<string>();
    while (h.olderCursor && h.anchor && !h.turns.has(h.anchor.turnId)) {
      check(!seen.has(h.olderCursor), "Repeated turns cursor");
      seen.add(h.olderCursor);
      const page = await c.rpc("session-v2/turns/list", {
        ...this.address(c),
        cursor: h.olderCursor,
        itemsView: this.mobile ? "summary" : "full",
      });
      check(this.current(gen));
      for (const t of page.data) h.putTurn(t);
      h.olderCursor = page.nextCursor;
      h.trim();
    }
  }
  private async readPending(c: Connection, gen: number) {
    // changes has no waiter information. A minimal open refreshes only this
    // live authority, never skipping rows by taking a later open watermark.
    const answer = await c.rpc("session-v2/sessions/open", {
      ...this.address(c),
      initialTurnsPage: { itemsView: "notLoaded", limit: 1 },
    });
    check(
      this.current(gen) &&
        answer.session.hostId === c.hostId &&
        answer.session.sessionId === this.id,
    );
    if (answer.incarnation !== this.history?.incarnation)
      throw Object.assign(Error("Stream changed"), { code: -32021 });
    const pending = this.owner.foreground() ? answer.pending : undefined;
    const changed = JSON.stringify(this.pending) !== JSON.stringify(pending);
    if (changed) this.pending = pending;
    if (JSON.stringify(this.history.session) === JSON.stringify(answer.session)) return changed;
    this.history.session = answer.session;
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
      this.owner.inputs.observe(this.id, batch.items);
      return true;
    }
  }
  private schedule(gen: number) {
    if (
      !this.current(gen) ||
      !this.owner.foreground() ||
      !this.owner.connection().has("session-v2/sessions/changes")
    )
      return;
    this.cancel = this.owner.options.clock.schedule(1500, () => {
      if (this.current(gen)) void this.poll(gen);
    });
  }
  private async poll(gen: number) {
    const before = this.history?.watermark;
    try {
      const c = this.owner.connection();
      const recovered = await this.recover(c, gen);
      check(this.current(gen));
      if (!recovered) {
        this.restart(true, true);
        return;
      }
      const changed = await this.readPending(c, gen);
      check(this.current(gen));
      this.restarts = 0;
      if (!changed && before === this.history?.watermark && this.error === undefined) {
        this.schedule(gen);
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
    this.schedule(gen);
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
    const reply = await offer.ready;
    check(this.current(gen));
    if (reply.evicted) this.owner.evict(reply.evicted);
    offer.flush();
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
        this.owner.inputs.observe(this.id, items);
        if (!this.busy) this.restarts = 0;
        break;
      }
      default:
        if ("itemId" in n.params) {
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
    this.checkpoint().h.anchor = anchor;
  }
  async expand(turnId: string): Promise<SessionV3Result<"session-v2/items/list">> {
    this.checkpoint();
    check(this.expanded.has(turnId) || this.expanded.size < 100, "Too many expanded turns");
    this.expanded.add(turnId);
    if (this.mobile && this.owner.connection().push() && !this.limited) {
      const ready = this.start(false, turnId);
      const gen = this.generation;
      await ready;
      check(this.current(gen) && this.expanded.has(turnId));
    }
    return this.listItems({ turnId, deferOutput: true });
  }
  async collapse(turnId: string) {
    if (
      this.expanded.delete(turnId) &&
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
    const { c, h, guard } = this.checkpoint();
    try {
      return await work(c, h, guard);
    } catch (e) {
      guard();
      if (code(e) === -32010) this.owner.revoke(this.id);
      else if (code(e) === -32021 || (cursor && code(e) === -32602)) await this.start(true);
      throw e;
    }
  }
  older(): Promise<SessionV3Result<"session-v2/turns/list">> {
    const h = this.checkpoint().h;
    if (!h.olderCursor && !h.evicted) return Promise.resolve({ data: [] as SessionTurn[] });
    return this.listTurns({ cursor: h.olderCursor });
  }
  listTurns(
    options: Options<"session-v2/turns/list"> = {},
  ): Promise<SessionV3Result<"session-v2/turns/list">> {
    return this.page(options.cursor, async (c, h, guard) => {
      const page = await c.rpc("session-v2/turns/list", {
        itemsView: this.mobile ? "summary" : "full",
        ...options,
        ...this.address(c),
        limit: Math.min(options.limit ?? 25, c.hello.capabilities.maxTurnsPage),
      });
      guard();
      for (const t of page.data) {
        h.putTurn(t);
        h.origins.set(t.turnId, { itemsView: this.mobile ? "summary" : "full", ...options });
      }
      if (options.cursor === h.olderCursor && options.sortDirection !== "asc")
        h.olderCursor = page.nextCursor;
      h.trim(page.data[page.data.length - 1]?.turnId);
      this.owner.inputs.observe(
        this.id,
        page.data.flatMap((t) => t.items ?? []),
      );
      this.owner.changed();
      return page;
    });
  }
  listItems(
    options: Options<"session-v2/items/list"> = {},
  ): Promise<SessionV3Result<"session-v2/items/list">> {
    return this.page(options.cursor, (c, h, guard) => this.itemPage(options, c, h, guard));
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
    this.owner.inputs.observe(this.id, page.data);
    this.owner.changed();
    return page;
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
      const answer = await read(options.itemIds);
      guard();
      for (const i of answer.data) {
        check(
          i.turnId === options.turnId && options.itemIds.includes(i.itemId),
          "Wrong item address",
        );
        h.putItem(i, 4);
      }
      h.trim(options.turnId);
      this.owner.inputs.observe(this.id, answer.data);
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
