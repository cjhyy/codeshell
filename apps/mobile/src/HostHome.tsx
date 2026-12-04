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

function Row({
  title,
  detail,
  onPress,
  disabled,
}: {
  title: string;
  detail?: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.panelAlt }]}
    >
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
      <Text style={ui.muted}>›</Text>
    </Pressable>
  );
}

export function HostHome({
  app,
  lastSession,
  terminals,
  onOpenSession,
  onPage,
}: {
  app: RemoteApp;
  lastSession?: string | null;
  terminals?: MobileTerminalInfo[];
  onOpenSession: (id?: string) => void;
  onPage: (page: "sessions" | "projects" | "terminals") => void;
}) {
  const online = app.status === "online";
  const last = app.sessions.find((s) => s.id === lastSession);
  const recent = last ?? app.sessions[0];
  const approvals = app.approvals.filter((a) => !a.roomId && (a.sessionId || app.activeSessionId));
  return (
    <ScrollView contentContainerStyle={styles.content}>
      {recent ? (
        <View style={styles.group}>
          <Text style={styles.label}>{last ? "上次打开" : "最近会话"}</Text>
          <View style={styles.feature}>
            <Text style={styles.featureTitle} numberOfLines={2}>
              {recent.title || "未命名会话"}
            </Text>
            {recent.cwd ? (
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
            </Pressable>
          </View>
        </View>
      ) : null}
      {online && approvals.length > 0 ? (
        <View style={styles.group}>
          <Text style={styles.label}>待我处理</Text>
          {approvals.map((a) => (
            <Row
              key={a.requestId}
              title={a.toolName === "__ask_user__" ? "有问题需要回答" : `审批 · ${a.toolName}`}
              detail={a.summary || a.description}
              onPress={() => onOpenSession(a.sessionId ?? app.activeSessionId)}
            />
          ))}
        </View>
      ) : null}
      <View style={styles.group}>
        <Text style={styles.label}>工作台</Text>
        <Row
          title="项目"
          detail="浏览项目会话，或在项目中新建对话"
          onPress={() => onPage("projects")}
        />
        <Row title="全部会话" onPress={() => onPage("sessions")} />
        {terminals && (
          <Row
            title="运行中的终端"
            detail={`${terminals.length} 个终端`}
            onPress={() => onPage("terminals")}
          />
        )}
        <Row title="新对话" disabled={!online} onPress={() => onOpenSession()} />
      </View>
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
  content: { padding: 16, paddingBottom: 40, gap: 12 },
  group: { gap: 8, marginBottom: 8 },
  label: { color: colors.muted, fontWeight: "600", fontSize: 14, marginVertical: 3 },
  feature: { backgroundColor: colors.panelAlt, padding: 18, borderRadius: 14, gap: 8 },
  featureTitle: { color: colors.text, fontWeight: "600", fontSize: 21 },
  resume: { alignSelf: "flex-start", marginTop: 6 },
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
