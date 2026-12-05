import { useEffect, useRef, useState } from "react";
import type { RemoteApp, PendingApproval } from "@codeshell/web/hooks/useRemoteApp";
import {
  appendUserMessage,
  initialChatState,
  type ChatState,
} from "@codeshell/web/lib/streamReducer";
import type { MobileSessionMeta } from "@cjhyy/code-shell-core";

// The native screens consume this subset of the shared remote client. Demo data
// implements the same UI contract without creating a platform, device, or socket.
export type PhoneApp = Pick<
  RemoteApp,
  | "status"
  | "deviceName"
  | "chat"
  | "sessions"
  | "unreadSessionIds"
  | "activeSessionId"
  | "activeRoomId"
  | "subagents"
  | "turnQueue"
  | "retryQueuedTurn"
  | "sessionCreationFailures"
  | "historyHasEarlier"
  | "historyLoadingEarlier"
  | "loadEarlierHistory"
  | "sessionsHasMore"
  | "loadMoreSessions"
  | "notice"
  | "approvals"
  | "logout"
  | "reconnectNow"
  | "refreshSessions"
  | "newSession"
  | "selectSession"
  | "sendChat"
  | "stopRun"
  | "respondApproval"
> &
  Partial<
    Pick<
      RemoteApp,
      | "runtimeModels"
      | "runtimeModelsLoading"
      | "runtimeModelsError"
      | "nativeModelSelection"
      | "nativeModelCatalog"
      | "refreshRuntimeModels"
      | "permissionMode"
      | "setPermissionMode"
      | "outputHistoryFailed"
      | "activeCwd"
      | "keepWaitingApproval"
      | "respondCcApproval"
      | "activeRoom"
      | "projects"
      | "selectProject"
      | "activeProjectCwd"
      | "ccCliKind"
      | "setCcCliKind"
      | "ccProbe"
      | "ccSessions"
      | "ccSessionsTotal"
      | "loadAllCcSessions"
      | "openCcSession"
      | "leaveRoom"
      | "ccModeRequest"
      | "ccRoomModelSelection"
      | "setCcRoomModel"
      | "setCcRoomPermissionMode"
      | "takeOverCcRoom"
      | "ccTakeOverError"
    >
  > & {
    loading: Pick<RemoteApp["loading"], "sessions" | "sessionHistory"> &
      Partial<Pick<RemoteApp["loading"], "rooms" | "roomHistory" | "ccSessions">>;
  };

interface DemoRoom {
  meta: MobileSessionMeta;
  chat: ChatState;
  approval?: PendingApproval;
}
function assistant(chat: ChatState, text: string): ChatState {
  const seq = chat.seq + 1;
  return {
    ...chat,
    run: "completed",
    seq,
    items: [...chat.items, { kind: "assistant", id: "a-" + seq, text, reasoning: "", done: true }],
  };
}
function room(id: string, title: string): DemoRoom {
  return {
    meta: { id, title, cwd: "/demo/春日书会", updatedAt: Date.now(), origin: "desktop" },
    chat: { ...initialChatState(), title },
  };
}
function initialRooms(): DemoRoom[] {
  const notes = room("demo-notes", "整理读书会手记");
  notes.chat = assistant(
    appendUserMessage(notes.chat, "把上次讨论整理成两条手记。", []),
    "大家最喜欢的是结尾那封信。下次想聊的问题是，如果回信晚到一天，故事会怎样？",
  );
  const poster = room("demo-poster", "确认活动海报");
  poster.chat = {
    ...assistant(
      appendUserMessage(poster.chat, "给周六的读书会拟一份海报。", []),
      "海报草稿写好了，时间是周六下午两点，地点是社区阅览室。要把草稿加入示例文件夹吗？",
    ),
    run: "waiting",
  };
  poster.approval = {
    requestId: "demo-poster-save",
    sessionId: poster.meta.id,
    toolName: "Write",
    description: "保存示例海报",
    summary: "在演示工作区保存「周六读书会.md」。",
    risk: "low",
    pathScoped: false,
  };
  return [poster, notes];
}

export function useDemoApp(): PhoneApp {
  const [rooms, setRooms] = useState(initialRooms);
  const [selected, setSelected] = useState<string>();
  const [unread, setUnread] = useState(() => new Set(["demo-poster"]));
  const sequence = useRef(0);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const active = timers.current;
    return () => {
      for (const timer of active.values()) clearTimeout(timer);
      active.clear();
    };
  }, []);
  const current = rooms.find((r) => r.meta.id === selected);
  const update = (id: string, change: (r: DemoRoom) => DemoRoom) => {
    setRooms((all) => all.map((r) => (r.meta.id === id ? change(r) : r)));
  };
  return {
    status: "online",
    deviceName: "演示工作区",
    sessions: rooms.map((r) => r.meta),
    unreadSessionIds: unread,
    activeSessionId: selected,
    chat: current?.chat ?? initialChatState(),
    loading: { sessions: false, sessionHistory: false },
    approvals: current?.approval ? [current.approval] : [],
    refreshSessions() {},
    reconnectNow() {},
    logout() {},
    selectSession(id) {
      if (!rooms.some((r) => r.meta.id === id)) return false;
      setSelected(id);
      setUnread((value) => {
        const next = new Set(value);
        next.delete(id);
        return next;
      });
      return true;
    },
    newSession() {
      const id = "demo-chat-" + ++sequence.current;
      setRooms((all) => [room(id, "新对话"), ...all]);
      setSelected(id);
      return true;
    },
    async sendChat(input) {
      if (
        !current ||
        input.expectedSessionId !== current.meta.id ||
        !input.text.trim() ||
        timers.current.has(current.meta.id)
      )
        return false;
      const id = current.meta.id;
      const text = input.text.trim();
      update(id, (r) => ({
        ...r,
        meta: {
          ...r.meta,
          title: r.chat.items.length ? r.meta.title : text.slice(0, 32),
          updatedAt: Date.now(),
        },
        chat: {
          ...appendUserMessage(r.chat, text, []),
          title: r.chat.items.length ? r.chat.title : text.slice(0, 32),
          run: "running",
        },
      }));
      const timer = setTimeout(() => {
        timers.current.delete(id);
        const reply =
          id === "demo-notes"
            ? "示例手记还有一条待办：周五前收齐大家想讨论的问题。"
            : id === "demo-poster"
              ? "示例海报写着：周六 14:00，社区阅览室。每位读者可以带一本想推荐的书。"
              : "这条消息已加入本地示例会话。回到会话列表，打开「确认活动海报」可以体验审批。";
        update(id, (r) => ({
          ...r,
          chat: { ...assistant(r.chat, reply), run: r.approval ? "waiting" : "completed" },
        }));
      }, 1_000);
      timers.current.set(id, timer);
      return true;
    },
    stopRun() {
      if (!current) return;
      clearTimeout(timers.current.get(current.meta.id));
      timers.current.delete(current.meta.id);
      update(current.meta.id, (r) => ({
        ...r,
        approval: undefined,
        chat: assistant(r.chat, "本次演示任务已停止。"),
      }));
    },
    respondApproval(requestId, decision) {
      if (!current || current.approval?.requestId !== requestId) return;
      update(current.meta.id, (r) =>
        r.approval?.requestId === requestId
          ? {
              ...r,
              approval: undefined,
              chat: {
                ...assistant(
                  r.chat,
                  decision === "approve"
                    ? "已批准示例海报。周六 14:00，社区阅览室，欢迎带一本书来交流。"
                    : "已保留草稿，跳过本次保存。",
                ),
                run: timers.current.has(r.meta.id) ? "running" : "completed",
              },
            }
          : r,
      );
    },
  };
}
