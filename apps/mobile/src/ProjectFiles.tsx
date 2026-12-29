import type { MobileProjectMeta } from "@cjhyy/code-shell-core";
import Feather from "@expo/vector-icons/Feather";
import { Directory } from "expo-file-system";
import { useEffect, useRef, useState } from "react";
import { FlatList, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { ReadStatus } from "./ReadStatus";
import { usePhoneLanguage } from "./phone-language";
import { downloadLimit, type ProjectEntry } from "./project-files";
import { colors, ui } from "./theme";
import type { WorkbenchApi } from "./workbench-api";

async function pickFolder() {
  if (Platform.OS === "web") return;
  try {
    return await Directory.pickDirectoryAsync();
  } catch (error) {
    if (/^ERR_(FILE_PICKING|PICKER)_CANCELLED$/.test((error as { code?: string }).code ?? ""))
      return null;
    throw error;
  }
}

function save(directory: Directory | undefined, name: string, bytes: ArrayBuffer) {
  if (directory) {
    // Only a single file name from the verified directory listing crosses into
    // the system picker. Never overwrite an existing file.
    const file = directory.createFile(name, "application/octet-stream");
    try {
      file.write(new Uint8Array(bytes));
    } catch (error) {
      try {
        file.delete();
      } catch {
        /* Only the newly created file can be incomplete. */
      }
      throw error;
    }
    return;
  }
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + " KiB";
  return (bytes / 1024 / 1024).toFixed(1) + " MiB";
}

// Keep the sheet inside the room's native modal. Losing the room, its project
// or the connection unmounts the in-flight read along with it.
export function RoomFiles({ api, project }: { api: WorkbenchApi; project?: MobileProjectMeta }) {
  const { t } = usePhoneLanguage();
  const [selected, choose] = useState<MobileProjectMeta>();
  if (!project) return null;
  return (
    <>
      <Pressable
        style={s.refresh}
        accessibilityRole="button"
        accessibilityLabel={t("projectFiles")}
        onPress={() => choose(project)}
      >
        <Feather name="folder" size={20} color={colors.text} />
      </Pressable>
      {selected && selected.path === project.path && selected.id === project.id && (
        <WorkbenchSheet
          title={t("projectFiles")}
          side="full"
          subtitle={project.path}
          onClose={() => choose(undefined)}
        >
          <ProjectFiles api={api} cwd={project.path} />
        </WorkbenchSheet>
      )}
    </>
  );
}

export function ProjectFiles({ api, cwd }: { api: WorkbenchApi; cwd: string }) {
  const { t } = usePhoneLanguage();
  const [folder, open] = useState("");
  const [revision, refresh] = useState(0);
  const [listing, show] = useState<Awaited<ReturnType<WorkbenchApi["listFolder"]>>>();
  const [error, fail] = useState(false);
  const [active, setActive] = useState<string>();
  const [notice, setNotice] = useState("");
  const pending = useRef<AbortController | null>(null);
  const busy = active !== undefined;
  useEffect(() => {
    const controller = new AbortController();
    show(undefined);
    fail(false);
    setNotice("");
    const cancel = () => {
      controller.abort();
      pending.current?.abort();
      pending.current = null;
    };
    const off = api.onAccessLost(() => {
      cancel();
      show(undefined);
      setActive(undefined);
      setNotice("");
      fail(true);
    });
    void api.listFolder(cwd, folder, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted) show(page);
      },
      () => {
        if (!controller.signal.aborted) fail(true);
      },
    );
    return () => {
      off();
      cancel();
    };
  }, [api, cwd, folder, revision]);
  async function download(entry: ProjectEntry) {
    if (pending.current) return;
    if (entry.size > downloadLimit) {
      setNotice(t("downloadTooLarge"));
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setActive(entry.path);
    setNotice("");
    try {
      const directory = await pickFolder();
      if (directory === null || controller.signal.aborted) return;
      const bytes = await api.downloadFile(cwd, entry, controller.signal);
      if (controller.signal.aborted) return;
      save(directory, entry.name, bytes);
      setNotice(
        t(Platform.OS === "web" ? "downloadStarted" : "downloadSaved", { name: entry.name }),
      );
    } catch {
      if (!controller.signal.aborted) setNotice(t("downloadFailed"));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setActive(undefined);
      }
    }
  }
  const reload = () => refresh((n) => n + 1);
  return (
    <View style={{ flex: 1 }}>
      <View style={s.bar}>
        <Pressable
          style={s.path}
          accessibilityRole="button"
          accessibilityLabel={t("folderUp")}
          disabled={busy || !folder}
          onPress={() => open(folder.split("/").slice(0, -1).join("/"))}
        >
          <Feather name={folder ? "arrow-up" : "folder"} size={18} color={colors.accent} />
          <Text numberOfLines={1} ellipsizeMode="head" style={s.name}>
            {folder || t("projectRoot")}
          </Text>
        </Pressable>
        <Pressable
          style={s.refresh}
          accessibilityRole="button"
          accessibilityLabel={t("reload")}
          disabled={busy}
          onPress={reload}
        >
          <Feather name="refresh-cw" size={17} color={colors.accent} />
        </Pressable>
      </View>
      {!!notice && <ReadStatus text={notice} />}
      {error ? (
        <ReadStatus text={t("fileListFailed")} retry={reload} />
      ) : !listing || listing.path !== folder ? (
        <ReadStatus text={t("loadingFile")} busy />
      ) : (
        <FlatList
          key={folder}
          data={listing.files}
          contentContainerStyle={s.list}
          keyExtractor={(item) => item.path}
          ListEmptyComponent={<ReadStatus text={t("emptyFolder")} />}
          ListFooterComponent={
            listing.truncated ? <ReadStatus text={t("partialFolder")} /> : undefined
          }
          renderItem={({ item }) => {
            const dir = item.kind === "directory";
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={dir ? item.name : t("downloadFile", { name: item.name })}
                disabled={busy}
                style={({ pressed }) => [s.row, pressed && { backgroundColor: colors.panelAlt }]}
                onPress={() => (dir ? open(item.path) : void download(item))}
              >
                <Feather
                  name={dir ? "folder" : "file"}
                  size={19}
                  color={dir ? colors.accent : colors.muted}
                />
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={ui.text} numberOfLines={2}>
                    {item.name}
                  </Text>
                  {!dir && (
                    <Text style={ui.muted}>
                      {active === item.path ? t("downloading") : sizeLabel(item.size)}
                    </Text>
                  )}
                </View>
                <Feather
                  name={dir ? "chevron-right" : "download"}
                  size={17}
                  color={colors.accent}
                />
              </Pressable>
            );
          }}
        />
      )}
    </View>
  );
}
const s = StyleSheet.create({
  bar: { ...ui.row, paddingHorizontal: 18, gap: 10 },
  path: { ...ui.row, flex: 1, minHeight: 52, gap: 9 },
  name: { ...ui.text, color: colors.accent, flex: 1, fontWeight: "600" },
  refresh: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  list: { paddingHorizontal: 14, paddingBottom: 18, gap: 2 },
  row: {
    ...ui.row,
    padding: 14,
    gap: 12,
    backgroundColor: colors.panel,
    borderRadius: 10,
    minHeight: 56,
  },
});
