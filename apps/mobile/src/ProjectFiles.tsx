import type { MobileProjectMeta } from "@cjhyy/code-shell-core";
import Feather from "@expo/vector-icons/Feather";
import { Directory } from "expo-file-system";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Image,
  Keyboard,
  ScrollView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { ReadStatus } from "./ReadStatus";
import { usePhoneLanguage } from "./phone-language";
import { MarkdownBody } from "./MarkdownBody";
import { ChoiceBar } from "./ChoiceBar";
import { SessionSearch } from "./SessionSearch";
import { downloadLimit, listedFiles, type FileOrder, type ProjectEntry } from "./project-files";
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
  const [preview, inspect] = useState<ProjectEntry>();
  const [order, setOrder] = useState<FileOrder>("byName");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState(false);
  const [revision, refresh] = useState(0);
  const [listing, show] = useState<Awaited<ReturnType<WorkbenchApi["listFolder"]>>>();
  const [error, fail] = useState(false);
  const [active, setActive] = useState<string>();
  const [notice, setNotice] = useState("");
  const pending = useRef<AbortController | null>(null);
  const busy = active !== undefined;
  const files = useMemo(
    () => listedFiles(listing?.files ?? [], query, order),
    [listing, query, order],
  );
  const enter = (path: string) => {
    setSearch(false);
    setQuery("");
    open(path);
  };
  useEffect(() => {
    const controller = new AbortController();
    show(undefined);
    inspect(undefined);
    fail(false);
    setNotice("");
    const cancel = () => {
      controller.abort();
      pending.current?.abort();
      pending.current = null;
    };
    const off = api.onAccessLost(() => {
      cancel();
      inspect(undefined);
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
    Keyboard.dismiss();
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
          onPress={() => enter(folder.split("/").slice(0, -1).join("/"))}
        >
          <Feather name={folder ? "arrow-up" : "folder"} size={18} color={colors.accent} />
          <Text numberOfLines={1} ellipsizeMode="head" style={s.name}>
            {folder || t("projectRoot")}
          </Text>
        </Pressable>
        <Pressable
          style={s.refresh}
          accessibilityRole="button"
          accessibilityLabel={t(search ? "close" : "searchFolder")}
          onPress={() => {
            setSearch(!search);
            setQuery("");
          }}
        >
          <Feather name={search ? "x" : "search"} size={18} color={colors.accent} />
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
      <View style={{ paddingHorizontal: 14 }}>
        {search && (
          <SessionSearch
            label={t("searchFolder")}
            placeholder={t("searchFolder")}
            autoFocus
            value={query}
            onChange={setQuery}
          />
        )}
        <ChoiceBar
          choices={["byName", "byModified", "bySize"] as const}
          value={order}
          choose={setOrder}
        />
      </View>
      {!!notice && !preview && <ReadStatus text={notice} />}
      {preview && (
        <WorkbenchSheet
          side="full"
          title={preview.name}
          subtitle={sizeLabel(preview.size)}
          closeLabel={t("backToList")}
          onClose={() => inspect(undefined)}
        >
          <Preview api={api} cwd={cwd} entry={preview} />
          {!!notice && <ReadStatus text={notice} />}
          <Pressable
            style={[ui.button, { margin: 12 }]}
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void download(preview)}
          >
            <Text style={ui.buttonText}>{t(busy ? "downloading" : "downloadOriginal")}</Text>
          </Pressable>
        </WorkbenchSheet>
      )}
      {error ? (
        <ReadStatus text={t("fileListFailed")} retry={reload} />
      ) : !listing || listing.path !== folder ? (
        <ReadStatus text={t("loadingFile")} busy />
      ) : (
        <FlatList
          key={folder}
          data={files}
          automaticallyAdjustKeyboardInsets
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={s.list}
          keyExtractor={(item) => item.path}
          ListEmptyComponent={
            <ReadStatus text={t(query.trim() ? "searchNoResults" : "emptyFolder")} />
          }
          ListFooterComponent={
            listing.truncated ? <ReadStatus text={t("partialFolder")} /> : undefined
          }
          renderItem={({ item }) => {
            const dir = item.kind === "directory";
            const modified =
              item.modifiedAt && Number.isFinite(item.modifiedAt)
                ? new Date(item.modifiedAt).toLocaleDateString()
                : undefined;
            return (
              <View style={s.row}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={dir ? item.name : t("previewFile", { name: item.name })}
                  style={({ pressed }) => [
                    s.entry,
                    pressed && { backgroundColor: colors.panelAlt },
                  ]}
                  disabled={busy}
                  onPress={() => {
                    Keyboard.dismiss();
                    setNotice("");
                    if (dir) enter(item.path);
                    else inspect(item);
                  }}
                >
                  <Feather
                    name={dir ? "folder" : "file-text"}
                    size={18}
                    color={dir ? colors.accent : colors.muted}
                  />
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={ui.text} numberOfLines={2}>
                      {item.name}
                    </Text>
                    {!dir && (
                      <Text style={ui.muted}>
                        {active === item.path
                          ? t("downloading")
                          : [sizeLabel(item.size), modified].filter(Boolean).join(" · ")}
                      </Text>
                    )}
                  </View>
                  {dir && <Feather name="chevron-right" color={colors.muted} size={17} />}
                </Pressable>
                {!dir && (
                  <Pressable
                    style={s.refresh}
                    accessibilityRole="button"
                    accessibilityLabel={t("downloadFile", { name: item.name })}
                    disabled={busy}
                    onPress={() => void download(item)}
                  >
                    <Feather name="download" size={18} color={colors.accent} />
                  </Pressable>
                )}
              </View>
            );
          }}
        />
      )}
    </View>
  );
}
function Preview({ api, cwd, entry }: { api: WorkbenchApi; cwd: string; entry: ProjectEntry }) {
  const { t } = usePhoneLanguage();
  const [data, show] = useState<Awaited<ReturnType<WorkbenchApi["previewFile"]>>>();
  const [failed, fail] = useState(false);
  // Avoid building a large Markdown tree on open. Reading mode stays available.
  const [mode, setMode] = useState<"fileFormatted" | "fileRaw">(
    entry.size > 64 * 1024 ? "fileRaw" : "fileFormatted",
  );
  const markdown = /\.(md|markdown|mdx)$/i.test(entry.name);
  useEffect(() => {
    const abort = new AbortController();
    void api.previewFile(cwd, entry, abort.signal).then(
      (result) => {
        if (!abort.signal.aborted) show(result);
      },
      () => {
        if (!abort.signal.aborted) fail(true);
      },
    );
    return () => abort.abort();
  }, [api, cwd, entry]);
  return (
    <View style={{ flex: 1 }}>
      {failed ? (
        <ReadStatus text={t("filePreviewFailed")} />
      ) : !data ? (
        <ReadStatus busy text={t("loadingFile")} />
      ) : data.kind === "image" ? (
        <Image
          source={{ uri: data.uri }}
          accessibilityLabel={entry.name}
          style={{ flex: 1 }}
          resizeMode="contain"
          onError={() => fail(true)}
        />
      ) : data.kind === "text" ? (
        <>
          {markdown && (
            <View style={{ paddingHorizontal: 12 }}>
              <ChoiceBar
                value={mode}
                choose={setMode}
                choices={["fileFormatted", "fileRaw"] as const}
              />
            </View>
          )}
          <ScrollView key={mode} contentContainerStyle={{ padding: 15, gap: 12 }}>
            {data.truncated && <Text style={ui.muted}>{t("previewTruncated")}</Text>}
            {markdown && mode === "fileFormatted" ? (
              <MarkdownBody text={data.content} done textOnly />
            ) : (
              <Text
                selectable
                style={[
                  ui.text,
                  { fontSize: 14, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
                ]}
              >
                {data.content}
              </Text>
            )}
          </ScrollView>
        </>
      ) : (
        <ReadStatus text={t("binaryFile")} />
      )}
    </View>
  );
}

const s = StyleSheet.create({
  bar: { ...ui.row, paddingLeft: 16, paddingRight: 8, gap: 3 },
  path: { ...ui.row, flex: 1, minHeight: 46, gap: 9 },
  name: { ...ui.text, color: colors.accent, flex: 1, fontWeight: "600" },
  refresh: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  list: { paddingHorizontal: 14, paddingBottom: 18, paddingTop: 8, gap: 3 },
  row: {
    ...ui.row,
    backgroundColor: colors.panel,
    borderRadius: 10,
    paddingRight: 4,
    overflow: "hidden",
  },
  entry: { ...ui.row, flex: 1, paddingHorizontal: 12, paddingVertical: 9, gap: 11, minHeight: 48 },
});
