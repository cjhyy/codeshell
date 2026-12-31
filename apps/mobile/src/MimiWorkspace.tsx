import { usePhoneLanguage } from "./phone-language";
import { historyPaging, LatestMessageButton } from "./HistoryPaging";
import { ComposerBar } from "./ComposerBar";
import { AttachmentPreviews, useComposerAttachments } from "./PhoneComposer";
import { MobileMessageDraft } from "./message-draft";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { mimiChatRetryDelay, mimiChatRows } from "./mimi-chat";
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ChatImageScope } from "./ChatImage";
import { ChatAttachments, ChatItemView } from "./ChatItemView";
import {
  mimiNotices,
  mimiPhoneRows,
  mimiTurnKinds,
  visibleMimiMessage,
  type MimiPendingInput,
  type MimiPhoneRow,
} from "./mimi-conversation";
import { MimiAvatar, MimiByline } from "./MimiAvatar";
import { mimiTurnStarts, readMimiAppearance } from "./mimi-avatar";
import { colors, ui } from "./theme";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import type { WorkbenchApi } from "./workbench-api";
import { ReadStatus } from "./ReadStatus";
import { MimiNoticesPane, NOTE_COLORS, useNoticesSeen } from "./MimiNotices";
import { transcriptPaint, useInvertedChatScroll } from "./inverted-chat-scroll";
import { HostAccessLost } from "./display-state";
import { useMimiChat, type MimiChatFeed, type MimiChatPushes } from "./useMimiChat";

/**
 * Show owner and Mimi messages in log order, plus pending phone messages.
 * Select her Session for live reply state and scoped images.
 */
function MimiChat({
  api,
  app,
  chat,
  visible,
  identityReady,
  appearance,
  beginAppearanceRead,
  onSession,
  draft,
  edit,
  onPicker,
  onActivity,
}: {
  api: WorkbenchApi;
  app: RemoteApp;
  chat: MimiChatFeed;
  visible: boolean;
  identityReady: boolean;
  appearance?: string | null;
  beginAppearanceRead: () => (appearance: unknown) => void;
  onSession: (id: string | undefined) => void;
  draft: string;
  edit: (value: string) => void;
  onPicker: () => void;
  onActivity: () => void;
}) {
  const { t } = usePhoneLanguage();
  const online = app.status === "online";
  const [files, showFiles] = useState(false);
  const attachments = useMemo(
    () =>
      mimiChatRows(chat.view)
        .filter((entry) => visibleMimiMessage(entry) && entry.attachments?.length)
        .reverse(),
    [chat.view],
  );
  const [mimiSession, setMimiSession] = useState<string>();
  const [pending, setPending] = useState<MimiPendingInput[]>([]);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const list = useRef<FlatList<MimiPhoneRow>>(null);
  const scroll = useInvertedChatScroll();
  const [uploadSession, setUploadSession] = useState<string>();
  const [imageSession, setImageSession] = useState<string>();
  const [capabilities, setCapabilities] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, retryCapabilities] = useReducer((n: number) => n + 1, 0);
  const canAttach =
    capabilities === "ready" &&
    !!uploadSession &&
    uploadSession === chat.petSessionId &&
    !chat.denied;
  const media = useMemo(() => new MobileMessageDraft(), [api, chat.petSessionId, chat.denied]);
  const currentMedia = useRef(media);
  currentMedia.current = media;
  useEffect(() => () => media.dispose(), [media]);
  const historyImages = useMemo(() => {
    if (
      !online ||
      !visible ||
      !identityReady ||
      chat.denied ||
      !imageSession ||
      imageSession !== chat.petSessionId
    )
      return;
    return new Map(
      attachments
        .filter((entry) => entry.who === "you")
        .map((entry) => [
          entry.id,
          entry.attachments!.map(({ name, kind }, index) => ({
            name,
            ...(kind === "image" && {
              mimiImage: { sessionId: imageSession, seq: entry.seq, index },
            }),
          })),
        ]),
    );
  }, [online, visible, identityReady, chat.denied, imageSession, chat.petSessionId, attachments]);
  const previewsFor = (id: string) => media.sentPreviews.get(id) ?? historyImages?.get(id);
  const [uploadError, setUploadError] = useState<string>();
  const [, updateMedia] = useReducer((revision: number) => revision + 1, 0);
  const refreshMedia = () => {
    setUploadError(undefined);
    updateMedia();
  };
  const picker = useComposerAttachments(media, refreshMedia, !canAttach || !online || busy);
  const hasFiles = media.attachments.length > 0;
  const canSend =
    online && !chat.denied && !busy && !picker.picking && (hasFiles ? canAttach : !!draft.trim());

  // Chat history and capabilities load concurrently. If the chat rotates,
  // verify the new target before offering its attachments.
  const previousPet = useRef(chat.petSessionId);
  useEffect(() => {
    const previous = previousPet.current;
    previousPet.current = chat.petSessionId;
    if (
      chat.petSessionId &&
      chat.petSessionId !== previous &&
      mimiSession &&
      mimiSession !== chat.petSessionId
    )
      retryCapabilities();
  }, [chat.petSessionId, mimiSession]);
  useEffect(() => {
    if (!online || !visible || !identityReady || chat.denied) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const read = async () => {
      const settle = beginAppearanceRead();
      try {
        const value = await api.read<{
          sessionId?: unknown;
          appearance?: unknown;
          attachments?: unknown;
          historyImages?: unknown;
        }>("/api/v1/mobile-workbench/mimi", undefined, controller.signal);
        if (controller.signal.aborted) return;
        if (
          typeof value?.sessionId !== "string" ||
          !value.sessionId ||
          (previousPet.current && previousPet.current !== value.sessionId)
        ) {
          chat.refreshWhenIdle();
          throw Error("Mimi session not ready");
        }
        settle(readMimiAppearance(value));
        setMimiSession(value.sessionId);
        setImageSession(value.historyImages === true ? value.sessionId : undefined);
        setUploadSession(value.attachments === true ? value.sessionId : undefined);
        setCapabilities("ready");
      } catch (error) {
        if (controller.signal.aborted) return;
        setCapabilities("failed");
        // Retry only the capability GET. A send may already have reached Mimi.
        if (!(error instanceof HostAccessLost))
          timer = setTimeout(read, mimiChatRetryDelay(++failures));
      }
    };
    setCapabilities("loading");
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [
    api,
    online,
    visible,
    identityReady,
    beginAppearanceRead,
    attempt,
    chat.denied,
    chat.refreshWhenIdle,
  ]);

  useEffect(() => onSession(mimiSession), [mimiSession, onSession]);
  const { selectSession, activeSessionId, activeRoomId } = app;
  // While shown, this page owns the shared selection; selecting her Session
  // also leaves an external CLI room opened elsewhere.
  useEffect(() => {
    if (
      visible &&
      online &&
      !chat.denied &&
      mimiSession &&
      (activeRoomId || activeSessionId !== mimiSession)
    )
      selectSession(mimiSession);
  }, [visible, online, chat.denied, mimiSession, activeRoomId, activeSessionId, selectSession]);
  const showing = !!mimiSession && activeSessionId === mimiSession && !activeRoomId;
  const running = showing && (app.chat.run === "running" || app.chat.run === "waiting");

  // A message her chat shows needs no echo of its own.
  const { entries } = chat.view;
  useEffect(() => {
    setPending((previous) => {
      const next = previous.filter((input) => !entries.has(input.clientMessageId));
      return next.length === previous.length ? previous : next;
    });
  }, [entries, pending]);

  // The HTTP response acknowledges admission. A lost push must not leave the
  // phone waiting forever. Only re-read the log, never replay the POST.
  const [waiting, waitForReply] = useState<string>();
  const [delayed, setDelayed] = useState(false);
  const answered =
    !!waiting &&
    (entries.get(waiting)?.input === "merged" ||
      Array.from(entries.values()).some((row) => row.answers === waiting && row.kind === "text"));
  useEffect(() => {
    if (answered || chat.denied) waitForReply(undefined);
  }, [answered, chat.denied]);
  useEffect(() => {
    setDelayed(false);
    if (!waiting || !visible || !online || chat.denied || chat.unsupported || answered) return;
    const first = setTimeout(chat.refreshWhenIdle, 1500);
    const refresh = setInterval(chat.refreshWhenIdle, 5000);
    const hint = setTimeout(() => setDelayed(true), 20000);
    const stop = setTimeout(() => clearInterval(refresh), 120000);
    return () => {
      clearTimeout(first);
      clearInterval(refresh);
      clearTimeout(hint);
      clearTimeout(stop);
    };
  }, [waiting, visible, online, chat.denied, chat.unsupported, chat.refreshWhenIdle, answered]);

  const chronological = useMemo(
    () => mimiPhoneRows(chat.view, pending, t),
    [chat.view, pending, t],
  );
  const rows = useMemo(() => [...chronological].reverse(), [chronological]);
  const turnStarts = useMemo(() => mimiTurnStarts(mimiTurnKinds(chronological)), [chronological]);
  const loading =
    online && !chat.loaded && !chat.unsupported && !chat.denied && !chat.failed && !rows.length;

  const paging = historyPaging({ status: app.status, ...chat.paging }, loading);
  // Filtering out an entire page leaves the list the same size. FlatList may
  // never raise onEndReached again, so always leave a way to advance the cursor.
  const earlier =
    !loading && online && chat.paging.historyHasEarlier && !chat.denied ? (
      <Pressable
        accessibilityRole="button"
        style={[ui.ghostButton, { margin: 12 }]}
        onPress={paging.onEndReached}
      >
        <Text style={ui.ghostText}>{t("loadEarlierMessages")}</Text>
      </Pressable>
    ) : undefined;

  async function send() {
    const message = draft.trim();
    if (!canSend || sending.current) return;
    sending.current = true;
    setBusy(true);
    const upload =
      hasFiles && uploadSession
        ? { sessionId: uploadSession, files: media.attachments }
        : undefined;
    if (!upload) edit("");
    const clientMessageId = "mobile-" + randomUUID();
    const settle = (state: MimiPendingInput["state"], note?: string) =>
      setPending((previous) =>
        previous.map((input) =>
          input.clientMessageId === clientMessageId
            ? { ...input, state, ...(note ? { note } : {}) }
            : input,
        ),
      );
    // Keep an upload in the composer until accepted. A failed upload stays
    // editable here instead of creating a second copy in the transcript.
    setUploadError(undefined);
    if (!upload)
      setPending((previous) => [...previous, { clientMessageId, text: message, state: "sending" }]);
    list.current?.scrollToOffset({ offset: 0, animated: false });
    try {
      await api.chat(message, clientMessageId, upload);
      if (currentMedia.current !== media) return;
      if (upload) {
        // Admission and the chat push can arrive in either order. Retain only
        // display metadata here. Preview bytes stay in the bounded draft cache.
        const attachments = upload.files.map(({ file }) => ({
          name: file.name,
          mime: file.type,
          size: file.size,
        }));
        media.acceptAttachments(clientMessageId);
        edit("");
        setPending((previous) => [
          ...previous,
          { clientMessageId, text: message, state: "delivered", attachments },
        ]);
      } else settle("delivered");
      waitForReply(clientMessageId);
    } catch (cause) {
      if (currentMedia.current !== media) return;
      const note = cause instanceof Error ? cause.message : t("deliveryUnconfirmed");
      if (upload) setUploadError(note);
      else settle("failed", note);
      chat.reread();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const input = useRef<React.ComponentRef<typeof TextInput>>(null);
  const welcome = (
    <View style={styles.welcome}>
      <MimiAvatar appearance={appearance} size={56} />
      <Text style={ui.title}>{t("chatWithMimi")}</Text>
      <View style={styles.suggestions}>
        {[t("howAreMyProjectsGoing"), t("whichTasksNeedMyAttention")].map((prompt) => (
          <Pressable
            key={prompt}
            style={styles.suggestion}
            accessibilityRole="button"
            disabled={busy || hasFiles || !!draft.trim()}
            onPress={() => {
              edit(prompt);
              input.current?.focus();
            }}
          >
            <Text style={ui.ghostText}>{prompt}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
  return (
    <KeyboardAvoidingBox style={styles.pane}>
      {loading && <ReadStatus busy text={t("loadingMimiChat")} />}
      {online && !chat.unsupported && (chat.denied || chat.failed) && (
        <ReadStatus
          text={chat.denied ? t("mimiChatUnavailable") : t("mimiSyncFailed")}
          label={t("retryMimiSync")}
          retry={chat.reread}
        />
      )}
      {online && !chat.denied && !chat.unsupported && !loading && capabilities !== "ready" && (
        <ReadStatus
          text={t(capabilities === "failed" ? "mimiFilesUnavailable" : "mimiCheckingFiles")}
          busy={capabilities === "loading"}
          retry={capabilities === "failed" ? retryCapabilities : undefined}
          label={t("mimiRetryFiles")}
        />
      )}
      {chat.unsupported && (
        <Text style={[ui.muted, { padding: 12 }]} accessibilityRole="alert">
          {t("mimiUpdateRequired")}
        </Text>
      )}
      <FlatList
        {...transcriptPaint("mimi", loading)}
        ref={list}
        inverted
        maintainVisibleContentPosition={scroll.maintainVisibleContentPosition}
        onScroll={scroll.onScroll}
        scrollEventThrottle={64}
        style={{ flex: 1 }}
        data={rows}
        keyExtractor={(row) => row.id}
        renderItem={({ item: row }) => (
          <MimiRowView
            row={row}
            previews={previewsFor(row.id)}
            restore={
              draft || busy || chat.denied || hasFiles
                ? undefined
                : () => {
                    const original = pending.find(
                      (input) => input.clientMessageId === row.id && input.state === "failed",
                    );
                    if (original) {
                      setPending((inputs) => inputs.filter((input) => input !== original));
                      edit(original.text);
                      input.current?.focus();
                    }
                  }
            }
            turnStart={turnStarts.has(row.id)}
            appearance={appearance}
          />
        )}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: rows.length ? "flex-end" : "center",
          paddingTop: 8,
          paddingBottom: 12,
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        ListHeaderComponent={
          running || (waiting && !answered && online) ? (
            <View>
              <Text accessibilityLiveRegion="polite" style={[ui.muted, styles.replying]}>
                {t(running ? "mimiIsReplying" : "mimiReceived")}
              </Text>
              {waiting && delayed && (
                <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={chat.reread}>
                  <Text style={ui.ghostText}>{t("mimiRefresh")}</Text>
                </Pressable>
              )}
            </View>
          ) : undefined
        }
        {...paging}
        ListFooterComponent={paging.ListFooterComponent ?? earlier}
        ListEmptyComponent={
          !online ||
          loading ||
          chat.unsupported ||
          chat.denied ||
          chat.failed ||
          chat.paging.historyHasEarlier
            ? undefined
            : welcome
        }
      />
      {scroll.scrolledUp && (
        <LatestMessageButton
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
        />
      )}
      {!online && <Text style={styles.foot}>{t("reconnectToSendMessages")}</Text>}
      <ComposerBar
        inputRef={input}
        label={t("messageMimi")}
        placeholder={t("mimiInputHint")}
        maxLength={8000}
        text={draft}
        onEdit={edit}
        sendLabel={t("sendToMimi")}
        onSend={send}
        sending={busy}
        sendDisabled={!canSend}
        editable={!(busy && hasFiles)}
        picking={picker.picking}
        actionsDisabled={busy || picker.picking}
        actions={[
          ...(canAttach ? picker.actions : []),
          { icon: "folder", title: t("chatAttachments"), run: () => showFiles(true) },
          ...(capabilities === "failed"
            ? [{ icon: "refresh-cw" as const, title: t("mimiRetryFiles"), run: retryCapabilities }]
            : capabilities === "ready" && !canAttach
              ? [
                  {
                    icon: "message-square" as const,
                    title: t("attachFilesInAWorkSession"),
                    run: onPicker,
                  },
                ]
              : []),
          { icon: "layers", title: t("progressAndBriefings"), run: onActivity },
        ]}
      >
        {picker.preparing}
        {!!(picker.error || uploadError) && (
          <Text accessibilityRole="alert" style={{ color: colors.err }}>
            {picker.error || uploadError}
          </Text>
        )}
        <AttachmentPreviews draft={media} locked={busy} onChange={refreshMedia} />
      </ComposerBar>
      {files && visible && (
        <WorkbenchSheet
          side="full"
          title={t("chatAttachments")}
          subtitle="Mimi"
          onClose={() => showFiles(false)}
        >
          <FlatList
            contentContainerStyle={{ padding: 18, gap: 16 }}
            data={attachments}
            keyExtractor={(entry) => entry.id}
            ListHeaderComponent={
              capabilities === "ready" && !canAttach ? (
                <Text style={ui.muted}>{t("mimiTextOnly")}</Text>
              ) : undefined
            }
            ListEmptyComponent={<Text style={ui.text}>{t("noLoadedAttachments")}</Text>}
            renderItem={({ item: entry }) => (
              <View key={entry.id} style={{ gap: 8 }}>
                <Text style={ui.muted} numberOfLines={2}>
                  {entry.text || (entry.who === "you" ? t("you") : "Mimi")}
                </Text>
                <ChatAttachments
                  attachments={entry.attachments!}
                  previews={previewsFor(entry.id)}
                />
              </View>
            )}
          />
        </WorkbenchSheet>
      )}
    </KeyboardAvoidingBox>
  );
}

function MimiRowView({
  row,
  previews,
  turnStart,
  restore,
  appearance,
}: {
  row: MimiPhoneRow;
  previews?: React.ComponentProps<typeof ChatItemView>["previews"];
  turnStart: boolean;
  restore?: () => void;
  appearance?: string | null;
}) {
  const { t } = usePhoneLanguage();
  const byline = turnStart ? (
    <View style={styles.turnByline}>
      <MimiByline appearance={appearance} />
    </View>
  ) : null;
  const owner = row.who === "you";
  return (
    <View style={row.progress && styles.progress}>
      {byline}
      {row.from && (
        <Text style={[styles.note, styles.noteOwner]}>
          {t("messageSource", { source: row.from })}
        </Text>
      )}
      <ChatItemView hideBrand item={row.item} previews={previews} />
      {row.attachments && (
        <View style={styles.files}>
          <ChatAttachments attachments={row.attachments} />
        </View>
      )}
      {row.notes.map((note) => (
        <Text
          key={note.text}
          accessibilityRole={note.tone === "err" ? "alert" : undefined}
          style={[styles.note, owner && styles.noteOwner, { color: NOTE_COLORS[note.tone] }]}
        >
          {note.text}
        </Text>
      ))}
      {restore && owner && row.notes.some((note) => note.tone === "err") && (
        <Pressable accessibilityRole="button" style={styles.restore} onPress={restore}>
          <Text style={{ color: colors.link }}>{t("restoreDraft")}</Text>
        </Pressable>
      )}
    </View>
  );
}

export function MimiWorkspace({
  deviceName,
  api,
  app,
  pushes,
  visible,
  onSettings,
  onPicker,
  appearance,
  identityReady,
  beginAppearanceRead,
  showNotices,
  setShowNotices,
  onOpen,
}: {
  api: WorkbenchApi;
  app: RemoteApp;
  deviceName: string;
  /** The `mimi/chat.changed` lines this connection receives. */
  pushes: MimiChatPushes;
  visible: boolean;
  onSettings: () => void;
  onPicker: () => void;
  appearance?: string | null;
  identityReady: boolean;
  beginAppearanceRead: () => (appearance: unknown) => void;
  onOpen: (id: string) => void;
  showNotices: boolean;
  setShowNotices: (value: boolean) => void;
}) {
  const { t } = usePhoneLanguage();
  const wide = useWindowDimensions().width >= 760;
  const chat = useMimiChat(api, pushes, { online: app.status === "online", visible });
  const notices = useMemo(() => mimiNotices(chat.view, t), [chat.view, t]);
  const { unread, markSeen } = useNoticesSeen(notices);
  const [session, setSession] = useState<string>();
  const [draft, edit] = useState("");
  const focusQuestion = t("mimiFocusPrompt");
  // Opening the page reads every notice up to now, including one arriving while it is open.
  useEffect(() => {
    if (showNotices && visible) markSeen();
  }, [showNotices, visible, markSeen]);
  return (
    <View style={styles.pane}>
      <View style={[styles.pane, !showNotices && styles.hidden]}>
        <View style={wide ? styles.wide : styles.pane}>
          <MimiNoticesPane
            view={chat.view}
            petSessionId={
              visible &&
              showNotices &&
              chat.loaded &&
              !chat.failed &&
              !chat.denied &&
              session === chat.petSessionId
                ? session
                : undefined
            }
            app={app}
            onOpen={onOpen}
            onAsk={
              draft.length + focusQuestion.length + 1 <= 8000
                ? () => {
                    edit(draft ? draft + "\n" + focusQuestion : focusQuestion);
                    setShowNotices(false);
                  }
                : undefined
            }
            notices={notices}
            onBack={() => setShowNotices(false)}
          />
        </View>
      </View>
      <View style={[styles.pane, showNotices && styles.hidden]}>
        <View style={[ui.row, styles.chatHead]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("sessionsProjects")}
            style={styles.gear}
            onPress={onPicker}
          >
            <Feather name="sidebar" size={21} color={colors.text} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("mimiSettings")}
            onPress={onSettings}
            style={styles.petButton}
          >
            <MimiAvatar appearance={appearance} size={36} />
            <View style={{ flexShrink: 1, gap: 2 }}>
              <View style={[ui.row, { gap: 4 }]}>
                <Text style={styles.petName}>Mimi</Text>
                <Feather name="chevron-down" size={14} color={colors.muted} />
              </View>
              <Text style={ui.muted} numberOfLines={1}>
                {deviceName}
              </Text>
            </View>
          </Pressable>
          <Pressable
            style={styles.gear}
            accessibilityRole="button"
            accessibilityLabel={unread ? t("mimiRecentActivity") : t("recentMimiActivity")}
            onPress={() => setShowNotices(true)}
          >
            <View>
              <Feather name="bell" size={20} color={colors.text} />
              {unread && <View style={styles.unreadDot} />}
            </View>
          </Pressable>
        </View>
        <View style={wide ? styles.wide : styles.pane}>
          <ChatImageScope
            api={api}
            id={session ?? ""}
            cwd={
              visible && !showNotices && app.activeSessionId === session
                ? (app.activeCwd ?? undefined)
                : undefined
            }
          >
            <MimiChat
              appearance={appearance}
              identityReady={identityReady}
              beginAppearanceRead={beginAppearanceRead}
              onSession={setSession}
              draft={draft}
              edit={edit}
              onPicker={onPicker}
              onActivity={() => setShowNotices(true)}
              api={api}
              app={app}
              chat={chat}
              visible={visible && !showNotices}
            />
          </ChatImageScope>
        </View>
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  pane: { flex: 1, minHeight: 0, minWidth: 0 },
  hidden: { display: "none" },
  wide: { flex: 1, minHeight: 0, width: "100%", maxWidth: 760, alignSelf: "center" },
  gear: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  chatHead: {
    paddingHorizontal: 12,
    paddingVertical: 3,
    justifyContent: "space-between",
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  petButton: { ...ui.row, flexShrink: 1, gap: 9, minHeight: 44 },
  petName: { color: colors.text, fontSize: 17, fontWeight: "600" },
  unreadDot: {
    position: "absolute",
    width: 10,
    height: 10,
    borderRadius: 5,
    top: 0,
    right: 0,
    backgroundColor: colors.accent,
    borderWidth: 2,
    borderColor: colors.bg,
  },
  foot: { ...ui.muted, marginVertical: 12, paddingHorizontal: 16 },
  replying: { paddingHorizontal: 16, paddingVertical: 6 },
  welcome: { padding: 14, alignItems: "center", gap: 10 },
  suggestions: { ...ui.row, gap: 8, flexWrap: "wrap", justifyContent: "center" },
  suggestion: { ...ui.ghostButton, borderRadius: 22, minHeight: 44, backgroundColor: colors.panel },
  turnByline: { paddingHorizontal: 16, paddingTop: 8 },
  progress: { opacity: 0.86 },
  files: { paddingHorizontal: 16, paddingBottom: 4 },
  note: {
    fontSize: 13,
    color: colors.muted,
    paddingHorizontal: 16,
    marginTop: -4,
    marginBottom: 4,
  },
  noteOwner: { alignSelf: "flex-end", paddingHorizontal: 18 },
  restore: { ...ui.row, minHeight: 44, alignSelf: "flex-end", paddingHorizontal: 18 },
});
