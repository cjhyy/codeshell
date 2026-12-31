import { useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  MobileClientEvent,
  MobileProjectMeta,
  MobileServerEvent,
  RoomPublic,
} from "@cjhyy/code-shell-core";
import { projectForCwd } from "../lib/format.js";
import type { ConnStatus } from "./useRemoteSocket.js";

import type {
  MobileSessionReads,
  WorkSessionSnapshot,
  WorkSelection,
} from "./mobileSessionReads.js";
import type { RemoteApp } from "./remoteAppTypes.js";
import type { SessionView } from "../session/mobileSession.js";
import { useState } from "react";

const MAX_APPROVAL_IDS = 100;
const MAX_UNREAD = 999;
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

export interface RoomBrowserDetail {
  roomId: string;
  phase: "ready" | "removed";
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
  read?: RemoteApp["workSessionRead"];
  close(): void;
}

interface RoomRecord {
  room: RoomPublic;
  lastActivityAt: number;
  unread: number;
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

const finite = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;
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
  /** This connection's catalog has arrived; until then no room is read. */
  private catalogReady = false;
  /** Connection generation the catalog was last requested on. */
  private listSentGeneration?: number;
  constructor(
    private readonly send: (event: MobileClientEvent, generation: number) => boolean,
    private readonly timers: RoomBrowserTimers = realTimers,
  ) {}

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
    if (!this.enabled) return;
    // Approvals seen on the previous connection are no longer confirmed.
    this.state = { ...this.state, list: this.buildList(this.state.list.status) };
    if (!sameHost) {
      this.records = new Map();
      this.state = { list: EMPTY_LIST };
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
    this.clearListTimer();
    if (!this.enabled) return;
    // No catalog is live any more: rooms stay readable as past content.
    const status = this.state.list.status === "error" ? "error" : "idle";
    const list = { ...this.buildList(status), stale: this.records.size > 0 };
    this.update({ list, detail: this.state.detail });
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
    if (!this.send({ type: "session-v2/rooms/list", includePendingApprovals: true }, this.generation))
      return false;
    this.listSentGeneration = this.generation;
    this.markListLoading(this.state.list.stale);
    return true;
  };

  open = (roomId: string): boolean => {
    if (!this.enabled || !this.records.has(roomId)) return false;
    if (!this.catalogReady || !this.online) return false;
    this.clearUnread(roomId);
    this.update({ ...this.state, detail: { roomId, phase: "ready" } });
    return true;
  };

  close = (): void => {
    if (this.state.detail) this.update({ ...this.state, detail: undefined });
  };

  dispose(): void {
    this.clearListTimer();
    this.listeners.clear();
  }

  observe(event: MobileServerEvent, generation: number): boolean {
    if (event.type === "auth.ok") {
      this.connected(generation, roomBrowserHostKey(event));
      return false;
    }
    // Events of a dropped connection (or another generation) change nothing.
    if (!this.enabled || !this.online || generation !== this.generation) return false;
    switch (event.type) {
      case "session-v2/rooms/list/ok":
        this.acceptList(event.rooms);
        break;
      case "session-v2/rooms/closed":
        this.patchRoom(event.roomId, (room) => ({ ...room, open: false }), []);
        break;
      case "session-v2/rooms/opened":
        if (event.status !== "missing")
          this.patchRoom(event.roomId, (room) => ({
            ...room,
            open: true,
            observing: event.status === "observing",
          }));
        break;
      case "session-v2/rooms/cli/approvalRequest":
        if (event.req.purpose !== "room-permission-mode")
          this.noteApproval(event.roomId, event.req.requestId, true);
        break;
      case "session-v2/rooms/cli/approvalResolved":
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
      nextDetail = { roomId: detail.roomId, phase: "removed" };
    }
    this.catalogReady = true;
    this.update({ list: this.buildList("ready"), ...(nextDetail ? { detail: nextDetail } : {}) });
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

  activity(roomId: string, lastActivityAt: number, changed: boolean) {
    const record = this.records.get(roomId);
    if (!record || !this.online || !this.catalogReady) return;
    const unread =
      changed && this.state.detail?.roomId !== roomId
        ? Math.min(MAX_UNREAD, record.unread + 1)
        : record.unread;
    if (unread === record.unread && record.lastActivityAt >= lastActivityAt) return;
    this.records.set(roomId, {
      ...record,
      unread,
      lastActivityAt: Math.max(record.lastActivityAt, lastActivityAt),
    });
    this.update({ ...this.state, list: this.buildList(this.state.list.status) });
  }

  private reset(): void {
    this.clearListTimer();
    this.records = new Map();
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
  reads: MobileSessionReads,
  snapshot: WorkSessionSnapshot,
): RoomBrowser | undefined {
  useEffect(() => () => model.dispose(), [model]);
  useEffect(() => model.setEnabled(enabled), [model, enabled]);
  useEffect(() => {
    if (status !== "online") model.disconnected(connectionGeneration);
  }, [model, status, connectionGeneration]);
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  const id =
    enabled && status === "online" && !state.list.stale && state.detail?.phase === "ready"
      ? "room-" + state.detail.roomId
      : undefined;
  const read = useBrowserSession(reads, snapshot, id, connectionGeneration);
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
      read,
      refreshList: model.refreshList,
      open: model.open,
      close: model.close,
    };
  }, [enabled, state, projects, model, read]);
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
      if (socket.send({ type: "session-v2/rooms/list", includePendingApprovals: true }) && browserEnabled)
        browser.listRequested();
    }
    // Pull the disk project list on connect; main re-broadcasts room.projects.ok
    // on every disk change, so a desktop add/remove/pin reaches us live too.
    socket.send({ type: "session-v2/rooms/projects" });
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
    if (socket.send({ type: "session-v2/rooms/list", includePendingApprovals: true })) browser.listRequested();
  }, [socket.status, socket.connectionGeneration, socket.send, browser, browserEnabled]);
}

/** Read a second Session without changing the foreground input target or its draft. */
function useBrowserSession(
  reads: MobileSessionReads,
  snapshot: WorkSessionSnapshot,
  id: string | undefined,
  generation: number,
): RemoteApp["workSessionRead"] | undefined {
  const [attempt, retry] = useState(0);
  const [opened, setOpened] = useState<{
    id: string;
    generation: number;
    watch: ReturnType<MobileSessionReads["watchRoom"]>;
    view?: SessionView;
    failed?: boolean;
  }>();
  const foreground = snapshot.selection?.sessionId === id;
  const ready = reads.connected;
  useEffect(() => {
    if (!id || !ready) return;
    let current = true;
    const watch = reads.watchRoom(id);
    setOpened({ id, generation, watch });
    void watch.ready.then(
      (view) => {
        if (current) setOpened({ id, generation, watch, view });
      },
      () => {
        if (current) setOpened({ id, generation, watch, failed: true });
      },
    );
    return () => {
      current = false;
      watch.close();
    };
  }, [reads, ready, id, generation, attempt, foreground]);
  if (!id) return;
  const current = opened?.id === id && opened.generation === generation ? opened : undefined;
  const session = current?.watch.valid() ? current.view?.state : undefined;
  const selection: WorkSelection = {
    sessionId: id,
    phase:
      snapshot.status === "upgrade"
        ? "upgrade"
        : current && !current.watch.valid()
          ? "denied"
          : current?.failed
            ? "error"
            : session
              ? "ready"
              : "loading",
    session,
    cwd: session?.session?.workspace?.root,
  };
  function view() {
    if (!current?.watch.valid() || !current.view) throw Error("Session unavailable");
    return current.view;
  }
  return {
    ...snapshot,
    selection,
    hostId: reads.hostId,
    readFile: reads.readFile,
    retry: () => retry((n) => n + 1),
    expand: async (turnId) => {
      await view().expand(turnId);
    },
    collapse: async (turnId) => {
      await view().collapse(turnId);
    },
    loadLatest: async () => view().latest(),
    loadEarlier: async () => {
      if (view().state.hasOlder) await view().older();
    },
    readRange: (...args) => view().readRange(...args),
    readItem: async (turnId, itemId) => {
      const result = await view().readItems({ turnId, itemIds: [itemId] });
      const item = result.data.find((value) => value.itemId === itemId);
      if (!item) throw Error("Session item unavailable");
      return item;
    },
  };
}
