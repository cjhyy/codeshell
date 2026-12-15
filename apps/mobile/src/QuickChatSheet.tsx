import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import {
  type ComponentRef,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Platform,
  useWindowDimensions,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useCopy } from "./ActivityUI";
import { composerInputStyle } from "./ComposerBar";
import { KeyboardAvoidingBox, useKeyboardVisible } from "./KeyboardAvoidingBox";
import { contextFor, QUESTION_LIMIT, QuickChat } from "./quick-chat";
import { colors, ui } from "./theme";
import type { WorkbenchApi } from "./workbench-api";
import { WorkbenchSheet } from "./WorkbenchSheet";

type Session = { owner: string; device: string; cwd?: string; chat: QuickChat };
export function useQuickChat(
  api: WorkbenchApi,
  owner: string | undefined,
  device: string,
  online: boolean,
  lost: boolean,
) {
  const tr = useCopy();
  // A missing capability is scoped to this authenticated connection, never its name.
  const [missing, setMissing] = useState(false);
  useLayoutEffect(() => setMissing(false), [api]);
  const [session, setSession] = useState<Session>();
  const visible = session && !lost && session.owner === owner;
  const active = online && !lost && owner && api.display.owner === owner;
  useLayoutEffect(() => {
    if (!session) return;
    const { chat, cwd } = session;
    if (!visible) {
      chat.dispose();
      setSession(undefined);
      return;
    }
    if (!active) return;
    const unsubscribe = api.onAccessLost(() => {
      chat.dispose();
      setSession(undefined);
    });
    void chat.connect((signal, body) => api.quickChat(cwd, signal, body));
    return () => {
      unsubscribe();
      chat.disconnect();
    };
  }, [api, session, visible, active]);
  useLayoutEffect(() => () => session?.chat.dispose(), [session]);
  const launch = (cwd?: string, compact = false, blocked = false) => {
    if (missing) return null;
    const enabled = active && !blocked;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={tr("快聊", "Quick chat")}
        disabled={!enabled}
        accessibilityState={{ disabled: !enabled }}
        style={[styles.launch, !compact && styles.named]}
        onPress={() => {
          if (!enabled || !owner || session) return;
          Keyboard.dismiss();
          setSession({ owner, device, cwd, chat: new QuickChat(randomUUID) });
        }}
      >
        <Feather
          name="zap"
          size={compact ? 20 : 17}
          color={enabled ? colors.accent : colors.muted}
        />
        {!compact && (
          <Text style={{ fontWeight: "600", color: enabled ? colors.accent : colors.muted }}>
            {tr("快聊", "Quick chat")}
          </Text>
        )}
      </Pressable>
    );
  };
  return {
    launch,
    panel: visible ? (
      <QuickChatSheet
        session={session}
        close={() => {
          if (session.chat.snapshot().status === "unsupported") setMissing(true);
          setSession(undefined);
        }}
      />
    ) : null,
  };
}

function QuickChatSheet({
  session: { chat, device, cwd },
  close,
}: {
  session: Session;
  close: () => void;
}) {
  const tr = useCopy();
  const state = useSyncExternalStore(chat.subscribe, chat.snapshot);
  const { draft, model, status, turns, issue, uncertain, changed } = state;
  const [dialog, setDialog] = useState<"close" | "clear" | "info">();
  const [focused, setFocused] = useState(false);
  const { height: screenHeight } = useWindowDimensions();
  const keyboard = useKeyboardVisible();
  const compact = screenHeight < 520 || keyboard;
  const [height, setHeight] = useState(44);
  const history = useRef<ComponentRef<typeof ScrollView>>(null);
  const following = useRef(true);
  const offset = useRef(0);
  const followEnd = () => {
    if (following.current && turns.length) history.current?.scrollToEnd({ animated: false });
  };
  const { problem, shortened } = contextFor(state);
  const pending = status === "sending";
  const willShorten = shortened && !!draft && !pending;
  const ready = status === "ready";
  const hasContent = !!draft || !!turns.length;
  const review = ready && (changed || uncertain);
  const disabled = !ready || !!problem || !!review || issue === "invalid";
  const ask = (kind: "clear" | "close" | "info") => {
    Keyboard.dismiss();
    setDialog(kind);
  };
  const back = () => {
    if (dialog) setDialog(undefined);
    else if (hasContent) ask("close");
    else close();
  };
  const info = tr(
    "仅发送本页的文字，不用工具，不读取原会话。关闭后手机不保留内容，也不写入会话历史。",
    "Only text from this sheet is sent. No tools or access to your original chat. Closing discards this chat on your phone. It stays out of session history.",
  );
  const cost = tr(
    "模型可能收费，不计入会话用量。",
    "Model charges may apply. This chat is excluded from session usage.",
  );
  const detail = tr(
    "电脑在内存中暂存结果用于去重，最多 10 分钟、64 条。重启、重新配对或超出容量后可能丢失。模型服务商按自身政策处理数据。",
    "The computer keeps up to 64 results in memory for up to 10 minutes to prevent duplicates. Restarting, pairing again or reaching capacity may evict them sooner. Provider data policies apply.",
  );
  const scope = cwd || tr("默认工作区", "Default workspace");
  const statusText = {
    loading: tr("正在核对模型…", "Checking model…"),
    offline: tr("连接中断，重连后核对模型", "Offline. Check the model after reconnecting."),
    unavailable: tr(
      "请先在电脑上配置可用的文本模型。",
      "Set up a text model on this computer first.",
    ),
    unsupported: tr(
      "这台电脑不支持快聊，请更新电脑端。",
      "Update the computer app to use quick chat.",
    ),
    error: tr("未能核对模型，请重新读取。", "Could not verify the model. Check again."),
    ready: "",
    sending: tr("正在等待回答…", "Waiting for a reply…"),
  }[status];
  const warning =
    issue &&
    {
      cancelled: tr("已停止等待", "Stopped waiting"),
      timeout: tr("回答超时", "Timed out"),
      failed: tr("模型未能回答", "Model failed"),
      unknown: tr("结果未知", "Result unknown"),
      interrupted: tr("请求中断", "Interrupted"),
      invalid: tr("电脑未接受，请修改内容再发", "Edit your question before sending again"),
      busy: tr("电脑正忙，请稍后再发", "Computer busy. Send again later."),
      conflict: tr("请求冲突，请重新提问", "Request conflict. Ask again."),
    }[issue];
  const caution = uncertain
    ? tr("可能已产生用量。再次提问可能重复收费。", "Usage is unknown. Asking again may cost extra.")
    : undefined;
  const validation =
    problem === "long"
      ? tr("问题过长", "Too long")
      : problem === "control"
        ? tr("请移除控制字符", "Remove control characters")
        : undefined;
  const transcript = useMemo(
    () =>
      turns.map((turn) => (
        <View key={turn.id} style={styles.turn}>
          <Text selectable style={styles.question}>
            {turn.question}
          </Text>
          <Text style={ui.muted}>{turn.model}</Text>
          <Text selectable style={ui.chatText}>
            {turn.answer}
          </Text>
          {(turn.truncated || turn.duplicate || turn.sanitized || turn.shortened) && (
            <Text style={styles.note}>
              {[
                turn.truncated && tr("回复已截断", "Reply truncated"),
                turn.sanitized && tr("已清理控制字符", "Control characters removed"),
                turn.duplicate && tr("已有结果", "Previous result"),
                turn.shortened && tr("较早的对话未发送给模型", "Earlier turns omitted"),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          )}
        </View>
      )),
    [turns, tr],
  );
  const confirmText =
    dialog === "clear" ? tr("确认清空", "Clear chat") : tr("丢弃并关闭", "Discard and close");
  return (
    <WorkbenchSheet
      animationType="none"
      title={tr("临时快聊", "Quick chat")}
      subtitle={device + " · " + (cwd || tr("默认工作区", "Default"))}
      side="full"
      onClose={back}
      closeLabel={tr("关闭快聊", "Close quick chat")}
      action={
        hasContent &&
        !dialog && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tr("清空快聊", "Clear quick chat")}
            onPress={() => ask("clear")}
            style={styles.launch}
          >
            <Feather name="trash-2" size={18} color={colors.muted} />
          </Pressable>
        )
      }
      overlay={
        dialog && (
          <ScrollView contentContainerStyle={styles.dialog}>
            {dialog === "info" ? (
              <>
                <Text style={ui.title}>{device}</Text>
                <Text style={ui.text}>{scope}</Text>
                {model && <Text style={ui.text}>{model.label}</Text>}
                <Text style={ui.text}>{info}</Text>
                <Text style={ui.text}>{cost}</Text>
                <Text style={ui.text}>{detail}</Text>
              </>
            ) : (
              <>
                <Text style={ui.title}>
                  {dialog === "clear"
                    ? tr("清空这次快聊？", "Clear this chat?")
                    : tr("离开这次快聊？", "Leave this chat?")}
                </Text>
                <Text style={ui.text}>
                  {tr(
                    "本页对话和草稿会被丢弃，无法恢复。",
                    "This chat and draft will be discarded permanently.",
                  )}
                </Text>
                {(pending || uncertain) && (
                  <Text style={styles.warn}>
                    {tr(
                      "关闭或清空会停止等待，仍可能产生用量。",
                      "This stops waiting. You may still be charged.",
                    )}
                  </Text>
                )}
              </>
            )}
            <Pressable
              accessibilityRole="button"
              onPress={() => setDialog(undefined)}
              style={ui.button}
            >
              <Text style={ui.buttonText}>
                {dialog === "info" ? tr("知道了", "Got it") : tr("继续快聊", "Keep chatting")}
              </Text>
            </Pressable>
            {dialog !== "info" && (
              <Pressable
                accessibilityRole="button"
                style={ui.ghostButton}
                onPress={() => {
                  if (dialog === "close") close();
                  else {
                    chat.clear();
                    setDialog(undefined);
                  }
                }}
              >
                <Text style={{ color: colors.err }}>{confirmText}</Text>
              </Pressable>
            )}
          </ScrollView>
        )
      }
    >
      <KeyboardAvoidingBox style={{ flex: 1 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tr("快聊说明", "About quick chat")}
          onPress={() => ask("info")}
          style={styles.model}
        >
          <Feather name="cpu" color={colors.muted} size={16} />
          <Text numberOfLines={2} style={[ui.text, { flex: 1 }]}>
            {ready || pending ? model?.label : tr("模型未确认", "Model unverified")}
          </Text>
          <Text style={ui.muted}>{tr("可能收费", "May incur fees")}</Text>
          <Feather name="info" color={colors.muted} size={16} />
        </Pressable>
        <ScrollView
          ref={history}
          contentContainerStyle={[styles.history, !turns.length && styles.empty]}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          scrollEventThrottle={64}
          onScroll={({ nativeEvent: e }) => {
            // Growing content and keyboard resizes also emit scroll events.
            // Only a move towards older text should break following.
            const top = e.contentOffset.y;
            if (e.contentSize.height - e.layoutMeasurement.height - top < 60)
              following.current = true;
            else if (top < offset.current - 1) following.current = false;
            offset.current = top;
          }}
          onContentSizeChange={followEnd}
          onLayout={followEnd}
        >
          {!turns.length && compact && !pending && !warning && !changed && (
            <Text style={[styles.note, { textAlign: "center" }]}>
              {tr(
                "不读原会话 · 不用工具 · 不计入会话用量",
                "No tools or original chat context. Excluded from session usage.",
              )}
            </Text>
          )}
          {!turns.length && !compact && (
            <View style={styles.intro}>
              <Feather name="zap" size={26} color={colors.accent} />
              <Text style={ui.title}>{tr("随手问，聊完即走", "Ask a quick question")}</Text>
              <Text style={styles.note}>{info}</Text>
              <Text style={styles.note}>{cost}</Text>
              <Pressable accessibilityRole="button" style={styles.link} onPress={() => ask("info")}>
                <Text style={{ color: colors.accent, fontSize: 14 }}>
                  {tr("电脑如何暂存结果？", "How are results retained?")}
                </Text>
              </Pressable>
            </View>
          )}
          {transcript}
        </ScrollView>
        <View style={styles.footer}>
          {(statusText || warning || changed || willShorten || validation) && (
            <ScrollView
              style={{ maxHeight: compact ? Math.min(128, screenHeight * 0.29) : 166 }}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ gap: 5 }}
            >
              {statusText && (
                <View style={ui.row}>
                  <Text accessibilityLiveRegion="polite" style={[styles.note, { flex: 1 }]}>
                    {statusText}
                  </Text>
                  {pending && (
                    <Pressable
                      accessibilityRole="button"
                      onPress={chat.cancel}
                      style={ui.ghostButton}
                    >
                      <Text style={ui.ghostText}>{tr("停止等待", "Stop waiting")}</Text>
                    </Pressable>
                  )}
                </View>
              )}
              {(warning || caution) && (
                <Text accessibilityRole="alert" style={styles.warn}>
                  {[warning, caution].filter(Boolean).join(" · ")}
                </Text>
              )}
              {changed && (
                <Text style={styles.warn}>
                  {turns.length
                    ? tr(
                        "模型配置已变更。继续会把最近的问答发给新模型。",
                        "Model changed. Continuing sends recent turns to the new model.",
                      )
                    : tr(
                        "模型配置已变更，请重新核对。",
                        "Model settings changed. Check the model again.",
                      )}
                </Text>
              )}
              {changed && ready && <Text style={ui.text}>{model?.label}</Text>}
              {review && (
                <Pressable accessibilityRole="button" onPress={chat.confirm} style={ui.ghostButton}>
                  <Text style={ui.ghostText}>
                    {changed
                      ? tr("确认新模型", "Confirm model")
                      : tr("了解，再次提问", "I understand the risk")}
                  </Text>
                </Pressable>
              )}
              {["error", "unavailable"].includes(status) && (
                <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={chat.refresh}>
                  <Text style={ui.ghostText}>{tr("重新读取", "Check again")}</Text>
                </Pressable>
              )}
              {validation && (
                <Text accessibilityRole="alert" style={styles.warn}>
                  {validation}
                </Text>
              )}
              {willShorten && (
                <Text style={styles.warn}>
                  {tr(
                    "仅发送最近能容纳的完整问答与本次问题",
                    "Only recent complete turns that fit will be sent",
                  )}
                </Text>
              )}
            </ScrollView>
          )}
          <View style={[ui.composer, focused && { borderColor: colors.accent }]}>
            <TextInput
              accessibilityLabel={tr("快聊输入框", "Quick chat question")}
              value={draft}
              editable={!pending && status !== "unsupported"}
              autoCorrect={false}
              autoComplete="off"
              spellCheck={false}
              multiline
              placeholder={tr("输入问题…", "Ask a question…")}
              placeholderTextColor={colors.muted}
              onChangeText={chat.edit}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              numberOfLines={Platform.OS === "web" ? 1 : undefined}
              onContentSizeChange={
                Platform.OS === "web"
                  ? undefined
                  : (e) => setHeight(Math.ceil(e.nativeEvent.contentSize.height))
              }
              style={[
                ui.messageInput,
                { paddingHorizontal: 10 },
                composerInputStyle(compact ? 64 : 108, draft, height),
              ]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={tr("发送快聊", "Send question")}
              disabled={disabled}
              accessibilityState={{ disabled: !!disabled }}
              onPress={() => {
                offset.current = 0;
                following.current = true;
                void chat.send();
              }}
              style={[ui.send, disabled && { backgroundColor: colors.panelAlt }]}
            >
              <Feather
                name="arrow-up"
                size={22}
                color={disabled ? colors.muted : colors.accentText}
              />
            </Pressable>
          </View>
          <View style={[ui.row, { justifyContent: "space-between" }]}>
            <Text style={ui.muted}>{tr("仅文字 · 不存入会话", "Text only · No history")}</Text>
            <Text style={validation ? styles.warn : ui.muted}>
              {[...draft].length} / {QUESTION_LIMIT}
            </Text>
          </View>
        </View>
      </KeyboardAvoidingBox>
    </WorkbenchSheet>
  );
}

const styles = StyleSheet.create({
  link: { minHeight: 44, justifyContent: "center" },
  launch: { ...ui.row, minWidth: 44, minHeight: 44, justifyContent: "center", gap: 4 },
  named: { paddingHorizontal: 10 },
  model: {
    ...ui.row,
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    minHeight: 46,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  history: { padding: 16, gap: 26 },
  empty: { flexGrow: 1, justifyContent: "center" },
  intro: {
    paddingHorizontal: 8,
    alignItems: "flex-start",
    gap: 10,
    maxWidth: 420,
    width: "100%",
    alignSelf: "center",
  },
  dialog: { padding: 20, gap: 16 },
  footer: { paddingHorizontal: 12, paddingVertical: 8, gap: 8 },
  turn: { gap: 8 },
  question: {
    ...ui.chatText,
    backgroundColor: colors.userBubble,
    borderRadius: 16,
    maxWidth: "92%",
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignSelf: "flex-end",
    marginBottom: 6,
    overflow: "hidden",
  },
  note: { ...ui.muted, fontSize: 14, lineHeight: 21 },
  warn: { ...ui.muted, color: colors.warn, lineHeight: 18 },
});
