import { useRef } from "react";
import { Platform, StyleSheet, View } from "react-native";

/** Touches beginning in the content remain available to lists, editors and terminals. */
export function EdgeBack({ onBack }: { onBack: () => void }) {
  const start = useRef<{ x: number; y: number } | null>(null);
  if (Platform.OS === "web") return null;
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      {[1, -1].map((direction) => (
        <View
          key={direction}
          accessible={false}
          collapsable={false}
          style={[styles.edge, direction === 1 ? { left: 0 } : { right: 0 }]}
          onStartShouldSetResponder={() => true}
          onResponderGrant={({ nativeEvent: e }) => {
            start.current = { x: e.pageX, y: e.pageY };
          }}
          onResponderMove={({ nativeEvent: e }) => {
            if (e.touches.length !== 1) start.current = null;
          }}
          onResponderTerminate={() => {
            start.current = null;
          }}
          onResponderRelease={({ nativeEvent: e }) => {
            const from = start.current;
            start.current = null;
            if (!from) return;
            const distance = direction * (e.pageX - from.x);
            if (distance >= 48 && distance > 1.6 * Math.abs(e.pageY - from.y)) onBack();
          }}
        />
      ))}
    </View>
  );
}
const styles = StyleSheet.create({ edge: { position: "absolute", width: 20, top: 8, bottom: 12 } });
