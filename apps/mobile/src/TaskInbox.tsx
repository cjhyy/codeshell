import Feather from "@expo/vector-icons/Feather";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { FlatList, Pressable, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import {
  groups,
  verifiedSession,
  type ActivityFeed,
  type FeedState,
  type Task,
  type TaskPage,
} from "./activity-feed";
import { ActivityBar, ActivityTabs, stamp, styles, useCopy } from "./ActivityUI";
import { EMPTY_MIMI_CHAT_VIEW, mergeMimiChatPage, readMimiChatPage } from "./mimi-chat";
import { mimiNotices } from "./mimi-conversation";
import { ReadStatus } from "./ReadStatus";
import { colors, ui } from "./theme";

export function notices(value: unknown) {
  const page = readMimiChatPage(value);
  if (!page) throw new Error("Invalid reminder snapshot");
  return mimiNotices(mergeMimiChatPage(EMPTY_MIMI_CHAT_VIEW, page));
}

function FeedStatus({
  state,
  refresh,
  mimi = false,
}: {
  state: FeedState<unknown>;
  refresh: () => void;
  mimi?: boolean;
}) {
  const tr = useCopy();
  if (state.error === "missing")
    return (
      <ReadStatus
        text={
          mimi
            ? tr("电脑未提供 Mimi 提醒。", "Mimi notices unavailable.")
            : tr("请更新桌面端以查看任务。", "Update the desktop app to view tasks.")
        }
      />
    );
  if (state.error)
    return (
      <ReadStatus
        retry={refresh}
        busy={state.busy}
        text={
          state.error === "denied"
            ? tr("请重新确认连接。", "Check your connection.")
            : state.error === "unavailable"
              ? tr(
                  "任务暂不可用，请检查电脑上的任务收件箱。",
                  "Tasks unavailable. Check the task inbox on this computer.",
                )
              : state.value
                ? tr("更新失败，内容可能过期。", "Update failed. Showing previous data.")
                : tr("读取失败。", "Could not load.")
        }
      />
    );
  if (!state.value) return <ReadStatus busy text={tr("正在读取…", "Loading…")} />;
  return null;
}

export function TaskInbox({
  app,
  feed,
  reminders,
  onOpen,
  fromReminder,
  foreground,
}: {
  app: RemoteApp;
  feed: ActivityFeed<TaskPage>;
  reminders: ActivityFeed<ReturnType<typeof notices>>;
  onOpen: (id: string) => void;
  fromReminder: boolean;
  foreground: boolean;
}) {
  const tr = useCopy();
  const [tab, setTab] = useState<"tasks" | "notices">("tasks");
  const [expanded, expand] = useState<string>();
  const [problem, setProblem] = useState(false);
  const state = useSyncExternalStore(feed.subscribe, feed.snapshot);
  const noticeState = useSyncExternalStore(reminders.subscribe, reminders.snapshot);
  const page = state.value;
  const directory =
    !app.loading.sessions && !app.workSessionRead?.status && app.status === "online"
      ? app.sessions
      : [];
  const current = useRef({ directory, onOpen, expanded, tab });
  useLayoutEffect(() => {
    current.current = { directory, onOpen, expanded, tab };
  });
  const intent = useRef(0);
  useLayoutEffect(
    () => () => {
      intent.current++;
    },
    [feed],
  );
  async function verify(task: Task) {
    const token = ++intent.current;
    setProblem(false);
    const next = await feed.refresh();
    const latest = current.current;
    if (token !== intent.current || latest.tab !== "tasks" || latest.expanded !== task.id) return;
    const id = verifiedSession(task, next, latest.directory);
    if (id && feed.snapshot().value === next) latest.onOpen(id);
    else if (next) setProblem(true);
  }
  const status = {
    waiting: tr("等待处理", "Waiting"),
    paused: tr("已暂停", "Paused"),
    running: tr("运行中", "Running"),
    queued: tr("排队中", "Queued"),
    done: tr("已完成", "Completed"),
    cancelled: tr("已取消", "Cancelled"),
    failed: tr("失败", "Failed"),
    interrupted: tr("中断", "Interrupted"),
  };
  const groupLabels = {
    ...status,
    done: tr("已结束", "Finished"),
    running: tr("进行中", "In progress"),
  };
  const kinds = {
    shell: tr("后台命令", "Background command"),
    job: tr("后台作业", "Background job"),
    subagent: tr("子代理", "Subagent"),
    delegation: tr("Mimi 委派", "Mimi delegation"),
    automation: tr("定时运行", "Scheduled run"),
    other: tr("其他任务", "Other task"),
  };
  const rows = groups.flatMap((group) => {
    const tasks = page?.tasks.filter((t) => t.group === group) ?? [];
    return tasks.map((task, index) => ({
      task,
      heading:
        index === 0
          ? groupLabels[group] +
            " · " +
            tasks.length +
            (tasks.some((t) => t.stale) ? tr("（含可能过期项）", " (includes stale items)") : "")
          : undefined,
    }));
  });
  const refresh = () => {
    setProblem(false);
    void feed.refresh();
  };
  const showNotices = tab === "notices";
  useEffect(() => {
    if (showNotices && foreground) void reminders.refresh(false);
  }, [showNotices, foreground, reminders]);
  const scheduled = page?.tasks.filter((t) => t.kind === "automation") ?? [];
  return (
    <View style={{ flex: 1 }}>
      <ActivityTabs
        choices={[
          ["tasks", tr("后台任务", "Tasks")],
          ["notices", tr("提醒", "Reminders")],
        ]}
        selected={tab}
        onSelect={(value) => {
          intent.current++;
          setTab(value);
        }}
      />
      {fromReminder && (
        <Text style={styles.note}>
          {tr(
            "通知未标明来源。这里只显示当前电脑可见的内容。",
            "No source in the notification. Only this computer is shown.",
          )}
        </Text>
      )}
      <View style={showNotices ? { display: "none" } : { flex: 1 }}>
        <ActivityBar
          label={
            page
              ? tr("数据更新于 ", "Updated ") + stamp(page.refreshedAt)
              : tr("当前电脑", "This computer")
          }
          busy={state.busy}
          refresh={!state.error && page ? refresh : undefined}
        />
        <FeedStatus state={state} refresh={refresh} />
        {problem && (
          <Text style={[styles.note, { color: colors.warn }]}>
            {tr("无法核实所属会话，已更新列表。", "Could not verify session. List updated.")}
          </Text>
        )}
        <FlatList
          data={rows}
          keyExtractor={(row) => row.task.id}
          ListHeaderComponent={
            <>
              {page?.partial && (
                <Text style={[styles.note, { color: colors.warn }]}>
                  {tr("部分来源未能核实，任务可能不全。", "Some sources could not be verified.")}
                </Text>
              )}
              {page?.truncated && (
                <Text style={styles.note}>
                  {tr(
                    "已达读取上限，仅显示部分任务。",
                    "Read limit reached. More tasks may exist.",
                  )}
                </Text>
              )}
            </>
          }
          ListEmptyComponent={
            page && !page.partial && !page.truncated && !state.error ? (
              <ReadStatus text={tr("暂无后台任务", "No background tasks")} />
            ) : undefined
          }
          renderItem={({ item: { task, heading } }) => {
            const selected = expanded === task.id;
            const target = verifiedSession(task, page, directory);
            const label = kinds[task.kind] + " #" + task.ordinal;
            const title =
              directory.find((s) => s.id === task.sessionId)?.title ||
              task.sessionTitle ||
              tr("未命名会话", "Untitled session");
            return (
              <View>
                {heading && (
                  <Text accessibilityRole="header" style={styles.group}>
                    {heading}
                  </Text>
                )}
                <View style={styles.item}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: selected }}
                    accessibilityLabel={[
                      label,
                      title,
                      status[task.status],
                      task.stale ? tr("可能过期", "Possibly stale") : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    onPress={() => {
                      intent.current++;
                      setProblem(false);
                      expand(selected ? undefined : task.id);
                    }}
                    style={{ gap: 5 }}
                  >
                    <View style={styles.between}>
                      <Text style={styles.title}>{label}</Text>
                      <Feather
                        name={selected ? "chevron-up" : "chevron-down"}
                        color={colors.muted}
                        size={17}
                      />
                    </View>
                    <Text numberOfLines={selected ? undefined : 2} style={ui.text}>
                      {title}
                    </Text>
                    <View style={[styles.between, { flexWrap: "wrap" }]}>
                      <Text
                        style={[
                          styles.meta,
                          {
                            color:
                              task.stale || task.group === "waiting"
                                ? colors.warn
                                : task.status === "failed"
                                  ? colors.err
                                  : task.group === "running"
                                    ? colors.accent
                                    : colors.muted,
                          },
                        ]}
                      >
                        {status[task.status]}
                        {task.stale && tr(" · 可能过期", " · Possibly stale")}
                      </Text>
                      <Text style={styles.meta}>{stamp(task.updatedAt)}</Text>
                    </View>
                  </Pressable>
                  {selected && (
                    <>
                      <Text style={styles.meta}>
                        {tr("创建于 ", "Created ") + stamp(task.createdAt)}
                        {task.attempt !== undefined && tr(" · 尝试 ", " · Attempt ") + task.attempt}
                      </Text>
                      {!!task.terminalAt && (
                        <Text style={styles.meta}>
                          {tr("结束于 ", "Finished ") + stamp(task.terminalAt)}
                        </Text>
                      )}
                      {target && !state.error ? (
                        <Pressable
                          accessibilityRole="button"
                          style={styles.action}
                          disabled={state.busy}
                          onPress={() => void verify(task)}
                        >
                          <Text style={ui.ghostText}>{tr("查看所属会话", "View session")}</Text>
                        </Pressable>
                      ) : (
                        <Text style={styles.meta}>
                          {tr("当前无法核实会话，仅供查看。", "Session not verified. Read only.")}
                        </Text>
                      )}
                    </>
                  )}
                </View>
              </View>
            );
          }}
        />
      </View>
      {showNotices && (
        <>
          <ActivityBar
            label={tr("当前电脑 · 最近提醒", "This computer · Recent")}
            busy={state.busy || noticeState.busy}
            refresh={() => {
              refresh();
              void reminders.refresh();
            }}
          />
          <FlatList
            data={noticeState.value ?? []}
            keyExtractor={(item) => item.id}
            ListHeaderComponent={
              <>
                <Text style={styles.note}>
                  {tr(
                    "定时提醒和任务完成共用通知。这里只列出可见的定时运行和近期 Mimi 提醒，不含系统通知历史。",
                    "Scheduled reminders and task completions share a notification. Only visible runs and recent Mimi notices are listed. System notification history is unavailable.",
                  )}
                </Text>
                <Text style={styles.group}>{tr("定时运行", "Scheduled runs")}</Text>
                <FeedStatus state={state} refresh={refresh} />
                {page && (page.partial || page.truncated) && (
                  <Text style={styles.note}>
                    {tr("运行记录可能不全。", "Some runs may be missing.")}
                  </Text>
                )}
                {scheduled.map((task) => (
                  <View key={task.id} style={styles.item}>
                    <Text style={styles.title}>{task.sessionTitle || kinds.automation}</Text>
                    <Text style={styles.meta}>
                      {status[task.status]}
                      {task.stale && tr(" · 可能过期", " · Possibly stale")} ·{" "}
                      {stamp(task.updatedAt)}
                    </Text>
                  </View>
                ))}
                {page && !scheduled.length && !state.error && (
                  <ReadStatus text={tr("本页没有定时运行", "No runs on this page")} />
                )}
                <Text style={styles.group}>{tr("Mimi 提醒", "Mimi notices")}</Text>
                <FeedStatus state={noticeState} refresh={() => void reminders.refresh()} />
              </>
            }
            ListEmptyComponent={
              noticeState.value && !noticeState.error ? (
                <ReadStatus text={tr("近期没有可见提醒", "No recent notices")} />
              ) : undefined
            }
            renderItem={({ item }) => (
              <View style={styles.item}>
                <Text style={styles.title}>{item.title}</Text>
                {!!item.body && (
                  <Text selectable style={ui.text}>
                    {item.body}
                  </Text>
                )}
                <Text style={styles.meta}>{stamp(item.at)}</Text>
              </View>
            )}
          />
        </>
      )}
    </View>
  );
}
