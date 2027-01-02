import { WorkspaceFilePreview, type FileRequest, type OpenFile } from "./WorkspaceFilePreview";
import {
  memo,
  useCallback,
  useContext,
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
import { botTeam } from "@codeshell/web/lib/botChats";
import { BotContext, BotItem, botOutgoing } from "./BotChats";
import { WorkItem, type WorkItemProps } from "./WorkItemView";
import { workScreen } from "./work-session-state";
import { MarkdownBody } from "./MarkdownBody";
import { LatestMessageButton } from "./HistoryPaging";
import { useInvertedChatScroll } from "./inverted-chat-scroll";
import { RowAnchorContext, useHeldSection, useTranscriptAnchor } from "./transcript-anchor";
import {
  stepsTitle,
  turnStatusLine,
  turnSummary,
  workTurns,
  type WorkTurnView,
} from "./work-turns";
import type { StepsPart } from "@cjhyy/code-shell-session-client";
import { TurnSources } from "./TurnSources";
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
 * One work Session, turn by turn (§13.11). The first screen and live updates
 * carry every text and where the steps between them are; opening a group lists
 * its turn's items and opening an item reads it. Loading, failure, an unregistered Session, a real empty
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
  const bot = useContext(BotContext);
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
        contentContainerStyle={bot && styles.botHistory}
        data={[first]}
        keyExtractor={(input) => input.clientMessageId}
        renderItem={({ item }) => <PendingInput input={item} verify={inputs?.verify} />}
      />
    );
  if (screen.kind === "loading") return <ReadStatus busy text={t("loadingWorkSession")} />;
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
  const bot = useContext(BotContext);
  const list = useRef<FlatList<Row>>(null);
  const scroll = useInvertedChatScroll();
  // Opened groups by turn and group id: a row that scrolls out of the list stays open.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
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
    ...workTurns(state, botTeam(bot)).map((turn) => ({ key: turn.turn.turnId, turn })),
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
        contentContainerStyle={bot ? styles.botHistory : { paddingVertical: 8 }}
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
                opened={opened}
                setOpened={setOpened}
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
  const bot = useContext(BotContext);
  return (
    <View style={[styles.row, styles.owner]}>
      <View style={[styles.bubble, bot && botOutgoing]}>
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

const groupKey = (turnId: string, id: string) => JSON.stringify([turnId, id]);
/** The group that holds the diffs of the whole turn. */
const CHANGES = "";

const Turn = memo(function Turn({
  anchor,
  opened,
  setOpened,
  view,
  read,
  sessionId,
  hostId,
  openFile,
  openSubagent,
}: {
  anchor: ReturnType<typeof useTranscriptAnchor>["anchor"];
  opened: ReadonlySet<string>;
  setOpened: (next: ReadonlySet<string>) => void;
  view: WorkTurnView;
  read: Read;
  sessionId: string;
  hostId?: string;
  openFile: OpenFile;
  openSubagent?: OpenSubagent;
}) {
  const { t } = usePhoneLanguage();
  const { turn, first, parts, changes, expanded, missing, unplaced } = view;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const row = useRef<ComponentRef<typeof View>>(null);
  const place = useMemo(() => ({ anchor, row }), [anchor]);
  const run = (request: Promise<void>) => {
    setBusy(true);
    setFailed(false);
    return request.then(
      () => setBusy(false),
      () => {
        setBusy(false);
        setFailed(true);
      },
    );
  };
  const load = () => run(read.expand(turn.turnId));
  const isOpen = (id: string) => opened.has(groupKey(turn.turnId, id));
  /** Opens or closes one group. The others, and every text, stay as they are. */
  const toggle = (id: string, unread: boolean) => {
    const next = new Set(opened);
    const key = groupKey(turn.turnId, id);
    const opening = !next.delete(key);
    if (opening) next.add(key);
    setOpened(next);
    if (opening) return unread ? load() : undefined;
    const others = [CHANGES, ...parts.map((part) => part.id)];
    if (expanded && !others.some((other) => next.has(groupKey(turn.turnId, other))))
      return run(read.collapse(turn.turnId));
  };
  const bot = useContext(BotContext);
  const summary = bot
    ? turn.stats.backgroundRunning
      ? t("workTurnBackground", { count: turn.stats.backgroundRunning })
      : undefined
    : turnSummary(turn, t, turnStatusLine(view, t));
  const changed = turn.stats.changedFiles;
  const shared = { read, sessionId, hostId, openFile, openSubagent };
  return (
    <RowAnchorContext.Provider value={place}>
      <View ref={row} collapsable={false}>
        {first && turn.trigger === "hostMessage" && (
          <Text style={[ui.muted, { textAlign: "right", paddingHorizontal: 16 }]}>
            {t("incomingTask")}
          </Text>
        )}
        {first && <WorkItem item={first} incoming={turn.trigger === "hostMessage"} {...shared} />}
        {(missing > 0 || unplaced) && (
          <GroupLine
            title={[
              missing ? t("workTurnMissingReplies", { count: missing }) : "",
              t("workTurnWhole"),
            ]
              .filter(Boolean)
              .join(" · ")}
            busy={busy}
            onPress={load}
          />
        )}
        {parts.map((part) =>
          part.kind === "item" ? (
            <BotItem item={part.item} entry={view.team?.get(part.item)} key={part.id}>
              <WorkItem item={part.item} {...shared} />
            </BotItem>
          ) : bot?.activityHidden ? null : (
            <Steps
              key={"steps:" + part.id}
              part={part}
              open={isOpen(part.id)}
              busy={busy}
              toggle={() => toggle(part.id, part.partial)}
              retry={load}
              shared={shared}
            />
          ),
        )}
        {failed && (
          <Pressable accessibilityRole="button" onPress={load} style={styles.row}>
            <Text accessibilityRole="alert" style={ui.muted}>
              {t("workTurnExpandFailed")}
            </Text>
          </Pressable>
        )}
        {turn.error && (
          <Text accessibilityRole="alert" style={[styles.row, { color: colors.err }]}>
            {turn.error.text}
          </Text>
        )}
        {!turn.error &&
          (!turn.model || !!bot) &&
          (turn.status === "failed" || turn.status === "interrupted") && (
            <Text style={[styles.row, ui.muted]}>
              {t(turn.status === "failed" ? "workTurnFailed" : "workTurnInterrupted")}
            </Text>
          )}
        {!!changed?.count && (
          <GroupLine
            title={
              t("workTurnChanges", { count: changed.count }) +
              (changed.added !== undefined || changed.removed !== undefined
                ? ` · +${changed.added ?? 0} −${changed.removed ?? 0}`
                : "")
            }
            open={isOpen(CHANGES)}
            busy={busy && !changes}
            onPress={() => toggle(CHANGES, !changes)}
          />
        )}
        {!!changed?.count &&
          isOpen(CHANGES) &&
          (changes ? (
            <WorkItem item={changes} {...shared} />
          ) : (
            changed.names.map((name) => (
              <Text key={name} numberOfLines={1} style={[ui.muted, styles.changed]}>
                {name}
              </Text>
            ))
          ))}
        {turn.sources && <TurnSources sources={turn.sources} />}
        {!!summary && <Text style={[styles.row, ui.muted]}>{summary}</Text>}
      </View>
    </RowAnchorContext.Provider>
  );
});

function Steps({
  part,
  open,
  busy,
  toggle,
  retry,
  shared,
}: {
  part: StepsPart;
  open: boolean;
  busy: boolean;
  toggle: () => Promise<void> | undefined;
  retry: () => Promise<void>;
  shared: Omit<WorkItemProps, "item">;
}) {
  const { t } = usePhoneLanguage();
  const title = stepsTitle(part, t);
  return (
    <>
      <GroupLine
        title={title}
        open={open}
        busy={open && busy && part.partial}
        failed={part.failed > 0}
        running={part.running}
        onPress={toggle}
      />
      {open && (
        <View style={styles.steps}>
          {part.items.map((item) => (
            <WorkItem key={item.itemId} item={item} {...shared} />
          ))}
          {part.partial && !busy && <GroupLine title={t("workTurnWhole")} onPress={retry} />}
        </View>
      )}
    </>
  );
}

/** One quiet line that opens what is under it, and holds its place while it does. */
function GroupLine({
  title,
  open,
  busy,
  failed,
  running,
  onPress,
}: {
  title: string;
  open?: boolean;
  busy?: boolean;
  failed?: boolean;
  running?: boolean;
  onPress: () => Promise<void> | undefined;
}) {
  const { t } = usePhoneLanguage();
  const { ref, hold } = useHeldSection();
  const label = open === undefined ? "" : (open ? t("stepsHide") : t("stepsShow")) + " · ";
  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={label + title}
      accessibilityState={{ expanded: open, busy }}
      disabled={busy}
      hitSlop={{ top: 6, bottom: 6 }}
      onPress={() => hold(onPress)}
      style={[styles.row, styles.label]}
    >
      <Feather
        name={open ? "chevron-down" : "chevron-right"}
        size={15}
        color={failed ? colors.err : colors.muted}
      />
      <Text style={[ui.muted, styles.name, failed && { color: colors.err }]}>{title}</Text>
      {(busy || running) && <ActivityIndicator size="small" color={colors.muted} />}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  notice: { gap: 8, padding: 12 },
  row: { paddingHorizontal: 16, paddingVertical: 7 },
  // The list is inverted. Anchor short chats at the top of the screen.
  botHistory: { paddingVertical: 8, flexGrow: 1, justifyContent: "flex-end" },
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
  changed: { paddingLeft: 36, paddingVertical: 2 },
  steps: { marginLeft: 16, borderLeftWidth: 1, borderColor: colors.border },
  detail: { borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 10 },
});
