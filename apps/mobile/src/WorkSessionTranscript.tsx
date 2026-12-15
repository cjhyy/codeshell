import { workSteps, summarizeSteps, type WorkRow } from "./work-activity";
import { WorkspaceFilePreview, type FileRequest, type OpenFile } from "./WorkspaceFilePreview";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import Feather from "@expo/vector-icons/Feather";
import { ActivityIndicator, StyleSheet, FlatList, Pressable, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { SessionOutputPage } from "@cjhyy/code-shell-core/session-v2";
import { usePhoneLanguage } from "./phone-language";
import { WorkSessionAttachment } from "./WorkSessionAttachment";
import { MarkdownBody } from "./MarkdownBody";
import { LatestMessageButton } from "./HistoryPaging";
import { useInvertedChatScroll } from "./inverted-chat-scroll";
import { colors, ui } from "./theme";

type Read = NonNullable<RemoteApp["workSessionRead"]>;
type Selection = NonNullable<Read["selection"]>;
type Item = SessionOutputPage["items"][number];

const errors = {
  gap: "sessionHistoryHasAGap",
  expired: "lastReadPositionExpired",
  invalid_cursor: "invalidHistoryPosition",
  unavailable: "historyUnavailable",
} as const;

const itemLabels: Record<string, import("./phone-messages").PhoneMessageKey> = {
  session_user_message: "you",
  steer_injected: "you",
  text_delta: "replyFragment",
  assistant_message: "reply",
  tool_use_start: "toolCall",
  tool_use_result: "toolResult",
  tool_result: "toolResult",
  session_started: "turnStarted",
  turn_complete: "turnEnded",
  large_output: "largeOutput",
};

export function WorkSessionTranscript({ read, selection }: { read: Read; selection?: Selection }) {
  const [file, setFile] = useState<FileRequest>();
  const cwd = selection?.cwd;
  const authority = read.draftAuthority;
  const openFile = useCallback<OpenFile>(
    (detail, target) => setFile({ detail, workspace: cwd, target, authority }),
    [cwd, authority],
  );
  return (
    <>
      <SessionRows read={read} selection={selection} openFile={openFile} />
      {file && file.detail.sessionId === selection?.sessionId && (
        <WorkspaceFilePreview request={file} read={read} close={() => setFile(undefined)} />
      )}
    </>
  );
}

function SessionRows({
  read,
  selection,
  openFile,
}: {
  read: Read;
  selection?: Selection;
  openFile: OpenFile;
}) {
  const { t } = usePhoneLanguage();
  const list = useRef<FlatList<Item>>(null);
  const [visible, setVisible] = useState<ReadonlySet<string>>(() => new Set());
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: { item: Item }[] }) =>
    setVisible((previous) => {
      const ids = viewableItems.map(({ item }) => item.itemId);
      return ids.length === previous.size && ids.every((id) => previous.has(id))
        ? previous
        : new Set(ids);
    }),
  ).current;
  const scroll = useInvertedChatScroll();
  const live = selection?.output;
  const history = selection?.history;
  const output = history ?? live;
  const journal = output?.journal;
  const historicalPage = history && journal?.status === "ok" ? journal : undefined;
  const earlier = historicalPage ? historicalPage.earlier : !!live?.historyBefore;
  // Streaming can produce hundreds of detail handles for one reply. Collapse only
  // adjacent text-only fragments. Keep every original item accessible on demand.
  const [expandedRun, setExpandedRun] = useState<string>();
  const media = history ? selection?.historyMedia : selection?.media;
  const steps = history ? selection?.historySteps : selection?.steps;
  const { rows, runs, groups } = useMemo(() => {
    const groups = new Map<string, WorkRow[]>();
    let group: WorkRow[] | undefined;
    const rows: Item[] = [];
    const runs = new Map<string, { id: string; count: number }>();
    let run: Item[] = [];
    const flush = () => {
      const first = run[0];
      const last = run.at(-1);
      if (!first || !last) return;
      if (run.length > 1) runs.set(last.itemId, { id: first.itemId, count: run.length });
      if (expandedRun === first.itemId) rows.push(...run);
      else rows.push(last);
      run = [];
    };
    for (const row of workSteps(output?.items ?? [], steps)) {
      const { item, step } = row;
      if (step) {
        flush();
        if (!group || group[0]?.item.turnId !== item.turnId) {
          group = [];
          groups.set(item.itemId, group);
          rows.push(item);
        }
        group.push(row);
        continue;
      }
      group = undefined;
      if (
        item.kind !== "text_delta" ||
        !item.turnId ||
        item.source.agentId ||
        !item.preview ||
        item.attachments?.length ||
        item.attachmentsUnavailable
      ) {
        flush();
        rows.push(item);
        continue;
      }
      if (run[0]?.turnId !== item.turnId) flush();
      run.push(item);
    }
    flush();
    return { rows: rows.reverse(), runs, groups };
  }, [output?.items, expandedRun, steps]);
  const messages = useMemo(() => {
    const byId = new Map<string, Item>();
    const deltas = new Map<string, Item>();
    for (const item of output?.items ?? []) {
      if (!item.turnId || item.source.agentId || !item.preview) continue;
      if (item.kind === "text_delta") {
        const previous = deltas.get(item.turnId);
        deltas.set(item.turnId, item);
        byId.set(item.itemId, {
          ...item,
          preview: (
            (previous ? (byId.get(previous.itemId)?.preview ?? "") : "") + item.preview
          ).slice(-65536),
        });
        if (previous) byId.delete(previous.itemId);
      }
      if (item.kind === "assistant_message" || item.kind === "turn_complete") {
        const previous = deltas.get(item.turnId);
        if (previous) byId.delete(previous.itemId);
        deltas.delete(item.turnId);
      }
    }
    return byId;
  }, [output?.items]);
  const phase = selection?.phase ?? read.status ?? "loading";
  if (phase === "loading")
    return <ActivityIndicator accessibilityLabel={t("loadingWorkSession")} color={colors.muted} />;
  if (phase === "upgrade" || phase === "denied" || phase === "error" || phase === "disconnected") {
    const message = {
      upgrade: t("incompatibleVersions"),
      denied: t("historyAccessEnded"),
      error: t("workSessionUnavailable"),
      disconnected: t("historyOffline"),
    }[phase];
    return (
      <Text accessibilityRole="alert" style={ui.muted}>
        {message}
      </Text>
    );
  }
  if (selection?.coverage)
    return (
      <View style={{ flex: 1, gap: 8, padding: 12 }}>
        <Text style={ui.muted} accessibilityRole="alert">
          {t(errors[selection.coverage])}
        </Text>
        {selection.coverage !== "unavailable" && (
          <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={read.restart}>
            <Text style={ui.ghostText}>{t("reloadRetainedHistory")}</Text>
          </Pressable>
        )}
      </View>
    );
  return (
    <View style={{ flex: 1 }}>
      {(historicalPage?.historicalGap ||
        (live?.journal.status === "ok" && live.journal.historicalGap)) && (
        <Text style={ui.muted} accessibilityRole="alert">
          {t("earlierHistoryMissing")}
        </Text>
      )}
      <FlatList
        key={historicalPage?.through ?? "live"}
        ref={list}
        testID="work-session-transcript"
        inverted
        contentContainerStyle={{ paddingVertical: 8 }}
        data={rows}
        keyExtractor={(item) => item.itemId}
        maintainVisibleContentPosition={scroll.maintainVisibleContentPosition}
        onScroll={scroll.onScroll}
        onViewableItemsChanged={onViewableItemsChanged}
        scrollEventThrottle={64}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          !historicalPage ? (
            <Text style={[ui.muted, { textAlign: "center", padding: 16 }]}>
              {t("startWithMessage")}
            </Text>
          ) : undefined
        }
        ListFooterComponent={
          earlier ? (
            <View style={{ gap: 8, padding: 12 }}>
              {selection?.historyError && (
                <Text accessibilityRole="alert" style={ui.muted}>
                  {selection.historyError === "error"
                    ? t("couldNotLoadEarlierRecords")
                    : t(errors[selection.historyError])}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ busy: selection?.historyLoading }}
                disabled={selection?.historyLoading}
                onPress={read.loadEarlier}
                style={ui.ghostButton}
              >
                <Text style={ui.ghostText}>
                  {selection?.historyLoading ? t("loadingEarlierRecords") : t("loadEarlierRecords")}
                </Text>
              </Pressable>
            </View>
          ) : undefined
        }
        renderItem={({ item }) => {
          const turn = output?.turns.find((candidate) => candidate.turnId === item.turnId);
          const group = groups.get(item.itemId);
          if (group)
            return (
              <WorkProcess
                rows={group}
                readItem={read.readItem}
                running={
                  !history &&
                  selection?.live === true &&
                  live?.turns.at(-1)?.turnId === item.turnId &&
                  live?.turns.at(-1)?.status.kind === "active"
                }
              />
            );
          const preview =
            item.kind === "text_delta" ? messages.get(item.itemId)?.preview : item.preview;
          const earlierReply =
            item.kind === "turn_complete" &&
            rows.some(
              (candidate) =>
                candidate.turnId === item.turnId &&
                candidate.kind === "assistant_message" &&
                candidate.preview === item.preview,
            );
          const run = runs.get(item.itemId);
          return (
            <>
              {run && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: expandedRun === run.id }}
                  style={styles.run}
                  onPress={() => setExpandedRun(expandedRun === run.id ? undefined : run.id)}
                >
                  <Text style={ui.muted}>
                    {expandedRun === run.id ? t("collapseMessage") : t("expand")}{" "}
                    {t("transcriptFragments", { count: run.count })}
                  </Text>
                  <Feather
                    name={expandedRun === run.id ? "chevron-up" : "chevron-down"}
                    size={14}
                    color={colors.muted}
                  />
                </Pressable>
              )}
              <WorkItem
                item={item}
                preview={earlierReply ? undefined : preview}
                status={turn?.sequence === item.sequence ? turn.status : undefined}
                readItem={read.readItem}
                openFile={openFile}
                visible={visible.has(item.itemId)}
                media={media?.filter((file) => file.itemId === item.itemId)}
              />
            </>
          );
        }}
      />
      {(historicalPage || scroll.scrolledUp) && (
        <LatestMessageButton
          onPress={() => {
            if (historicalPage) {
              scroll.reset();
              read.showLatest();
            } else {
              list.current?.scrollToOffset({ offset: 0, animated: true });
            }
          }}
        />
      )}
    </View>
  );
}

function WorkProcess({
  rows,
  running,
  readItem,
}: {
  rows: WorkRow[];
  running: boolean;
  readItem: Read["readItem"];
}) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={styles.label}
      >
        <Feather name={open ? "chevron-up" : "chevron-down"} size={15} color={colors.muted} />
        <Text style={[ui.muted, styles.name]}>{summarizeSteps(rows, running, t)}</Text>
      </Pressable>
      {open &&
        rows.map(({ item, step, start }) => (
          <View key={item.itemId}>
            <Text style={step?.status === "failed" ? { color: colors.err } : ui.muted}>
              {[
                item.source.agentId,
                step?.name,
                step?.status === "failed"
                  ? t("failed")
                  : step?.status === "succeeded"
                    ? t("completed")
                    : running
                      ? t("stepRunning")
                      : t("outcomeUnknown"),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            {start && <WorkItem item={start} readItem={readItem} visible />}
            <WorkItem item={item} readItem={readItem} visible />
          </View>
        ))}
    </View>
  );
}

const WorkItem = memo(function WorkItem({
  item,
  preview,
  status,
  readItem,
  visible,
  media,
  openFile,
}: {
  openFile?: OpenFile;
  media?: Selection["media"];
  item: Item;
  preview?: string;
  status?: SessionOutputPage["state"]["status"];
  readItem: Read["readItem"];
  visible: boolean;
}) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<Awaited<ReturnType<Read["readItem"]>>>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const owner = item.kind === "session_user_message" || item.kind === "steer_injected";
  const title = itemLabels[item.kind] ? t(itemLabels[item.kind]) : item.kind;
  const onFile =
    openFile && (owner || item.kind === "assistant_message" || item.kind === "turn_complete")
      ? (target: string) => openFile(item.detail, target)
      : undefined;
  return (
    <View style={[styles.row, owner && styles.owner]}>
      <View style={owner ? styles.bubble : undefined}>
        <Pressable
          accessibilityRole="button"
          style={styles.label}
          hitSlop={{ top: 6, bottom: 6 }}
          accessibilityLabel={t("viewItemDetails") + " " + title}
          accessibilityState={{ expanded: open }}
          onPress={() => {
            setOpen(!open);
            if (open || detail || loading) return;
            setLoading(true);
            setFailed(false);
            void readItem(item.detail)
              .then(setDetail, () => setFailed(true))
              .finally(() => setLoading(false));
          }}
        >
          <Text style={[ui.muted, styles.name]}>
            {title}
            {status?.kind === "unknown" ? " " + t("stepUnconfirmed") : ""}
          </Text>
          <Feather name={open ? "chevron-up" : "chevron-down"} size={14} color={colors.muted} />
        </Pressable>
        {!!preview && (
          <MarkdownBody text={preview} done={item.kind !== "text_delta"} onFile={onFile} />
        )}
        {item.attachments?.map((attachment) => (
          <WorkSessionAttachment
            key={attachment.attachmentId}
            attachment={attachment}
            media={media?.find((file) => file.attachmentId === attachment.attachmentId)}
            item={item.detail}
            visible={visible}
          />
        ))}
        {item.attachmentsUnavailable && (
          <Text style={ui.muted}>
            {media?.flatMap((file) => (file.name ? [file.name + " · "] : []))}
            {t("unverifiedAttachments")}
          </Text>
        )}
        {open &&
          (loading ? (
            <ActivityIndicator color={colors.muted} accessibilityLabel={t("loadingItemDetails")} />
          ) : failed ? (
            <Text style={ui.muted}>{t("itemDetailsFailed")}</Text>
          ) : detail?.status === "ok" ? (
            <View style={{ borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 10 }}>
              {detail.text && onFile ? (
                <MarkdownBody text={detail.text} done onFile={onFile} />
              ) : (
                <Text selectable style={ui.muted}>
                  {detail.text ?? t("noPublicTextForThisItem")}
                </Text>
              )}
              {detail.truncated && <Text style={ui.muted}>{t("detailLimitReached")}</Text>}
            </View>
          ) : detail ? (
            <Text style={ui.muted}>
              {detail.status === "missing" ? t("itemNoLongerExists") : t(errors[detail.status])}
            </Text>
          ) : null)}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  run: { ...ui.row, gap: 4, paddingHorizontal: 16, minHeight: 44 },
  row: { paddingHorizontal: 16, paddingVertical: 7 },
  owner: { alignItems: "flex-end" },
  bubble: {
    maxWidth: "92%",
    backgroundColor: colors.userBubble,
    borderRadius: 18,
    borderBottomRightRadius: 6,
    paddingHorizontal: 14,
    paddingTop: 4,
    paddingBottom: 10,
  },
  label: { ...ui.row, gap: 5, minHeight: 32, alignSelf: "flex-start" },
  name: { flexShrink: 1, fontWeight: "500" },
});
