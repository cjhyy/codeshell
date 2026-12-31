import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MobileProjectMeta } from "@cjhyy/code-shell-core";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { scopeOf } from "./session-home";
import { ActionStrip } from "./ActionStrip";
import { SessionSearch } from "./SessionSearch";
import { projectSections } from "./settings-sections";
import type { SessionKind } from "./NewSessionActions";
import { cliKindNames } from "./cli-room-create";
import { Row } from "./HostHome";
import { NativeTerminal } from "./NativeTerminal";
import { PanelsTool } from "./PanelsTool";
import { PhonePanelBrowser } from "./PhonePanelBrowser";
import { ProjectFiles } from "./ProjectFiles";
import { ReadStatus } from "./ReadStatus";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";
import type { WorkbenchApi } from "./workbench-api";

const tools = [
  { id: "panels", icon: "layers", title: "panels", hint: "toolsPanels" },
  { id: "panelCli", icon: "command", title: "panelCli", hint: "panelCliHint" },
  { id: "terminal", icon: "terminal", title: "terminal", hint: "toolsTerminal" },
  { id: "files", icon: "download", title: "projectFiles", hint: "downloadHint" },
] as const;
type Tool = (typeof tools)[number];
type ProjectSection = (typeof projectSections)[number]["id"];
const labels = {
  plugins: "conversationPlugins",
  skills: "projectSkills",
  mcp: "projectMcp",
  models: "projectModel",
} as const;

export function ToolsHome({
  app,
  api,
  origin,
  scope,
  onSelect,
  onCreate,
  onSessions,
  onManage,
  activity,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  origin: string;
  scope?: MobileProjectMeta;
  onSelect: (project: MobileProjectMeta) => void;
  onCreate: (kind: SessionKind, project?: MobileProjectMeta) => void;
  onSessions: (external: boolean, project?: MobileProjectMeta) => void;
  onManage: (section: ProjectSection, project: MobileProjectMeta) => void;
  activity: React.ReactNode;
}) {
  const { t } = usePhoneLanguage();
  const online = app.status === "online";
  const [tool, setTool] = useState<Tool | "pick">();
  const [pendingSection, setPendingSection] = useState<ProjectSection>();
  const [query, setQuery] = useState("");
  // Never silently substitute another workspace under an open file list or terminal.
  const project =
    scope && app.projects.find((p) => scopeOf(p) === scopeOf(scope) && p.path === scope.path);
  const picking = tool === "pick" || !project;
  const close = () => {
    setQuery("");
    setPendingSection(undefined);
    setTool(undefined);
  };
  const needle = query.trim().toLowerCase();
  const projects = app.projects.filter(
    (p) => !needle || [p.name, p.path].some((v) => v?.toLowerCase().includes(needle)),
  );
  const pick = (p: MobileProjectMeta) => {
    Keyboard.dismiss();
    onSelect(p);
    setQuery("");
    if (pendingSection) onManage(pendingSection, p);
    if (tool === "pick") close();
  };
  return (
    <>
      <ScrollView contentContainerStyle={s.page}>
        <Pressable
          style={s.scope}
          accessibilityRole="button"
          accessibilityLabel={t("chooseProject")}
          onPress={() => setTool("pick")}
        >
          <Feather name="folder" size={21} color={colors.accent} />
          <View style={s.body}>
            <Text numberOfLines={1} style={s.project}>
              {project?.name || project?.path || t("chooseProject")}
            </Text>
            {project && (
              <Text numberOfLines={1} ellipsizeMode="middle" style={ui.muted}>
                {project.path}
              </Text>
            )}
          </View>
          <Feather name="chevron-down" size={18} color={colors.accent} />
        </Pressable>
        <View style={s.group}>
          <ActionStrip
            actions={tools.map((item) => ({
              title: t(item.id === "files" ? "compactFiles" : item.title),
              label: t(item.title),
              hint: t(item.hint),
              icon: item.icon,
              onPress: () => {
                if (project) onSelect(project);
                setTool(item);
              },
            }))}
          />
          <View style={s.separator} />
          <ActionStrip
            secondary
            actions={projectSections.map(({ id, icon }) => ({
              icon,
              title: t(labels[id]),
              onPress: () => {
                if (project) {
                  onSelect(project);
                  onManage(id, project);
                } else {
                  setPendingSection(id);
                  setTool("pick");
                }
              },
            }))}
          />
        </View>
        <Text style={s.heading}>{t("newChat")}</Text>
        <View style={[ui.row, { gap: 6, alignItems: "stretch" }]}>
          {(["codeshell", "codex", "claude-code"] as const).map((kind) => {
            const name = kind === "codeshell" ? "CodeShell" : cliKindNames[kind];
            return (
              <Pressable
                key={kind}
                accessibilityRole="button"
                accessibilityLabel={t("newProviderSession", { name })}
                style={({ pressed }) => [s.create, pressed && s.pressed]}
                onPress={() => onCreate(kind, project)}
              >
                <Feather name="plus" size={15} color={colors.accent} />
                <Text style={s.label}>{name}</Text>
              </Pressable>
            );
          })}
        </View>
        <View style={s.group}>
          <Row
            title={project ? t("projectSessions") : t("sessionsTab")}
            icon="message-square"
            onPress={() => onSessions(false, project)}
          />
          <View style={s.separator} />
          <Row
            title={t("externalSession")}
            icon="clock"
            onPress={() => onSessions(true, project)}
          />
        </View>
        {activity}
      </ScrollView>
      {/* A parent ScrollView captures the first tap inside a native modal
        while its search field is focused. Keep the sheet outside it. */}
      {tool && (
        <WorkbenchSheet
          side="full"
          title={picking ? t("chooseProject") : t(tool.title)}
          subtitle={
            picking
              ? pendingSection
                ? t(labels[pendingSection])
                : tool === "pick"
                  ? t("toolsTab")
                  : t(tool.title)
              : project.path
          }
          onClose={close}
        >
          {!picking && (tool.id === "terminal" || tool.id === "panelCli") ? (
            <NativeTerminal
              key={JSON.stringify([tool.id, project.id, project.path])}
              panelCli={tool.id === "panelCli"}
              channel={app.terminal}
              online={online}
              project={project}
              projects={app.projects}
            />
          ) : !online ? (
            <ReadStatus text={t("fileOffline")} />
          ) : picking ? (
            <ScrollView
              contentContainerStyle={s.page}
              automaticallyAdjustKeyboardInsets
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
            >
              {app.projects.length > 1 && (
                <SessionSearch
                  label={t("searchProject")}
                  placeholder={t("searchProject")}
                  value={query}
                  onChange={setQuery}
                />
              )}
              {projects.map((p) => (
                <Row
                  key={scopeOf(p)}
                  icon={p === project ? "check" : "folder"}
                  title={p.name || p.path}
                  detail={p.path}
                  onPress={() => pick(p)}
                />
              ))}
              {!projects.length && (
                <ReadStatus text={t(needle ? "searchNoResults" : "noProjects")} />
              )}
            </ScrollView>
          ) : tool.id === "files" ? (
            <ProjectFiles api={api} cwd={project.path} key={project.path} />
          ) : (
            <PanelsTool
              online={online}
              api={api}
              origin={origin}
              cwd={project.path}
              header={
                <>
                  <PhonePanelBrowser origin={origin} workspace={project.path} />
                  <Text style={ui.muted}>{t("toolsPanelNote")}</Text>
                </>
              }
            />
          )}
        </WorkbenchSheet>
      )}
    </>
  );
}
const s = StyleSheet.create({
  page: { padding: 12, gap: 10, paddingBottom: 18 },
  scope: {
    ...ui.row,
    backgroundColor: colors.userBubble,
    borderRadius: 14,
    minHeight: 54,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 11,
  },
  body: { flex: 1, gap: 2 },
  project: { ...ui.text, fontWeight: "600" },
  group: { backgroundColor: colors.panel, borderRadius: 14, overflow: "hidden" },
  separator: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
    marginHorizontal: 13,
  },
  heading: { ...ui.muted, fontWeight: "600", marginTop: 4, marginLeft: 3 },
  label: {
    fontSize: 13,
    color: colors.text,
    fontWeight: "600",
    flexShrink: 1,
    textAlign: "center",
  },
  create: {
    ...ui.row,
    justifyContent: "center",
    flex: 1,
    minHeight: 46,
    gap: 3,
    paddingHorizontal: 4,
    borderRadius: 12,
    backgroundColor: colors.panel,
  },
  pressed: { backgroundColor: colors.panelAlt },
});
