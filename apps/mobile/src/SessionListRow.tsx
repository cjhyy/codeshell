import { memo } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { avatarColors, avatarLabel } from "./session-avatar";
import { colors, ui } from "./theme";

export type SessionSource = "codeshell" | "codex" | "claude";
export const providerNames: Record<SessionSource, string> = {
  codeshell: "CodeShell",
  codex: "Codex",
  claude: "Claude Code",
};
const externalIcons: Record<Exclude<SessionSource, "codeshell">, number> = {
  codex: require("../assets/providers/codex.png"),
  claude: require("../assets/providers/claude-code.png"),
};

/**
 * One conversation in the phone session list: project avatar, the title with
 * the time on the right and up to two lines of the newest message underneath. A session
 * started outside CodeShell carries "外部" and its CLI's mark in the
 * bottom-right corner; CodeShell's own sessions carry nothing there, whatever
 * runs them.
 */
export const SessionListRow = memo(function SessionListRow({
  title,
  avatarKey,
  avatarName,
  preview,
  time,
  source,
  unread,
  awaitingApproval,
  selected,
  disabled,
  nested,
  onPress,
}: {
  title: string;
  /** Omit to draw the row without an avatar (project-mode groups). */
  avatarKey?: string;
  avatarName?: string;
  preview: string;
  time: string;
  source: SessionSource;
  unread?: boolean;
  awaitingApproval?: boolean;
  selected?: boolean;
  disabled?: boolean;
  nested?: boolean;
  onPress: () => void;
}) {
  const palette = avatarKey ? avatarColors(avatarKey) : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      // The name is the bare title, like the drawer rows before the redesign:
      // assistive tech and tests find a conversation by what it is called.
      accessibilityLabel={title}
      accessibilityState={{ selected: !!selected, disabled: !!disabled }}
      disabled={disabled}
      style={({ pressed }) => [
        styles.row,
        nested && styles.nested,
        selected && styles.selected,
        pressed && { backgroundColor: colors.panelAlt },
      ]}
      onPress={onPress}
    >
      {palette && (
        <View style={[styles.avatar, { backgroundColor: palette.background }]}>
          <Text style={[styles.avatarText, { color: palette.foreground }]} numberOfLines={1}>
            {avatarLabel(avatarName || title)}
          </Text>
          {unread && <View style={styles.avatarDot} />}
        </View>
      )}
      <View style={styles.body}>
        <View style={styles.line}>
          {!palette && unread && <View style={styles.dot} />}
          <Text numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          <Text style={[styles.time, unread && styles.timeUnread]}>{time}</Text>
        </View>
        <View style={styles.previewLine}>
          <Text numberOfLines={2} style={styles.preview}>
            {preview}
          </Text>
          {awaitingApproval && (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>待审批</Text>
            </View>
          )}
          {source !== "codeshell" && (
            <View style={styles.external}>
              <Text style={styles.externalText}>外部</Text>
              <Image
                source={externalIcons[source]}
                style={styles.provider}
                accessibilityIgnoresInvertColors
              />
            </View>
          )}
        </View>
      </View>
    </Pressable>
  );
});

const AVATAR = 48;
const styles = StyleSheet.create({
  row: {
    ...ui.row,
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 14,
    marginHorizontal: 6,
    borderRadius: 12,
  },
  // Same left guide as the group's "加载更多"/empty rows.
  nested: {
    marginLeft: 22,
    marginRight: 6,
    borderRadius: 0,
    borderLeftWidth: 1,
    borderLeftColor: colors.border,
    paddingLeft: 16,
  },
  selected: { backgroundColor: colors.userBubble },
  avatar: {
    width: AVATAR,
    height: AVATAR,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { fontSize: 15, fontWeight: "700", letterSpacing: 0.2 },
  avatarDot: {
    position: "absolute",
    top: -2,
    right: -2,
    width: 11,
    height: 11,
    borderRadius: 6,
    backgroundColor: colors.link,
    borderWidth: 2,
    borderColor: colors.bg,
  },
  body: { flex: 1, minWidth: 0, gap: 4 },
  line: { ...ui.row, gap: 6 },
  previewLine: { flexDirection: "row", alignItems: "flex-end", gap: 6 },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.link },
  title: { ...ui.text, flex: 1, fontSize: 16, fontWeight: "600" },
  time: { color: colors.muted, fontSize: 12 },
  timeUnread: { color: colors.link },
  preview: { flex: 1, color: colors.muted, fontSize: 14, lineHeight: 19 },
  badge: {
    borderRadius: 6,
    paddingHorizontal: 5,
    paddingVertical: 1,
    backgroundColor: "rgba(245,165,36,0.16)",
  },
  badgeText: { color: colors.warn, fontSize: 11, fontWeight: "600" },
  provider: { width: 16, height: 16 },
  external: {
    ...ui.row,
    gap: 4,
    borderRadius: 6,
    paddingLeft: 5,
    paddingRight: 2,
    paddingVertical: 1,
    backgroundColor: colors.panelAlt,
  },
  externalText: { color: colors.muted, fontSize: 11, fontWeight: "600" },
});
