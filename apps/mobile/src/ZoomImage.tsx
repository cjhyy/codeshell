import Feather from "@expo/vector-icons/Feather";
import { useRef, useState } from "react";
import {
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
} from "react-native";
import { fit, zoomImage, type Box, type Point, type Transform } from "./image-zoom";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

const center = { x: 0, y: 0 };

export function ZoomImage({
  name,
  uri,
  onError,
  onLoad,
}: {
  name: string;
  uri: string;
  onError(): void;
  onLoad(): void;
}) {
  const { t } = usePhoneLanguage();
  const [transform, render] = useState(fit);
  const current = useRef(fit);
  const frame = useRef({ width: 0, height: 0 });
  const source = useRef<Box | undefined>(undefined);
  const gesture = useRef<{ anchor: Point; distance: number; start: Transform } | undefined>(
    undefined,
  );
  const update = (next: Transform) => {
    current.current = next;
    render(next);
  };
  const zoom = (scale: number) =>
    update(zoomImage(current.current, center, center, scale, frame.current, source.current));
  const touch = ({ nativeEvent: e }: GestureResponderEvent) => {
    const [a, b] = e.touches;
    if (!a) {
      gesture.current = undefined;
      return;
    }
    const dx = b ? b.pageX - a.pageX : 0;
    const dy = b ? b.pageY - a.pageY : 0;
    const distance = b ? Math.max(1, Math.hypot(dx, dy)) : 0;
    const point = {
      x: a.pageX + dx / 2 - (e.pageX - e.locationX) - frame.current.width / 2,
      y: a.pageY + dy / 2 - (e.pageY - e.locationY) - frame.current.height / 2,
    };
    const g = gesture.current;
    if (!g || !!distance !== !!g.distance) {
      gesture.current = { anchor: point, distance, start: current.current };
      return;
    }
    const scale = g.distance ? (g.start.scale * distance) / g.distance : g.start.scale;
    update(zoomImage(g.start, g.anchor, point, scale, frame.current, source.current));
  };
  return (
    <>
      <View
        style={styles.viewport}
        onLayout={({ nativeEvent }) => {
          frame.current = nativeEvent.layout;
          gesture.current = undefined;
          update(fit);
        }}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderGrant={touch}
        onResponderStart={touch}
        onResponderMove={touch}
        onResponderEnd={touch}
        onResponderRelease={() => {
          gesture.current = undefined;
        }}
        onResponderTerminate={() => {
          gesture.current = undefined;
        }}
      >
        <Image
          accessibilityLabel={name}
          accessible
          pointerEvents="none"
          source={{ uri }}
          resizeMode="contain"
          resizeMethod="scale"
          onLoad={({ nativeEvent }) => {
            source.current = nativeEvent.source;
            onLoad();
          }}
          onError={onError}
          style={[
            StyleSheet.absoluteFill,
            {
              transform: [
                { translateX: transform.x },
                { translateY: transform.y },
                { scale: transform.scale },
              ],
            },
          ]}
        />
      </View>
      <View style={[ui.row, { justifyContent: "center", gap: 8 }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("zoomPhotoOut")}
          style={styles.control}
          disabled={transform.scale === 1}
          onPress={() => zoom(transform.scale / 1.6)}
        >
          <Feather
            name="minus"
            size={20}
            color={transform.scale === 1 ? colors.muted : colors.text}
          />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("fitPhoto")}
          style={[styles.control, { minWidth: 76 }]}
          onPress={() => update(fit)}
        >
          <Text style={ui.text}>{Math.round(transform.scale * 100)}%</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("zoomPhotoIn")}
          style={styles.control}
          disabled={transform.scale === 8}
          onPress={() => zoom(transform.scale * 1.6)}
        >
          <Feather
            name="plus"
            size={20}
            color={transform.scale === 8 ? colors.muted : colors.text}
          />
        </Pressable>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1, overflow: "hidden", ...(Platform.OS === "web" && { touchAction: "none" }) },
  control: { minWidth: 48, height: 48, alignItems: "center", justifyContent: "center" },
});
