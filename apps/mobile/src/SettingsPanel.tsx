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
import { Section } from "./ChatSettings";
import { Choice, ModelChoices, ModelGroups } from "./ModelChoices";
import { contextSize, modelOptions, modelPublisher } from "./model-options";
import { ModelConnectionEditor } from "./ModelConnectionEditor";
import {
  connectionLabel,
  useHostConfiguration,
  type HostConnection,
  type HostConfiguration,
} from "./host-configuration";
import type { WorkbenchApi } from "./workbench-api";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { PhoneLanguageSetting, usePhoneLanguage } from "./phone-language";
import { AccountScreen } from "./AccountScreen";
import { HostUsage } from "./HostUsage";
import { SkillInstructions } from "./SkillInstructions";
import {
  computerSections,
  parentSettingsSection,
  projectSections,
  readsConfiguration,
  type SettingsSection,
  type SettingsTarget,
} from "./settings-sections";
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
      accessibilityLabel={onPress ? [title, value].filter(Boolean).join("，") : undefined}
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

export { parentSettingsSection, type SettingsSection, type SettingsTarget };

function ToggleRow({
  name,
  detail,
  enabled,
  disabled,
  onChange,
  onOpen,
}: {
  name: string;
  detail?: string;
  enabled: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
  onOpen?: () => void;
}) {
  const label = (
    <>
      <Text style={ui.text}>{name}</Text>
      {detail ? (
        <Text style={ui.muted} numberOfLines={2}>
          {detail}
        </Text>
      ) : null}
    </>
  );
  return (
    <View style={styles.item}>
      {onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"查看说明 " + name}
          onPress={onOpen}
          style={styles.itemBody}
        >
          {label}
          <Text style={styles.link}>查看说明 ›</Text>
        </Pressable>
      ) : (
        <View style={styles.itemBody}>{label}</View>
      )}
      <Switch
        accessibilityLabel={"启用 " + name}
        value={enabled}
        disabled={disabled}
        onValueChange={onChange}
        trackColor={{ true: colors.ok, false: colors.panelAlt }}
      />
    </View>
  );
}

export function SettingsPanel({
  app,
  api,
  target,
  onTarget,
  projectCwd,
  deviceName,
  origin,
  relay,
  section,
  onSection,
  onAccountChange,
  beforeAccountLogout,
  onAccountLogout,
  onMimiSettings,
  onLogout,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  target: SettingsTarget;
  onTarget: (target: SettingsTarget) => void;
  /** The project 项目设置 opens when the current scope is the computer's. */
  projectCwd?: string;
  deviceName: string;
  origin: string;
  relay: boolean;
  section: SettingsSection | null;
  onSection: (value: SettingsSection | null) => void;
  onAccountChange: (authenticated: boolean) => void;
  beforeAccountLogout?: () => Promise<boolean>;
  onAccountLogout: () => Promise<void>;
  onMimiSettings: () => void;
  onLogout: () => void;
}) {
  const { t } = usePhoneLanguage();
  const online = app.status === "online";
  const global = target.kind === "global";
  const cwd = target.kind === "project" ? target.cwd : undefined;
  const configSection = readsConfiguration(section);
  const config = useHostConfiguration(api, cwd, online && configSection, global);
  const [modelEditor, setModelEditor] = useState<{
    initial: HostConnection | null;
    config: HostConfiguration;
  } | null>(null);
  const [confirmMode, setConfirmMode] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const select = (next: SettingsTarget) => {
    setChoosing(false);
    onTarget(next);
  };
  const [picking, setPicking] = useState<"text" | "auxText" | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [skillName, setSkillName] = useState<string | null>(null);
  const value = config.value;
  const defaultMode = value?.defaults.permissionMode;
  const onDefaultMode = (mode: NonNullable<typeof defaultMode>) =>
    void config.write({ resource: "permissions", mode });
  const workspace = value?.workspace.path ?? cwd;
  const choices = modelOptions(value);
  const describe = (id?: string) =>
    choices.find((o) => o.value === id)?.label ?? (id ? id + "（已不存在）" : "未设置");
  function defaultModels(field: "text" | "auxText") {
    return (
      <ModelChoices
        options={choices}
        value={value?.defaults[field]}
        disabled={config.saving}
        onSelect={(o) =>
          void config.write({ resource: "defaults", [field]: o.value }).then((ok) => {
            if (ok) setPicking(null);
          })
        }
      />
    );
  }

  const back = () => onSection(parentSettingsSection(section, global));
  if (!section)
    return (
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.tiles}>
          {(
            [
              { id: "workspace", title: "项目设置", icon: "folder", tint: "#a4d5bc" },
              { id: "computer", title: "电脑设置", icon: "monitor", tint: "#a4c7e3" },
              { id: "phone", title: "手机设置", icon: "smartphone", tint: "#d7bf98" },
              { id: "account", title: "账号设置", icon: "user", tint: "#c2b5dc" },
            ] as const
          ).map((entry) => (
            <Pressable
              key={entry.id}
              accessibilityRole="button"
              accessibilityLabel={entry.title}
              style={({ pressed }) => [
                styles.tile,
                pressed && { backgroundColor: colors.panelAlt },
              ]}
              onPress={() => {
                if (entry.id === "workspace") onTarget({ kind: "project", cwd: cwd ?? projectCwd });
                if (entry.id === "computer") onTarget({ kind: "global" });
                onSection(entry.id);
              }}
            >
              <View style={[ui.row, { justifyContent: "space-between" }]}>
                <View style={{ padding: 10, borderRadius: 13, backgroundColor: entry.tint + "1c" }}>
                  <Feather name={entry.icon} size={20} color={entry.tint} />
                </View>
                <Feather name="chevron-right" size={16} color={colors.muted} />
              </View>
              <Text style={[ui.text, { fontWeight: "600" }]}>{entry.title}</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
    );
  if (section === "account")
    return (
      <AccountScreen
        onAccountChange={onAccountChange}
        settingsOnly
        onBack={back}
        beforeLogout={beforeAccountLogout}
        onSignedOut={onAccountLogout}
        computer={
          <>
            <Section title="当前电脑">
              <Line icon="monitor" title={deviceName} value={online ? "已连接" : "未连接"} />
              <Line icon="link" title="连接方式" value={relay ? "账号中继" : "扫码 / 直连"} />
              <Line icon="globe" title="地址" value={new URL(origin).host} />
            </Section>
            <Section title="电脑连接">
              <Line
                icon="log-out"
                title={relay ? "结束本次授权" : "断开并忘记这台电脑"}
                danger
                onPress={onLogout}
              />
            </Section>
          </>
        }
      />
    );
  if (section === "usage") {
    return (
      <HostUsage key={origin} api={api} deviceName={deviceName} online={online} onBack={back} />
    );
  }
  return (
    <ScrollView
      key={section ?? "overview"}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={config.loading && !!value}
          onRefresh={() => void config.refresh()}
          tintColor={colors.muted}
        />
      }
    >
      {section ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回上一级设置"
          onPress={back}
          style={styles.back}
        >
          <Feather name="chevron-left" size={18} color={colors.text} />
          <Text style={ui.text}>返回上一级设置</Text>
        </Pressable>
      ) : null}
      {section === "phone" && (
        <Section title={t("phoneSettings")}>
          <PhoneLanguageSetting />
        </Section>
      )}
      {section === "workspace" && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="切换项目"
          disabled={config.saving}
          onPress={() => setChoosing(true)}
          style={styles.scope}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={ui.muted}>项目</Text>
            <Text style={ui.title}>
              {app.projects.find((p) => p.path === workspace)?.name ||
                workspace?.split(/[\\/]/).filter(Boolean).pop() ||
                "当前工作区"}
            </Text>
            <Text style={ui.muted} numberOfLines={2}>
              {workspace}
            </Text>
          </View>
          <Feather name="chevron-down" color={colors.text} size={18} />
        </Pressable>
      )}
      {modelEditor && (
        <ModelConnectionEditor
          {...modelEditor}
          online={online}
          saving={config.saving}
          error={config.error}
          onClose={() => setModelEditor(null)}
          onReload={config.refresh}
          onSave={(change) => config.write({ resource: "connections", ...change })}
        />
      )}
      {choosing && (
        <WorkbenchSheet
          title="选择项目"
          subtitle={deviceName}
          side="full"
          onClose={() => setChoosing(false)}
        >
          <ScrollView contentContainerStyle={styles.content}>
            <Section title="项目">
              {app.projects.map((project) => (
                <Choice
                  key={project.path}
                  title={project.name || project.path}
                  detail={project.path}
                  selected={!global && workspace === project.path}
                  onPress={() => select({ kind: "project", cwd: project.path })}
                />
              ))}
              {!app.projects.length && (
                <Text style={[ui.muted, styles.item]}>电脑尚未返回项目。</Text>
              )}
            </Section>
          </ScrollView>
        </WorkbenchSheet>
      )}
      {(section === "workspace" || section === "computer") && (
        <Section title={section === "computer" ? "电脑设置" : "项目设置"}>
          {(section === "computer" ? computerSections : projectSections).map(
            ({ id, title, icon }) => {
              const entries =
                id === "plugins"
                  ? value?.plugins
                  : id === "skills"
                    ? value?.skills
                    : id === "mcp"
                      ? value?.mcpServers
                      : undefined;
              const summary = entries
                ? entries.filter((item) => item.enabled).length + " / " + entries.length + " 已启用"
                : id === "models" && value
                  ? describe(value.defaults.text)
                  : undefined;
              return (
                <Line
                  key={id}
                  icon={icon}
                  title={title}
                  value={summary}
                  onPress={() => onSection(id)}
                />
              );
            },
          )}
        </Section>
      )}
      {section === "permissions" && (
        <Section title="新会话默认权限">
          <Text style={ui.muted}>与桌面端共享。受信任项目的权限设置优先。</Text>
          {defaultMode === "plan" && (
            <Text style={ui.muted}>手机 CodeShell 会话当前以「每次询问」运行。</Text>
          )}
          {config.loading && <Text style={ui.muted}>正在读取电脑设置…</Text>}
          {config.error && <Text style={ui.muted}>{config.error}</Text>}
          {value && !defaultMode && <Text style={ui.muted}>更新电脑端后即可修改默认权限。</Text>}
          {(["plan", "default", "acceptEdits", "bypassPermissions"] as const).map((mode) => (
            <Choice
              key={mode}
              title={
                mode === "plan"
                  ? "计划模式"
                  : mode === "default"
                    ? "每次询问"
                    : mode === "acceptEdits"
                      ? "自动接受编辑"
                      : "全部放行"
              }
              danger={mode === "bypassPermissions"}
              disabled={!defaultMode || config.saving}
              selected={defaultMode === mode}
              onPress={() => {
                setConfirmMode(mode === "bypassPermissions" && defaultMode !== mode);
                if (mode !== "bypassPermissions") onDefaultMode(mode);
              }}
            />
          ))}
          {confirmMode && (
            <View>
              <Text style={ui.muted}>{t("bypassCaution")}</Text>
              <Pressable
                accessibilityRole="button"
                style={ui.button}
                onPress={() => {
                  onDefaultMode("bypassPermissions");
                  setConfirmMode(false);
                }}
              >
                <Text style={ui.buttonText}>{t("confirmSwitch")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={ui.ghostButton}
                onPress={() => setConfirmMode(false)}
              >
                <Text style={ui.ghostText}>{t("cancel")}</Text>
              </Pressable>
            </View>
          )}
        </Section>
      )}
      {configSection &&
        (!online ? (
          <Text style={[ui.muted, styles.note]}>连接电脑后可查看和修改工作区配置。</Text>
        ) : !value ? (
          // The overview's entries do not need this read; only a section waits on it.
          !section ? null : config.error ? (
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

            {section === "models" && (
              <>
                <Section
                  title="默认模型"
                  action={
                    config.saving ? <ActivityIndicator size="small" color={colors.muted} /> : null
                  }
                >
                  <Line
                    icon="cpu"
                    title="对话模型"
                    value={describe(value.defaults.text)}
                    onPress={() => setPicking(picking === "text" ? null : "text")}
                  />
                  {picking === "text" && defaultModels("text")}
                  <Line
                    icon="zap"
                    title="后台任务模型"
                    value={
                      value.defaults.auxText ? describe(value.defaults.auxText) : "跟随对话模型"
                    }
                    onPress={() => setPicking(picking === "auxText" ? null : "auxText")}
                  />
                  {picking === "auxText" && (
                    <>
                      <Choice
                        title="跟随对话模型"
                        selected={!value.defaults.auxText}
                        disabled={config.saving}
                        onPress={() =>
                          void config.write({ resource: "defaults", auxText: null }).then((ok) => {
                            if (ok) setPicking(null);
                          })
                        }
                      />
                      {defaultModels("auxText")}
                    </>
                  )}
                </Section>

                <Section
                  title={`模型连接 · ${value.connections.length}`}
                  action={
                    value.canEditModelConnections &&
                    value.catalog.length > 0 && (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setModelEditor({ initial: null, config: value })}
                      >
                        <Text style={styles.link}>添加连接</Text>
                      </Pressable>
                    )
                  }
                >
                  <ModelGroups
                    options={value.connections.map((connection) => {
                      const info = connectionLabel(value, connection);
                      return {
                        connection,
                        ...info,
                        publisher: modelPublisher(info.adapterKind, connection.model),
                      };
                    })}
                  >
                    {({ connection: c, preset, provider }) => {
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
                                {[c.id, c.tag === "text" ? undefined : c.tag]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </Text>
                            </View>
                            <Text
                              style={[
                                styles.badge,
                                c.needsKey && !c.hasApiKey
                                  ? { color: colors.warn }
                                  : { color: colors.ok },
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
                              {c.tag === "text" && c.revision && value.canEditModelConnections && (
                                <Pressable
                                  accessibilityRole="button"
                                  onPress={() => setModelEditor({ initial: c, config: value })}
                                  style={ui.ghostButton}
                                >
                                  <Text style={ui.ghostText}>编辑连接与参数</Text>
                                </Pressable>
                              )}
                              <Detail label="连接 ID" value={c.id} />
                              <Detail label="服务商" value={provider} />
                              <Detail label="模型" value={c.model} />
                              <Detail label="地址" value={c.baseUrl || "服务商默认地址"} />
                              <Detail
                                label="密钥"
                                value={
                                  c.hasApiKey ? "已保存在电脑上" : c.needsKey ? "未配置" : "不需要"
                                }
                              />
                              {preset?.maxContextTokens ? (
                                <Detail
                                  label="上下文"
                                  value={contextSize(preset.maxContextTokens) ?? ""}
                                />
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
                    }}
                  </ModelGroups>
                  {!value.connections.length && (
                    <Text style={[ui.muted, styles.item]}>还没有模型连接。</Text>
                  )}
                </Section>
                {!value.canEditModelConnections && (
                  <Text style={[ui.muted, styles.note]}>
                    更新电脑端后，可在手机上编辑连接和模型参数。
                  </Text>
                )}
              </>
            )}

            {section === "plugins" && (
              <Section title="插件">
                {value.plugins === undefined ? (
                  <Text style={[ui.muted, styles.item]}>
                    更新电脑端 CodeShell 后即可在这里管理插件。
                  </Text>
                ) : !value.plugins.length ? (
                  <Text style={[ui.muted, styles.item]}>这台电脑还没有安装插件。</Text>
                ) : (
                  value.plugins.map((plugin) => (
                    <ToggleRow
                      key={plugin.name}
                      name={plugin.name}
                      enabled={plugin.enabled}
                      disabled={config.saving}
                      onChange={(enabled) =>
                        void config.write({ resource: "plugins", name: plugin.name, enabled })
                      }
                    />
                  ))
                )}
              </Section>
            )}
            {section === "skills" && (
              <Section title="Skill">
                {value.skills.map((skill) => (
                  <ToggleRow
                    key={skill.name}
                    name={skill.name}
                    detail={skill.disabledReason || skill.description || skill.source}
                    enabled={skill.enabled}
                    disabled={config.saving || !!skill.disabledReason}
                    onOpen={() => setSkillName(skill.name)}
                    onChange={(enabled) =>
                      void config.write({ resource: "skills", name: skill.name, enabled })
                    }
                  />
                ))}
                {!value.skills.length && (
                  <Text style={[ui.muted, styles.item]}>这个项目没有可用的 Skill。</Text>
                )}
              </Section>
            )}
            {section === "skills" && skillName && (
              <SkillInstructions
                key={skillName}
                api={api}
                workspace={value.workspace.path}
                global={global}
                name={skillName}
                onClose={() => setSkillName(null)}
                onSaved={() => {
                  setSkillName(null);
                  void config.refresh();
                }}
              />
            )}
            {section === "mcp" && (
              <Section title="MCP 服务">
                {value.mcpServers.map((server) => (
                  <ToggleRow
                    key={server.name}
                    name={server.name}
                    detail={server.transport}
                    enabled={server.enabled}
                    disabled={config.saving}
                    onChange={(enabled) =>
                      void config.write({ resource: "mcp", name: server.name, enabled })
                    }
                  />
                ))}
                {!value.mcpServers.length && (
                  <Text style={[ui.muted, styles.item]}>这个项目没有可用的 MCP 服务。</Text>
                )}
              </Section>
            )}
          </>
        ))}
      {section === "computer" && (
        <>
          <Section title="会话设置">
            <Line
              icon="shield"
              title="新会话默认权限"
              value={
                !defaultMode
                  ? "跟随桌面端"
                  : defaultMode === "plan"
                    ? "计划模式"
                    : defaultMode === "acceptEdits"
                      ? "自动接受编辑"
                      : defaultMode === "bypassPermissions"
                        ? "全部放行"
                        : "每次询问"
              }
              onPress={() => onSection("permissions")}
            />
          </Section>
          <Section title="电脑偏好">
            <Line icon="smile" title="Mimi 设置" value="全局" onPress={onMimiSettings} />
          </Section>
          <Section title="本机用量">
            <Line
              icon="bar-chart-2"
              title="用量"
              value="订阅额度与使用记录"
              onPress={() => onSection("usage")}
            />
          </Section>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  tile: {
    flexGrow: 1,
    flexBasis: "45%",
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 112,
    gap: 15,
    justifyContent: "center",
    padding: 16,
    borderRadius: 16,
    backgroundColor: colors.panel,
  },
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
  scope: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderRadius: 14,
    backgroundColor: colors.panel,
    padding: 14,
  },
  back: {
    flexDirection: "row",
    gap: 4,
    alignItems: "center",
    alignSelf: "flex-start",
    minHeight: 40,
  },
  link: { color: colors.link, fontSize: 13 },
  itemBody: { flex: 1, gap: 4 },
  note: { paddingHorizontal: 4, lineHeight: 18 },
});
