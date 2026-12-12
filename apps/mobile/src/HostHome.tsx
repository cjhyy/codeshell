import { DuskBanner } from "./WorkspaceArt";
import Feather from "@expo/vector-icons/Feather";
import { useEffect, useMemo, useState } from "react";
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MobileProjectMeta, MobileTerminalInfo } from "@cjhyy/code-shell-core";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { projectForCwd } from "@codeshell/web/lib/format";
import { colors, ui } from "./theme";

type Terminals = { enabled: boolean; terminals: MobileTerminalInfo[] };

export function useTerminalList(channel: RemoteApp["terminal"], enabled: boolean) {
  const [list, setList] = useState<Terminals>();
  useEffect(() => {
    setList(undefined);
    if (!enabled) return;
    const off = channel.subscribe((event) => {
      if (event.type === "terminal.list.ok") setList(event);
      if (event.type === "terminal.error" && event.code === "disabled")
        setList({ enabled: false, terminals: [] });
    });
    const refresh = () => {
      setList(undefined);
      channel.send({ type: "terminal.list" });
    };
    const reconnect = channel.onReconnect(refresh);
    refresh();
    return () => {
      off();
      reconnect();
    };
  }, [channel, enabled]);
  return enabled ? list : undefined;
}

export function Row({
  title,
  detail,
  onPress,
  disabled,
  icon,
}: {
  title: string;
  detail?: string;
  onPress: () => void;
  disabled?: boolean;
  icon?: React.ComponentProps<typeof Feather>["name"];
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={detail ? title + "，" + detail : title}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.panelAlt }]}
    >
      {icon && <Feather name={icon} size={19} color={colors.muted} />}
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={ui.text} numberOfLines={2}>
          {title}
        </Text>
        {detail ? (
          <Text style={ui.muted} numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
      </View>
      <Feather name="chevron-right" size={16} color={colors.muted} />
    </Pressable>
  );
}

export function HostHome({
  app,
  lastSession,
  onOpenSession,
  onOpenProject,
  onProjects,
  onCreate,
}: {
  app: RemoteApp;
  lastSession?: { id: string; title?: string } | null;
  onOpenSession: (id?: string) => void;
  onOpenProject: (project: MobileProjectMeta) => void;
  onProjects: () => void;
  onCreate: (project?: MobileProjectMeta) => void;
}) {
  const online = app.status === "online";
  const remembered =
    app.sessions.find((s) => s.id === lastSession?.id) ??
    (!online || app.loading.sessions || app.sessionsHasMore ? lastSession : undefined);
  const recent = remembered ?? app.sessions[0];
  const approvals = app.approvals.filter((a) => !a.roomId && (a.sessionId || app.activeSessionId));
  const waiting = app.sessions.filter(
    (s) =>
      s.awaitingApproval && !approvals.some((a) => (a.sessionId ?? app.activeSessionId) === s.id),
  );
  const recentProjects = useMemo(() => {
    const groups = new Map(
      app.projects.map((project) => [project, { project, sessions: [] as typeof app.sessions }]),
    );
    for (const session of app.sessions) {
      const project = projectForCwd(session.cwd, app.projects);
      if (project) groups.get(project)?.sessions.push(session);
    }
    const activity = (session?: (typeof app.sessions)[number]) =>
      session?.lastActivityAt ?? session?.createdAt ?? 0;
    for (const { sessions } of groups.values()) sessions.sort((a, b) => activity(b) - activity(a));
    return [...groups.values()]
      .sort(
        (a, b) =>
          Number(!!b.project.pinned) - Number(!!a.project.pinned) ||
          activity(b.sessions[0]) - activity(a.sessions[0]),
      )
      .slice(0, 4);
  }, [app.projects, app.sessions]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <View style={styles.sectionHeading}>
        <Text accessibilityRole="header" style={styles.headline}>
          工作台
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="新建会话"
          disabled={!online}
          style={styles.newSession}
          onPress={() => onCreate()}
        >
          <Feather name="plus" size={18} color={colors.accentText} />
          <Text style={{ color: colors.accentText, fontWeight: "600" }}>新建</Text>
        </Pressable>
      </View>
      {online && approvals.length + waiting.length > 0 && (
        <View style={styles.group}>
          <Text style={[styles.label, { color: colors.warn }]}>待我处理</Text>
          {approvals.map((a) => (
            <Row
              key={a.requestId}
              icon="shield"
              title={a.toolName === "__ask_user__" ? "有问题需要回答" : "请求使用 " + a.toolName}
              detail={[
                app.sessions.find((s) => s.id === a.sessionId)?.title,
                a.summary || a.description,
              ]
                .filter(Boolean)
                .join(" · ")}
              onPress={() => onOpenSession(a.sessionId ?? app.activeSessionId)}
            />
          ))}
          {waiting.map((s) => (
            <Row
              key={s.id}
              icon="shield"
              title={s.title || "未命名会话"}
              detail="有审批等待处理"
              onPress={() => onOpenSession(s.id)}
            />
          ))}
        </View>
      )}
      {recent && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"继续会话，" + (recent.title || "未命名会话")}
          disabled={!online}
          onPress={() => onOpenSession(recent.id)}
          style={({ pressed }) => pressed && styles.dim}
        >
          <DuskBanner>
            <View style={styles.feature}>
              <View style={{ maxWidth: "54%", gap: 5 }}>
                <Text style={[styles.label, { color: colors.accent }]}>
                  {remembered ? "上次打开" : "最近会话"}
                </Text>
                <Text style={styles.featureTitle} numberOfLines={2}>
                  {recent.title || "未命名会话"}
                </Text>
              </View>
              <View style={styles.resume}>
                <Feather name="arrow-up-right" size={20} color={colors.text} />
              </View>
            </View>
          </DuskBanner>
        </Pressable>
      )}
      <View style={styles.group}>
        <View style={styles.sectionHeading}>
          <Text style={styles.label}>最近项目</Text>
          <Pressable accessibilityRole="button" onPress={onProjects} hitSlop={8}>
            <Text style={ui.muted}>全部项目 ›</Text>
          </Pressable>
        </View>
        {recentProjects.map(({ project, sessions }, index) => {
          const key = project.id ?? project.path;
          const name = project.name || project.path;
          return (
            <View key={key} style={styles.project}>
              <View style={ui.row}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={name}
                  disabled={!online}
                  style={styles.folder}
                  onPress={() => onOpenProject(project)}
                >
                  <Feather
                    name="folder"
                    size={19}
                    color={[colors.accent, "#87c8fa", "#66d4be", colors.warn][index]}
                  />
                  <Text style={[ui.text, { flex: 1, fontWeight: "600" }]} numberOfLines={1}>
                    {name}
                  </Text>
                  {project.pinned && (
                    <Feather
                      name="bookmark"
                      accessibilityLabel="已置顶"
                      size={14}
                      color={colors.muted}
                    />
                  )}
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={"在" + name + "中新建会话"}
                  disabled={!online}
                  style={styles.icon}
                  onPress={() => onCreate(project)}
                >
                  <Feather name="plus" size={18} color={colors.text} />
                </Pressable>
                {sessions.length > 0 && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={name + "的最近会话"}
                    accessibilityState={{ expanded: !collapsed[key] }}
                    style={styles.icon}
                    onPress={() => setCollapsed((old) => ({ ...old, [key]: !old[key] }))}
                  >
                    <Feather
                      name={collapsed[key] ? "chevron-down" : "chevron-up"}
                      size={16}
                      color={colors.muted}
                    />
                  </Pressable>
                )}
              </View>
              {!collapsed[key] &&
                sessions.slice(0, 3).map((session) => (
                  <Pressable
                    key={session.id}
                    accessibilityRole="button"
                    disabled={!online}
                    style={styles.thread}
                    onPress={() => onOpenSession(session.id)}
                  >
                    <Text style={[ui.text, { flex: 1 }]} numberOfLines={1}>
                      {session.title || "未命名会话"}
                    </Text>
                    {online && session.awaitingApproval ? (
                      <Text style={{ color: colors.warn }}>待审批</Text>
                    ) : online &&
                      !app.activeRoomId &&
                      session.id === app.activeSessionId &&
                      app.chat.run === "running" ? (
                      <Text style={{ color: colors.chatAccent }}>运行中</Text>
                    ) : null}
                  </Pressable>
                ))}
            </View>
          );
        })}
        {!recentProjects.length && (
          <Text style={ui.muted}>{online ? "这台电脑还没有项目" : "连接后显示项目"}</Text>
        )}
      </View>
    </ScrollView>
  );
}

export function ProjectList({
  onUnassigned,
  projects,
  online,
  onOpen,
}: {
  onUnassigned: () => void;
  projects: MobileProjectMeta[];
  online: boolean;
  onOpen: (project: MobileProjectMeta) => void;
}) {
  return (
    <FlatList
      ListHeaderComponent={
        <Row title="无项目" icon="message-square" disabled={!online} onPress={onUnassigned} />
      }
      data={projects}
      keyExtractor={(p) => p.id ?? p.path}
      contentContainerStyle={styles.content}
      renderItem={({ item }) => (
        <Row
          title={item.name || item.path}
          detail={item.path}
          disabled={!online}
          onPress={() => onOpen(item)}
        />
      )}
      ListEmptyComponent={
        <Text style={ui.muted}>
          {online ? "尚未收到项目。可在电脑上打开项目。" : "连接后显示项目"}
        </Text>
      }
    />
  );
}

const styles = StyleSheet.create({
  headline: {
    color: colors.text,
    fontWeight: "700",
    fontSize: 30,
    letterSpacing: -1,
    marginBottom: 4,
  },
  sectionHeading: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  content: { padding: 16, paddingBottom: 40, gap: 12 },
  group: { gap: 8, marginBottom: 8 },
  label: { color: colors.muted, fontWeight: "600", fontSize: 14, marginVertical: 3 },
  feature: {
    ...ui.row,
    justifyContent: "space-between",
  },
  resume: {
    backgroundColor: "#12132eaa",
    padding: 9,
    borderRadius: 20,
  },
  featureTitle: { color: colors.text, fontWeight: "600", fontSize: 17 },
  newSession: {
    ...ui.row,
    gap: 4,
    minHeight: 44,
    paddingHorizontal: 15,
    borderRadius: 14,
    backgroundColor: colors.primary,
  },
  project: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    borderRadius: 14,
    paddingHorizontal: 10,
    paddingBottom: 3,
  },
  folder: { ...ui.row, flex: 1, paddingLeft: 4, gap: 10, minHeight: 48 },
  icon: { width: 44, minHeight: 44, justifyContent: "center", alignItems: "center" },
  thread: {
    ...ui.row,
    marginLeft: 13,
    paddingLeft: 16,
    paddingRight: 6,
    gap: 8,
    minHeight: 44,
    borderLeftWidth: 1,
    borderColor: colors.border,
  },
  dim: { opacity: 0.65 },
  row: {
    backgroundColor: colors.panel,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 52,
  },
});
