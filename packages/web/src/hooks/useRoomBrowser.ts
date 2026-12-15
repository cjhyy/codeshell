import { useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  MobileClientEvent,
  MobileProjectMeta,
  MobileServerEvent,
  RoomPublic,
} from "@cjhyy/code-shell-core";
import { RoomHistoryAccumulator } from "../lib/roomHistory.js";
import { readRoomItemDetail, type RoomItemDetail } from "../lib/roomItemDetail.js";
import { projectForCwd } from "../lib/format.js";
import { isRoomAssistantOutput } from "./roomAttention.js";
import type { ConnStatus } from "./useRemoteSocket.js";

/**
 * Read-only browsing of the Host's external CLI rooms (Claude Code / Codex).
 *
 * The catalog is the Host's `room.list` (requested with
 * `includePendingApprovals`, the same read the app already makes on connect);
 * a room's detail is its own room log read through paged, correlated
 * `room.history` requests. Browsing never opens, closes, subscribes to, sends
 * into or answers anything, and never touches the app's bound room, session,
 * conversation or approval state: every reply it asked for carries a request id
 * with this browser's prefix and is consumed here, while shared live events are
 * only observed.
 */

export const ROOM_BROWSER_PAGE_SIZE = 200;
/** Newest room-log messages one detail view holds. */
export const ROOM_BROWSER_MAX_ENTRIES = 1_000;
/** Live messages buffered while a frozen range is still being paged. */
export const ROOM_BROWSER_LIVE_BUFFER = 500;
const MAX_READ_MESSAGES = ROOM_BROWSER_MAX_ENTRIES * 2;
const MAX_READ_PAGES = Math.ceil(MAX_READ_MESSAGES / ROOM_BROWSER_PAGE_SIZE) + 2;
const MAX_TEXT = 100_000;
const MAX_LABEL = 200;
const MAX_APPROVAL_IDS = 100;
const MAX_UNREAD = 999;
export const ROOM_BROWSER_SLOW_MS = 5_000;
export const ROOM_BROWSER_READ_TIMEOUT_MS = 30_000;
export const ROOM_BROWSER_LIST_TIMEOUT_MS = 20_000;

export type RoomBrowserStatus = "running" | "observing" | "closed";

/** Only a Host snapshot (or a live event after one) makes approvals known. */
export type RoomBrowserApprovals =
  | { known: true; count: number; requestIds: readonly string[] }
  | { known: false };

export interface RoomBrowserRoom {
  roomId: string;
  kind: RoomPublic["kind"];
  name: string;
  /** Another listed room has the same name: show more than the name. */
  duplicateName: boolean;
  cwd: string;
  /** The Host project containing `cwd`, when the project list has one. */
  project?: { id?: string; name: string; path: string };
  /** External CLI session id; absent for rooms not bound to one. */
  sessionId?: string;
  status: RoomBrowserStatus;
  permissionMode: RoomPublic["permissionMode"];
  modelKey?: string | null;
  createdAt: number;
  /** Host activity clock, advanced by live room messages seen on this connection. */
  lastActivityAt: number;
  pendingApprovals: RoomBrowserApprovals;
  /** Assistant messages seen live on this connection while not shown here (local only). */
  unreadCount: number;
}

export interface RoomBrowserList {
  status: "idle" | "loading" | "ready" | "error";
  error?: string;
  /** Rooms are from an earlier connection to this computer, awaiting the new catalog. */
  stale: boolean;
  /** Newest activity first; ties by room id. */
  rooms: readonly RoomBrowserRoom[];
}

export type RoomBrowserAttachment = { name: string; size: number; mime?: string };

/** A room-log message reduced to typed, renderable fields. Raw tool input is never carried. */
export type RoomBrowserEntry =
  | { kind: "user"; seq: number; ts: number; text: string; attachments?: RoomBrowserAttachment[] }
  | { kind: "assistant"; seq: number; ts: number; text: string }
  | { kind: "tool"; seq: number; ts: number; toolName: string; toolId?: string; summary?: string }
  | {
      kind: "toolResult";
      seq: number;
      ts: number;
      toolId?: string;
      summary?: string;
      isError: boolean;
      /** Validated reference to the stored body (sizes only, never the body). */
      detail?: RoomItemDetail;
    }
  | { kind: "turnEnd"; seq: number; ts: number; reason?: string }
  | { kind: "status"; seq: number; ts: number; text: string }
  | { kind: "error"; seq: number; ts: number; text: string; diagnostic?: string }
  | { kind: "exit"; seq: number; ts: number; code?: string }
  /** Unknown or bookkeeping line: identified, never interpreted. */
  | { kind: "other"; seq: number; ts: number; from: string; type: string };

export type RoomBrowserPhase =
  | "loading"
  | "ready"
  | "error"
  /** The Host answered without a frozen page: it cannot serve complete room history. */
  | "unsupported"
  /** The connection dropped; the view resumes after a new connection's catalog. */
  | "offline"
  /** The room is no longer in the Host catalog. */
  | "removed";

export interface RoomBrowserDetail {
  roomId: string;
  phase: RoomBrowserPhase;
  /** A read is in flight (or waiting for the catalog) while earlier verified entries stay shown. */
  refreshing: boolean;
  /**
   * Entries were verified on an earlier connection or before a failed read and
   * are not confirmed current: offline, or waiting for this connection's
   * catalog and read. Show them as past content only.
   */
  stale: boolean;
  /** The current page has taken longer than usual. */
  slow: boolean;
  error?: string;
  /** Contiguous by seq, oldest first, bounded to ROOM_BROWSER_MAX_ENTRIES. */
  entries: readonly RoomBrowserEntry[];
  /** Highest room-log seq shown; absent before the first verified read. */
  throughSeq?: number;
  /** Earlier room-log messages not held by this view. */
  omittedBefore: number;
  /** Newer messages exist past a gap; `refresh()` reads them. */
  newerAvailable: boolean;
  /** The room's own record only, not every CLI transcript line. */
  coverage: "room-log";
}

export interface RoomBrowserState {
  list: RoomBrowserList;
  detail?: RoomBrowserDetail;
}

export interface RoomBrowser extends RoomBrowserState {
  /** Re-read the catalog (one room.list). Returns false when offline. */
  refreshList(): boolean;
  /** Show one listed room. Returns false for a room the catalog does not list. */
  open(roomId: string): boolean;
  /** Read what is newer (or retry a failed/unsupported read). */
  refresh(): boolean;
  close(): void;
}

interface RoomRecord {
  room: RoomPublic;
  lastActivityAt: number;
  unread: number;
}

interface ActiveRead {
  roomId: string;
  generation: number;
  token: number;
  sinceSeq: number;
  /** Replace the shown entries (initial / tail) or extend them (incremental). */
  replace: boolean;
  /** A first page may switch a too-long read to its newest window once. */
  mayTail: boolean;
  accumulator: RoomHistoryAccumulator;
  pages: number;
  requestId?: string;
  live: Map<number, unknown>;
  liveOverflow: boolean;
  slowTimer?: unknown;
  timeoutTimer?: unknown;
}

export interface RoomBrowserTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: RoomBrowserTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const EMPTY_LIST: RoomBrowserList = { status: "idle", stale: false, rooms: [] };
const EMPTY_STATE: RoomBrowserState = { list: EMPTY_LIST };

const text = (value: unknown, max = MAX_TEXT): string | undefined =>
  typeof value === "string" ? value.slice(0, max) : undefined;
const finite = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;
const seqOf = (msg: unknown): number | undefined => {
  const seq = (msg as { seq?: unknown } | null)?.seq;
  return Number.isSafeInteger(seq) && (seq as number) > 0 ? (seq as number) : undefined;
};

/** Map one validated room-log message to a renderable entry. */
export function roomBrowserEntry(msg: unknown): RoomBrowserEntry {
  const m = (msg ?? {}) as Record<string, unknown>;
  const seq = seqOf(m) ?? 0;
  const ts = finite(m.ts);
  const from = text(m.from, 32) ?? "unknown";
  const type = text(m.type, 64) ?? "unknown";
  const summary = text(m.summary, MAX_LABEL * 10);
  const toolId = text(m.toolId, MAX_LABEL);
  if (from === "user" && type === "text") {
    const attachments = Array.isArray(m.attachments)
      ? m.attachments.flatMap((item): RoomBrowserAttachment[] => {
          const a = item as Record<string, unknown> | null;
          const name = text(a?.name, MAX_LABEL);
          if (!name || !Number.isSafeInteger(a?.size) || (a!.size as number) < 0) return [];
          const mime = text(a!.mime, MAX_LABEL);
          return [{ name, size: a!.size as number, ...(mime ? { mime } : {}) }];
        })
      : [];
    return {
      kind: "user",
      seq,
      ts,
      text: text(m.text) ?? "",
      ...(attachments.length ? { attachments } : {}),
    };
  }
  if (from === "agent" && type === "text")
    return { kind: "assistant", seq, ts, text: text(m.text) ?? "" };
  if (type === "tool")
    return {
      kind: "tool",
      seq,
      ts,
      toolName: text(m.tool, MAX_LABEL) ?? "tool",
      ...(toolId ? { toolId } : {}),
      ...(summary !== undefined ? { summary } : {}),
    };
  if (type === "tool_result") {
    const detail = m.detail === undefined ? undefined : readRoomItemDetail(m.detail);
    return {
      kind: "toolResult",
      seq,
      ts,
      ...(toolId ? { toolId } : {}),
      ...(summary !== undefined ? { summary } : {}),
      isError: m.isError === true,
      ...(detail ? { detail } : {}),
    };
  }
  if (type === "turn_end") {
    const reason = text(m.reason, MAX_LABEL);
    return { kind: "turnEnd", seq, ts, ...(reason ? { reason } : {}) };
  }
  if (type === "status" && from === "system" && typeof m.text === "string" && m.text.trim())
    return { kind: "status", seq, ts, text: text(m.text)! };
  if (type === "error") {
    const diagnostic =
      from === "system" && m.reason === "thread_occupied" ? text(m.summary, 512) : undefined;
    return {
      kind: "error",
      seq,
      ts,
      text: text(m.text) ?? "",
      ...(diagnostic ? { diagnostic } : {}),
    };
  }
  if (type === "agent_exit") {
    const code = text(m.reason, 32);
    return { kind: "exit", seq, ts, ...(code ? { code } : {}) };
  }
  return { kind: "other", seq, ts, from, type };
}

function statusOf(room: RoomPublic): RoomBrowserStatus {
  if (!room.open) return "closed";
  return room.observing ? "observing" : "running";
}

/** Plain state machine behind `useRoomBrowser`; exported for deterministic tests. */
export class RoomBrowserModel {
  private state: RoomBrowserState = EMPTY_STATE;
  private readonly listeners = new Set<() => void>();
  private enabled = false;
  private online = false;
  private generation?: number;
  private hostKey?: string;
  private records = new Map<string, RoomRecord>();
  /** Rooms whose approvals this connection has a Host snapshot for. */
  private confirmed = new Map<string, readonly string[]>();
  private listTimer?: unknown;
  private read?: ActiveRead;
  private readCounter = 0;
  /** This connection's catalog has arrived; until then no room is read. */
  private catalogReady = false;
  /** Connection generation the catalog was last requested on. */
  private listSentGeneration?: number;
  /** The one read wanted once reading is allowed (the latest choice wins). */
  private pending?: { roomId: string; full: boolean };
  readonly requestPrefix: string;

  constructor(
    private readonly send: (event: MobileClientEvent, generation: number) => boolean,
    private readonly timers: RoomBrowserTimers = realTimers,
  ) {
    const nonce =
      globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10);
    this.requestPrefix = `room-browser:${nonce}:`;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): RoomBrowserState => this.state;

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.reset();
    // The connect effect issues the catalog read when the feature turns on.
    if (enabled && this.online) this.markListLoading(false);
  }

  /** A new authenticated connection. `hostKey` undefined = identity unknown. */
  connected(generation: number, hostKey: string | undefined): void {
    const sameHost = hostKey !== undefined && hostKey === this.hostKey;
    this.generation = generation;
    this.hostKey = hostKey;
    this.online = true;
    this.catalogReady = false;
    this.confirmed = new Map();
    // A same-pairing handoff arrives here without a disconnect: whatever was
    // being read belongs to the previous connection and must be resumed.
    const reading = this.read;
    this.cancelRead();
    if (!this.enabled) return;
    // Approvals seen on the previous connection are no longer confirmed.
    this.state = { ...this.state, list: this.buildList(this.state.list.status) };
    if (!sameHost) {
      this.records = new Map();
      this.pending = undefined;
      this.state = { list: EMPTY_LIST };
    } else {
      const detail = this.suspend(reading);
      this.state = { ...this.state, ...(detail ? { detail } : {}) };
    }
    this.markListLoading(this.records.size > 0);
  }

  /** The connection of `generation` is no longer online (stale calls are ignored). */
  disconnected(generation: number): void {
    if (!this.online || generation !== this.generation) return;
    this.online = false;
    this.catalogReady = false;
    // Approvals are unknown until a new connection's snapshot confirms them.
    this.confirmed = new Map();
    const reading = this.read;
    this.cancelRead();
    this.clearListTimer();
    if (!this.enabled) return;
    // No catalog is live any more: rooms stay readable as past content.
    const status = this.state.list.status === "error" ? "error" : "idle";
    const list = { ...this.buildList(status), stale: this.records.size > 0 };
    const detail = this.suspend(reading);
    this.update({ list, ...(detail ? { detail } : {}) });
  }

  /**
   * The connection the detail was verified on is gone (dropped or handed
   * off). Keep its verified entries marked past and remember the one read to
   * resume once the next catalog confirms the room.
   */
  private suspend(reading: ActiveRead | undefined): RoomBrowserDetail | undefined {
    const detail = this.state.detail;
    if (!detail || detail.phase === "removed") return detail;
    const pending = this.pending?.roomId === detail.roomId ? this.pending : undefined;
    if (pending || reading || detail.phase === "ready" || detail.phase === "loading") {
      this.pending = {
        roomId: detail.roomId,
        full: pending ? pending.full : reading ? reading.replace : detail.throughSeq === undefined,
      };
      return { ...detail, ...this.waiting() };
    }
    // An error or unsupported view stays as it was, marked past; it is not retried.
    return { ...detail, stale: true, refreshing: false, slow: false };
  }

  /** The app sent the catalog read (connect effect or refreshList). */
  listRequested(): void {
    if (!this.enabled) return;
    this.listSentGeneration = this.generation;
    this.markListLoading(this.state.list.stale);
  }

  /** This connection has not been asked for its catalog yet. */
  catalogMissing(): boolean {
    return (
      this.enabled &&
      this.online &&
      this.generation !== undefined &&
      this.listSentGeneration !== this.generation
    );
  }

  refreshList = (): boolean => {
    if (!this.enabled || this.generation === undefined || !this.online) return false;
    if (!this.send({ type: "room.list", includePendingApprovals: true }, this.generation))
      return false;
    this.listSentGeneration = this.generation;
    this.markListLoading(this.state.list.stale);
    return true;
  };

  open = (roomId: string): boolean => {
    if (!this.enabled || !this.records.has(roomId)) return false;
    const current = this.state.detail;
    if (current?.roomId === roomId && current.phase !== "removed") {
      // Already shown, being read or waiting: nothing new to ask for.
      if (this.read || this.pending || (current.phase === "ready" && !current.stale)) return true;
      if (current.throughSeq !== undefined) return this.refresh();
    }
    this.cancelRead();
    this.pending = undefined;
    this.clearUnread(roomId);
    this.update({
      ...this.state,
      detail: {
        roomId,
        phase: "loading",
        refreshing: false,
        stale: false,
        slow: false,
        entries: [],
        omittedBefore: 0,
        newerAvailable: false,
        coverage: "room-log",
      },
    });
    this.beginRead(true);
    return true;
  };

  refresh = (): boolean => {
    const detail = this.state.detail;
    if (!this.enabled || !detail || detail.phase === "removed" || this.read) return false;
    this.beginRead(false);
    return true;
  };

  close = (): void => {
    this.cancelRead();
    this.pending = undefined;
    if (this.state.detail) this.update({ ...this.state, detail: undefined });
  };

  dispose(): void {
    this.cancelRead();
    this.clearListTimer();
    this.listeners.clear();
  }

  /**
   * See one server event. Returns true only for a reply to one of this
   * browser's own requests (current or stale); shared events are observed
   * and left for the app.
   */
  observe(event: MobileServerEvent, generation: number): boolean {
    if (event.type === "auth.ok") {
      this.connected(generation, roomBrowserHostKey(event));
      return false;
    }
    if (
      (event.type === "room.history.ok" || event.type === "room.error") &&
      typeof event.requestId === "string" &&
      event.requestId.startsWith(this.requestPrefix)
    ) {
      if (this.enabled) this.reply(event, generation);
      return true;
    }
    // Events of a dropped connection (or another generation) change nothing.
    if (!this.enabled || !this.online || generation !== this.generation) return false;
    switch (event.type) {
      case "room.list.ok":
        this.acceptList(event.rooms);
        break;
      case "room.message":
        this.acceptLive(event.roomId, event.msg);
        break;
      case "room.closed":
        this.patchRoom(event.roomId, (room) => ({ ...room, open: false }), []);
        break;
      case "room.opened":
        if (event.status !== "missing")
          this.patchRoom(event.roomId, (room) => ({
            ...room,
            open: true,
            observing: event.status === "observing",
          }));
        break;
      case "room.recovery":
        // The room log was rebuilt: verified entries may no longer match it.
        if (this.state.detail?.roomId === event.roomId && this.state.detail.phase !== "removed") {
          this.cancelRead();
          this.setDetail({
            entries: [],
            throughSeq: undefined,
            omittedBefore: 0,
            newerAvailable: false,
          });
          this.beginRead(true);
        }
        break;
      case "ccRoom.approvalRequest":
        if (event.req.purpose !== "room-permission-mode")
          this.noteApproval(event.roomId, event.req.requestId, true);
        break;
      case "ccRoom.approvalResolved":
        this.noteApproval(event.roomId, event.requestId, false);
        break;
      default:
        break;
    }
    return false;
  }

  // ── catalog ──────────────────────────────────────────────────────────

  private markListLoading(stale: boolean): void {
    this.clearListTimer();
    this.listTimer = this.timers.set(() => {
      this.listTimer = undefined;
      if (this.state.list.status === "loading")
        this.update({
          ...this.state,
          list: { ...this.state.list, status: "error", error: "读取房间列表超时，请重试。" },
        });
    }, ROOM_BROWSER_LIST_TIMEOUT_MS);
    const list = this.state.list;
    this.update({
      ...this.state,
      list: { ...list, status: "loading", error: undefined, stale },
    });
  }

  private clearListTimer(): void {
    if (this.listTimer !== undefined) this.timers.clear(this.listTimer);
    this.listTimer = undefined;
  }

  private acceptList(rooms: readonly RoomPublic[]): void {
    this.clearListTimer();
    // A list where every room carries pendingApprovalIds is a Host snapshot
    // for this device; an unsolicited broadcast carries none.
    if (rooms.every((room) => Array.isArray(room.pendingApprovalIds))) {
      this.confirmed = new Map(
        rooms.map((room) => [
          room.id,
          room.open ? room.pendingApprovalIds!.slice(-MAX_APPROVAL_IDS) : [],
        ]),
      );
    } else {
      const ids = new Set(rooms.map((room) => room.id));
      for (const id of [...this.confirmed.keys()]) if (!ids.has(id)) this.confirmed.delete(id);
    }
    const next = new Map<string, RoomRecord>();
    for (const room of rooms) {
      if (!room || typeof room.id !== "string" || next.has(room.id)) continue;
      const previous = this.records.get(room.id);
      next.set(room.id, {
        room,
        lastActivityAt: Math.max(finite(room.lastActiveAt), previous?.lastActivityAt ?? 0),
        unread: previous?.unread ?? 0,
      });
    }
    this.records = next;
    const detail = this.state.detail;
    let nextDetail = detail;
    if (detail && !next.has(detail.roomId)) {
      this.cancelRead();
      this.pending = undefined;
      nextDetail = {
        ...detail,
        phase: "removed",
        refreshing: false,
        stale: false,
        slow: false,
        error: undefined,
        entries: [],
        throughSeq: undefined,
        omittedBefore: 0,
        newerAvailable: false,
      };
    }
    this.catalogReady = true;
    this.update({ list: this.buildList("ready"), ...(nextDetail ? { detail: nextDetail } : {}) });
    const pending = this.pending;
    if (pending && nextDetail?.roomId === pending.roomId) this.beginRead(pending.full);
    else this.pending = undefined;
  }

  private patchRoom(roomId: string, patch: (room: RoomPublic) => RoomPublic, approvals?: string[]) {
    const record = this.records.get(roomId);
    if (!record) return;
    this.records.set(roomId, { ...record, room: patch(record.room) });
    // A room's end denies every pending approval on the Host.
    if (approvals) this.confirmed.set(roomId, approvals);
    this.update({ ...this.state, list: this.buildList(this.state.list.status) });
  }

  private noteApproval(roomId: string, requestId: string, pending: boolean): void {
    const current = this.confirmed.get(roomId);
    if (!current || !this.records.has(roomId) || typeof requestId !== "string") return;
    if (pending === current.includes(requestId)) return;
    this.confirmed.set(
      roomId,
      pending
        ? [...current, requestId].slice(-MAX_APPROVAL_IDS)
        : current.filter((id) => id !== requestId),
    );
    this.update({ ...this.state, list: this.buildList(this.state.list.status) });
  }

  private clearUnread(roomId: string): void {
    const record = this.records.get(roomId);
    if (!record?.unread) return;
    this.records.set(roomId, { ...record, unread: 0 });
    this.update({ ...this.state, list: this.buildList(this.state.list.status) });
  }

  private buildList(status: RoomBrowserList["status"]): RoomBrowserList {
    const names = new Map<string, number>();
    for (const { room } of this.records.values())
      names.set(room.name, (names.get(room.name) ?? 0) + 1);
    const rooms = [...this.records.values()]
      .map(({ room, lastActivityAt, unread }): RoomBrowserRoom => {
        const approvals = this.confirmed.get(room.id);
        return {
          roomId: room.id,
          kind: room.kind,
          name: room.name,
          duplicateName: (names.get(room.name) ?? 0) > 1,
          cwd: room.cwd,
          ...(room.sessionId ? { sessionId: room.sessionId } : {}),
          status: statusOf(room),
          permissionMode: room.permissionMode,
          ...(room.modelKey !== undefined ? { modelKey: room.modelKey } : {}),
          createdAt: finite(room.createdAt),
          lastActivityAt,
          pendingApprovals: !room.open
            ? { known: true, count: 0, requestIds: [] }
            : approvals
              ? { known: true, count: approvals.length, requestIds: approvals }
              : { known: false },
          unreadCount: unread,
        };
      })
      .sort(
        (a, b) =>
          b.lastActivityAt - a.lastActivityAt ||
          (a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0),
      );
    return {
      status,
      ...(status === "error" ? { error: this.state.list.error } : {}),
      stale: status === "ready" ? false : this.state.list.stale,
      rooms,
    };
  }

  // ── detail ───────────────────────────────────────────────────────────

  private acceptLive(roomId: string, msg: unknown): void {
    const record = this.records.get(roomId);
    if (!record) return;
    const ts = (msg as { ts?: unknown } | null)?.ts;
    const shown = this.state.detail?.roomId === roomId;
    let changed = false;
    if (typeof ts === "number" && Number.isFinite(ts) && ts > record.lastActivityAt) {
      record.lastActivityAt = ts;
      changed = true;
    }
    if (!shown && isRoomAssistantOutput(msg) && record.unread < MAX_UNREAD) {
      record.unread++;
      changed = true;
    }
    if (changed) this.update({ ...this.state, list: this.buildList(this.state.list.status) });
    if (!shown) return;
    const seq = seqOf(msg);
    if (seq === undefined) return;
    const read = this.read;
    if (read?.roomId === roomId) {
      if (read.live.has(seq)) return;
      if (read.live.size >= ROOM_BROWSER_LIVE_BUFFER) read.liveOverflow = true;
      else read.live.set(seq, msg);
      return;
    }
    const detail = this.state.detail!;
    // Unconfirmed content is not extended: the resumed read covers these messages.
    if (detail.stale || detail.throughSeq === undefined || seq <= detail.throughSeq) return;
    if (seq === detail.throughSeq + 1 && (detail.phase === "ready" || detail.phase === "error")) {
      this.setDetail(this.withEntries(detail.entries, [roomBrowserEntry(msg)], seq));
      return;
    }
    if (!detail.newerAvailable) this.setDetail({ newerAvailable: true });
  }

  /** How a detail looks while its read waits for a connection or its catalog. */
  private waiting(): Partial<RoomBrowserDetail> {
    const entries = this.state.detail?.entries.length ?? 0;
    return {
      phase: this.online ? "loading" : "offline",
      refreshing: this.online && entries > 0,
      stale: true,
      slow: false,
      error: undefined,
    };
  }

  /**
   * The single entry for every read of the shown room (open, refresh, room
   * recovery, resume). Nothing is sent before this connection's catalog has
   * confirmed the room; until then only the latest intent is remembered.
   */
  private beginRead(full: boolean): void {
    const detail = this.state.detail;
    if (!detail || detail.phase === "removed") return;
    this.cancelRead();
    const wantFull = full || (this.pending?.roomId === detail.roomId && this.pending.full);
    if (!this.online || !this.catalogReady) {
      this.pending = { roomId: detail.roomId, full: wantFull };
      this.setDetail(this.waiting());
      return;
    }
    this.pending = undefined;
    const incremental = !wantFull && detail.throughSeq !== undefined;
    this.setDetail({
      phase: incremental && !detail.stale ? "ready" : "loading",
      refreshing: incremental,
      slow: false,
      error: undefined,
    });
    this.startRead(detail.roomId, incremental ? detail.throughSeq! : 0, !incremental);
  }

  private startRead(roomId: string, sinceSeq: number, replace: boolean): void {
    this.cancelRead();
    if (this.generation === undefined) return;
    const read: ActiveRead = {
      roomId,
      generation: this.generation,
      token: ++this.readCounter,
      sinceSeq,
      replace,
      mayTail: true,
      accumulator: new RoomHistoryAccumulator(sinceSeq),
      pages: 0,
      live: new Map(),
      liveOverflow: false,
    };
    this.read = read;
    this.requestPage(read, undefined);
  }

  private requestPage(read: ActiveRead, cursor: string | undefined): void {
    this.clearReadTimers(read);
    if (++read.pages > MAX_READ_PAGES) return this.failRead("房间记录过长，已停止读取。");
    const requestId = `${this.requestPrefix}${read.token}:${read.pages}`;
    read.requestId = requestId;
    const sent = this.send(
      {
        type: "room.history",
        roomId: read.roomId,
        page: true,
        limit: ROOM_BROWSER_PAGE_SIZE,
        requestId,
        ...(cursor ? { cursor } : { sinceSeq: read.sinceSeq }),
      },
      read.generation,
    );
    if (!sent) {
      // The socket is gone: wait for a new connection's catalog, as after a drop.
      this.cancelRead();
      this.pending = { roomId: read.roomId, full: read.replace };
      this.setDetail({ phase: "offline", refreshing: false, slow: false, stale: true });
      return;
    }
    read.slowTimer = this.timers.set(() => {
      if (this.read === read) this.setDetail({ slow: true });
    }, ROOM_BROWSER_SLOW_MS);
    read.timeoutTimer = this.timers.set(() => {
      if (this.read === read) this.failRead("读取房间记录超时，请重试。");
    }, ROOM_BROWSER_READ_TIMEOUT_MS);
  }

  private reply(
    event: Extract<MobileServerEvent, { type: "room.history.ok" | "room.error" }>,
    generation: number,
  ): void {
    const read = this.read;
    if (
      !read ||
      read.requestId !== event.requestId ||
      read.generation !== generation ||
      (event.roomId !== undefined && event.roomId !== read.roomId)
    )
      return;
    read.requestId = undefined;
    this.clearReadTimers(read);
    if (event.type === "room.error") return this.failRead(event.message || "读取房间记录失败。");
    if (!event.page) {
      this.cancelRead();
      this.setDetail({
        phase: "unsupported",
        refreshing: false,
        slow: false,
        error: "这台电脑不支持分页读取房间记录，请更新桌面端。",
      });
      return;
    }
    const page = event.page;
    if (
      read.mayTail &&
      Number.isSafeInteger(page.throughSeq) &&
      page.throughSeq - read.sinceSeq > ROOM_BROWSER_MAX_ENTRIES
    ) {
      // Too long to hold: read the newest window from a fresh frozen range.
      read.mayTail = false;
      read.replace = true;
      read.sinceSeq = page.throughSeq - ROOM_BROWSER_MAX_ENTRIES;
      read.accumulator = new RoomHistoryAccumulator(read.sinceSeq);
      this.requestPage(read, undefined);
      return;
    }
    read.mayTail = false;
    let cursor: string | undefined;
    try {
      cursor = read.accumulator.accept({ ...page, messages: event.messages });
      if (read.accumulator.messages.length > MAX_READ_MESSAGES)
        throw new Error("房间记录增长过快，请稍后刷新。");
    } catch (error) {
      return this.failRead(error instanceof Error ? error.message : String(error));
    }
    if (cursor) return this.requestPage(read, cursor);
    this.commit(read, page.throughSeq);
  }

  private commit(read: ActiveRead, throughSeq: number): void {
    this.read = undefined;
    const detail = this.state.detail;
    if (!detail || detail.roomId !== read.roomId) return;
    const fresh = read.accumulator.messages.map(roomBrowserEntry);
    let through = throughSeq;
    let newer = read.liveOverflow;
    for (const [seq, msg] of [...read.live.entries()].sort(([a], [b]) => a - b)) {
      if (seq <= through) continue;
      if (seq !== through + 1) {
        newer = true;
        break;
      }
      fresh.push(roomBrowserEntry(msg));
      through = seq;
    }
    const base = read.replace ? [] : detail.entries;
    this.clearUnread(read.roomId);
    this.setDetail({
      ...this.withEntries(base, fresh, through, read.replace ? read.sinceSeq : undefined),
      phase: "ready",
      refreshing: false,
      stale: false,
      slow: false,
      error: undefined,
      newerAvailable: newer,
    });
  }

  private withEntries(
    base: readonly RoomBrowserEntry[],
    added: RoomBrowserEntry[],
    throughSeq: number,
    sinceSeq?: number,
  ): Partial<RoomBrowserDetail> {
    let entries = base.length ? [...base, ...added] : added;
    if (entries.length > ROOM_BROWSER_MAX_ENTRIES)
      entries = entries.slice(entries.length - ROOM_BROWSER_MAX_ENTRIES);
    const first = entries[0]?.seq ?? (sinceSeq ?? throughSeq) + 1;
    return { entries, throughSeq, omittedBefore: Math.max(0, first - 1) };
  }

  private failRead(message: string): void {
    this.cancelRead();
    this.setDetail({ phase: "error", refreshing: false, slow: false, error: message });
  }

  private cancelRead(): void {
    const read = this.read;
    if (!read) return;
    this.read = undefined;
    this.clearReadTimers(read);
  }

  private clearReadTimers(read: ActiveRead): void {
    if (read.slowTimer !== undefined) this.timers.clear(read.slowTimer);
    if (read.timeoutTimer !== undefined) this.timers.clear(read.timeoutTimer);
    read.slowTimer = read.timeoutTimer = undefined;
  }

  private setDetail(patch: Partial<RoomBrowserDetail>): void {
    const detail = this.state.detail;
    if (!detail) return;
    this.update({ ...this.state, detail: { ...detail, ...patch } });
  }

  private reset(): void {
    this.cancelRead();
    this.clearListTimer();
    this.records = new Map();
    this.pending = undefined;
    this.catalogReady = false;
    this.listSentGeneration = undefined;
    this.update(EMPTY_STATE);
  }

  private update(next: RoomBrowserState): void {
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }
}

/** Identity of the computer a connection reached; undefined when the Host does not say. */
export function roomBrowserHostKey(event: MobileServerEvent): string | undefined {
  if (event.type !== "auth.ok") return undefined;
  const host = event.host?.environmentId || event.sessionReadHostId;
  return host ? JSON.stringify([host, event.device?.id ?? ""]) : undefined;
}

/**
 * React binding for a model the app created once (its `observe` must see every
 * server event). Returns the UI surface only while the feature is enabled.
 */
export function useRoomBrowser(
  model: RoomBrowserModel,
  enabled: boolean,
  status: ConnStatus,
  connectionGeneration: number,
  projects: readonly MobileProjectMeta[],
): RoomBrowser | undefined {
  useEffect(() => () => model.dispose(), [model]);
  useEffect(() => model.setEnabled(enabled), [model, enabled]);
  useEffect(() => {
    if (status !== "online") model.disconnected(connectionGeneration);
  }, [model, status, connectionGeneration]);
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  return useMemo((): RoomBrowser | undefined => {
    if (!enabled) return undefined;
    const rooms = state.list.rooms.map((room): RoomBrowserRoom => {
      const project = projectForCwd(room.cwd, projects as MobileProjectMeta[]);
      if (!project) return room;
      const { id, name, path } = project;
      return { ...room, project: { ...(id ? { id } : {}), name, path } };
    });
    return {
      list: { ...state.list, rooms },
      ...(state.detail ? { detail: state.detail } : {}),
      refreshList: model.refreshList,
      open: model.open,
      refresh: model.refresh,
      close: model.close,
    };
  }, [enabled, state, projects, model]);
}

/**
 * The connect-time catalog reads (formerly inline in useRemoteApp): one
 * room.list with approval snapshots when rooms are needed, and the project
 * list. The browser is told when its catalog read went out.
 */
export function useRoomListRequest(
  socket: {
    status: ConnStatus;
    send: (event: MobileClientEvent) => boolean;
    connectionGeneration?: number;
  },
  requestRoomList: boolean,
  externalCliSessions: boolean,
  activeCwd: string | null | undefined,
  browser: RoomBrowserModel,
  browserEnabled: boolean,
  setLoadingKey: (key: "rooms", value: boolean) => void,
): void {
  useEffect(() => {
    if (socket.status !== "online") return;
    if (requestRoomList) {
      if (externalCliSessions) setLoadingKey("rooms", true);
      if (socket.send({ type: "room.list", includePendingApprovals: true }) && browserEnabled)
        browser.listRequested();
    }
    // Pull the disk project list on connect; main re-broadcasts room.projects.ok
    // on every disk change, so a desktop add/remove/pin reaches us live too.
    socket.send({ type: "room.projects" });
  }, [
    socket.status,
    socket.send,
    activeCwd,
    requestRoomList,
    externalCliSessions,
    browser,
    browserEnabled,
    setLoadingKey,
  ]);
  // A same-pairing handoff authenticates a new connection while the status
  // stays online, so the effect above does not run again. The browser still
  // needs that connection's own catalog before it may read any room: ask once.
  useEffect(() => {
    if (socket.status !== "online" || !browserEnabled || !browser.catalogMissing()) return;
    if (socket.send({ type: "room.list", includePendingApprovals: true })) browser.listRequested();
  }, [socket.status, socket.connectionGeneration, socket.send, browser, browserEnabled]);
}
