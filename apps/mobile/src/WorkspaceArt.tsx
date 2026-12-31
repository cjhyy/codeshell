import Feather from "@expo/vector-icons/Feather";
import type { ReactNode } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { colors, ui } from "./theme";

// Static night rendition of the web landscape. The label stays native and scales with text size.
export function DuskBanner({ children }: { children: ReactNode }) {
  return (
    <View style={styles.banner}>
      <Image
        accessible={false}
        source={require("../assets/dusk.png")}
        resizeMode="cover"
        style={styles.sky}
      />
      {children}
    </View>
  );
}

export function Brand({
  compact = false,
  onDusk = false,
}: {
  compact?: boolean;
  onDusk?: boolean;
}) {
  return (
    <View style={[ui.row, { gap: compact ? 7 : 10 }]}>
      <View style={[styles.mark, compact && styles.small]}>
        <Feather name="terminal" size={compact ? 15 : 24} color={colors.accentText} />
      </View>
      <Text style={[styles.name, compact && styles.caption, onDusk && styles.onDusk]}>
        CodeShell
      </Text>
    </View>
  );
}

export const duskText = {
  color: "#fff",
  textShadowColor: "rgba(17,16,48,0.9)",
  textShadowRadius: 4,
  textShadowOffset: { width: 0, height: 1 },
};

const styles = StyleSheet.create({
  banner: {
    backgroundColor: "#26274d",
    overflow: "hidden",
    minHeight: 114,
    padding: 18,
    borderRadius: 20,
    justifyContent: "center",
  },
  sky: { ...StyleSheet.absoluteFill, width: undefined, height: undefined },
  mark: {
    width: 40,
    height: 40,
    borderRadius: 13,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
  },
  small: { width: 23, height: 23, borderRadius: 7 },
  name: { color: colors.text, fontSize: 22, fontWeight: "700", letterSpacing: -0.7 },
  onDusk: duskText,
  caption: { color: colors.accent, fontSize: 13, letterSpacing: 0 },
});
