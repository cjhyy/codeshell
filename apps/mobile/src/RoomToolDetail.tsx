import { usePhoneLanguage } from "./phone-language";
import { createContext, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import type { ChatItem } from "@codeshell/web/lib/streamReducer";
import {
  roomDiffLines,
  type RoomItemDetail,
  type RoomItemDetailReads,
} from "@codeshell/web/lib/roomItemDetail";
import {
  emptyRoomDetailPart,
  reduceRoomDetailPart,
  remainingLabel,
  roomDetailCursor,
  roomDetailNotice,
  roomFileTitle,
  truncatedNotice,
} from "./room-tool-detail";
import { colors, ui } from "./theme";

type ToolItem = Extract<ChatItem, { kind: "tool" }>;
type DetailFile = NonNullable<RoomItemDetail["files"]>[number];

/** Where a room's stored tool results are read from; absent outside a room. */
export interface RoomDetailSource {
  roomId: string;
  reads?: RoomItemDetailReads;
}
export const RoomDetailContext = createContext<RoomDetailSource | undefined>(undefined);

/**
 * Load one stored body page by page. The component is keyed by room, item and
 * part, so switching rooms discards it; replies that arrive after unmount are
 * dropped, and the reducer appends only at the exact cursor.
 */
function useDetailPart(
  source: RoomDetailSource,
  item: ToolItem,
  detailId: string,
  part: "text" | number,
) {
  const { t } = usePhoneLanguage();
  const [state, dispatch] = useReducer(reduceRoomDetailPart, emptyRoomDetailPart);
  const latest = useRef(state);
  latest.current = state;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = useCallback(() => {
    const current = latest.current;
    const offset = roomDetailCursor(current);
    if (offset === undefined || current.loading) return;
    dispatch({ type: "request", offset });
    // Block a second request before React re-renders with the loading state.
    latest.current = { ...current, loading: true };
    if (!source.reads) {
      dispatch({ type: "fail", offset, message: t("fullContentUnsupported") });
      return;
    }
    source.reads.read(source.roomId, { detailId, toolId: item.id, part, offset }).then(
      (page) => {
        if (alive.current) dispatch({ type: "page", page });
      },
      (error: unknown) => {
        if (alive.current)
          dispatch({
            type: "fail",
            offset,
            message: error instanceof Error ? error.message : t("couldNotLoad"),
          });
      },
    );
  }, [source, item.id, detailId, part]);
  // Only the first page loads on expand; later pages wait for an explicit tap.
  useEffect(() => {
    if (!latest.current.started) load();
  }, [load]);
  return { state, load };
}

function PartFooter({
  state,
  load,
  truncated,
}: {
  state: ReturnType<typeof useDetailPart>["state"];
  load: () => void;
  truncated?: { bytes: number; originalBytes: number };
}) {
  const { t } = usePhoneLanguage();
  return (
    <>
      {state.loading ? (
        <View style={[ui.row, { gap: 6, paddingVertical: 6 }]}>
          <ActivityIndicator size="small" color={colors.muted} />
          <Text style={ui.muted} accessibilityLiveRegion="polite">
            {t("readingContent")}
          </Text>
        </View>
      ) : state.error ? (
        <View>
          <Text style={[ui.muted, { color: colors.err }]}>{state.error}</Text>
          <Pressable accessibilityRole="button" onPress={load} style={styles.actionHit}>
            <Text style={styles.action}>{t("retry")}</Text>
          </Pressable>
        </View>
      ) : state.nextOffset !== undefined ? (
        <Pressable accessibilityRole="button" onPress={load} style={styles.actionHit}>
          <Text style={styles.action}>{remainingLabel(state, t)}</Text>
        </Pressable>
      ) : null}
      {!state.loading &&
      roomDetailCursor(state) === undefined &&
      truncated &&
      truncated.originalBytes > truncated.bytes ? (
        <Text style={ui.muted}>{truncatedNotice(truncated, t)}</Text>
      ) : null}
    </>
  );
}

function ResultText({
  source,
  item,
  detailId,
  part,
}: {
  source: RoomDetailSource;
  item: ToolItem;
  detailId: string;
  part: NonNullable<RoomItemDetail["text"]>;
}) {
  const { t } = usePhoneLanguage();
  const { state, load } = useDetailPart(source, item, detailId, "text");
  return (
    <View>
      {state.started ? (
        <Text selectable style={styles.code}>
          {state.text || t("noTextOutput")}
        </Text>
      ) : null}
      <PartFooter state={state} load={load} truncated={part} />
    </View>
  );
}

const LINE_STYLE = {
  add: { color: colors.ok, backgroundColor: colors.ok + "1f" },
  del: { color: colors.err, backgroundColor: colors.err + "1f" },
  hunk: { color: colors.link },
  meta: { color: colors.muted },
  ctx: { color: colors.text },
} as const;

function FileDiff({
  source,
  item,
  detailId,
  file,
  index,
}: {
  source: RoomDetailSource;
  item: ToolItem;
  detailId: string;
  file: DetailFile & { diff: NonNullable<DetailFile["diff"]> };
  index: number;
}) {
  const { t } = usePhoneLanguage();
  const { state, load } = useDetailPart(source, item, detailId, index);
  const lines = state.started ? roomDiffLines(state.text, file) : [];
  return (
    <View style={styles.diff}>
      {state.started && !lines.length ? <Text style={ui.muted}>{t("emptyFile")}</Text> : null}
      {lines.map((line, n) => (
        <Text key={n} selectable style={[styles.diffLine, LINE_STYLE[line.kind]]}>
          {line.text || " "}
        </Text>
      ))}
      <PartFooter state={state} load={load} truncated={file.diff} />
    </View>
  );
}

function FileRow({
  source,
  item,
  detailId,
  file,
  index,
}: {
  source: RoomDetailSource;
  item: ToolItem;
  detailId: string;
  file: DetailFile;
  index: number;
}) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  const title = roomFileTitle(file, t);
  return (
    <View style={styles.file}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("fileChangeSummary", {
          title,
          added: file.added,
          removed: file.removed,
        })}
        accessibilityState={{ expanded: open }}
        style={[ui.row, styles.fileHeader]}
        onPress={() => setOpen((value) => !value)}
      >
        <Feather name={open ? "chevron-down" : "chevron-right"} size={14} color={colors.muted} />
        <Text style={[ui.muted, styles.filePath]} numberOfLines={2}>
          {title}
        </Text>
        <Text style={[styles.count, { color: colors.ok }]}>+{file.added}</Text>
        <Text style={[styles.count, { color: colors.err }]}>−{file.removed}</Text>
      </Pressable>
      {open ? (
        file.diff ? (
          <FileDiff
            source={source}
            item={item}
            detailId={detailId}
            file={file as DetailFile & { diff: NonNullable<DetailFile["diff"]> }}
            index={index}
          />
        ) : (
          <Text style={[ui.muted, styles.diff]}>{t("metadataOnly")}</Text>
        )
      ) : null}
    </View>
  );
}

/**
 * The expanded body of a room tool card: per-file diffs that open and close
 * individually, and the full result text, both loaded on demand.
 */
export function RoomToolDetail({ item, source }: { item: ToolItem; source: RoomDetailSource }) {
  const { t } = usePhoneLanguage();
  const detail = item.roomDetail;
  const notice = roomDetailNotice(detail, item.result, t);
  const full = detail?.status === "full" && detail.id ? detail : undefined;
  return (
    <View style={{ gap: 6 }}>
      {notice ? <Text style={ui.muted}>{notice}</Text> : null}
      {full?.files?.length ? (
        <View style={{ gap: 2 }}>
          <Text style={ui.muted}>{t("fileChanges")}</Text>
          {full.files.map((file, index) => (
            <FileRow
              key={`${full.id}:${index}`}
              source={source}
              item={item}
              detailId={full.id!}
              file={file}
              index={index}
            />
          ))}
          {full.omittedFiles ? (
            <Text style={ui.muted}>{t("omittedFiles", { count: full.omittedFiles })}</Text>
          ) : null}
        </View>
      ) : null}
      {full?.text ? (
        <View>
          <Text style={ui.muted}>{t("result")}</Text>
          <ResultText
            key={`${source.roomId}:${full.id}:text`}
            source={source}
            item={item}
            detailId={full.id!}
            part={full.text}
          />
        </View>
      ) : !full?.files?.length ? (
        <View>
          <Text style={ui.muted}>{t("result")}</Text>
          <Text selectable style={styles.code}>
            {item.result || (item.done ? t("noTextOutput") : t("waitingForTheTool"))}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  action: { color: colors.link, fontSize: 13 },
  actionHit: { minHeight: 36, justifyContent: "center" },
  code: {
    color: colors.text,
    backgroundColor: colors.panel,
    borderRadius: 10,
    padding: 10,
    fontFamily: "Menlo",
    fontSize: 12,
    lineHeight: 17,
  },
  file: { borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: 8 },
  fileHeader: { gap: 6, minHeight: 36 },
  filePath: { flex: 1, color: colors.text, fontFamily: "Menlo", fontSize: 12 },
  count: { fontFamily: "Menlo", fontSize: 12 },
  diff: { backgroundColor: colors.panel, borderRadius: 8, paddingVertical: 4, marginBottom: 4 },
  diffLine: { fontFamily: "Menlo", fontSize: 12, lineHeight: 17, paddingHorizontal: 8 },
});
