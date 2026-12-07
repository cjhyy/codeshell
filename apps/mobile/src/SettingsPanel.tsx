import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { Choice, contextSize, Section } from "./ChatSettings";
import { connectionLabel, useHostConfiguration } from "./host-configuration";
import type { WorkbenchApi } from "./workbench-api";
import { colors, ui } from "./theme";

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detail}>
      <Text style={[ui.muted, { width: 64 }]}>{label}</Text>
      <Text style={[ui.text, { flex: 1, fontSize: 14 }]} selectable numberOfLines={3}>
        {value}
      </Text>
    </View>
  );
}

function Line({
  icon,
  title,
  value,
  onPress,
  danger,
}: {
  icon?: React.ComponentProps<typeof Feather>["name"];
  title: string;
  value?: string;
  onPress?: () => void;
  danger?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole={onPress ? "button" : undefined}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [styles.line, pressed && { backgroundColor: colors.panelAlt }]}
    >
      {icon ? <Feather name={icon} size={17} color={danger ? colors.err : colors.muted} /> : null}
      <Text style={[ui.text, { flex: 1 }, danger && { color: colors.err }]} numberOfLines={1}>
        {title}
      </Text>
      {value ? (
        <Text style={[ui.muted, styles.value]} numberOfLines={1} selectable>
          {value}
        </Text>
      ) : null}
      {onPress && !danger ? <Feather name="chevron-right" size={16} color={colors.muted} /> : null}
    </Pressable>
  );
}

export function SettingsPanel({
  app,
  api,
  cwd,
  deviceName,
  origin,
  relay,
  onSwitchComputer,
  onLogout,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  cwd?: string;
  deviceName: string;
  origin: string;
  relay: boolean;
  onSwitchComputer: () => void;
  onLogout: () => void;
}) {
  const online = app.status === "online";
  const config = useHostConfiguration(api, cwd, online);
  const [picking, setPicking] = useState<"text" | "auxText" | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const value = config.value;
  const textConnections = (value?.connections ?? []).filter((c) => c.tag === "text");
  const describe = (id?: string) => {
    const connection = textConnections.find((c) => c.id === id);
    if (!connection) return id ? id + "（已不存在）" : "未设置";
    return connectionLabel(value, connection).preset?.label ?? connection.model;
  };

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={config.loading && !!value}
          onRefresh={() => void config.refresh()}
          tintColor={colors.muted}
        />
      }
    >
      <Section title="当前电脑">
        <Line icon="monitor" title={deviceName} value={online ? "已连接" : "未连接"} />
        <Line icon="link" title="连接方式" value={relay ? "账号中继" : "扫码 / 直连"} />
        <Line icon="globe" title="地址" value={new URL(origin).host} />
        {cwd ? <Line icon="folder" title="当前项目" value={cwd.split(/[\\/]/).pop()} /> : null}
        <Line icon="repeat" title="切换电脑" onPress={onSwitchComputer} />
      </Section>

      <Section title="权限模式">
        {(["default", "acceptEdits", "bypassPermissions"] as const).map((mode) => (
          <Choice
            key={mode}
            title={
              mode === "default" ? "每次询问" : mode === "acceptEdits" ? "自动接受编辑" : "全部放行"
            }
            danger={mode === "bypassPermissions"}
            selected={app.permissionMode === mode}
            disabled={!online}
            onPress={() => app.setPermissionMode(mode)}
          />
        ))}
      </Section>

      {!online ? (
        <Text style={[ui.muted, styles.note]}>连接电脑后显示模型、Skill 和 MCP 设置。</Text>
      ) : !value ? (
        config.error ? (
          <View style={{ gap: 10 }}>
            <Text style={[ui.muted, styles.note, { color: colors.err }]}>{config.error}</Text>
            <Pressable style={ui.ghostButton} onPress={() => void config.refresh()}>
              <Text style={ui.ghostText}>重试</Text>
            </Pressable>
          </View>
        ) : (
          <ActivityIndicator color={colors.muted} accessibilityLabel="正在读取电脑设置" />
        )
      ) : (
        <>
          {value.restartRequired ? (
            <Text style={[ui.muted, styles.note, { color: colors.warn }]}>
              部分设置需要在电脑上重启 CodeShell 后生效。
            </Text>
          ) : null}
          {config.error ? (
            <Text style={[ui.muted, styles.note, { color: colors.err }]}>{config.error}</Text>
          ) : null}

          <Section
            title="默认模型"
            action={config.saving ? <ActivityIndicator size="small" color={colors.muted} /> : null}
          >
            <Line
              icon="cpu"
              title="对话模型"
              value={describe(value.defaults.text)}
              onPress={() => setPicking(picking === "text" ? null : "text")}
            />
            {picking === "text" &&
              textConnections.map((c) => (
                <Choice
                  key={c.id}
                  title={connectionLabel(value, c).preset?.label ?? c.model}
                  detail={connectionLabel(value, c).provider + " · " + c.id}
                  selected={value.defaults.text === c.id}
                  disabled={config.saving}
                  onPress={() =>
                    void config.write("defaults", { text: c.id }).then((ok) => {
                      if (ok) setPicking(null);
                    })
                  }
                />
              ))}
            <Line
              icon="zap"
              title="后台任务模型"
              value={value.defaults.auxText ? describe(value.defaults.auxText) : "跟随对话模型"}
              onPress={() => setPicking(picking === "auxText" ? null : "auxText")}
            />
            {picking === "auxText" && (
              <>
                <Choice
                  title="跟随对话模型"
                  selected={!value.defaults.auxText}
                  disabled={config.saving}
                  onPress={() =>
                    void config.write("defaults", { auxText: null }).then((ok) => {
                      if (ok) setPicking(null);
                    })
                  }
                />
                {textConnections.map((c) => (
                  <Choice
                    key={c.id}
                    title={connectionLabel(value, c).preset?.label ?? c.model}
                    detail={connectionLabel(value, c).provider + " · " + c.id}
                    selected={value.defaults.auxText === c.id}
                    disabled={config.saving}
                    onPress={() =>
                      void config.write("defaults", { auxText: c.id }).then((ok) => {
                        if (ok) setPicking(null);
                      })
                    }
                  />
                ))}
              </>
            )}
          </Section>

          <Section title={`模型连接 · ${value.connections.length}`}>
            {value.connections.map((c) => {
              const { provider, preset } = connectionLabel(value, c);
              const open = expanded === c.id;
              return (
                <View key={c.id}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: open }}
                    onPress={() => setExpanded(open ? null : c.id)}
                    style={({ pressed }) => [
                      styles.item,
                      pressed && { backgroundColor: colors.panelAlt },
                    ]}
                  >
                    <View style={{ flex: 1, gap: 3 }}>
                      <Text style={ui.text} numberOfLines={1}>
                        {preset?.label ?? c.model}
                      </Text>
                      <Text style={ui.muted} numberOfLines={1}>
                        {[provider, c.id, c.tag === "text" ? undefined : c.tag]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.badge,
                        c.needsKey && !c.hasApiKey ? { color: colors.warn } : { color: colors.ok },
                      ]}
                    >
                      {c.needsKey && !c.hasApiKey ? "缺少密钥" : "可用"}
                    </Text>
                    <Feather
                      name={open ? "chevron-up" : "chevron-down"}
                      size={15}
                      color={colors.muted}
                    />
                  </Pressable>
                  {open ? (
                    <View style={styles.details}>
                      <Detail label="连接 ID" value={c.id} />
                      <Detail label="服务商" value={provider} />
                      <Detail label="模型" value={c.model} />
                      <Detail label="地址" value={c.baseUrl || "服务商默认地址"} />
                      <Detail
                        label="密钥"
                        value={c.hasApiKey ? "已保存在电脑上" : c.needsKey ? "未配置" : "不需要"}
                      />
                      {preset?.maxContextTokens ? (
                        <Detail label="上下文" value={contextSize(preset.maxContextTokens) ?? ""} />
                      ) : null}
                      {preset?.supportsVision ? <Detail label="图片" value="支持" /> : null}
                      <Detail
                        label="用途"
                        value={
                          [
                            value.defaults.text === c.id ? "默认对话模型" : undefined,
                            value.defaults.auxText === c.id ? "后台任务模型" : undefined,
                          ]
                            .filter(Boolean)
                            .join("、") || "未设为默认"
                        }
                      />
                    </View>
                  ) : null}
                </View>
              );
            })}
            {!value.connections.length && (
              <Text style={[ui.muted, styles.item]}>还没有模型连接，请在电脑上添加。</Text>
            )}
          </Section>
          <Text style={[ui.muted, styles.note]}>为安全起见，密钥和连接地址只能在电脑上修改。</Text>

          <Section title={`Skill · ${value.skills.length}`}>
            {value.skills.map((skill) => (
              <View key={skill.name} style={styles.item}>
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={ui.text} numberOfLines={1}>
                    {skill.name}
                  </Text>
                  <Text style={ui.muted} numberOfLines={2}>
                    {skill.disabledReason || skill.description || skill.source}
                  </Text>
                </View>
                <Switch
                  accessibilityLabel={"启用 " + skill.name}
                  value={skill.enabled}
                  disabled={config.saving || !!skill.disabledReason}
                  onValueChange={(enabled) =>
                    void config.write("skills", { name: skill.name, enabled })
                  }
                  trackColor={{ true: colors.ok, false: colors.panelAlt }}
                />
              </View>
            ))}
            {!value.skills.length && (
              <Text style={[ui.muted, styles.item]}>这个项目没有可用的 Skill。</Text>
            )}
          </Section>

          <Section title={`MCP 服务 · ${value.mcpServers.length}`}>
            {value.mcpServers.map((server) => (
              <View key={server.name} style={styles.item}>
                <Text style={[ui.text, { flex: 1 }]} numberOfLines={1}>
                  {server.name}
                </Text>
                <Text style={ui.muted}>{server.transport}</Text>
                <View
                  style={[
                    styles.dot,
                    { backgroundColor: server.enabled ? colors.ok : colors.border },
                  ]}
                />
              </View>
            ))}
            {!value.mcpServers.length && (
              <Text style={[ui.muted, styles.item]}>没有配置 MCP 服务。</Text>
            )}
          </Section>
        </>
      )}

      <Section title="账号与连接">
        <Line
          icon="log-out"
          title={relay ? "结束本次授权" : "断开并忘记这台电脑"}
          danger
          onPress={onLogout}
        />
      </Section>
      <Text style={[ui.muted, styles.note, { textAlign: "center" }]}>CodeShell 手机版</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingBottom: 48, gap: 18 },
  line: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    minHeight: 48,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  value: { maxWidth: "55%", textAlign: "right" },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  details: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 6,
    backgroundColor: colors.bg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  detail: { flexDirection: "row", gap: 10, alignItems: "flex-start" },
  badge: { fontSize: 12, fontWeight: "600" },
  dot: { width: 8, height: 8, borderRadius: 4 },
  note: { paddingHorizontal: 4, lineHeight: 18 },
});
