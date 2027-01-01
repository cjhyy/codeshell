import type { BotMentionChoice } from "@codeshell/web/lib/botChats";
import { useMemberSuggestions } from "./useMemberSuggestions";
import Feather from "@expo/vector-icons/Feather";
import { useEffect, useRef, useState, type ComponentRef, type ReactNode, type Ref } from "react";
import {
  ActivityIndicator,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { composerBottomPadding, menuPosition } from "./keyboard-layout";
import { useKeyboardVisible } from "./KeyboardAvoidingBox";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

export type ComposerAction = {
  icon: keyof typeof Feather.glyphMap;
  title: string;
  label?: string;
  disabled?: boolean;
  run: () => void;
};

function PlusMenu({
  compact,
  actions,
  busy,
  disabled,
  box,
  inputHeight,
}: {
  box: React.RefObject<ComponentRef<typeof View> | null>;
  inputHeight: number;
  actions: ComposerAction[];
  compact?: boolean;
  busy?: boolean;
  disabled?: boolean;
}) {
  const { t } = usePhoneLanguage();
  const anchor = useRef<ComponentRef<typeof View>>(null);
  const overlay = useRef<ComponentRef<typeof View>>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<ReturnType<typeof menuPosition>>();
  const deferred = useRef<() => void>(undefined);
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const close = () => {
    setOpen(false);
    setPosition(undefined);
  };
  // A transparent native Modal and the root may have different status-bar origins.
  const measure = () => {
    overlay.current?.measureInWindow((ox, oy, w, h) => {
      anchor.current?.measureInWindow((x, y, aw, ah) => {
        if (!overlay.current || !w || !h || !aw || !ah) return;
        box.current?.measureInWindow((_bx, by) => {
          // On a short viewport use the space over the thumbnails before covering typed text.
          const aboveText = y - inputHeight;
          const preferred = insets.top + 30 + 48 * actions.length;
          const edge = Math.min(aboveText, Math.max(by, oy + preferred));
          if (overlay.current) setPosition(menuPosition(x - ox, edge - oy, w, h, insets));
        });
      });
    });
  };
  useEffect(() => {
    if (!open) return;
    if (disabled) return close();
    const frame = requestAnimationFrame(measure);
    const events = [
      Keyboard.addListener("keyboardDidShow", measure),
      Keyboard.addListener("keyboardDidHide", measure),
    ];
    return () => {
      cancelAnimationFrame(frame);
      events.forEach((event) => event.remove());
    };
  }, [open, disabled, width, height, insets, inputHeight, actions.length]);
  return (
    <>
      <Pressable
        ref={anchor}
        collapsable={false}
        accessibilityRole="button"
        accessibilityLabel={t("addAttachment")}
        accessibilityState={{ expanded: open, disabled, busy }}
        disabled={disabled}
        onLayout={measure}
        onPress={() => setOpen(true)}
        style={styles.control}
      >
        {busy ? (
          <ActivityIndicator color={colors.muted} accessibilityLabel={t("preparingAttachments")} />
        ) : (
          <View style={styles.plus}>
            <Feather
              name={open ? "x" : compact ? "paperclip" : "plus"}
              size={21}
              color={disabled ? colors.muted : colors.text}
            />
          </View>
        )}
      </Pressable>
      <Modal
        transparent
        visible={open}
        onRequestClose={close}
        animationType="none"
        onDismiss={() => {
          const action = deferred.current;
          deferred.current = undefined;
          action?.();
        }}
      >
        <View
          ref={overlay}
          style={styles.overlay}
          onLayout={measure}
          accessibilityViewIsModal
          onAccessibilityEscape={close}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("closeActions")}
            style={StyleSheet.absoluteFill}
            onPress={close}
          />
          {position && (
            <View style={[styles.menu, position]}>
              <ScrollView keyboardShouldPersistTaps="always" bounces={false}>
                {actions.map(({ icon, title, label, disabled, run }, index) => (
                  <Pressable
                    key={label ?? title}
                    accessibilityRole="button"
                    accessibilityLabel={label ?? title}
                    accessibilityState={{ disabled }}
                    disabled={disabled}
                    style={({ pressed }) => [
                      styles.action,
                      index > 0 && styles.divider,
                      disabled && styles.dim,
                      pressed && styles.pressed,
                    ]}
                    onPress={() => {
                      // iOS cannot present a picker while dismissing another modal.
                      if (Platform.OS === "ios") deferred.current = run;
                      close();
                      if (Platform.OS !== "ios") run();
                    }}
                  >
                    <Feather name={icon} size={19} color={colors.accent} />
                    <Text style={[ui.text, styles.fill]}>{title}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          )}
        </View>
      </Modal>
    </>
  );
}

export function composerInputStyle(limit: number, text: string, inputHeight: number) {
  if (Platform.OS !== "web")
    return { height: text ? Math.min(limit, Math.max(44, inputHeight)) : 44 };
  // RN Web forwards these CSS properties. Native measures its text content instead.
  return {
    // Keep padding outside the scrollable area, so it clips on whole lines.
    minHeight: 24,
    maxHeight: limit - 20,
    paddingVertical: 0,
    marginVertical: 10,
    fieldSizing: "content",
    outlineWidth: 0,
    outlineStyle: "solid" as const,
  };
}

/** Reserve the input and toolbar rows while cached turns are read-only. */
export function SyncingComposer({ bottomInset }: { bottomInset: number }) {
  const { t } = usePhoneLanguage();
  const keyboard = useKeyboardVisible();
  return (
    <View style={[styles.dock, { paddingBottom: composerBottomPadding(bottomInset, keyboard) }]}>
      <View style={styles.box}>
        <View style={[ui.row, { minHeight: 2 * 44, justifyContent: "center", gap: 8 }]}>
          <ActivityIndicator size="small" color={colors.muted} />
          <Text style={ui.muted}>{t("syncingWorkSession")}</Text>
        </View>
      </View>
    </View>
  );
}

export function ComposerBar({
  inputRef,
  label,
  text,
  onEdit,
  placeholder,
  editable = true,
  maxLength,
  actions,
  actionsDisabled,
  picking,
  controls,
  members,
  compact,
  children,
  onSend,
  onGuide,
  sendLabel,
  sendDisabled,
  sending,
  checking,
  onStop,
  bottomInset = 0,
}: {
  inputRef?: Ref<ComponentRef<typeof TextInput>>;
  label: string;
  text: string;
  onEdit: (value: string) => void;
  placeholder: string;
  editable?: boolean;
  maxLength?: number;
  actions?: ComposerAction[];
  actionsDisabled?: boolean;
  picking?: boolean;
  controls?: ReactNode;
  members?: BotMentionChoice;
  compact?: boolean;
  children?: ReactNode;
  onSend?: () => void;
  onGuide?: () => void;
  sendLabel: string;
  sendDisabled: boolean;
  sending?: boolean;
  checking?: boolean;
  onStop?: () => void;
  bottomInset?: number;
}) {
  const { t } = usePhoneLanguage();
  const keyboard = useKeyboardVisible();
  const { height } = useWindowDimensions();
  const box = useRef<ComponentRef<typeof View>>(null);
  const [focused, setFocused] = useState(false);
  const [inputHeight, setHeight] = useState(44);
  const [measuredHeight, measureInput] = useState(44);
  const limit = height < 520 || keyboard ? 66 : 135;
  const { suggestions, ...selection } = useMemberSuggestions(
    focused && editable ? members : undefined,
    text,
    onEdit,
  );
  const field = (
    <TextInput
      {...selection}
      ref={inputRef}
      accessibilityLabel={label}
      placeholder={placeholder}
      placeholderTextColor={colors.muted}
      editable={editable}
      maxLength={maxLength}
      multiline
      numberOfLines={Platform.OS === "web" ? 1 : undefined}
      onLayout={(e) => measureInput(e.nativeEvent.layout.height + (Platform.OS === "web" ? 20 : 0))}
      onContentSizeChange={
        Platform.OS === "web"
          ? undefined
          : (e) => setHeight(Math.ceil(e.nativeEvent.contentSize.height))
      }
      style={[styles.input, compact && styles.fill, composerInputStyle(limit, text, inputHeight)]}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      value={text}
      onChangeText={onEdit}
    />
  );
  return (
    <View style={[styles.dock, { paddingBottom: composerBottomPadding(bottomInset, keyboard) }]}>
      <View
        ref={box}
        collapsable={false}
        style={[
          styles.box,
          focused && styles.focused,
          compact && { borderRadius: 16, borderColor: focused ? colors.ok : colors.border },
        ]}
      >
        {children}
        {suggestions}
        {!compact && field}
        <View style={styles.toolbar}>
          {actions && (
            <PlusMenu
              compact={compact}
              box={box}
              inputHeight={measuredHeight}
              actions={actions}
              disabled={actionsDisabled}
              busy={picking}
            />
          )}
          {compact ? (
            <>
              {controls}
              {field}
            </>
          ) : (
            controls || <View style={styles.fill} />
          )}
          {onGuide && (
            <Pressable
              accessibilityRole="button"
              accessibilityHint={t("guideHint")}
              disabled={sendDisabled}
              onPress={onGuide}
              style={[styles.control, sendDisabled && styles.inactive]}
            >
              <Text style={ui.ghostText}>{t("guideTurn")}</Text>
            </Pressable>
          )}
          {onSend && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={sendLabel}
              accessibilityState={{ disabled: sendDisabled, busy: sending }}
              disabled={sendDisabled}
              onPress={onSend}
              style={styles.control}
            >
              <View
                style={[
                  styles.send,
                  compact && { backgroundColor: "#117d55" },
                  sendDisabled && styles.inactive,
                ]}
              >
                {sending ? (
                  <ActivityIndicator color={colors.muted} />
                ) : (
                  <Feather
                    name={checking ? "refresh-cw" : "arrow-up"}
                    size={21}
                    color={sendDisabled ? colors.muted : colors.accentText}
                  />
                )}
              </View>
            </Pressable>
          )}
          {onStop && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("stop")}
              onPress={onStop}
              style={styles.control}
            >
              <View style={[styles.send, compact && { backgroundColor: "#117d55" }]}>
                <View style={styles.square} />
              </View>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  dock: { paddingTop: 4, paddingHorizontal: 10 },
  box: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 22,
    backgroundColor: colors.panel,
    padding: 4,
  },
  focused: { borderColor: colors.accent },
  input: {
    minWidth: 0,
    paddingHorizontal: 11,
    paddingVertical: 10,
    fontSize: 16,
    lineHeight: 23,
    color: colors.text,
    textAlignVertical: "top",
    outlineWidth: 0,
  },
  toolbar: { ...ui.row, gap: 2 },
  fill: { flex: 1, minWidth: 0 },
  control: { width: 44, height: 44, justifyContent: "center", alignItems: "center" },
  plus: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.panelAlt,
    justifyContent: "center",
    alignItems: "center",
  },
  send: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: colors.primary,
    justifyContent: "center",
    alignItems: "center",
  },
  inactive: { backgroundColor: colors.panelAlt },
  square: { width: 13, height: 13, borderRadius: 3, backgroundColor: colors.accentText },
  overlay: { flex: 1, backgroundColor: "rgba(8,12,24,0.24)" },
  menu: {
    position: "absolute",
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 20,
    paddingHorizontal: 6,
    paddingVertical: 5,
    boxShadow: "0 8px 28px rgba(0,0,0,0.18)",
  },
  action: { ...ui.row, gap: 14, minHeight: 48, paddingHorizontal: 13, paddingVertical: 10 },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  dim: { opacity: 0.45 },
  pressed: { backgroundColor: colors.panelAlt, borderRadius: 12 },
});
