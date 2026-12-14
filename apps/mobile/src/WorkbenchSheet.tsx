import { EdgeBack } from "./EdgeBack";
import Feather from "@expo/vector-icons/Feather";
import type { ReactNode } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { colors, ui } from "./theme";

export function WorkbenchSheet({
  title,
  subtitle,
  side,
  children,
  onClose,
  onBack,
  backLabel = "返回 Dot",
}: {
  title: string;
  subtitle: string;
  side: "left" | "right" | "full";
  children: ReactNode;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
}) {
  const inset = useSafeAreaInsets();
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onBack ?? onClose}>
      <View style={[styles.overlay, { alignItems: side === "left" ? "flex-start" : "flex-end" }]}>
        <Pressable
          accessibilityLabel="关闭面板"
          onPress={onClose}
          style={StyleSheet.absoluteFill}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            side === "full" && styles.full,
            { paddingTop: inset.top, paddingBottom: Math.max(6, inset.bottom) },
          ]}
        >
          <View style={styles.heading}>
            {onBack && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={backLabel}
                onPress={onBack}
                style={styles.icon}
              >
                <Feather name="chevron-left" size={21} color={colors.text} />
              </Pressable>
            )}
            <View style={{ flex: 1 }}>
              <Text style={ui.muted} numberOfLines={1}>
                {subtitle}
              </Text>
              <Text accessibilityRole="header" style={styles.title}>
                {title}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭面板"
              onPress={onClose}
              style={styles.icon}
            >
              <Feather name="x" size={20} color={colors.text} />
            </Pressable>
          </View>
          {children}
        </View>
        <EdgeBack onBack={onBack ?? onClose} />
      </View>
    </Modal>
  );
}
const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(6,7,17,0.64)" },
  sheet: { flex: 1, width: "90%", maxWidth: 440, backgroundColor: colors.bg },
  full: { width: "100%", maxWidth: undefined },
  heading: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 14,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 24, fontWeight: "700", color: colors.text },
  icon: {
    backgroundColor: colors.panel,
    borderRadius: 15,
    width: 44,
    height: 44,
    justifyContent: "center",
    alignItems: "center",
  },
});
