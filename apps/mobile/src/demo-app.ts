import type { PhoneTranslate } from "./phone-messages";
import { usePhoneLanguage } from "./phone-language";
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
  | "accountAccessRequired"
  | "deviceName"
  | "chat"
  | "sessions"
  | "unreadSessionIds"
  | "activeSessionId"
  | "activeRoomId"
  | "subagents"
  | "turnQueue"
  | "retryQueuedTurn"
  | "moveQueuedTurn"
  | "guideQueued"
  | "copyQueuedText"
  | "cancelQueuedTurn"
  | "resumeTurnQueue"
  | "sessionCreationFailures"
  | "historyEarlierError"
  | "historyHasEarlier"
  | "historyLoadingEarlier"
  | "loadEarlierHistory"
  | "sessionsHasMore"
  | "loadMoreSessions"
  | "notice"
  | "approvals"
  | "logout"
  | "reconnectNow"
  | "mobilePush"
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
      | "workSessionRead"
      | "composerApproval"
      | "composerChanging"
      | "composerCatalog"
      | "refreshComposer"
      | "checkRoomWriter"
      | "roomWriter"
      | "checkDelivery"
      | "runtimeModels"
      | "runtimeModelsLoading"
      | "runtimeModelsError"
      | "nativeModelSelection"
      | "largeUploads"
      | "nativeModelCatalog"
      | "refreshRuntimeModels"
      | "permissionMode"
      | "setPermissionMode"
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
      | "createCcRoom"
      | "ccRoomCreateSupported"
      | "ccRoomCreating"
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
      Partial<Pick<RemoteApp["loading"], "rooms" | "roomOpening" | "ccSessions">>;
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
function room(id: string, title: string, t: PhoneTranslate): DemoRoom {
  const now = Date.now();
  return {
    meta: { id, title, cwd: t("demoPath"), updatedAt: now, lastActivityAt: now, origin: "desktop" },
    chat: { ...initialChatState(), title },
  };
}
function initialRooms(t: PhoneTranslate): DemoRoom[] {
  const notes = room("demo-notes", t("demoNotes"), t);
  notes.chat = assistant(
    appendUserMessage(notes.chat, t("demoNotesPrompt"), []),
    t("demoNotesReply"),
  );
  const poster = room("demo-poster", t("demoPoster"), t);
  poster.chat = {
    ...assistant(appendUserMessage(poster.chat, t("demoPosterPrompt"), []), t("demoPosterReply")),
    run: "waiting",
  };
  poster.approval = {
    requestId: "demo-poster-save",
    sessionId: poster.meta.id,
    toolName: "Write",
    description: t("demoSavePoster"),
    summary: t("demoSaveSummary"),
    risk: "low",
    pathScoped: false,
  };
  return [poster, notes];
}

export function useDemoApp(): PhoneApp {
  const { t } = usePhoneLanguage();
  const [rooms, setRooms] = useState(() => initialRooms(t));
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
    deviceName: t("demoWorkspace"),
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
      setRooms((all) => [room(id, t("newChat"), t), ...all]);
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
      const now = Date.now();
      update(id, (r) => ({
        ...r,
        meta: {
          ...r.meta,
          title: r.chat.items.length ? r.meta.title : text.slice(0, 32),
          updatedAt: now,
          lastActivityAt: now,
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
            ? t("demoMoreNotes")
            : id === "demo-poster"
              ? t("demoPosterSummary")
              : t("demoMessageReceived");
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
        chat: assistant(r.chat, t("demoStopped")),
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
                  decision === "approve" ? t("demoApproved") : t("demoDeclined"),
                ),
                run: timers.current.has(r.meta.id) ? "running" : "completed",
              },
            }
          : r,
      );
    },
  };
}
