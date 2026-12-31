import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { useLayoutEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { quickChatBusy, quickChatRunId } from "@cjhyy/code-shell-session-client";
import { useCopy } from "./ActivityUI";
import { composerInputStyle } from "./ComposerBar";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import {
  quickChatRead,
  type OpenQuickChat,
  type PhoneQuickChat,
  type WorkRead,
} from "./quick-chat";
import { colors, ui } from "./theme";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { WorkSessionTranscript } from "./WorkSessionTranscript";

type Options = {
  read: WorkRead;
  open: OpenQuickChat;
  device: string;
  owner?: string;
  online: boolean;
  lost: boolean;
  choose(id: string): void;
};
type Draft = { text: string; inputId?: string };
type Sheet = { owner: string; parent?: string; opened?: boolean };

export function useQuickChat({ read, open, device, owner, online, lost, choose }: Options) {
  const tr = useCopy();
  const [sheet, setSheet] = useState<Sheet>();
  const drafts = useRef(new Map<string, Draft>()).current;
  const previousOwner = useRef(owner);
  useLayoutEffect(() => {
    if (lost || (owner && owner !== previousOwner.current)) drafts.clear();
    if (owner) previousOwner.current = owner;
  }, [drafts, owner, lost]);
  const active = online && !!owner && !lost;
  const parent = sheet?.parent;
  const selected = read.selection;
  const ready = parent && selected?.sessionId === parent && selected.phase === "ready";
  // A transient disconnect removes the public owner until the next auth.ok.
  // Keep the SDK binding mounted without displaying cached child data.
  const retired =
    lost ||
    (!!owner && owner !== sheet?.owner) ||
    (sheet?.opened && active && selected?.sessionId !== parent);
  useLayoutEffect(() => {
    if (sheet && retired) setSheet(undefined);
  }, [retired, sheet]);
  const close = () => setSheet(undefined);
  const launch = (id?: string, compact = false, blocked = false) => {
    const enabled = active && !blocked;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={tr("快聊", "Quick chat")}
        accessibilityState={{ disabled: !enabled }}
        disabled={!enabled}
        style={[styles.launch, !compact && { paddingHorizontal: 10 }]}
        onPress={() => {
          if (!enabled || !owner || sheet) return;
          Keyboard.dismiss();
          setSheet({ owner, parent: id });
        }}
      >
        <Feather
          name="zap"
          size={compact ? 20 : 17}
          color={enabled ? colors.accent : colors.muted}
        />
        {!compact && <Text style={styles.link}>{tr("快聊", "Quick chat")}</Text>}
      </Pressable>
    );
  };
  const title = read.sessions.find((row) => row.sessionId === parent)?.title;
  return {
    launch,
    panel:
      sheet && !retired ? (
        <WorkbenchSheet
          title={tr("快聊", "Quick chat")}
          subtitle={[device, title].filter(Boolean).join(" · ")}
          side="full"
          onClose={close}
        >
          {parent && sheet.opened ? (
            <Conversation
              key={parent}
              drafts={drafts}
              read={read}
              open={open}
              parent={parent}
              online={active && !!ready}
            />
          ) : (
            <View style={styles.intro}>
              <Text style={ui.title}>
                {parent
                  ? tr("从这个会话开始快聊", "Start a side conversation")
                  : tr("选择主会话", "Choose a parent session")}
              </Text>
              <Text style={styles.note}>
                {tr(
                  "快聊会继承主会话当前的上下文、模型和权限。问答会临时保存在电脑上，其他获授权的设备也能打开。最后一个视图关闭后清理，内容不会写回主会话。",
                  "Quick chat uses the parent’s current context, model and permissions. Questions and replies are stored temporarily on the computer and visible to authorized devices. They are cleared when the last view closes and stay out of the parent history.",
                )}
              </Text>
              {parent ? (
                <>
                  <Text numberOfLines={2} style={ui.text}>
                    {title || parent}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    style={[ui.button, (!ready || !active) && { opacity: 0.5 }]}
                    disabled={!ready || !active}
                    onPress={() => setSheet({ ...sheet, opened: true })}
                  >
                    <Text style={ui.buttonText}>
                      {ready
                        ? tr("打开快聊", "Open quick chat")
                        : tr("请先打开已保存的会话", "Open a saved session first")}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    style={ui.ghostButton}
                    onPress={() => setSheet({ owner: sheet.owner })}
                  >
                    <Text style={ui.ghostText}>{tr("选择其他会话", "Choose another session")}</Text>
                  </Pressable>
                </>
              ) : (
                <FlatList
                  data={read.sessions}
                  keyExtractor={(row) => row.sessionId}
                  ListEmptyComponent={
                    <Text style={ui.muted}>
                      {tr(
                        "暂无可用会话，请先发送一条消息。",
                        "Send a message in a work session first.",
                      )}
                    </Text>
                  }
                  renderItem={({ item }) => (
                    <Pressable
                      accessibilityRole="button"
                      style={styles.session}
                      disabled={!active}
                      onPress={() => {
                        if (!active) return;
                        choose(item.sessionId);
                        setSheet({ owner: sheet.owner, parent: item.sessionId });
                      }}
                    >
                      <Text numberOfLines={2} style={[ui.text, { flex: 1 }]}>
                        {item.title || item.sessionId}
                      </Text>
                      <Feather name="chevron-right" size={18} color={colors.muted} />
                    </Pressable>
                  )}
                />
              )}
            </View>
          )}
        </WorkbenchSheet>
      ) : null,
  };
}

function Conversation({
  drafts,
  read,
  open,
  parent,
  online,
}: {
  drafts: Map<string, Draft>;
  read: WorkRead;
  open: OpenQuickChat;
  parent: string;
  online: boolean;
}) {
  const tr = useCopy();
  const [chat, setChat] = useState<PhoneQuickChat>();
  const [failure, setFailure] = useState<"unsupported" | "unavailable">();
  const [draft, setDraft] = useState(() => drafts.get(parent)?.text ?? "");
  const [attempt, retry] = useState(0);
  function edit(value: string) {
    if (value) drafts.set(parent, { text: value });
    else drafts.delete(parent);
    setDraft(value);
  }
  const [notice, setNotice] = useState<string>();
  const [height, setHeight] = useState(44);
  const [sending, setSending] = useState(false);
  const pending = useRef(false);
  useLayoutEffect(() => {
    setFailure(undefined);
    setChat(undefined);
    let mounted = true;
    let held: PhoneQuickChat | undefined;
    void open(parent, () => mounted)
      .then((panel) => {
        if (panel?.kind === "open") {
          if (!mounted) return panel.close();
          held = panel;
          setChat(panel);
        } else if (mounted) setFailure("unsupported");
      })
      .catch(() => {
        if (mounted) setFailure("unavailable");
      });
    return () => {
      mounted = false;
      void held?.close().catch(() => {});
    };
  }, [parent, open, attempt]);

  const transcript = online && chat ? quickChatRead(read, chat) : undefined;
  if (!online || !chat || !transcript) {
    return (
      <View style={styles.intro}>
        {online && !failure && !chat ? (
          <ActivityIndicator color={colors.accent} />
        ) : (
          <Text accessibilityRole="alert" style={styles.note}>
            {!online
              ? tr("正在等待主会话重新连接…", "Waiting for the parent to reconnect…")
              : failure === "unsupported"
                ? tr(
                    "当前会话或电脑版本暂不支持快聊。",
                    "Quick chat is unavailable for this session or Host version.",
                  )
                : tr(
                    "暂时无法接入快聊。",
                    "Quick chat is temporarily unavailable.",
                  )}
          </Text>
        )}
        {online && failure !== "unsupported" && (failure || chat) && (
          <Pressable
            accessibilityRole="button"
            style={ui.button}
            onPress={() => retry((n) => n + 1)}
          >
            <Text style={ui.buttonText}>{tr("重试", "Retry")}</Text>
          </Pressable>
        )}
      </View>
    );
  }
  const run = quickChatRunId(chat.view);
  const busy = quickChatBusy(chat.view);
  const disabled = sending || (!run && (busy || !draft.trim()));
  async function act(panel: PhoneQuickChat) {
    if (disabled || pending.current || !panel.current()) return;
    pending.current = true;
    setSending(true);
    setNotice(undefined);
    try {
      if (run) {
        const result = await panel.stop(run);
        if (!result.stopped)
          setNotice(tr("这一轮已结束或无法停止。", "This turn ended or could not be stopped."));
        return;
      }
      const inputId = drafts.get(parent)?.inputId ?? randomUUID();
      drafts.set(parent, { text: draft, inputId });
      const { receipt } = await panel.submit(inputId, draft);
      if (drafts.get(parent)?.inputId !== inputId) return;
      if (receipt.status === "rejected") {
        drafts.set(parent, { text: draft });
        setNotice(receipt.message);
        return;
      }
      if (receipt.status === "accepted") edit("");
      if (receipt.status !== "accepted")
        setNotice(
          tr(
            "尚未确认送达，请先核对快聊记录。",
            "Delivery unconfirmed. Check quick chat before sending again.",
          ),
        );
    } catch {
      setNotice(
        run
          ? tr("未确认停止，请核对本轮状态。", "Stop unconfirmed. Check the turn status.")
          : tr(
              "未确认送达，消息不会自动重发。",
              "Delivery unconfirmed. This message won’t be resent automatically.",
            ),
      );
    } finally {
      pending.current = false;
      setSending(false);
    }
  }
  return (
    <KeyboardAvoidingBox style={{ flex: 1 }}>
      <WorkSessionTranscript read={transcript} selection={transcript.selection} />
      <View style={styles.footer}>
        {notice && (
          <Text accessibilityRole="alert" style={styles.warn}>
            {notice}
          </Text>
        )}
        <View style={ui.composer}>
          <TextInput
            multiline
            value={draft}
            onChangeText={edit}
            editable={!sending}
            placeholder={tr("输入问题…", "Ask a question…")}
            placeholderTextColor={colors.muted}
            numberOfLines={Platform.OS === "web" ? 1 : undefined}
            maxLength={4000}
            onContentSizeChange={(event) =>
              setHeight(Math.ceil(event.nativeEvent.contentSize.height))
            }
            style={[
              ui.messageInput,
              { paddingHorizontal: 10 },
              composerInputStyle(108, draft, height),
            ]}
          />
          <Pressable
            accessibilityRole="button"
            disabled={disabled}
            accessibilityLabel={
              run ? tr("停止快聊", "Stop quick chat") : tr("发送快聊", "Send question")
            }
            onPress={() => void act(chat)}
            style={[ui.send, disabled && { backgroundColor: colors.panelAlt }]}
          >
            <Feather
              name={run ? "square" : "arrow-up"}
              size={22}
              color={disabled ? colors.muted : colors.accentText}
            />
          </Pressable>
        </View>
        <Text style={ui.muted}>
          {tr(
            "仅文字 · 受权设备可见 · 可能收费",
            "Text only · Shared with authorized devices · Usage charges may apply",
          )}
        </Text>
      </View>
    </KeyboardAvoidingBox>
  );
}

const styles = StyleSheet.create({
  launch: { ...ui.row, minWidth: 44, minHeight: 44, justifyContent: "center", gap: 4 },
  link: { fontWeight: "600", color: colors.accent },
  intro: { flex: 1, gap: 14, padding: 18 },
  session: {
    ...ui.row,
    paddingVertical: 14,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  note: { ...ui.muted, fontSize: 14, lineHeight: 21 },
  footer: { paddingHorizontal: 12, paddingVertical: 8, gap: 8 },
  warn: { ...ui.muted, color: colors.warn, lineHeight: 18 },
});
