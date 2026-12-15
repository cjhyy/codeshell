import { useCallback, useEffect, useRef, useState } from "react";
import type {
  MobileClientEvent,
  MobileServerEvent,
  MobileSubagentSummary,
  MobileSubagentControl,
} from "@cjhyy/code-shell-core";
import {
  initialChatState,
  reduceScopedStream,
  type ChatItem,
  type ChatState,
} from "../lib/streamReducer.js";
import { remotePlatform } from "../lib/platform.js";

/**
 * Subagent views and live controls for the remote Workbench, using the data Desktop's
 * subagent panel reads: the Host's child-Session catalog and one child's
 * folded transcript. Native Sessions only; CLI rooms keep no child transcript
 * (Desktop shows their Agent/Task request card), see roomAgentItems.
 */

/** Desktop's subagent list groups, in its order. */
export type SubagentStatus = "active" | "completed" | "failed" | "paused" | "cancelled";
export const SUBAGENT_GROUPS: ReadonlyArray<{ status: SubagentStatus; label: string }> = [
  { status: "active", label: "运行中" },
  { status: "completed", label: "已完成" },
  { status: "failed", label: "失败" },
  { status: "paused", label: "已暂停" },
  { status: "cancelled", label: "已取消" },
];

export interface SubagentListItem {
  id: string;
  title: string;
  status: SubagentStatus;
  toolCount?: number;
  updatedAt?: number;
}

/** Catalog pages a view may hold (Host pages are at most 100 children). */
const MAX_CATALOG_PAGES = 5;
/** Desktop refreshes running children every 3s. */
export const SUBAGENT_POLL_MS = 3_000;
const MAX_TRAIL = 8;

type SubagentRow = Extract<ChatItem, { kind: "subagent" }>;
type ToolRow = Extract<ChatItem, { kind: "tool" }>;

function rowStatus(status: string): SubagentStatus {
  if (status === "running") return "active";
  if (status === "error") return "failed";
  if (status === "cancelled") return "cancelled";
  return "completed";
}

/** Desktop's merge: the parent stream's rows, overlaid by the Host catalog. */
export function subagentListItems(
  rows: readonly ChatItem[],
  catalog: readonly MobileSubagentSummary[],
): SubagentListItem[] {
  const items = new Map<string, SubagentListItem>();
  for (const row of rows) {
    if (row.kind !== "subagent") continue;
    items.set(row.agentId, {
      id: row.agentId,
      title: row.label || row.agentId,
      status: rowStatus(row.status),
      ...(row.toolCount ? { toolCount: row.toolCount } : {}),
    });
  }
  for (const child of catalog) {
    const previous = items.get(child.sessionId);
    items.set(child.sessionId, {
      ...previous,
      id: child.sessionId,
      title: child.title || previous?.title || child.sessionId,
      status: child.status ?? previous?.status ?? "completed",
      ...(child.updatedAt ? { updatedAt: child.updatedAt } : {}),
    });
  }
  return [...items.values()];
}

/** CLI rooms: Desktop's per-agent view is the Agent/Task request card. */
export function roomAgentItems(items: readonly ChatItem[]): ToolRow[] {
  return items.filter(
    (item): item is ToolRow => item.kind === "tool" && /^(agent|task)$/i.test(item.name),
  );
}

export interface SubagentView {
  kind: "session";
  /** Sessions above the current list, nearest last (back pops one). */
  trail: string[];
  parentSessionId: string;
  /** Child being shown; undefined shows the list. */
  selectedId?: string;
  catalog: MobileSubagentSummary[];
  listLoading: boolean;
  listError?: string;
  transcript?: ChatState;
  transcriptLoading: boolean;
  transcriptError?: string;
  control?: MobileSubagentControl;
  pendingControl?: string;
  controlNotice?: string;
  /** Machine-readable local notices for clients with their own language preference. */
  controlStatus?:
    | "pending"
    | "unsent"
    | "disconnected"
    | "queued"
    | "stopping"
    | "stale"
    | "unknown";
  listOffline?: boolean;
  transcriptOffline?: boolean;
}

// A refused read ends the pending attempt. A later control reply must neither
// replace the refusal nor initiate another read on the withdrawn authority.
const retiredAction = {
  pendingControl: undefined,
  controlNotice: undefined,
  controlStatus: undefined,
};

export interface RoomAgentView {
  kind: "room";
  roomId: string;
  toolId: string;
}

export function useRemoteSubagents(send: (event: MobileClientEvent) => boolean) {
  const [view, setViewState] = useState<SubagentView | RoomAgentView>();
  const viewRef = useRef(view);
  // Replies can arrive together before a render: each must build on the last.
  const setView = useCallback((next: SubagentView | RoomAgentView | undefined) => {
    viewRef.current = next;
    setViewState(next);
  }, []);
  const requests = useRef({ seq: 0, list: "", transcript: "", pages: 0 });

  const requestList = useCallback(
    (parentSessionId: string, cursor?: string) => {
      const requestId = `sub-list-${++requests.current.seq}`;
      requests.current.list = requestId;
      if (!cursor) requests.current.pages = 0;
      return send({
        type: "session.subagents",
        requestId,
        sessionId: parentSessionId,
        ...(cursor ? { cursor } : {}),
      });
    },
    [send],
  );
  const requestTranscript = useCallback(
    (parentSessionId: string, sessionId: string) => {
      const requestId = `sub-tx-${++requests.current.seq}`;
      requests.current.transcript = requestId;
      return send({ type: "session.subagentTranscript", requestId, parentSessionId, sessionId });
    },
    [send],
  );

  const show = useCallback(
    (next: Omit<SubagentView, "kind" | "catalog" | "listLoading" | "transcriptLoading">) => {
      const listSent = requestList(next.parentSessionId);
      const transcriptSent = next.selectedId
        ? requestTranscript(next.parentSessionId, next.selectedId)
        : false;
      const offline = "连接已断开，重新连接后再读取子代理。";
      const previous = viewRef.current;
      setView({
        kind: "session",
        ...next,
        catalog:
          previous?.kind === "session" && previous.parentSessionId === next.parentSessionId
            ? previous.catalog
            : [],
        listLoading: listSent,
        ...(listSent ? {} : { listOffline: true, listError: offline }),
        transcriptLoading: transcriptSent,
        ...(next.selectedId && !transcriptSent
          ? { transcriptOffline: true, transcriptError: offline }
          : {}),
      });
    },
    [requestList, requestTranscript, setView],
  );

  /** Open the list of a Session's children (optionally one child directly). */
  const open = useCallback(
    (parentSessionId: string, selectedId?: string) =>
      show({ trail: [], parentSessionId, ...(selectedId ? { selectedId } : {}) }),
    [show],
  );
  /** Select a child shown in the current view (a nested child opens its own list). */
  const select = useCallback(
    (id: string) => {
      const current = viewRef.current;
      if (current?.kind !== "session") return;
      if (current.selectedId && current.selectedId !== id) {
        if (current.trail.length >= MAX_TRAIL) return;
        // A grandchild row inside a child transcript: its parent is that child.
        show({
          trail: [...current.trail, current.parentSessionId],
          parentSessionId: current.selectedId,
          selectedId: id,
        });
        return;
      }
      show({ trail: current.trail, parentSessionId: current.parentSessionId, selectedId: id });
    },
    [show],
  );
  const openRoomAgent = useCallback(
    (roomId: string, toolId: string) => setView({ kind: "room", roomId, toolId }),
    [setView],
  );
  const close = useCallback(() => setView(undefined), [setView]);
  const back = useCallback(() => {
    const current = viewRef.current;
    if (current?.kind !== "session") return setView(undefined);
    if (current.selectedId)
      return show({ trail: current.trail, parentSessionId: current.parentSessionId });
    const parent = current.trail.at(-1);
    if (!parent) return setView(undefined);
    show({ trail: current.trail.slice(0, -1), parentSessionId: parent });
  }, [show, setView]);
  const refresh = useCallback(() => {
    const current = viewRef.current;
    if (current?.kind !== "session") return;
    requestList(current.parentSessionId);
    if (current.selectedId) requestTranscript(current.parentSessionId, current.selectedId);
  }, [requestList, requestTranscript]);

  const act = useCallback(
    (attempt: string, action: "stop" | "guide", prompt = "") => {
      const current = viewRef.current;
      if (
        current?.kind !== "session" ||
        !current.selectedId ||
        current.pendingControl ||
        !current.control ||
        current.control.attempt !== attempt ||
        (action === "guide" &&
          (!current.control.canGuide || !prompt.trim() || prompt.length > 8000))
      )
        return false;
      const requestId = `sub-control-${++requests.current.seq}`;
      requests.current.transcript = "";
      setView({
        ...current,
        control: undefined,
        pendingControl: requestId,
        controlStatus: "pending",
        controlNotice: "正在等候桌面确认…",
      });
      const sent = send({
        type: "session.subagentControl",
        requestId,
        parentSessionId: current.parentSessionId,
        sessionId: current.selectedId,
        attempt,
        ...(action === "guide" ? { action, prompt: prompt.trim() } : { action }),
      });
      if (
        !sent &&
        viewRef.current?.kind === "session" &&
        viewRef.current.pendingControl === requestId
      ) {
        setView({
          ...current,
          control: undefined,
          controlStatus: "unsent",
          controlNotice: "连接已断开，操作未发出。",
        });
      }
      return sent;
    },
    [send, setView],
  );

  const connectionChanged = useCallback(
    (online: boolean) => {
      const current = viewRef.current;
      if (current?.kind !== "session") return;
      if (online) {
        refresh();
      } else {
        requests.current.transcript = "";
        requests.current.list = "";
        setView({
          ...current,
          control: undefined,
          pendingControl: undefined,
          listLoading: false,
          transcriptLoading: false,
          controlStatus: current.pendingControl ? "disconnected" : current.controlStatus,
          controlNotice: current.pendingControl
            ? "连接已断开，操作结果未知。请先查看子代理记录。"
            : current.controlNotice,
        });
      }
    },
    [setView, refresh],
  );

  /** Apply a Host reply; replies for an older request are ignored. */
  const observe = useCallback(
    (event: MobileServerEvent) => {
      const current = viewRef.current;
      if (current?.kind !== "session") return;
      if (event.type === "session.subagentControl.ok") {
        if (
          !current.pendingControl ||
          event.requestId !== current.pendingControl ||
          event.parentSessionId !== current.parentSessionId ||
          event.sessionId !== current.selectedId
        )
          return;
        const notices = {
          queued: "引导已提交，子代理会在下一个安全点读取。",
          stopping: "已请求停止子代理。",
          stale: "子代理运行或授权已变更，请查看最新记录。",
          unknown: "尚未确认操作结果，请先查看子代理记录。",
        };
        setView({
          ...current,
          pendingControl: undefined,
          control: undefined,
          controlStatus: event.status,
          controlNotice: notices[event.status],
        });
        requestTranscript(current.parentSessionId, event.sessionId);
        return;
      }
      if (event.type === "session.subagents.ok") {
        if (!requests.current.list || event.requestId !== requests.current.list) return;
        if (event.sessionId !== current.parentSessionId) return;
        requests.current.list = "";
        if (event.error) {
          // A catalog and a selected transcript refresh together. Do not let
          // a late success resurrect content or an attempt after a refusal.
          requests.current.transcript = "";
          setView({
            ...current,
            ...retiredAction,
            catalog: [],
            listLoading: false,
            listOffline: false,
            listError: event.error,
            transcriptLoading: false,
            transcriptOffline: false,
            transcriptError: current.selectedId ? event.error : undefined,
            transcript: undefined,
            control: undefined,
          });
          return;
        }
        const pages = ++requests.current.pages;
        const more = event.nextCursor && pages < MAX_CATALOG_PAGES;
        const first = pages === 1;
        setView({
          ...current,
          catalog: [...(first ? [] : current.catalog), ...event.agents],
          listLoading: Boolean(more),
          listOffline: false,
          listError: event.error,
        });
        if (more) requestList(current.parentSessionId, event.nextCursor);
        return;
      }
      if (event.type === "session.subagentTranscript.ok") {
        if (!requests.current.transcript || event.requestId !== requests.current.transcript) return;
        if (
          event.sessionId !== current.selectedId ||
          event.parentSessionId !== current.parentSessionId
        )
          return;
        requests.current.transcript = "";
        setView({
          ...current,
          transcriptLoading: false,
          transcriptOffline: false,
          ...(event.error && retiredAction),
          transcriptError: event.error,
          control: current.pendingControl || event.error ? undefined : event.control,
          transcript: event.error
            ? undefined
            : event.events.reduce(reduceScopedStream, initialChatState()),
        });
      }
    },
    [requestList, requestTranscript, setView],
  );

  const sessionView = view?.kind === "session" ? view : undefined;
  const pending = sessionView?.pendingControl;
  useEffect(() => {
    if (!pending) return;
    const timeout = setTimeout(() => {
      const current = viewRef.current;
      if (current?.kind !== "session" || current.pendingControl !== pending) return;
      setView({
        ...current,
        control: undefined,
        pendingControl: undefined,
        controlStatus: "unknown",
        controlNotice: "尚未确认操作结果，请先查看子代理记录。",
      });
      refresh();
    }, 12000);
    return () => clearTimeout(timeout);
  }, [pending, refresh, setView]);
  // A still-active catalog entry does not grant access to a refused transcript.
  // Wait for an explicit refresh or a new connection before reading it again.
  const running =
    sessionView && !sessionView.transcriptError
      ? sessionView.selectedId
        ? sessionView.catalog.find((child) => child.sessionId === sessionView.selectedId)
            ?.status === "active" || sessionView.transcript?.run === "running"
        : sessionView.catalog.some((child) => child.status === "active")
      : false;
  // Desktop polls running children every 3s while its panel is visible.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      if (!remotePlatform().isHidden()) refresh();
    }, SUBAGENT_POLL_MS);
    return () => clearInterval(timer);
  }, [running, refresh]);

  return {
    view,
    open,
    select,
    openRoomAgent,
    back,
    close,
    refresh,
    observe,
    act,
    connectionChanged,
  };
}

export type RemoteSubagents = ReturnType<typeof useRemoteSubagents>;

/** A child view follows its parent conversation and the authenticated connection. */
export function useSubagentNavigation(
  { close, connectionChanged }: RemoteSubagents,
  { status, connectionGeneration }: { status: string; connectionGeneration: number },
  activeSessionId?: string,
  activeRoomId?: string,
) {
  useEffect(() => close(), [close, activeSessionId, activeRoomId]);
  useEffect(
    () => connectionChanged(status === "online"),
    [connectionChanged, status, connectionGeneration],
  );
}

/** Rows of the parent feed shown as subagents (used to merge with the catalog). */
export function subagentRows(items: readonly ChatItem[]): SubagentRow[] {
  return items.filter((item): item is SubagentRow => item.kind === "subagent");
}
