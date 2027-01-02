/**
 * The first screen and the two listings of Session v3, read from the history
 * index: `sessions/open`, `turns/list` and `items/list`.
 *
 *   const pages = new SessionHistoryPages(index);
 *   const read = pages.turns(params, { hostId, access });     // params as received
 *   if (read.status === "ok") reply(read.result);             // else map the failure
 *
 * The caller has authenticated the connection, checked that it may read this
 * Session, and passes the access domain it established (`access`); `open` also
 * takes the registered directory record and the requests that can still be
 * acted on. Nothing here decides permissions or invents either.
 *
 * 每次读取都先投影，成功后才从同一连接读取。按初始视图确定整页预算：
 * 摘要首屏为 100 KiB，其余使用 `sessionItemLimits.pageBytes`。两者都计入
 * JSON 转义、游标和 RPC 信封。放不下的后续轮留到下一页，首轮可降级并标明
 * 实际视图，单个超大条目由 `fitHistoryItem` 缩减。固定部分或首行仍然超限时
 * 返回 `tooLarge`。
 *
 * A storage or fold error is thrown as it is; the caller logs it and must not
 * send its text to a client.
 */
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { hasEvidence, turnFileSummary } from "./session-history-turn-files.js";
import {
  sessionItemLimits as limits,
  sessionV3,
  hasFollowUps,
  summarizeTurn,
  stepGroups,
  stepIndex,
  summaryAgent,
  summaryReplies,
  type ItemsView,
  type SessionItem,
  type SessionStepGroup,
  type SessionTurn,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { projectedPending, type HistoryOpenInput } from "./session-history-pending.js";
import { ChangeCursors } from "./session-history-change-cursor.js";
import { readChanges, type HistoryRegistration } from "./session-history-changes.js";
import { HistoryCursorCodec, type HistoryCursorScope } from "./session-history-cursor.js";
import type { SessionHistoryIndex, SessionHistoryProjection } from "./session-history-index.js";
import {
  deferHistoryItemOutput,
  fitHistoryItem,
  historyJsonBytes,
} from "./session-history-item-size.js";
import {
  userMessageListing,
  itemListing,
  pendingListing,
  readItem,
  readItemById,
  readItemTimes,
  readReplies,
  readStepRows,
  resolveStart,
  scanRows,
  turnListing,
  type HistoryListing,
  type ItemKey,
  type PageDirection,
  type PageStart,
} from "./session-history-queries.js";
import { historyTurnOf } from "./session-history-store.js";
import { withChildLink, type ChildLinks } from "./session-child-links.js";

export interface HistoryReadContext {
  /** This Host. A request addressed to another one is refused. */
  hostId: string;
  /** The access domain the caller authenticated for this connection. Cursors are bound to it. */
  access: string;
  /**
   * 上游核实的登记身份，随本次唯一一次投影核对。实际日志属于别的会话时，
   * 不查任何行，按 `sourceFailed`/`unavailable` 返回。内部测试和仅通知的续投可省略。
   */
  expectedCoverageIdentity?: string;
  /**
   * 传输层实测的回包信封字节数，只来自受信任的上层，不属于公开参数。
   * 实际预留为它与 1024 中的较大者；省略时预留 1024。
   */
  historyEnvelopeBytes?: number;
  /**
   * 这个父会话已核实的子会话关联，只来自存储线程。省略时任何条目都不带
   * `childSessionId`。
   */
  childLinks?: ChildLinks;
}

export type HistoryOpenContext = HistoryReadContext & HistoryOpenInput;

export type HistoryReadFailure =
  /** A valid Session that has published nothing. The directory layer answers for it. */
  | { status: "empty" }
  /** The cursor is from another incarnation: `sessionDirectoryChanged`, open again. */
  | { status: "expired"; code: -32021 }
  /** `context`：受信任的上层给出的上下文本身不合法，与客户端参数无关。 */
  | { status: "invalid"; reason: "params" | "address" | "cursor" | "direction" | "context" }
  /** The row the page must start with cannot be returned within one page. */
  | { status: "tooLarge"; turnId: string; itemId?: string }
  /** 仅会话记录和待处理请求就已超限，且没有轮可定位。 */
  | { status: "tooLarge"; turnId?: never; itemId?: never }
  /** The projection did not succeed. No row of the Session was read. */
  | { status: "sourceFailed"; cause: "unavailable" | "damaged" | "gap" | "busy" };

export type HistoryRead<T> =
  /** `bytes`: the UTF-8 size of `result` as JSON. */
  { status: "ok"; result: T; bytes: number } | HistoryReadFailure;

type Open = SessionV3Result<"session-v2/sessions/open">;
type Turns = SessionV3Result<"session-v2/turns/list">;
type Items = SessionV3Result<"session-v2/items/list">;
type Current = Extract<SessionHistoryProjection, { status: "ok" }>;
type Position = { ordinal: number; ordinalInFrame: number; id: string };

/** Room left for the JSON-RPC wrapper around a result, unless the transport measured more. */
const ENVELOPE_BYTES = 1024;
const SUMMARY_OPEN_BYTES = 100 * 1024;
/** open 仅在还有更早的轮时带一个固定 128 字符的游标。 */
const OPEN_CURSOR_BYTES = ',"backwardsCursor":""'.length + 128;
/** `,"backwardsCursor":"…"` twice; a cursor is 128 characters. */
const CURSOR_BYTES = 2 * 160;
/** `{"data":[]}` and `,"items":[]`. */
const LIST_BYTES = 11;
const TURN_CHUNK = 16;
const ITEM_CHUNK = 32;
const STEP_CHUNK = 512;
const INVALID_PARAMS = { status: "invalid", reason: "params" } as const;
const INVALID_ADDRESS = { status: "invalid", reason: "address" } as const;
const INVALID_CONTEXT = { status: "invalid", reason: "context" } as const;
const TOO_LARGE = { status: "tooLarge" } as const;
const SMALLER_VIEWS: Record<ItemsView, ItemsView[]> = {
  full: ["summary", "notLoaded"],
  summary: ["notLoaded"],
  notLoaded: [],
};
const opposite = (direction: PageDirection) => (direction === "asc" ? "desc" : "asc");
/** `,"name":"token"` */
const fieldBytes = (name: string, token: string | undefined) =>
  token === undefined ? 0 : name.length + token.length + 6;

/**
 * The bytes to keep free for the wrapper of this response: the transport's own
 * figure when it is larger than the default. Nothing else may be assumed of a
 * value that is not a count, so such a context is refused before any read.
 */
export function historyEnvelopeBytes(
  context: Pick<HistoryReadContext, "historyEnvelopeBytes">,
): number | undefined {
  const given = context.historyEnvelopeBytes;
  if (given === undefined) return ENVELOPE_BYTES;
  return Number.isSafeInteger(given) && given >= 0 ? Math.max(ENVELOPE_BYTES, given) : undefined;
}
/** 空列表只有 `{"data":[]}`，有行时才为两个游标预留空间。 */
const listRoom = (envelope: number) => {
  const emptyRoom = limits.pageBytes - envelope - LIST_BYTES;
  return { emptyRoom, room: emptyRoom - CURSOR_BYTES };
};

interface Sized<T> {
  value: T;
  bytes: number;
}
/** The items of one array and the bytes between its brackets. */
interface SizedList {
  items: SessionItem[];
  bytes: number;
}

export class SessionHistoryPages {
  constructor(
    private readonly index: SessionHistoryIndex,
    private readonly cursors = new HistoryCursorCodec(),
    private readonly changesCursors = new ChangeCursors(cursors),
  ) {}

  changes(
    params: unknown,
    context: HistoryReadContext,
    registration?: HistoryRegistration,
  ): HistoryRead<SessionV3Result<"session-v2/sessions/changes">> {
    const parsed = sessionV3["session-v2/sessions/changes"].params.safeParse(params);
    if (!parsed.success) return INVALID_PARAMS;
    const envelope = historyEnvelopeBytes(context);
    if (envelope === undefined || !context.access) return INVALID_CONTEXT;
    if (parsed.data.hostId !== context.hostId) return INVALID_ADDRESS;
    return readChanges(
      this.index,
      this.changesCursors,
      parsed.data,
      context,
      envelope,
      registration,
    );
  }

  /** Newest turns first. `backwardsCursor` continues in `turns/list` with the turns before them. */
  open(params: unknown, context: HistoryOpenContext): HistoryRead<Open> {
    const parsed = sessionV3["session-v2/sessions/open"].params.safeParse(params);
    if (!parsed.success) return INVALID_PARAMS;
    const { hostId, sessionId, initialTurnsPage: first } = parsed.data;
    const { session } = context;
    const envelope = historyEnvelopeBytes(context);
    if (envelope === undefined) return INVALID_CONTEXT;
    if (hostId !== context.hostId || session.hostId !== hostId || session.sessionId !== sessionId)
      return INVALID_ADDRESS;
    const scope: HistoryCursorScope = {
      hostId,
      sessionId,
      access: context.access,
      method: "turns",
    };
    return this.read(sessionId, context, (db, current) => {
      const { incarnation, watermark } = current;
      const pending = context.waiters
        ? projectedPending(db, current, session, context.waiters)
        : context.pending;
      if (!pending) return { status: "sourceFailed", cause: "busy" };
      const shell: Open = { session, incarnation, turns: [], watermark, pending };
      const fixed = historyJsonBytes(shell);
      const view = first?.itemsView ?? "summary";
      const budget = view === "summary" ? SUMMARY_OPEN_BYTES : limits.pageBytes;
      const page = this.turnPage(db, sessionId, {
        direction: "desc",
        limit: first?.limit ?? limits.turnsPageDefault,
        view,
        watermark,
        room: budget - envelope - fixed,
        continuationBytes: OPEN_CURSOR_BYTES,
        links: context.childLinks,
      });
      if ("status" in page) return page;
      const last = page.data.at(-1);
      const backwardsCursor =
        page.more && last
          ? this.seal(scope, current, "desc", false, turnPosition(last))
          : undefined;
      return {
        status: "ok",
        result: { ...shell, turns: page.data, ...(backwardsCursor && { backwardsCursor }) },
        bytes: fixed + page.bytes + fieldBytes("backwardsCursor", backwardsCursor),
      };
    });
  }

  /** Newest first unless a cursor or `sortDirection` says otherwise. */
  turns(params: unknown, context: HistoryReadContext): HistoryRead<Turns> {
    const parsed = sessionV3["session-v2/turns/list"].params.safeParse(params);
    if (!parsed.success) return INVALID_PARAMS;
    const { hostId, sessionId, cursor, sortDirection, limit, itemsView } = parsed.data;
    const envelope = historyEnvelopeBytes(context);
    if (envelope === undefined) return INVALID_CONTEXT;
    if (hostId !== context.hostId) return INVALID_ADDRESS;
    const scope: HistoryCursorScope = {
      hostId,
      sessionId,
      access: context.access,
      method: "turns",
    };
    const read = this.read(sessionId, context, (db, current) => {
      const from = this.start(db, turnListing(sessionId), scope, current, cursor);
      if ("status" in from) return from;
      if (from.direction && sortDirection && sortDirection !== from.direction)
        return { status: "invalid", reason: "direction" };
      const direction = from.direction ?? sortDirection ?? "desc";
      const page = this.turnPage(db, sessionId, {
        direction,
        start: from.start,
        limit: limit ?? limits.turnsPageDefault,
        view: itemsView ?? "summary",
        watermark: current.watermark,
        ...listRoom(envelope),
        links: context.childLinks,
      });
      if ("status" in page) return page;
      return this.listed(scope, current, direction, page, turnPosition);
    });
    return this.unpublished(read, scope, cursor);
  }

  /** In display order. Without `parentItemId`, top-level items; without `turnId`, of every turn. */
  items(params: unknown, context: HistoryReadContext): HistoryRead<Items> {
    const parsed = sessionV3["session-v2/items/list"].params.safeParse(params);
    if (!parsed.success) return INVALID_PARAMS;
    const { hostId, sessionId, turnId, parentItemId, type, cursor, deferOutput } = parsed.data;
    const envelope = historyEnvelopeBytes(context);
    if (envelope === undefined) return INVALID_CONTEXT;
    if (hostId !== context.hostId) return INVALID_ADDRESS;
    const limit = parsed.data.limit ?? limits.itemsPageDefault;
    const scope: HistoryCursorScope = {
      hostId,
      sessionId,
      access: context.access,
      method: "items",
      turnId,
      parentItemId,
      type,
    };
    const read = this.read(sessionId, context, (db, current) => {
      const listing = itemListing({ sessionId, turnId, parentItemId, type });
      const from = this.start(db, listing, scope, current, cursor);
      if ("status" in from) return from;
      const direction = from.direction ?? "asc";
      const { room, emptyRoom } = listRoom(envelope);
      const data: SessionItem[] = [];
      let bytes = 0;
      let more = false;
      const chunk = Math.min(limit + 1, ITEM_CHUNK);
      for (const key of scanRows<ItemKey>(db, listing, direction, from.start, chunk)) {
        if (data.length === limit) {
          more = true;
          break;
        }
        const stored = turnFileSummary(
          withChildLink(readItem(db, key.rowid), context.childLinks),
          true,
        );
        const fitted = fitHistoryItem(deferOutput ? deferHistoryItemOutput(stored) : stored, room);
        const size = (fitted?.bytes ?? room) + (data.length ? 1 : 0);
        if (data.length && bytes + size > room) {
          more = true;
          break;
        }
        if (!fitted) return { status: "tooLarge", turnId: stored.turnId, itemId: stored.itemId };
        data.push(fitted.item);
        bytes += size;
      }
      if (emptyRoom < 0) return TOO_LARGE;
      return this.listed(scope, current, direction, { data, bytes, more }, itemPosition);
    });
    return this.unpublished(read, scope, cursor);
  }

  /** 一次读取只投影一次，登记身份随这次投影核对，之后才查询。 */
  private read<T>(
    sessionId: string,
    context: HistoryReadContext,
    query: (db: StorageDatabase, current: Current) => HistoryRead<T>,
  ): HistoryRead<T> {
    const read = this.index.read(sessionId, query, context.expectedCoverageIdentity);
    if (read.status === "ok") return read.value;
    return read.status === "empty"
      ? { status: "empty" }
      : { status: "sourceFailed", cause: read.status };
  }

  /**
   * 尚未发布的会话没有当前的日志身份。带来的游标仍用原 codec 在原范围内核验：
   * 不是这个范围签发的是参数错误，真实的只能是过期。无游标时保持 `empty`。
   */
  private unpublished<T>(
    read: HistoryRead<T>,
    scope: HistoryCursorScope,
    cursor: string | undefined,
  ): HistoryRead<T> {
    if (read.status !== "empty" || cursor === undefined) return read;
    return this.cursors.open(scope, cursor, null).status === "invalid"
      ? { status: "invalid", reason: "cursor" }
      : { status: "expired", code: -32021 };
  }

  private seal(
    scope: HistoryCursorScope,
    current: Current,
    direction: PageDirection,
    includeAnchor: boolean,
    position: Position,
  ): string {
    const { incarnation } = current;
    return this.cursors.seal(scope, { incarnation, direction, includeAnchor, ...position });
  }

  /** Where a request starts: at the listing's end, or where its cursor says. */
  private start(
    db: StorageDatabase,
    listing: HistoryListing,
    scope: HistoryCursorScope,
    current: Current,
    cursor: string | undefined,
  ): { direction?: PageDirection; start?: PageStart } | HistoryReadFailure {
    if (cursor === undefined) return {};
    const opened = this.cursors.open(scope, cursor, current.incarnation);
    if (opened.status === "expired") return { status: "expired", code: -32021 };
    if (opened.status === "invalid") return { status: "invalid", reason: "cursor" };
    return { direction: opened.direction, start: resolveStart(db, listing, opened) };
  }

  /** A `{ data, nextCursor?, backwardsCursor? }` result and its exact size. */
  private listed<T>(
    scope: HistoryCursorScope,
    current: Current,
    direction: PageDirection,
    page: { data: T[]; bytes: number; more: boolean },
    position: (row: T) => Position,
  ): HistoryRead<{ data: T[]; nextCursor?: string; backwardsCursor?: string }> {
    const first = page.data[0];
    const last = page.data.at(-1);
    // Onwards without the last row; back the other way with the first row.
    const nextCursor =
      page.more && last ? this.seal(scope, current, direction, false, position(last)) : undefined;
    const backwardsCursor =
      first && this.seal(scope, current, opposite(direction), true, position(first));
    return {
      status: "ok",
      result: {
        data: page.data,
        ...(nextCursor && { nextCursor }),
        ...(backwardsCursor && { backwardsCursor }),
      },
      bytes:
        LIST_BYTES +
        page.bytes +
        fieldBytes("nextCursor", nextCursor) +
        fieldBytes("backwardsCursor", backwardsCursor),
    };
  }

  /**
   * Turns in one direction until the limit or the room is reached. Only the
   * page's first turn may come back in a smaller view than asked: any later
   * turn that does not fit starts the next page instead.
   */
  private turnPage(
    db: StorageDatabase,
    sessionId: string,
    options: {
      direction: PageDirection;
      start?: PageStart;
      limit: number;
      view: ItemsView;
      watermark: number;
      room: number;
      emptyRoom?: number;
      continuationBytes?: number;
      links?: ChildLinks;
    },
  ): { data: SessionTurn[]; bytes: number; more: boolean } | HistoryReadFailure {
    const { direction, start, limit, view, watermark, continuationBytes = 0 } = options;
    const data: SessionTurn[] = [];
    let bytes = 0;
    const chunk = Math.min(limit + 1, TURN_CHUNK);
    const rows = scanRows<Parameters<typeof historyTurnOf>[0]>(
      db,
      turnListing(sessionId),
      direction,
      start,
      chunk,
    );
    let next = rows.next();
    const emptyRoom = options.emptyRoom ?? options.room;
    if ((next.done ? emptyRoom : options.room) < 0) {
      return next.done ? TOO_LARGE : { status: "tooLarge", turnId: next.value.turnId as string };
    }
    while (!next.done && data.length < limit) {
      const row = next.value;
      // 只前看一条轮记录。若已到末尾，当前轮可以用完游标所占的空间。
      next = rows.next();
      const separator = data.length ? 1 : 0;
      const room = options.room - bytes - separator - (next.done ? 0 : continuationBytes);
      let turn = turnIn(db, sessionId, row, view, room, !data.length, watermark, options.links);
      if (!turn && data.length) return { data, bytes, more: true };
      for (const smaller of SMALLER_VIEWS[view])
        turn ??= turnIn(db, sessionId, row, smaller, room, true, watermark, options.links);
      if (!turn) return { status: "tooLarge", turnId: row.turnId as string };
      data.push(turn.value);
      bytes += turn.bytes + separator;
    }
    return { data, bytes, more: !next.done };
  }
}

const turnPosition = (turn: SessionTurn): Position => ({
  ordinal: turn.ordinal,
  ordinalInFrame: 0,
  id: turn.turnId,
});
const itemPosition = ({ ordinal, ordinalInFrame, itemId }: SessionItem): Position => ({
  ordinal,
  ordinalInFrame,
  id: itemId,
});

/** One turn in exactly `view`, or nothing when that view does not fit `room`. */
function turnIn(
  db: StorageDatabase,
  sessionId: string,
  row: Parameters<typeof historyTurnOf>[0],
  view: ItemsView,
  room: number,
  squeeze: boolean,
  watermark: number,
  links?: ChildLinks,
): Sized<SessionTurn> | undefined {
  const turn = historyTurnOf(row);
  const bare: SessionTurn = { ...turn, itemsView: view };
  const bytes = historyJsonBytes(bare);
  if (view === "notLoaded") return bytes <= room ? { value: bare, bytes } : undefined;
  if (view === "full") {
    const left = room - bytes - LIST_BYTES;
    if (left < 0) return;
    const list = topLevelItems(db, sessionId, turn.turnId, left, links);
    return (
      list && { value: { ...bare, items: list.items }, bytes: bytes + LIST_BYTES + list.bytes }
    );
  }
  const walked = walkSteps(db, sessionId, turn.turnId, links);
  const { stats } = turn;
  const summary = (steps: SessionTurn["steps"], last: boolean): Sized<SessionTurn> | undefined => {
    const size = steps ? historyJsonBytes({ ...bare, steps }) : bytes;
    const left = room - size - LIST_BYTES;
    if (left < 0) return;
    const list = summaryItems(db, sessionId, turn, left, last);
    if (!list) return;
    const replies = list.items.filter((item) => item.type === "agentMessage");
    // Dropping the groups before the oldest reply kept only makes the turn smaller.
    const kept =
      steps && replies.length < (stats.byType.agentMessage ?? 0)
        ? stepIndex(walked.groups, walked.agents, watermark, replies[0])
        : steps;
    const value: SessionTurn = { ...bare, ...(kept && { steps: kept }), items: list.items };
    return {
      value,
      bytes:
        (kept === steps ? size : historyJsonBytes({ ...bare, steps: kept })) +
        LIST_BYTES +
        list.bytes,
    };
  };
  // Text comes first: where the first turn does not fit, its index goes before any reply.
  const steps = stepIndex(walked.groups, walked.agents, watermark);
  if (!steps) return summary(undefined, squeeze);
  return summary(steps, false) ?? (squeeze ? summary(undefined, true) : undefined);
}

/**
 * Where the steps of a summarized turn are.
 * It walks the turn's keys, never a step's body: a turn with a thousand
 * commands costs its replies and one short line per group.
 */
function walkSteps(
  db: StorageDatabase,
  sessionId: string,
  turnId: string,
  links?: ChildLinks,
): { groups: SessionStepGroup[]; agents: SessionItem[] } {
  const agents: number[] = [];
  const spans = new Map<SessionStepGroup, { first: number; last: number }>();
  const rows = function* () {
    for (const row of readStepRows(db, sessionId, turnId, STEP_CHUNK)) {
      if (row.type === "subAgent") agents.push(row.rowid);
      yield row;
    }
  };
  const groups = stepGroups(rows(), (group, { rowid }) => {
    const span = spans.get(group);
    if (span) span.last = rowid;
    else spans.set(group, { first: rowid, last: rowid });
  });
  for (const group of groups.slice(-limits.stepGroups)) {
    const { first, last } = spans.get(group)!;
    const startedAt = readItemTimes(db, first)?.startedAt;
    const completedAt = group.open ? undefined : readItemTimes(db, last)?.completedAt;
    if (startedAt) group.startedAt = startedAt;
    if (completedAt) group.completedAt = completedAt;
  }
  return {
    groups,
    agents: agents
      .slice(-limits.summaryAgents)
      .map((rowid) => summaryAgent(withChildLink(readItem(db, rowid), links))),
  };
}

/** Every top-level item of a turn, or nothing when they are too many or too large to be all. */
function topLevelItems(
  db: StorageDatabase,
  sessionId: string,
  turnId: string,
  room: number,
  links?: ChildLinks,
): SizedList | undefined {
  const items: SessionItem[] = [];
  let bytes = 0;
  for (const key of scanRows<ItemKey>(
    db,
    itemListing({ sessionId, turnId }),
    "asc",
    undefined,
    ITEM_CHUNK,
  )) {
    if (items.length === limits.itemsPageMax) return;
    const original = withChildLink(readItem(db, key.rowid), links);
    if (
      original.type === "fileChange" &&
      !hasEvidence(original) &&
      historyJsonBytes(original) > room
    )
      return;
    const item = turnFileSummary(original);
    bytes += historyJsonBytes(item) + (items.length ? 1 : 0);
    if (bytes > room) return;
    items.push(item);
  }
  return { items, bytes };
}

/**
 * The summary of a turn from its few candidates: the first user message by id
 * (with follow-ups, every user message in order), its replies and what is
 * waiting or failed. Core's `summarizeTurn` cuts and orders them; the turn's
 * other items are never read. With `squeeze` the older replies also give way to
 * `room`: the first turn of a page has no next page to move to, and part of its
 * text is better than none.
 */
function summaryItems(
  db: StorageDatabase,
  sessionId: string,
  turn: ReturnType<typeof historyTurnOf>,
  room: number,
  squeeze: boolean,
): SizedList | undefined {
  const { turnId } = turn;
  const candidates = new Map<number, SessionItem>();
  if (hasFollowUps(turn)) {
    const listing = userMessageListing(sessionId, turnId);
    for (const key of scanRows<ItemKey>(db, listing, "asc", undefined, ITEM_CHUNK)) {
      // Leave a place for the reply; a longer conversation is read by items.
      if (candidates.size === limits.itemsPageMax - 1) return;
      candidates.set(key.rowid, readItem(db, key.rowid));
    }
  } else if (turn.firstUserItemId) {
    const first = readItemById(db, sessionId, turnId, turn.firstUserItemId);
    if (first) candidates.set(first.rowid, first.item);
  }
  let pending = 0;
  for (const key of scanRows<ItemKey>(
    db,
    pendingListing(sessionId, turnId),
    "asc",
    undefined,
    ITEM_CHUNK,
  )) {
    if (candidates.has(key.rowid)) continue;
    if (candidates.size === limits.itemsPageMax) return;
    const item = readItem(db, key.rowid);
    if ((pending += historyJsonBytes(item)) > room) return;
    candidates.set(key.rowid, item);
  }
  const summarize = (items: SessionItem[]): SizedList => {
    const byId = Object.fromEntries(items.map((item) => [item.itemId, item]));
    const summary = summarizeTurn(
      { turns: { [turnId]: turn }, items: { [turnId]: byId }, removed: [] },
      turnId,
    );
    const separators = Math.max(0, summary.length - 1);
    return {
      items: summary,
      bytes: summary.reduce((sum, item) => sum + historyJsonBytes(item), separators),
    };
  };
  const others = [...candidates.values()];
  const count = limits.itemsPageMax - others.length;
  const replies = summaryReplies(readReplies(db, sessionId, turnId, ITEM_CHUNK), count);
  let list = summarize([...others, ...replies]);
  while (squeeze && list.bytes > room && replies.length > 1) {
    replies.shift();
    list = summarize([...others, ...replies]);
  }
  return list.bytes <= room ? list : undefined;
}
