import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MobileProjectMeta } from "@cjhyy/code-shell-core";
import type { CcCliKind, RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { scopeOf } from "./session-home";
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

export function ToolsHome({
  app,
  api,
  origin,
  scope,
  onSelect,
  onCreate,
  onExternal,
  activity,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  origin: string;
  scope?: MobileProjectMeta;
  onSelect: (project: MobileProjectMeta) => void;
  onCreate: (kind: CcCliKind, project?: MobileProjectMeta) => void;
  onExternal: (project?: MobileProjectMeta) => void;
  activity: React.ReactNode;
}) {
  const { t } = usePhoneLanguage();
  const online = app.status === "online";
  const [tool, setTool] = useState<Tool | "pick">();
  // Never silently substitute another workspace under an open file list or terminal.
  const project =
    scope && app.projects.find((p) => scopeOf(p) === scopeOf(scope) && p.path === scope.path);
  const picking = tool === "pick" || !project;
  const close = () => setTool(undefined);
  return (
    <ScrollView contentContainerStyle={s.page}>
      <Pressable
        style={s.scope}
        accessibilityRole="button"
        accessibilityLabel={t("chooseProject")}
        onPress={() => setTool("pick")}
      >
        <Feather name="folder" size={21} color={colors.accent} />
        <View style={s.body}>
          <Text style={ui.muted}>{t("currentWorkspace")}</Text>
          <Text numberOfLines={1} style={ui.title}>
            {project?.name || project?.path || t("chooseProject")}
          </Text>
        </View>
        <Feather name="chevron-down" size={18} color={colors.accent} />
      </Pressable>
      <View style={s.group}>
        {tools.map((item) => (
          <Pressable
            key={item.id}
            accessibilityLabel={t(item.title)}
            accessibilityHint={t(item.hint)}
            accessibilityRole="button"
            onPress={() => {
              // Pin an inferred workspace too. A refreshed list must not move a live tool.
              if (project) onSelect(project);
              setTool(item);
            }}
            style={({ pressed }) => [s.row, pressed && s.pressed]}
          >
            <View style={s.icon}>
              <Feather name={item.icon} size={19} color={colors.accent} />
            </View>
            <View style={s.body}>
              <Text style={s.label}>{t(item.title)}</Text>
              <Text style={ui.muted}>{t(item.hint)}</Text>
            </View>
            <Feather name="chevron-right" color={colors.muted} size={16} />
          </Pressable>
        ))}
      </View>
      <Text style={s.heading}>{t("newTerminalChat")}</Text>
      <View style={[ui.row, { gap: 10 }]}>
        {(["codex", "claude-code"] as const).map((kind) => (
          <Pressable
            key={kind}
            accessibilityRole="button"
            accessibilityLabel={t("newProviderSession", { name: cliKindNames[kind] })}
            style={({ pressed }) => [s.create, pressed && s.pressed]}
            onPress={() => onCreate(kind, project)}
          >
            <Feather name="plus" size={18} color={colors.accent} />
            <Text numberOfLines={1} style={s.label}>
              {cliKindNames[kind]}
            </Text>
          </Pressable>
        ))}
      </View>
      <Row title={t("externalSession")} icon="clock" onPress={() => onExternal(project)} />
      {activity}
      {tool && (
        <WorkbenchSheet
          side="full"
          title={picking ? t("chooseProject") : t(tool.title)}
          subtitle={picking ? (tool === "pick" ? t("toolsTab") : t(tool.title)) : project.path}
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
            <ScrollView contentContainerStyle={s.page}>
              {app.projects.map((p) => (
                <Row
                  key={scopeOf(p)}
                  icon={p === project ? "check" : "folder"}
                  title={p.name || p.path}
                  detail={p.path}
                  onPress={() => {
                    onSelect(p);
                    if (tool === "pick") close();
                  }}
                />
              ))}
              {!app.projects.length && <ReadStatus text={t("noProjects")} />}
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
    </ScrollView>
  );
}
const s = StyleSheet.create({
  page: { padding: 16, gap: 12, paddingBottom: 28 },
  scope: { ...ui.row, backgroundColor: colors.userBubble, borderRadius: 18, padding: 17, gap: 14 },
  group: { backgroundColor: colors.panel, borderRadius: 18, overflow: "hidden" },
  row: { ...ui.row, gap: 13, paddingVertical: 16, paddingHorizontal: 15 },
  icon: {
    width: 38,
    height: 38,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
    backgroundColor: colors.userBubble,
  },
  body: { flex: 1, gap: 4 },
  heading: { ...ui.muted, fontWeight: "600", marginTop: 9, marginLeft: 3 },
  label: { ...ui.text, fontWeight: "600", flexShrink: 1 },
  create: {
    ...ui.row,
    justifyContent: "center",
    flex: 1,
    minHeight: 56,
    gap: 7,
    borderRadius: 15,
    backgroundColor: colors.panel,
  },
  pressed: { backgroundColor: colors.panelAlt },
});
