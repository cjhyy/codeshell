import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileClientEvent, MobileServerEvent, RoomPublic } from "@cjhyy/code-shell-core";
import { notifyFailure, notifyLocal } from "./useRemoteNotice.js";

type Kind = "claude-code" | "codex";
type Mode = "default" | "acceptEdits" | "bypassPermissions";

/** A CLI room this tab asked the Host to create, until the Host answers. */
export interface CcRoomCreateRequest {
  cwd: string;
  kind: Kind;
  permissionMode?: Mode;
}

/** The Host created this tab's room: bind it as the viewed conversation. */
export interface CreatedCcRoom extends CcRoomCreateRequest {
  roomId: string;
  status: "running" | "observing";
}

/** What a room.opened / ccRoom.opened says about the room it opened. */
export interface OpenedRoom {
  /** "idle": opened for viewing; its CLI starts on the first send. */
  status: "running" | "missing" | "observing" | "idle";
  permissionMode?: Mode;
  modelKey?: string | null;
}

/** The room catalog with one opened room's Host-reported state applied. */
export function withOpenedRoom(rooms: RoomPublic[], roomId: string, opened: OpenedRoom) {
  return rooms.map((room) =>
    room.id === roomId
      ? {
          ...room,
          open: opened.status === "running",
          observing: opened.status === "observing",
          ...(opened.permissionMode ? { permissionMode: opened.permissionMode } : {}),
          ...(opened.modelKey !== undefined ? { modelKey: opened.modelKey } : {}),
        }
      : room,
  );
}

type Pending = CcRoomCreateRequest & {
  requestId: string;
  revision: number;
  /** Rooms that existed before this create, and when it was sent. */
  known: Set<string>;
  startedAt: number;
  /** The socket was replaced meanwhile: the Host's answer may have been lost. */
  reconnected?: boolean;
};

/** Host-side create can wait on project/trust checks; never wait forever. */
export const CC_ROOM_CREATE_TIMEOUT_MS = 30_000;
/** Phone and computer clocks differ a little; a room this much older is not ours. */
const CREATED_CLOCK_SLACK_MS = 60_000;

/** After a reconnect lost the Host's answer: the open room this create most likely made. */
export function recoveredCcRoom(request: Pending, rooms: RoomPublic[]): RoomPublic | undefined {
  const trim = (path: string) => path.replace(/\/+$/, "");
  return rooms
    .filter(
      (room) =>
        room.open &&
        room.kind === request.kind &&
        trim(room.cwd) === trim(request.cwd) &&
        !request.known.has(room.id) &&
        room.createdAt >= request.startedAt - CREATED_CLOCK_SLACK_MS,
    )
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

/**
 * New Host-hosted Claude Code / Codex conversations (room.create). Only Hosts
 * that advertise roomCreate echo the requestId, so a create is matched to this
 * tab exactly; older Hosts are refused up front instead of guessing which new
 * room in a shared list belongs to whom.
 */
export function useRemoteCcRoomCreate(options: {
  send(event: MobileClientEvent): boolean;
  online(): boolean;
  /** Conversation revision: navigating away while creating keeps the user there. */
  revision(): number;
  notice(message: string): void;
  /** The last room catalog, to tell this create's room from older ones. */
  rooms?(): RoomPublic[];
  /** room.create supersedes this tab's pending CLI open on the Host. */
  superseding?(): void;
}) {
  const current = useRef(options);
  current.current = options;
  const [supported, setSupported] = useState(false);
  const supportedRef = useRef(false);
  const [creating, setCreating] = useState<CcRoomCreateRequest>();
  const pending = useRef<Pending | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sequence = useRef(0);
  const settle = () => {
    pending.current = undefined;
    clearTimeout(timer.current);
    setCreating(undefined);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const create = useCallback((cwd: string, kind: Kind, permissionMode?: Mode) => {
    const o = current.current;
    if (!o.online()) return void notifyLocal(o.notice, "mobile.connection.offlineTitle");
    if (!supportedRef.current)
      return void notifyLocal(o.notice, "mobile.notice.ccRoomCreateUnsupported");
    if (pending.current) return;
    const requestId = `cc-create-${Date.now().toString(36)}-${++sequence.current}`;
    pending.current = {
      cwd,
      kind,
      permissionMode,
      requestId,
      revision: o.revision(),
      known: new Set((o.rooms?.() ?? []).map((room) => room.id)),
      startedAt: Date.now(),
    };
    o.superseding?.();
    if (!o.send({ type: "session-v2/rooms/create", cwd, kind, permissionMode, requestId })) {
      settle();
      return void notifyLocal(o.notice, "mobile.connection.offlineTitle");
    }
    setCreating({ cwd, kind, permissionMode });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (pending.current?.requestId !== requestId) return;
      settle();
      notifyLocal(current.current.notice, "mobile.notice.ccRoomCreateTimeout");
      current.current.send({ type: "session-v2/rooms/list" });
    }, CC_ROOM_CREATE_TIMEOUT_MS);
  }, []);

  /** The Host answered this create (or a recovered room list did). */
  const resolved = (
    request: Pending,
    event: Extract<MobileServerEvent, { type: "session-v2/rooms/opened" }>,
  ): true | CreatedCcRoom => {
    settle();
    if (event.status === "missing") {
      notifyLocal(current.current.notice, "mobile.notice.ccRoomCreateFailed");
      return true;
    }
    if (request.revision !== current.current.revision()) {
      // The user went elsewhere meanwhile: the conversation stays on the Host.
      notifyLocal(current.current.notice, "mobile.notice.ccRoomCreatedElsewhere");
      return true;
    }
    return {
      roomId: event.roomId,
      status: event.status,
      cwd: request.cwd,
      kind: request.kind,
      permissionMode: event.permissionMode ?? request.permissionMode,
    };
  };

  /** true: consumed; a CreatedCcRoom: consumed, bind it; false: not ours. */
  const handle = useCallback((event: MobileServerEvent): boolean | CreatedCcRoom => {
    if (event.type === "auth.ok" || event.type === "pair.ok") {
      supportedRef.current = event.capabilities?.roomCreate === 1;
      setSupported(supportedRef.current);
      // The Host's answer went to the replaced socket. Its room list (and the
      // room.opened broadcast of a create still running) tells what happened.
      if (pending.current && supportedRef.current) {
        pending.current.reconnected = true;
        current.current.send({ type: "session-v2/rooms/list" });
      } else if (pending.current) {
        settle();
        notifyLocal(current.current.notice, "mobile.notice.ccRoomCreateTimeout");
      }
      return false;
    }
    const request = pending.current;
    if (request?.reconnected && event.type === "session-v2/rooms/list/ok") {
      const room = recoveredCcRoom(request, event.rooms);
      if (!room) return false;
      return resolved(request, {
        type: "session-v2/rooms/opened",
        roomId: room.id,
        status: room.observing ? "observing" : "running",
        permissionMode: room.permissionMode,
      });
    }
    if (
      !request ||
      (event.type !== "session-v2/rooms/opened" && event.type !== "session-v2/rooms/error") ||
      event.requestId !== request.requestId
    )
      return false;
    if (event.type === "session-v2/rooms/error") {
      settle();
      notifyFailure(current.current.notice, event.message, "mobile.notice.ccRoomCreateFailed");
      return true;
    }
    return resolved(request, event);
  }, []);

  return { supported, creating, create, handle };
}
