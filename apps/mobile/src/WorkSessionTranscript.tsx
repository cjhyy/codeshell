import { WorkspaceFilePreview, type FileRequest, type OpenFile } from "./WorkspaceFilePreview";
import {
  memo,
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
  type RefObject,
} from "react";
import Feather from "@expo/vector-icons/Feather";
import { ActivityIndicator, StyleSheet, FlatList, Pressable, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { usePhoneLanguage } from "./phone-language";
import { ReadStatus } from "./ReadStatus";
import { WorkItem, type WorkItemProps } from "./WorkItemView";
import { workScreen } from "./work-session-state";
import { MarkdownBody } from "./MarkdownBody";
import { LatestMessageButton } from "./HistoryPaging";
import { useInvertedChatScroll } from "./inverted-chat-scroll";
import { RowAnchorContext, useHeldSection, useTranscriptAnchor } from "./transcript-anchor";
import { alwaysVisible, hasProcess, turnStatusLine, turnSummary, workTurns, type WorkTurnView } from "./work-turns";
import { colors, ui } from "./theme";

export type TranscriptRead = Pick<
  RemoteApp["workSessionRead"],
  | "selection"
  | "draftAuthority"
  | "readRange"
  | "readMessage"
  | "readItem"
  | "readFile"
  | "retry"
  | "expand"
  | "collapse"
  | "loadEarlier"
  | "loadLatest"
>;
type Read = TranscriptRead;
type Selection = NonNullable<Read["selection"]>;
type State = NonNullable<Selection["session"]>;
type Optimistic = State["optimistic"][number];
type Row = { key: string; turn?: WorkTurnView; input?: Optimistic };
export type PendingInputs = {
  /** Another part of the screen shows this message, so the transcript must not repeat it. */
  elsewhere(id: string, status: Optimistic["status"]): boolean;
  /**
   * Messages of this phone without a known answer. The transcript keeps showing
   * them when the Session no longer does, until the composer takes them back.
   */
  awaiting?: readonly { id: string; text: string }[];
  /** Reads the receipts of unconfirmed messages again. Never sends anything. */
  verify?(): void;
};
type OpenSubagent = WorkItemProps["openSubagent"];
/** Shows the newest message of the mounted transcript. Null while there is no list. */
export type ShowLatest = RefObject<(() => void) | null>;

/**
 * One work Session as folded turns (§13.11). The first screen and live
 * updates carry summaries only; opening a turn lists its items and opening
 * an item reads it. Loading, failure, an unregistered Session, a real empty
 * Session and a registered one without content are distinct states.
 */
export function WorkSessionTranscript({
  read,
  selection,
  syncFooter,
  openSubagent,
  inputs,
  latest,
}: {
  read: Read;
  selection?: Selection;
  syncFooter?: ReactNode;
  openSubagent?: OpenSubagent;
  inputs?: PendingInputs;
  latest?: ShowLatest;
}) {
  const { t } = usePhoneLanguage();
  const preview = selection?.phase === "loading" && workScreen(selection).kind === "turns";
  const [file, setFile] = useState<FileRequest>();
  const cwd = selection?.cwd;
  const authority = read.draftAuthority;
  const openFile = useCallback<OpenFile>(
    (detail, target) => setFile({ detail, workspace: cwd, target, authority }),
    [cwd, authority],
  );
  return (
    <>
      {preview && !syncFooter && (
        <View style={[ui.row, { paddingHorizontal: 16, gap: 8, minHeight: 30 }]}>
          <ActivityIndicator size="small" color={colors.muted} />
          <Text style={ui.muted}>{t("syncingWorkSession")}</Text>
        </View>
      )}
      {/* Loading and notices need the same space as a list, including before the first turn. */}
      <View style={{ flex: 1 }}>
        <SessionBody
          read={read}
          selection={selection}
          openFile={openFile}
          openSubagent={openSubagent}
          inputs={inputs}
          latest={latest}
        />
      </View>
      {preview && syncFooter}
      {file && file.detail.sessionId === selection?.sessionId && (
        <WorkspaceFilePreview request={file} read={read} close={() => setFile(undefined)} />
      )}
    </>
  );
}

function Notice({ text, retry }: { text: string; retry?: () => void }) {
  const { t } = usePhoneLanguage();
  return (
    <View style={styles.notice}>
      <Text accessibilityRole="alert" style={ui.muted}>
        {text}
      </Text>
      {retry && (
        <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={retry}>
          <Text style={ui.ghostText}>{t("retryRead")}</Text>
        </Pressable>
      )}
    </View>
  );
}

function SessionBody({
  read,
  selection,
  openFile,
  openSubagent,
  inputs,
  latest,
}: {
  read: Read;
  selection?: Selection;
  openFile: OpenFile;
  openSubagent?: OpenSubagent;
  inputs?: PendingInputs;
  latest?: ShowLatest;
}) {
  const { t } = usePhoneLanguage();
  const screen = workScreen(selection);
  const state = selection?.session;
  const first = selection?.firstInput;
  if (
    first &&
    (selection.phase === "fresh" || selection.phase === "loading") &&
    !inputs?.elsewhere(first.clientMessageId, first.status)
  )
    return (
      <FlatList
        testID="work-session-transcript"
        inverted
        data={[first]}
        keyExtractor={(input) => input.clientMessageId}
        renderItem={({ item }) => <PendingInput input={item} verify={inputs?.verify} />}
      />
    );
  if (screen.kind === "loading")
    return <ReadStatus busy text={t("loadingWorkSession")} />;
  if (screen.kind === "notice")
    return (
      <Notice
        text={[t(screen.message), screen.retry && selection?.error].filter(Boolean).join("\n")}
        retry={screen.retry ? read.retry : undefined}
      />
    );
  if (!state) return null;
  return (
    <Turns
      read={read}
      state={state}
      selection={selection!}
      openFile={openFile}
      openSubagent={openSubagent}
      inputs={inputs}
      latest={latest}
    />
  );
}

function Turns({
  read,
  state,
  selection,
  openFile,
  openSubagent,
  inputs,
  latest,
}: {
  read: Read;
  state: State;
  selection: Selection;
  openFile: OpenFile;
  openSubagent?: OpenSubagent;
  inputs?: PendingInputs;
  latest?: ShowLatest;
}) {
  const { t } = usePhoneLanguage();
  const list = useRef<FlatList<Row>>(null);
  const scroll = useInvertedChatScroll();
  const { anchor, holding, onLayout } = useTranscriptAnchor(list, selection.sessionId);
  const [older, setOlder] = useState<"loading" | "failed">();
  const jumpToLatest = useCallback(() => {
    // A held title or row would pull the list back to where the reader was.
    anchor.release();
    scroll.reset();
    list.current?.scrollToOffset({ offset: 0, animated: false });
    if (state.hasNewer) void read.loadLatest().catch(() => {});
  }, [anchor, scroll.reset, state.hasNewer, read]);
  useImperativeHandle(latest, () => jumpToLatest, [jumpToLatest]);
  const listed = new Set([
    ...state.optimistic.map((input) => input.clientMessageId),
    ...state.visibleItems.flatMap((item) =>
      item.type === "userMessage" && item.clientMessageId ? [item.clientMessageId] : [],
    ),
  ]);
  const awaiting = (inputs?.awaiting ?? []).flatMap(({ id, text }): Optimistic[] =>
    listed.has(id) ? [] : [{ clientMessageId: id, input: { text }, status: "unknown" }],
  );
  const rows: Row[] = [
    ...[...awaiting, ...state.optimistic]
      .filter(
        (input) =>
          (input.status !== "accepted" || !input.turnId) &&
          !inputs?.elsewhere(input.clientMessageId, input.status),
      )
      .reverse()
      .map((input) => ({ key: "input:" + input.clientMessageId, input })),
    ...workTurns(state).map((turn) => ({ key: turn.turn.turnId, turn })),
  ];
  const preview = selection.phase !== "ready";
  const failed = state.phase === "failed";
  const empty =
    state.phase === "unpublished"
      ? t("workSessionNoContent")
      : state.phase === "empty"
        ? t("workSessionEmpty")
        : undefined;
  const loadOlder = () => {
    setOlder("loading");
    read.loadEarlier().then(
      () => setOlder(undefined),
      () => setOlder("failed"),
    );
  };
  return (
    <View style={{ flex: 1 }}>
      {!preview && failed && <Notice text={t("workSessionFailed")} retry={read.retry} />}
      <FlatList
        ref={list}
        testID="work-session-transcript"
        inverted
        contentContainerStyle={{ paddingVertical: 8 }}
        data={rows}
        keyExtractor={(row) => row.key}
        // Both would correct the same change.
        maintainVisibleContentPosition={holding ? undefined : scroll.maintainVisibleContentPosition}
        onLayout={onLayout}
        onContentSizeChange={() => anchor.adjust()}
        onScroll={(event) => {
          anchor.scrolled(event.nativeEvent.contentOffset.y);
          scroll.onScroll(event);
        }}
        onScrollBeginDrag={() => anchor.release()}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          empty && !failed ? (
            <Text style={[ui.muted, { textAlign: "center", padding: 16 }]}>{empty}</Text>
          ) : undefined
        }
        ListFooterComponent={
          !preview && state.hasOlder ? (
            <View style={styles.notice}>
              {older === "failed" && (
                <Text accessibilityRole="alert" style={ui.muted}>
                  {t("couldNotLoadEarlierRecords")}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ busy: older === "loading" }}
                disabled={older === "loading"}
                onPress={loadOlder}
                style={ui.ghostButton}
              >
                <Text style={ui.ghostText}>
                  {older === "loading" ? t("loadingEarlierRecords") : t("loadEarlierRecords")}
                </Text>
              </Pressable>
            </View>
          ) : undefined
        }
        renderItem={({ item: row }) => (
          <View
            pointerEvents={preview ? "none" : "auto"}
            accessibilityElementsHidden={preview}
            importantForAccessibility={preview ? "no-hide-descendants" : "auto"}
          >
            {row.input ? (
              <PendingInput input={row.input} verify={inputs?.verify} />
            ) : (
              <Turn
                anchor={anchor}
                view={row.turn!}
                read={read}
                sessionId={selection.sessionId}
                hostId={state.session?.hostId}
                openFile={openFile}
                openSubagent={openSubagent}
              />
            )}
          </View>
        )}
      />
      {(scroll.scrolledUp || state.hasNewer) && <LatestMessageButton onPress={jumpToLatest} />}
    </View>
  );
}

function PendingInput({ input, verify }: { input: Optimistic; verify?: () => void }) {
  const { t } = usePhoneLanguage();
  return (
    <View style={[styles.row, styles.owner]}>
      <View style={styles.bubble}>
        {typeof input.input.text === "string" && <MarkdownBody text={input.input.text} done />}
        <Text style={ui.muted}>
          {input.status === "accepted"
            ? t("syncingWorkSession")
            : input.status === "sending"
              ? t("workInputSending")
              : input.status === "rejected"
                ? t("workInputRejected")
                : t("workInputUnconfirmed")}
        </Text>
        {input.status === "unknown" && verify && (
          <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={verify}>
            <Text style={ui.ghostText}>{t("verifyDelivery")}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const Turn = memo(function Turn({
  anchor,
  view,
  read,
  sessionId,
  hostId,
  openFile,
  openSubagent,
}: {
  anchor: ReturnType<typeof useTranscriptAnchor>["anchor"];
  view: WorkTurnView;
  read: Read;
  sessionId: string;
  hostId?: string;
  openFile: OpenFile;
  openSubagent?: OpenSubagent;
}) {
  const { t } = usePhoneLanguage();
  const { turn, items, expanded, missing } = view;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const row = useRef<ComponentRef<typeof View>>(null);
  const place = useMemo(() => ({ anchor, row }), [anchor]);
  const title = useHeldSection(place);
  const changes = useRef<ComponentRef<typeof View>>(null);
  const toggle = () => {
    setBusy(true);
    setFailed(false);
    return (expanded ? read.collapse(turn.turnId) : read.expand(turn.turnId)).then(
      () => setBusy(false),
      () => {
        setBusy(false);
        setFailed(true);
      },
    );
  };
  const first = items.find((item) => item.itemId === turn.firstUserItemId);
  const rest = items.filter((item) => item !== first);
  const process = hasProcess(turn) || missing > 0;
  const status = turnStatusLine(view, t);
  const changed = turn.stats.changedFiles;
  const shared = { read, sessionId, hostId, openFile, openSubagent };
  return (
    <RowAnchorContext.Provider value={place}>
      <View ref={row} collapsable={false}>
        {first && <WorkItem item={first} {...shared} />}
        {process && (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded, busy }}
            accessibilityLabel={
              (expanded ? t("workTurnHide") : t("workTurnShow")) +
              " · " +
              turnSummary(turn, t, missing)
            }
            disabled={busy}
            ref={title.ref}
            onPress={() => title.hold(toggle)}
            style={[styles.row, styles.label]}
          >
            <Feather
              name={expanded ? "chevron-down" : "chevron-right"}
              size={15}
              color={colors.muted}
            />
            <Text style={[ui.muted, styles.name]}>{turnSummary(turn, t, missing)}</Text>
            {busy && <ActivityIndicator size="small" color={colors.muted} />}
          </Pressable>
        )}
        {failed && (
          <Pressable
            accessibilityRole="button"
            onPress={() => title.hold(toggle)}
            style={styles.row}
          >
            <Text accessibilityRole="alert" style={ui.muted}>
              {t("workTurnExpandFailed")}
            </Text>
          </Pressable>
        )}
        {rest.map((item) => (
          <WorkItem
            key={item.itemId}
            item={item}
            {...shared}
            compact={expanded && item.type !== "agentMessage" && !alwaysVisible(item)}
          />
        ))}
        {turn.error && (
          <Text accessibilityRole="alert" style={[styles.row, { color: colors.err }]}>
            {turn.error.text}
          </Text>
        )}
        {!turn.error && !status && (turn.status === "failed" || turn.status === "interrupted") && (
          <Text style={[styles.row, ui.muted]}>
            {t(turn.status === "failed" ? "workTurnFailed" : "workTurnInterrupted")}
          </Text>
        )}
        {status && <Text style={[styles.row, ui.muted]}>{status}</Text>}
        {!!changed?.count && (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded, busy }}
            // The file diffs live in the turn's change item: open the turn to reach them.
            disabled={busy || expanded}
            ref={changes}
            onPress={() => title.hold(toggle, changes.current)}
            style={[styles.row, styles.changes]}
          >
            <Text style={ui.muted}>
              {t("workTurnChanges", { count: changed.count })}
              {changed.added !== undefined || changed.removed !== undefined
                ? `  +${changed.added ?? 0} -${changed.removed ?? 0}`
                : ""}
            </Text>
            {changed.names.slice(0, 3).map((name) => (
              <Text key={name} numberOfLines={1} style={ui.muted}>
                {"› " + name}
              </Text>
            ))}
          </Pressable>
        )}
      </View>
    </RowAnchorContext.Provider>
  );
});

const styles = StyleSheet.create({
  notice: { gap: 8, padding: 12 },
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
  changes: { gap: 2, borderLeftWidth: 2, borderColor: colors.border, marginHorizontal: 16 },
  detail: { borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 10 },
});
