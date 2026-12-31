import { ActionStrip } from "./ActionStrip";
import { MimiAvatar } from "./MimiAvatar";
import { ReadStatus } from "./ReadStatus";
import { SettingsLoading } from "./SettingsLoading";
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
      <Text style={[ui.text, { flex: 1 }, danger && { color: colors.err }]}>{title}</Text>
      {value ? (
        <Text style={[ui.muted, styles.value]} numberOfLines={2} selectable>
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
  const { t } = usePhoneLanguage();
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
          accessibilityLabel={t("viewInstructions") + " " + name}
          onPress={onOpen}
          style={styles.itemBody}
        >
          {label}
          <Text style={styles.link}>{t("instructionsLink")}</Text>
        </Pressable>
      ) : (
        <View style={styles.itemBody}>{label}</View>
      )}
      <Switch
        accessibilityLabel={t("enable") + " " + name}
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
  appearance,
  onMimiSettings,
  shortcut,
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
  appearance?: string | null;
  onMimiSettings: () => void;
  shortcut?: boolean;
  onLogout: () => void;
}) {
  const { t, language } = usePhoneLanguage();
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
  const locked = config.saving || !config.verified;
  const defaultMode = value?.defaults.permissionMode;
  const onDefaultMode = (mode: NonNullable<typeof defaultMode>) =>
    void config.write({ resource: "permissions", mode });
  const workspace = value?.workspace.path ?? cwd;
  const choices = modelOptions(value, [], "", t);
  const describe = (id?: string) =>
    choices.find((o) => o.value === id)?.label ?? (id ? id + t("removed") : t("notSet"));
  function defaultModels(field: "text" | "auxText") {
    return (
      <ModelChoices
        options={choices}
        value={value?.defaults[field]}
        disabled={locked}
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
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("mimiSettings")}
          onPress={onMimiSettings}
          style={({ pressed }) => [styles.profile, pressed && { opacity: 0.8 }]}
        >
          <MimiAvatar appearance={appearance} size={46} />
          <View style={styles.itemBody}>
            <Text style={ui.title}>{t("mimiSettings")}</Text>
            <Text style={ui.muted}>{t("mimiHint")}</Text>
          </View>
          <Feather name="chevron-right" size={19} color={colors.accent} />
        </Pressable>
        <Text style={styles.heading}>{t("quickSettings")}</Text>
        <ActionStrip
          actions={(
            [
              { id: "models", title: t("globalModels"), icon: "cpu" },
              { id: "permissions", title: t("globalPermissions"), icon: "shield" },
              { id: "usage", title: t("usage"), icon: "bar-chart-2" },
            ] as const
          ).map(({ id, title, icon }) => ({
            title,
            icon,
            onPress: () => {
              onTarget({ kind: "global" });
              onSection(id);
            },
          }))}
        />
        <View style={styles.group}>
          {(
            [
              {
                id: "workspace",
                title: t("projectSettings"),
                icon: "folder",
                hint: t("settingsProjectHint"),
              },
              {
                id: "computer",
                title: t("computerSettings"),
                icon: "monitor",
                hint: t("settingsComputerHint"),
              },
              {
                id: "phone",
                title: t("phoneSettings"),
                icon: "smartphone",
                hint: t("settingsPhoneHint"),
              },
              {
                id: "account",
                title: t("accountSettings"),
                icon: "user",
                hint: t("settingsAccountHint"),
              },
            ] as const
          ).map((entry) => (
            <Pressable
              key={entry.id}
              accessibilityRole="button"
              accessibilityLabel={entry.title}
              accessibilityHint={entry.hint}
              style={({ pressed }) => [
                styles.category,
                pressed && { backgroundColor: colors.panelAlt },
              ]}
              onPress={() => {
                if (entry.id === "workspace") onTarget({ kind: "project", cwd: cwd ?? projectCwd });
                if (entry.id === "computer") onTarget({ kind: "global" });
                onSection(entry.id);
              }}
            >
              <View style={styles.icon}>
                <Feather name={entry.icon} size={19} color={colors.accent} />
              </View>
              <View style={styles.itemBody}>
                <Text style={[ui.text, { fontWeight: "600" }]}>{entry.title}</Text>
                <Text style={ui.muted}>{entry.hint}</Text>
              </View>
              <Feather name="chevron-right" size={16} color={colors.muted} />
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
            <Section title={t("currentComputer")}>
              <Line
                icon="monitor"
                title={deviceName}
                value={online ? t("connected") : t("offlineBadge")}
              />
              <Line
                icon="link"
                title={t("connectionType")}
                value={relay ? t("relayConnection") : t("qrDirect")}
              />
              <Line icon="globe" title={t("address")} value={new URL(origin).host} />
            </Section>
            <Section title={t("computerConnection")}>
              <Line
                icon="log-out"
                title={relay ? t("endAccess") : t("forgetComputer")}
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
      <HostUsage
        key={api.display.owner ?? origin}
        api={api}
        deviceName={deviceName}
        online={online}
        onBack={shortcut ? undefined : back}
      />
    );
  }
  return (
    <ScrollView
      key={section ?? "overview"}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={config.pulling}
          onRefresh={() => void config.refresh(true)}
          tintColor={colors.muted}
        />
      }
    >
      {section && !shortcut ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("backSettings")}
          onPress={back}
          style={styles.back}
        >
          <Feather name="chevron-left" size={18} color={colors.text} />
          <Text style={ui.text}>{t("backSettings")}</Text>
        </Pressable>
      ) : null}
      {online && configSection && !value && !config.error && (
        <SettingsLoading label={t("loadingComputerSettings")} />
      )}
      {section === "phone" && (
        <Section title={t("phoneSettings")}>
          <PhoneLanguageSetting />
        </Section>
      )}
      {section === "workspace" && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("switchProject")}
          disabled={config.saving}
          onPress={() => setChoosing(true)}
          style={styles.scope}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={ui.muted}>{t("project")}</Text>
            <Text style={ui.title}>
              {app.projects.find((p) => p.path === workspace)?.name ||
                workspace?.split(/[\\/]/).filter(Boolean).pop() ||
                t("currentWorkspace")}
            </Text>
            <Text style={ui.muted} numberOfLines={2}>
              {workspace}
            </Text>
          </View>
          <Feather name="chevron-down" color={colors.text} size={18} />
        </Pressable>
      )}
      {modelEditor && value && (
        <ModelConnectionEditor
          {...modelEditor}
          online={online && config.verified}
          saving={config.saving}
          error={config.error}
          onClose={() => setModelEditor(null)}
          onReload={config.refresh}
          onSave={(change) => config.write({ resource: "connections", ...change })}
        />
      )}
      {choosing && (
        <WorkbenchSheet
          title={t("chooseProject")}
          subtitle={deviceName}
          side="full"
          onClose={() => setChoosing(false)}
        >
          <ScrollView contentContainerStyle={styles.content}>
            <Section title={t("project")}>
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
                <Text style={[ui.muted, styles.item]}>{t("noProjectsReturnedYet")}</Text>
              )}
            </Section>
          </ScrollView>
        </WorkbenchSheet>
      )}
      {(section === "workspace" || section === "computer") && (
        <Section title={section === "computer" ? t("computerSettings") : t("projectSettings")}>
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
                ? entries.filter((item) => item.enabled).length +
                  " / " +
                  entries.length +
                  " " +
                  t("enabled")
                : id === "models" && value
                  ? describe(value.defaults.text)
                  : undefined;
              return (
                <Line
                  key={id}
                  icon={icon}
                  title={
                    id === "plugins"
                      ? t("conversationPlugins")
                      : id === "mcp"
                        ? t("mcpServers")
                        : id === "models"
                          ? t("model")
                          : title
                  }
                  value={summary}
                  onPress={() => onSection(id)}
                />
              );
            },
          )}
        </Section>
      )}
      {section === "permissions" && value && (
        <Section title={t("defaultSessionPermissions")}>
          <Text style={ui.muted}>{t("permissionPriorityHint")}</Text>
          {defaultMode === "plan" && <Text style={ui.muted}>{t("mobilePlanHint")}</Text>}

          {value && !defaultMode && <Text style={ui.muted}>{t("updateForPermissions")}</Text>}
          {(["plan", "default", "acceptEdits", "bypassPermissions"] as const).map((mode) => (
            <Choice
              key={mode}
              title={
                mode === "plan"
                  ? t("planMode")
                  : mode === "default"
                    ? t("askEveryTime")
                    : mode === "acceptEdits"
                      ? t("autoAcceptEdits")
                      : t("allowAll")
              }
              danger={mode === "bypassPermissions"}
              disabled={!defaultMode || locked}
              selected={defaultMode === mode}
              onPress={() => {
                setConfirmMode(mode === "bypassPermissions" && defaultMode !== mode);
                if (mode !== "bypassPermissions") onDefaultMode(mode);
              }}
            />
          ))}
          {confirmMode && !locked && (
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
          <Text style={[ui.muted, styles.note]}>{t("offlineWorkspaceSettings")}</Text>
        ) : !value ? (
          // The overview's entries do not need this read; only a section waits on it.
          !section ? null : config.error ? (
            <View style={{ gap: 10 }}>
              <ReadStatus
                text={config.error}
                label={t("retryLoadingSettings")}
                retry={() => void config.refresh()}
              />
            </View>
          ) : null
        ) : (
          <>
            {value.restartRequired ? (
              <Text style={[ui.muted, styles.note, { color: colors.warn }]}>
                {t("restartRequired")}
              </Text>
            ) : null}
            {config.error ? (
              <ReadStatus
                text={config.error}
                label={t("retryLoadingSettings")}
                retry={() => void config.refresh()}
              />
            ) : null}

            {section === "models" && (
              <>
                <Section
                  title={t("defaultModel")}
                  action={
                    config.saving ? <ActivityIndicator size="small" color={colors.muted} /> : null
                  }
                >
                  <Line
                    icon="cpu"
                    title={t("chatModel")}
                    value={describe(value.defaults.text)}
                    onPress={() => setPicking(picking === "text" ? null : "text")}
                  />
                  {picking === "text" && defaultModels("text")}
                  <Line
                    icon="zap"
                    title={t("backgroundTaskModel")}
                    value={
                      value.defaults.auxText ? describe(value.defaults.auxText) : t("useChatModel")
                    }
                    onPress={() => setPicking(picking === "auxText" ? null : "auxText")}
                  />
                  {picking === "auxText" && (
                    <>
                      <Choice
                        title={t("useChatModel")}
                        selected={!value.defaults.auxText}
                        disabled={locked}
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
                  title={t("modelConnection") + " " + value.connections.length}
                  action={
                    !locked &&
                    value.canEditModelConnections &&
                    value.catalog.length > 0 && (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setModelEditor({ initial: null, config: value })}
                      >
                        <Text style={styles.link}>{t("addConnection")}</Text>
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
                              {c.needsKey && !c.hasApiKey ? t("missingKey") : t("available")}
                            </Text>
                            <Feather
                              name={open ? "chevron-up" : "chevron-down"}
                              size={15}
                              color={colors.muted}
                            />
                          </Pressable>
                          {open ? (
                            <View style={styles.details}>
                              {c.tag === "text" &&
                                c.revision &&
                                !locked &&
                                value.canEditModelConnections && (
                                  <Pressable
                                    accessibilityRole="button"
                                    onPress={() => setModelEditor({ initial: c, config: value })}
                                    style={ui.ghostButton}
                                  >
                                    <Text style={ui.ghostText}>{t("editConnectionDetails")}</Text>
                                  </Pressable>
                                )}
                              <Detail label={t("connectionId")} value={c.id} />
                              <Detail label={t("provider")} value={provider} />
                              <Detail label={t("model")} value={c.model} />
                              <Detail
                                label={t("address")}
                                value={c.baseUrl || t("providerDefault")}
                              />
                              <Detail
                                label={t("keyField")}
                                value={
                                  c.hasApiKey
                                    ? t("savedOnComputer")
                                    : c.needsKey
                                      ? t("notConfigured")
                                      : t("notRequired")
                                }
                              />
                              {preset?.maxContextTokens ? (
                                <Detail
                                  label={t("context")}
                                  value={contextSize(preset.maxContextTokens, t) ?? ""}
                                />
                              ) : null}
                              {preset?.supportsVision ? (
                                <Detail label={t("image")} value={t("supported")} />
                              ) : null}
                              <Detail
                                label={t("usedFor")}
                                value={
                                  [
                                    value.defaults.text === c.id
                                      ? t("defaultChatModel")
                                      : undefined,
                                    value.defaults.auxText === c.id
                                      ? t("backgroundTaskModel")
                                      : undefined,
                                  ]
                                    .filter(Boolean)
                                    .join(language === "en" ? ", " : "、") || t("notADefault")
                                }
                              />
                            </View>
                          ) : null}
                        </View>
                      );
                    }}
                  </ModelGroups>
                  {!value.connections.length && (
                    <Text style={[ui.muted, styles.item]}>{t("noModelConnectionsYet")}</Text>
                  )}
                </Section>
                {!value.canEditModelConnections && (
                  <Text style={[ui.muted, styles.note]}>{t("updateForConnections")}</Text>
                )}
              </>
            )}

            {section === "plugins" && (
              <Section title={t("conversationPlugins")}>
                {value.plugins === undefined ? (
                  <Text style={[ui.muted, styles.item]}>{t("updateForManagement")}</Text>
                ) : !value.plugins.length ? (
                  <Text style={[ui.muted, styles.item]}>{t("noInstalledPlugins")}</Text>
                ) : (
                  value.plugins.map((plugin) => (
                    <ToggleRow
                      key={plugin.name}
                      name={plugin.name}
                      enabled={plugin.enabled}
                      disabled={locked}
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
                    disabled={locked || !!skill.disabledReason}
                    onOpen={() => setSkillName(skill.name)}
                    onChange={(enabled) =>
                      void config.write({ resource: "skills", name: skill.name, enabled })
                    }
                  />
                ))}
                {!value.skills.length && (
                  <Text style={[ui.muted, styles.item]}>{t("noProjectSkills")}</Text>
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
              <Section title={t("mcpServers")}>
                {value.mcpServers.map((server) => (
                  <ToggleRow
                    key={server.name}
                    name={server.name}
                    detail={server.transport}
                    enabled={server.enabled}
                    disabled={locked}
                    onChange={(enabled) =>
                      void config.write({ resource: "mcp", name: server.name, enabled })
                    }
                  />
                ))}
                {!value.mcpServers.length && (
                  <Text style={[ui.muted, styles.item]}>{t("noMcpServersForThisProject")}</Text>
                )}
              </Section>
            )}
          </>
        ))}
      {section === "computer" && (
        <>
          <Section title={t("conversationDetails")}>
            <Line
              icon="shield"
              title={t("defaultSessionPermissions")}
              value={
                !value
                  ? undefined
                  : !defaultMode
                    ? t("followDesktop")
                    : defaultMode === "plan"
                      ? t("planMode")
                      : defaultMode === "acceptEdits"
                        ? t("autoAcceptEdits")
                        : defaultMode === "bypassPermissions"
                          ? t("allowAll")
                          : t("askEveryTime")
              }
              onPress={() => onSection("permissions")}
            />
          </Section>
          <Section title={t("computerPreferences")}>
            <Line
              icon="smile"
              title={t("mimiSettings")}
              value={t("global")}
              onPress={onMimiSettings}
            />
          </Section>
          <Section title={t("localUsage")}>
            <Line
              icon="bar-chart-2"
              title={t("usage")}
              value={t("usageSummary")}
              onPress={() => onSection("usage")}
            />
          </Section>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  profile: {
    ...ui.row,
    padding: 12,
    gap: 12,
    backgroundColor: colors.userBubble,
    borderRadius: 15,
  },
  heading: { ...ui.muted, fontWeight: "600", marginLeft: 3, marginTop: 5 },
  category: { ...ui.row, gap: 11, paddingHorizontal: 13, paddingVertical: 11 },
  group: { borderRadius: 14, overflow: "hidden", backgroundColor: colors.panel },
  icon: {
    alignItems: "center",
    justifyContent: "center",
    width: 32,
    height: 32,
    borderRadius: 10,
    backgroundColor: colors.userBubble,
  },
  content: { padding: 12, paddingBottom: 32, gap: 11 },
  line: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 8,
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
  itemBody: { flex: 1, gap: 2 },
  note: { paddingHorizontal: 4, lineHeight: 18 },
});
