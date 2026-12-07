import Feather from "@expo/vector-icons/Feather";
import { useEffect } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { connectionLabel, useHostConfiguration } from "./host-configuration";
import type { WorkbenchApi } from "./workbench-api";
import { colors, ui } from "./theme";

/** "" keeps the session's own model; "native:<id>" picks a Desktop connection. */
export const NATIVE_PREFIX = "native:";

export function modelRoute(choice: string | undefined) {
  if (!choice) return {};
  return choice.startsWith(NATIVE_PREFIX)
    ? { nativeConnectionId: choice.slice(NATIVE_PREFIX.length) }
    : { modelKey: choice };
}

export function contextSize(tokens?: number) {
  if (!tokens) return undefined;
  return tokens >= 1_000_000
    ? `${+(tokens / 1_000_000).toFixed(1)}M 上下文`
    : `${Math.round(tokens / 1000)}K 上下文`;
}

const PERMISSION_MODES: Array<{
  mode: RemoteApp["permissionMode"];
  title: string;
  detail: string;
  danger?: boolean;
}> = [
  { mode: "default", title: "每次询问", detail: "写文件和运行命令前都等你确认" },
  { mode: "acceptEdits", title: "自动接受编辑", detail: "改文件不再询问，命令仍需确认" },
  {
    mode: "bypassPermissions",
    title: "全部放行",
    detail: "不再询问任何操作，只在信任的项目里使用",
    danger: true,
  },
];

export function Choice({
  title,
  detail,
  selected,
  danger,
  disabled,
  onPress,
}: {
  title: string;
  detail?: string;
  selected: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.choice,
        pressed && { backgroundColor: colors.panelAlt },
        disabled && { opacity: 0.45 },
      ]}
    >
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={[ui.text, danger && selected && { color: colors.err }]} numberOfLines={1}>
          {title}
        </Text>
        {detail ? (
          <Text style={ui.muted} numberOfLines={2}>
            {detail}
          </Text>
        ) : null}
      </View>
      {selected ? <Feather name="check" size={18} color={colors.text} /> : null}
    </Pressable>
  );
}

export function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <View style={{ gap: 6 }}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionTitle}>{title}</Text>
        {action}
      </View>
      <View style={styles.group}>{children}</View>
    </View>
  );
}

export function ChatSettings({
  app,
  api,
  cwd,
  sessionId,
  model,
  onModel,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  cwd?: string;
  sessionId?: string;
  model: string;
  onModel: (choice: string, label: string) => void;
}) {
  const online = app.status === "online";
  const running = app.chat.run === "running" || app.chat.run === "waiting";
  const locked = !online || running;
  const loadModels = !app.runtimeModels && !app.runtimeModelsLoading && online;
  useEffect(() => {
    if (loadModels) app.refreshRuntimeModels?.();
    // Ask once per opening; the refresh button retries explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const configuration = useHostConfiguration(api, cwd, online && !!app.nativeModelSelection);
  const session = app.sessions.find((item) => item.id === sessionId);
  const current = [session?.provider, session?.model].filter(Boolean).join(" · ");
  const connections = (configuration.value?.connections ?? []).filter((c) => c.tag === "text");
  const groups = (["claude-code", "codex"] as const)
    .map((kind) => ({
      kind,
      models: (app.runtimeModels ?? []).filter((item) => item.kind === kind),
    }))
    .filter((group) => group.models.length);

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Section
        title="模型"
        action={
          app.refreshRuntimeModels ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新模型列表"
              hitSlop={8}
              disabled={!online || app.runtimeModelsLoading}
              onPress={() => {
                app.refreshRuntimeModels?.();
                void configuration.refresh();
              }}
            >
              {app.runtimeModelsLoading || configuration.loading ? (
                <ActivityIndicator size="small" color={colors.muted} />
              ) : (
                <Feather name="refresh-cw" size={15} color={colors.muted} />
              )}
            </Pressable>
          ) : null
        }
      >
        <Choice
          title="会话当前模型"
          detail={current || "使用电脑上的默认模型"}
          selected={!model}
          disabled={locked}
          onPress={() => onModel("", "")}
        />
        {connections.map((connection) => {
          const { provider, preset } = connectionLabel(configuration.value, connection);
          const choice = NATIVE_PREFIX + connection.id;
          return (
            <Choice
              key={choice}
              title={`${preset?.label ?? connection.model}`}
              detail={[
                provider,
                connection.id,
                preset?.supportsVision ? "支持图片" : undefined,
                contextSize(preset?.maxContextTokens),
                !connection.hasApiKey && connection.needsKey ? "缺少密钥" : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
              selected={model === choice}
              disabled={locked}
              onPress={() => onModel(choice, preset?.label ?? connection.model)}
            />
          );
        })}
        {groups.map((group) =>
          group.models.map((item) => (
            <Choice
              key={item.key}
              title={item.label}
              detail={[
                group.kind === "codex" ? "Codex" : "Claude Code",
                item.provider !== group.kind ? item.provider : undefined,
                contextSize(item.maxContextTokens),
              ]
                .filter(Boolean)
                .join(" · ")}
              selected={model === item.key}
              disabled={locked}
              onPress={() => onModel(item.key, item.label)}
            />
          )),
        )}
        {app.runtimeModelsError || configuration.error ? (
          <Text style={[ui.muted, styles.note, { color: colors.err }]}>
            {app.runtimeModelsError || configuration.error}
          </Text>
        ) : null}
      </Section>
      <Text style={[ui.muted, styles.note]}>
        {running
          ? "当前回复结束后才能切换模型。"
          : "选择的模型从下一条消息开始使用。从 Codex / Claude Code 切回原生模型会新建会话，草稿会带过去。"}
      </Text>

      <Section title="权限">
        {PERMISSION_MODES.map((item) => (
          <Choice
            key={item.mode}
            title={item.title}
            detail={item.detail}
            danger={item.danger}
            selected={app.permissionMode === item.mode}
            disabled={!online}
            onPress={() => app.setPermissionMode(item.mode)}
          />
        ))}
      </Section>

      {app.chat.goal && sessionId ? (
        <Section title="目标">
          <View style={styles.choice}>
            <Text style={[ui.text, { flex: 1 }]} numberOfLines={4}>
              {app.chat.goal}
            </Text>
          </View>
          <View style={[styles.choice, { gap: 10 }]}>
            <Pressable
              accessibilityRole="button"
              style={ui.ghostButton}
              disabled={app.goalControlBusy || !online}
              onPress={() => app.extendGoal(sessionId)}
            >
              <Text style={ui.ghostText}>继续追加轮次</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              style={ui.ghostButton}
              disabled={app.goalControlBusy || !online}
              onPress={() => app.clearGoal(sessionId)}
            >
              <Text style={[ui.ghostText, { color: colors.err }]}>结束目标</Text>
            </Pressable>
          </View>
        </Section>
      ) : null}

      {session ? (
        <Section title="会话">
          <View style={[styles.choice, { flexDirection: "column", alignItems: "stretch" }]}>
            <Text style={ui.muted}>项目</Text>
            <Text style={ui.text} selectable numberOfLines={2}>
              {session.cwd || "无项目"}
            </Text>
          </View>
          <View style={[styles.choice, { flexDirection: "column", alignItems: "stretch" }]}>
            <Text style={ui.muted}>来源</Text>
            <Text style={ui.text}>
              {session.origin === "automation" ? "自动化任务" : "桌面会话"}
            </Text>
          </View>
        </Section>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingBottom: 40, gap: 18 },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitle: { color: colors.muted, fontSize: 13, fontWeight: "600" },
  group: {
    backgroundColor: colors.panel,
    borderRadius: 14,
    overflow: "hidden",
  },
  choice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 48,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  note: { paddingHorizontal: 4 },
});
