import Feather from "@expo/vector-icons/Feather";
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ActivityFeed, TASKS_PATH, taskPage } from "./activity-feed";
import { styles, useCopy } from "./ActivityUI";
import { MIMI_CHAT_PATH } from "./mimi-chat";
import { reminderDecision, type Reminder } from "./reminder-open";
import { RoomLibrary } from "./RoomLibrary";
import { TaskInbox, notices } from "./TaskInbox";
import { colors, ui } from "./theme";
import type { WorkbenchApi } from "./workbench-api";

type Page = "tasks" | "rooms" | "reminder";
export function useWorkbenchActivity({
  app,
  api,
  owner,
  deviceName,
  visible,
  promptAllowed,
  onSession,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  owner?: string;
  deviceName: string;
  visible: boolean;
  promptAllowed: boolean;
  onSession: (id: string) => void;
}) {
  const tr = useCopy();
  const [route, setRoute] = useState<{ page: Page; owner: string }>();
  const [pending, receive] = useState<Reminder>();
  const [foreground, setForeground] = useState(
    () => AppState.currentState !== "background" && AppState.currentState !== "inactive",
  );
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) =>
      setForeground(state === "active"),
    );
    return () => listener.remove();
  }, []);
  const online = app.status === "online";
  const lost =
    app.status === "unpaired" ||
    !!app.accessRequired ||
    !!app.accountAccessRequired ||
    app.workSessionRead?.status === "denied" ||
    app.workSessionRead?.status === "upgrade";
  const browser = app.roomBrowser;
  const enabled = app.mobilePush?.enabled;
  const connected = online && !!owner && !lost && api.display.owner === owner;
  const decision =
    pending &&
    reminderDecision(pending, {
      now: Date.now(),
      owner,
      online,
      lost,
      enabled,
      active: foreground,
    });
  useEffect(() => {
    if (!pending) return;
    if (decision === "discard") {
      receive(undefined);
      return;
    }
    if (!pending.owner && owner) {
      receive({ ...pending, owner });
      return;
    }
    const timer = setTimeout(() => receive(undefined), Math.max(0, pending.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [pending, decision, owner]);
  const page =
    route &&
    !lost &&
    (route.page !== "reminder" || enabled === true) &&
    (connected ? route.owner === owner : !online && route.page === "rooms")
      ? route.page
      : undefined;
  const confirm = !route && decision === "confirm" && connected && promptAllowed;
  const closeRoom = browser?.close;
  useLayoutEffect(() => {
    if (route && !page) {
      setRoute(undefined);
      if (route.page === "rooms") closeRoom?.();
    }
  }, [route, page, closeRoom]);

  const { tasks, reminders } = useMemo(
    () => ({
      tasks: new ActivityFeed(async (signal) =>
        taskPage(await api.read(TASKS_PATH, undefined, signal)),
      ),
      reminders: new ActivityFeed(async (signal) =>
        notices(await api.read(MIMI_CHAT_PATH, undefined, signal)),
      ),
    }),
    [api, owner, connected],
  );
  const state = useSyncExternalStore(tasks.subscribe, tasks.snapshot);
  useLayoutEffect(() => {
    const unsubscribe = api.onAccessLost(() => {
      tasks.clear(true);
      reminders.clear(true);
    });
    return () => {
      unsubscribe();
      tasks.clear();
      reminders.clear();
    };
  }, [api, tasks, reminders]);
  const viewingTasks = page === "tasks" || page === "reminder";
  const summary = visible && !page && !pending;
  useEffect(() => {
    if (!foreground || !connected || (!summary && !viewingTasks)) return;
    void tasks.refresh(false);
  }, [connected, foreground, tasks, summary, viewingTasks]);

  const roomsTitle = tr("房间", "Rooms");
  const tasksTitle = tr("任务与提醒", "Tasks & reminders");
  const open = (page: Page) => {
    if (connected) setRoute({ page, owner });
  };
  const exit = () => {
    if (page === "rooms") closeRoom?.();
    if (confirm) receive(undefined);
    if (viewingTasks) reminders.clear();
    setRoute(undefined);
  };
  const detail = page === "rooms" ? browser?.detail : undefined;
  const room = detail && browser?.list.rooms.find((r) => r.roomId === detail.roomId);
  const back = detail ? () => closeRoom?.() : exit;
  const latest = state.value;
  const waiting = latest?.tasks.filter((t) => t.group === "waiting" && !t.stale).length;
  const uncertain = latest?.tasks.some((t) => t.stale) || latest?.partial || latest?.truncated;
  const running = latest?.tasks.filter((t) => t.group === "running" && !t.stale).length;
  const roomList = browser?.list;
  const unread = roomList?.rooms.reduce((sum, r) => sum + r.unreadCount, 0);
  const countInfo = state.error
    ? tr("暂不可用", "Unavailable")
    : !latest
      ? "…"
      : waiting
        ? waiting + tr(" 待处理", " waiting")
        : running
          ? running + tr(" 进行中", " in progress")
          : latest.tasks.length + tr(" 项", " listed");
  const taskInfo = (uncertain && !state.error ? tr("已知 ", "Listed · ") : "") + countInfo;
  const roomInfo =
    roomList?.status === "error"
      ? tr("同步失败", "Sync failed")
      : !roomList || roomList.stale || (roomList.status !== "ready" && !roomList.rooms.length)
        ? "…"
        : unread
          ? unread + tr(" 未读", " unread")
          : roomList.rooms.length + tr(" 个房间", " rooms");
  const link = (
    page: Page,
    icon: "check-square" | "layers",
    title: string,
    info: string,
    attention?: number,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={info}
      style={links.link}
      onPress={() => open(page)}
    >
      <Feather name={icon} color={colors.accent} size={17} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[ui.text, { fontSize: 14, fontWeight: "600" }]}>{title}</Text>
        <Text style={[ui.muted, !!attention && { color: colors.warn }]}>{info}</Text>
      </View>
    </Pressable>
  );
  const entries = connected ? (
    <View style={links.row}>
      {state.error !== "missing" && link("tasks", "check-square", tasksTitle, taskInfo, waiting)}
      {browser && link("rooms", "layers", roomsTitle, roomInfo, unread)}
    </View>
  ) : null;
  const panel =
    page || confirm
      ? {
          title: confirm
            ? tr("查看提醒", "View reminder")
            : page === "rooms"
              ? room?.name || roomsTitle
              : tasksTitle,
          subtitle: room ? [deviceName, room.project?.name || room.cwd].join(" · ") : deviceName,
          side: "full" as const,
          onBack: back,
          onClose: exit,
          backLabel: detail ? tr("返回房间列表", "Back to rooms") : tr("返回", "Back"),
          closeLabel: tr("关闭面板", "Close panel"),
          overlay: confirm ? (
            <ScrollView contentContainerStyle={{ padding: 20, gap: 18 }}>
              <Text style={ui.text}>
                {tr(
                  "定时提醒和任务完成共用通知。通知没有标明电脑或任务，请确认要查看的电脑。",
                  "Scheduled reminders and task completions share this notification. No computer or task was specified. Confirm the computer to check.",
                )}
              </Text>
              <Text style={ui.title}>{deviceName}</Text>
              <Pressable
                accessibilityRole="button"
                style={ui.button}
                onPress={() => {
                  if (
                    !pending ||
                    Date.now() >= pending.expires ||
                    !foreground ||
                    !enabled ||
                    !connected
                  )
                    return;
                  receive(undefined);
                  open("reminder");
                  void tasks.refresh();
                  void reminders.refresh();
                }}
              >
                <Text style={ui.buttonText}>
                  {tr("查看当前电脑的任务与提醒", "Check this computer")}
                </Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={exit} style={styles.action}>
                <Text style={ui.ghostText}>{tr("取消", "Cancel")}</Text>
              </Pressable>
            </ScrollView>
          ) : page === "rooms" && browser ? (
            <RoomLibrary browser={browser} online={online} />
          ) : viewingTasks ? (
            <TaskInbox
              app={app}
              feed={tasks}
              reminders={reminders}
              foreground={foreground}
              fromReminder={page === "reminder"}
              onOpen={(id) => {
                if (connected && foreground) {
                  exit();
                  onSession(id);
                }
              }}
            />
          ) : null,
        }
      : undefined;
  return {
    entries,
    roomsOpen: page === "rooms",
    room,
    panel,
    reminder: { owner, receive },
    dismiss: () => {
      receive(undefined);
      exit();
    },
  };
}

const links = StyleSheet.create({
  row: { ...ui.row, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  link: { ...ui.row, gap: 9, flex: 1, minHeight: 60, paddingHorizontal: 8, paddingVertical: 8 },
});
