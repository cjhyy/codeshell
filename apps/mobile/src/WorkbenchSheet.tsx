import { usePhoneLanguage } from "./phone-language";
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
  overlay,
  action,
  animationType = "fade",
  closeLabel,
  onClose,
  onBack,
  backLabel,
}: {
  title: string;
  subtitle: string;
  side: "left" | "right" | "full";
  children: ReactNode;
  overlay?: ReactNode;
  action?: ReactNode;
  animationType?: "fade" | "none";
  closeLabel?: string;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
}) {
  const { t } = usePhoneLanguage();
  const inset = useSafeAreaInsets();
  return (
    <Modal visible transparent animationType={animationType} onRequestClose={onBack ?? onClose}>
      <View style={[styles.overlay, { alignItems: side === "left" ? "flex-start" : "flex-end" }]}>
        {side !== "full" && (
          <Pressable
            accessible={false}
            aria-hidden
            onPress={onClose}
            style={StyleSheet.absoluteFill}
          />
        )}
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
                accessibilityLabel={backLabel ?? t("backDot")}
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
              <Text accessibilityRole="header" numberOfLines={2} style={styles.title}>
                {title}
              </Text>
            </View>
            {action}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={closeLabel ?? t("closePanel")}
              onPress={onClose}
              style={styles.icon}
            >
              <Feather name="x" size={20} color={colors.text} />
            </Pressable>
          </View>
          <View
            style={overlay ? styles.covered : { flex: 1 }}
            aria-hidden={!!overlay}
            pointerEvents={overlay ? "none" : "auto"}
            importantForAccessibility={overlay ? "no-hide-descendants" : "auto"}
          >
            {children}
          </View>
          {overlay}
        </View>
        <EdgeBack onBack={onBack ?? onClose} />
      </View>
    </Modal>
  );
}
const styles = StyleSheet.create({
  covered: { ...StyleSheet.absoluteFill, opacity: 0 },
  overlay: { flex: 1, backgroundColor: "rgba(6,7,17,0.64)" },
  sheet: { flex: 1, width: "94%", maxWidth: 440, backgroundColor: colors.bg },
  full: { width: "100%", maxWidth: undefined },
  heading: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 21, fontWeight: "700", color: colors.text },
  icon: {
    borderRadius: 15,
    width: 44,
    height: 44,
    justifyContent: "center",
    alignItems: "center",
  },
});
