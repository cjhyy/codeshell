import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import type {
  SessionItem,
  SessionItemOf,
  SessionSubagentControl,
} from "@cjhyy/code-shell-core/session-v2";
import { errorCode, type MobileSessionReads, type WorkSelection } from "./mobileSessionReads.js";
import type { ChatItem } from "../lib/streamReducer.js";
import { subAgentState, type SubAgentState } from "../session/client.js";

export type SubagentStatus = SubAgentState;
export const SUBAGENT_GROUPS: ReadonlyArray<{ status: SubagentStatus; label: string }> = [
  { status: "waiting", label: "等你处理" },
  { status: "active", label: "运行中" },
  { status: "completed", label: "已完成" },
  { status: "failed", label: "失败" },
  { status: "cancelled", label: "已取消" },
];

export interface SubagentListItem {
  id: string;
  title: string;
  status: SubagentStatus;
  toolCount?: number;
  updatedAt?: number;
}

type ToolRow = Extract<ChatItem, { kind: "tool" }>;
function catalog(
  rows: readonly SessionItem[],
  state: Parameters<typeof subAgentState>[1],
): SubagentListItem[] {
  return rows.flatMap((row) =>
    row.type !== "subAgent"
      ? []
      : [
          {
            id: row.itemId,
            title: row.name || row.description || row.itemId,
            status: subAgentState(row, state),
          },
        ],
  );
}

const taskOf = (rows: readonly SessionItem[] | undefined, id: string | undefined) =>
  rows?.find(
    (row): row is SessionItemOf<"subAgent"> => row.type === "subAgent" && row.itemId === id,
  );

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
  /** The child being shown as its parent recorded it: the task, and how it ended. */
  task?: SessionItemOf<"subAgent">;
  /** The Host refused the last read, as opposed to a read that failed. */
  denied?: boolean;
  catalog: SubagentListItem[];
  listLoading: boolean;
  /** More sub-agents exist than the list could read. */
  listPartial?: boolean;
  listError?: string;
  transcript?: { items: SessionItem[] };
  nextCursor?: string;
  transcriptLoading: boolean;
  transcriptError?: string;
  control?: SessionSubagentControl;
  sentControl?: SessionSubagentControl;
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

export function useRemoteSubagents(
  reads: MobileSessionReads,
  selection: WorkSelection | undefined,
  send: (event: MobileClientEvent) => boolean,
) {
  const [view, setViewState] = useState<SubagentView | RoomAgentView>();
  const viewRef = useRef(view);
  const sequence = useRef(0);
  const setView = useCallback((next: SubagentView | RoomAgentView | undefined) => {
    viewRef.current = next;
    setViewState(next);
  }, []);
  const read = useCallback(
    async (current: SubagentView, cursor?: string) => {
      const token = ++sequence.current;
      const { parentSessionId, selectedId } = current;
      setView({
        ...current,
        listLoading: !selectedId,
        transcriptLoading: !!selectedId,
        listError: undefined,
        transcriptError: undefined,
        transcriptOffline: false,
        listOffline: false,
        denied: false,
        task:
          taskOf(reads.getSnapshot().selection?.session?.items, selectedId) ??
          (current.task?.itemId === selectedId ? current.task : undefined),
      });
      // What it concluded is read with the item: the lists carry only its task and state.
      const conclude = async (task: SessionItemOf<"subAgent">) => {
        const full = await reads.readItem(task.turnId, task.itemId).catch(() => undefined);
        const latest = viewRef.current;
        if (token !== sequence.current || latest?.kind !== "session") return;
        if (full?.type === "subAgent" && latest.selectedId === full.itemId)
          setView({ ...latest, task: full });
      };
      try {
        const state = () => reads.getSnapshot().selection?.session;
        if (!selectedId) {
          const { items, complete } = await reads.subAgents(parentSessionId);
          const latest = viewRef.current;
          if (token !== sequence.current || latest?.kind !== "session") return;
          setView({
            ...latest,
            listLoading: false,
            nextCursor: undefined,
            catalog: catalog(items, state()),
            listPartial: !complete,
          });
          return;
        }
        const page = await reads.listItems(parentSessionId, selectedId, cursor);
        const latest = viewRef.current;
        if (token !== sequence.current || latest?.kind !== "session") return;
        const items = cursor ? [...(latest.transcript?.items ?? []), ...page.data] : page.data;
        setView({
          ...latest,
          listLoading: false,
          transcriptLoading: false,
          nextCursor: page.nextCursor,
          transcript: { items },
        });
        if (latest.task && !cursor) void conclude(latest.task);
      } catch (error) {
        const latest = viewRef.current;
        if (token !== sequence.current || latest?.kind !== "session") return;
        const message = error instanceof Error ? error.message : String(error);
        setView({
          ...latest,
          ...retiredAction,
          listLoading: false,
          transcriptLoading: false,
          nextCursor: undefined,
          catalog: [],
          transcript: undefined,
          task: undefined,
          denied: errorCode(error) === -32010,
          ...(selectedId ? { transcriptError: message } : { listError: message }),
        });
      }
    },
    [reads, setView],
  );
  const open = useCallback(
    (parentSessionId: string, selectedId?: string) => {
      const state = reads.getSnapshot().selection;
      if (state?.sessionId !== parentSessionId) return;
      void read({
        kind: "session",
        parentSessionId,
        selectedId,
        trail: [],
        listLoading: false,
        transcriptLoading: false,
        catalog: catalog(state.session?.items ?? [], state.session),
      });
    },
    [reads, read],
  );
  const select = useCallback(
    (id: string) => {
      const v = viewRef.current;
      if (v?.kind !== "session" || v.trail.length >= 8) return;
      void read({
        kind: "session",
        parentSessionId: v.parentSessionId,
        selectedId: id,
        task: taskOf(v.transcript?.items, id),
        trail: v.selectedId ? [...v.trail, v.selectedId] : v.trail,
        catalog: [
          ...v.catalog,
          ...catalog(v.transcript?.items ?? [], reads.getSnapshot().selection?.session),
        ],
        listLoading: false,
        transcriptLoading: false,
      });
    },
    [read, reads],
  );
  const openRoomAgent = useCallback(
    (roomId: string, toolId: string) => {
      sequence.current++;
      setView({ kind: "room", roomId, toolId });
    },
    [setView],
  );
  const close = useCallback(() => {
    sequence.current++;
    setView(undefined);
  }, [setView]);
  const back = useCallback(() => {
    const v = viewRef.current;
    if (v?.kind !== "session" || !v.selectedId) return close();
    void read({
      kind: "session",
      parentSessionId: v.parentSessionId,
      trail: v.trail.slice(0, -1),
      selectedId: v.trail.at(-1),
      catalog: v.catalog,
      listLoading: false,
      transcriptLoading: false,
    });
  }, [close, read]);
  const refresh = useCallback(() => {
    const v = viewRef.current;
    if (v?.kind === "session") void read(v);
  }, [read]);
  const more = useCallback(() => {
    const v = viewRef.current;
    if (v?.kind === "session" && v.nextCursor && !v.listLoading && !v.transcriptLoading)
      void read(v, v.nextCursor);
  }, [read]);
  const resolveSubagentControl = (v: SubagentView, state?: WorkSelection) => {
    if (
      !v.selectedId ||
      v.pendingControl ||
      v.transcriptError ||
      !v.transcript ||
      state?.phase !== "ready" ||
      state.sessionId !== v.parentSessionId
    )
      return;
    return state.session?.pending?.subagents?.find(
      (c) => c.itemId === v.selectedId && c.attempt !== v.sentControl?.attempt,
    );
  };
  const act = useCallback(
    (attempt: string, action: "stop" | "guide", prompt = "") => {
      const current = viewRef.current;
      const control =
        current?.kind === "session"
          ? resolveSubagentControl(current, reads.getSnapshot().selection)
          : undefined;
      if (
        current?.kind !== "session" ||
        !current.selectedId ||
        current.pendingControl ||
        !control ||
        (action === "stop" && !control.canStop) ||
        control.attempt !== attempt ||
        (action === "guide" && (!control.canGuide || !prompt.trim() || prompt.length > 8000))
      )
        return false;
      const requestId = `sub-control-${++sequence.current}`;
      setView({
        ...current,
        control: undefined,
        sentControl: control,
        pendingControl: requestId,
        controlStatus: "pending",
        controlNotice: "正在等候桌面确认…",
      });
      const sent = send({
        type: "session.subagentControl",
        requestId,
        parentSessionId: control.parentSessionId,
        sessionId: control.childSessionId,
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
    [reads, send, setView],
  );

  const connectionChanged = useCallback(
    (online: boolean) => {
      const current = viewRef.current;
      if (current?.kind !== "session") return;
      if (online) {
        refresh();
      } else {
        sequence.current++;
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
          event.parentSessionId !== current.sentControl?.parentSessionId ||
          event.sessionId !== current.sentControl?.childSessionId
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
        refresh();
      }
    },
    [refresh, setView],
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
  // Refresh the visible page on a new journal watermark, never on the
  // cache updates made by items/list itself.
  const watermark = selection?.session?.watermark;
  const last = useRef(watermark);
  useEffect(() => {
    if (last.current !== watermark) {
      last.current = watermark;
      refresh();
    }
  }, [watermark, refresh]);
  const visible =
    sessionView &&
    selection?.sessionId === sessionView.parentSessionId &&
    selection.phase === "ready"
      ? { ...sessionView, control: resolveSubagentControl(sessionView, selection) }
      : view?.kind === "room"
        ? view
        : undefined;
  return {
    view: visible,
    more,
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
