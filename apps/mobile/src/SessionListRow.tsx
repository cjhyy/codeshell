import { usePhoneLanguage } from "./phone-language";
import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { avatarColors, avatarLabel } from "./session-avatar";
import { colors, ui } from "./theme";

export type SessionSource = "codeshell" | "codex" | "claude";
export const providerNames: Record<SessionSource, string> = {
  codeshell: "CodeShell",
  codex: "Codex",
  claude: "Claude Code",
};
/**
 * One conversation in the phone session list: project avatar, the title with
 * the time on the right and up to two lines of the newest message underneath. A session
 * started outside CodeShell carries "外部" and its CLI name in the
 * bottom-right corner; CodeShell's own sessions carry nothing there, whatever
 * runs them.
 */
export const SessionListRow = memo(function SessionListRow({
  title,
  avatarKey,
  avatarName,
  projectLabel,
  preview,
  time,
  source,
  unread,
  awaitingApproval,
  selected,
  disabled,
  nested,
  detailed,
  onPress,
}: {
  title: string;
  /** Omit to draw the row without an avatar (project-mode groups). */
  avatarKey?: string;
  avatarName?: string;
  projectLabel?: string;
  preview: string;
  time: string;
  source: SessionSource;
  unread?: boolean;
  awaitingApproval?: boolean;
  selected?: boolean;
  disabled?: boolean;
  nested?: boolean;
  detailed?: boolean;
  onPress: () => void;
}) {
  const { t } = usePhoneLanguage();
  const palette = avatarKey ? avatarColors(avatarKey) : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      // The name is the bare title, like the drawer rows before the redesign:
      // assistive tech and tests find a conversation by what it is called.
      accessibilityLabel={title}
      accessibilityHint={[
        unread && t("unread"),
        awaitingApproval && t("pendingBadge"),
        source === "codeshell" ? "CodeShell" : t("external") + " " + providerNames[source],
        projectLabel,
        preview,
        time,
      ]
        .filter(Boolean)
        .join("，")}
      accessibilityState={{ selected: !!selected, disabled: !!disabled }}
      disabled={disabled}
      style={({ pressed }) => [
        styles.row,
        nested && styles.nested,
        selected && styles.selected,
        disabled && { opacity: 0.68 },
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
          <Text numberOfLines={detailed ? 2 : 1} style={styles.title}>
            {title}
          </Text>
          {!detailed && <Text style={[styles.time, unread && styles.timeUnread]}>{time}</Text>}
        </View>
        {projectLabel ? (
          <>
            {!!preview && preview !== title && (
              <Text style={styles.snippet} numberOfLines={1}>
                {preview}
              </Text>
            )}
            <View style={styles.line}>
              <Text style={styles.externalText}>{providerNames[source]}</Text>
              <Text style={[styles.time, { flex: 1 }]} numberOfLines={1} ellipsizeMode="middle">
                {projectLabel}
              </Text>
              {awaitingApproval && <Text style={styles.badgeText}>{t("pendingBadge")}</Text>}
            </View>
          </>
        ) : (
          <View
            style={[
              styles.previewLine,
              awaitingApproval && source !== "codeshell" && styles.withStatus,
            ]}
          >
            <Text
              numberOfLines={2}
              style={[
                styles.preview,
                awaitingApproval && source !== "codeshell" && { flexBasis: "100%" },
              ]}
            >
              {preview}
            </Text>
            {awaitingApproval && (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{t("pendingBadge")}</Text>
              </View>
            )}
            {source !== "codeshell" && (
              <View style={styles.external}>
                <Text style={styles.externalText}>
                  {t("externalPrefix")} {providerNames[source]}
                </Text>
              </View>
            )}
          </View>
        )}
        {detailed && <Text style={styles.time}>{time}</Text>}
      </View>
    </Pressable>
  );
});

const AVATAR = 34;
const styles = StyleSheet.create({
  row: {
    ...ui.row,
    gap: 10,
    paddingHorizontal: 9,
    paddingVertical: 9,
    minHeight: 55,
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
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { fontSize: 13, fontWeight: "600", letterSpacing: 0.2 },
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
  body: { flex: 1, minWidth: 0, gap: 2 },
  line: { ...ui.row, gap: 6 },

  previewLine: { flexDirection: "row", alignItems: "flex-end", gap: 6 },
  withStatus: { flexWrap: "wrap" },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: colors.link },
  title: { ...ui.text, flex: 1, fontSize: 15, fontWeight: "600" },
  time: { color: colors.muted, fontSize: 12 },
  timeUnread: { color: colors.link },
  snippet: { color: colors.muted, fontSize: 13, lineHeight: 18 },
  preview: { flex: 1, color: colors.muted, fontSize: 14, lineHeight: 20 },
  badge: {
    borderRadius: 6,
    paddingHorizontal: 5,
    paddingVertical: 1,
    backgroundColor: "rgba(245,165,36,0.16)",
  },
  badgeText: { color: colors.warn, fontSize: 12, fontWeight: "600" },

  external: {
    ...ui.row,
    maxWidth: "60%",
    gap: 4,
    borderRadius: 6,
    paddingLeft: 5,
    paddingRight: 5,
    paddingVertical: 1,
    backgroundColor: colors.panelAlt,
  },
  externalText: { flexShrink: 1, color: colors.accent, fontSize: 12, fontWeight: "600" },
});
