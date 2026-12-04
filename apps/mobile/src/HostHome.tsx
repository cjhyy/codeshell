import Feather from "@expo/vector-icons/Feather";
import { useEffect, useState } from "react";
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MobileProjectMeta, MobileTerminalInfo } from "@cjhyy/code-shell-core";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { colors, ui } from "./theme";

type Terminals = { enabled: boolean; terminals: MobileTerminalInfo[] };

export function useTerminalList(channel: RemoteApp["terminal"], status: RemoteApp["status"]) {
  const [list, setList] = useState<Terminals>();
  useEffect(() => {
    setList(undefined);
    if (status !== "online") return;
    const off = channel.subscribe((event) => {
      if (event.type === "terminal.list.ok") setList(event);
      if (event.type === "terminal.error" && event.code === "disabled") setList(undefined);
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
  }, [channel, status]);
  return status === "online" && list?.enabled ? list.terminals : undefined;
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
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.panelAlt }]}
    >
      {icon && <Feather name={icon} size={20} color={colors.accent} />}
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
}: {
  app: RemoteApp;
  lastSession?: { id: string; title?: string } | null;
  onOpenSession: (id?: string) => void;
  onOpenProject: (project: MobileProjectMeta) => void;
  onProjects: () => void;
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
  const recentProjects = [...app.projects]
    .sort((a, b) => {
      const updated = (p: MobileProjectMeta) =>
        app.sessions.find(
          (s) => s.cwd && (s.cwd === p.path || p.roots?.some((r) => r.path === s.cwd)),
        )?.updatedAt ?? 0;
      return updated(b) - updated(a);
    })
    .slice(0, 3);
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text accessibilityRole="header" style={styles.headline}>
        工作台
      </Text>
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
        <View style={styles.feature}>
          <Text style={styles.label}>{remembered ? "上次打开" : "最近会话"}</Text>
          <Text style={styles.featureTitle} numberOfLines={2}>
            {recent.title || "未命名会话"}
          </Text>
          {"cwd" in recent && typeof recent.cwd === "string" && recent.cwd ? (
            <Text style={ui.muted} numberOfLines={1}>
              {recent.cwd}
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            style={[ui.button, styles.resume, !online && styles.dim]}
            disabled={!online}
            onPress={() => onOpenSession(recent.id)}
          >
            <Text style={ui.buttonText}>继续会话</Text>
            <Feather name="arrow-right" size={17} color={colors.accentText} />
          </Pressable>
        </View>
      )}
      <View style={styles.group}>
        <View style={styles.sectionHeading}>
          <Text style={styles.label}>最近项目</Text>
          <Pressable accessibilityRole="button" onPress={onProjects} hitSlop={8}>
            <Text style={ui.muted}>全部项目 ›</Text>
          </Pressable>
        </View>
        {recentProjects.map((p) => (
          <Row
            key={p.id ?? p.path}
            title={p.name || p.path}
            icon="folder"
            disabled={!online}
            onPress={() => onOpenProject(p)}
          />
        ))}
        {!recentProjects.length && (
          <Text style={ui.muted}>{online ? "这台电脑还没有项目" : "连接后显示项目"}</Text>
        )}
      </View>
      <Pressable
        accessibilityRole="button"
        style={[styles.newChat, !online && styles.dim]}
        disabled={!online}
        onPress={() => onOpenSession()}
      >
        <Feather name="edit-3" color={colors.text} size={17} />
        <Text style={ui.text}>新对话</Text>
      </Pressable>
    </ScrollView>
  );
}

export function ProjectList({
  projects,
  online,
  onOpen,
}: {
  projects: MobileProjectMeta[];
  online: boolean;
  onOpen: (project: MobileProjectMeta) => void;
}) {
  return (
    <FlatList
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

export function TerminalList({ terminals }: { terminals?: MobileTerminalInfo[] }) {
  return (
    <FlatList
      data={terminals ?? []}
      keyExtractor={(item) => item.id}
      contentContainerStyle={styles.content}
      renderItem={({ item }) => (
        <View style={styles.row}>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={ui.text}>{item.title}</Text>
            <Text style={ui.muted} selectable>
              {item.cwd}
            </Text>
            <Text style={ui.muted}>
              PID {item.pid} · {item.origin === "desktop" ? "从电脑打开" : "从远程打开"}
            </Text>
          </View>
        </View>
      )}
      ListEmptyComponent={
        <Text style={ui.muted}>{terminals ? "当前没有运行中的终端" : "终端列表当前不可用"}</Text>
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
  newChat: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 18,
    backgroundColor: colors.panelAlt,
    borderRadius: 24,
  },
  content: { padding: 16, paddingBottom: 40, gap: 12 },
  group: { gap: 8, marginBottom: 8 },
  label: { color: colors.muted, fontWeight: "600", fontSize: 14, marginVertical: 3 },
  feature: { backgroundColor: colors.panelAlt, padding: 18, borderRadius: 14, gap: 8 },
  featureTitle: { color: colors.text, fontWeight: "600", fontSize: 21 },
  resume: { flexDirection: "row", gap: 8, alignSelf: "flex-start", marginTop: 6 },
  dim: { opacity: 0.5 },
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
