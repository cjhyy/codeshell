// Bun shares the first module's exports across the mobile suite. Register the same
// native primitives for picker, remembered computers and terminal in any test order.
import { mock } from "bun:test";
import { createHash } from "node:crypto";
import React from "react";

type Props = Record<string, any>;
// The bundled portraits are images; tests only need to tell them apart.
for (const name of ["mimi", "shiro", "maki"])
  mock.module("../assets/mimi-avatars/" + name + ".png", () => ({ default: name + ".png" }));

const host =
  (tag: string) =>
  ({ children, onPress, disabled, accessibilityLabel, accessibilityRole, style, ref }: Props) =>
    React.createElement(
      tag,
      {
        ref,
        onClick: disabled ? undefined : onPress,
        disabled,
        "aria-label": accessibilityLabel,
        role: accessibilityRole,
        "data-flex": style?.flex === undefined ? undefined : String(style.flex),
      },
      children,
    );
export const alerts: Array<{ title: string; body: string; buttons: Props[] }> = [];
/** The mounted work transcript. A test lays its rows out and moves it. */
export const transcriptList: { props?: Props; content?: any; scrollTo(offset: number): void } = {
  scrollTo() {},
};
function FlatList(props: Props) {
  const { data, renderItem, keyExtractor, ListEmptyComponent, ListFooterComponent, testID } = props;
  const content = React.useRef<unknown>(null);
  React.useImperativeHandle(props.ref, () => ({
    scrollToOffset: ({ offset }: { offset: number }) => transcriptList.scrollTo(offset),
    getScrollResponder: () => ({ getInnerViewRef: () => content.current }),
  }));
  React.useLayoutEffect(() => {
    if (testID !== "work-session-transcript") return;
    transcriptList.props = props;
    transcriptList.content = content.current;
    props.onContentSizeChange?.();
  });
  return React.createElement(
    "div",
    { ref: content },
    testID === "session-home" && props.ListHeaderComponent,
    (testID === "work-session-transcript" || testID === "session-home") &&
      data?.map((item: unknown, index: number) =>
        React.createElement("div", { key: keyExtractor(item, index) }, renderItem({ item, index })),
      ),
    !data?.length && ListEmptyComponent,
    ListFooterComponent,
  );
}
const listeners = new Set<(state: string) => void>();
export const appState = {
  currentState: "active",
  emit(state: string) {
    this.currentState = state;
    listeners.forEach((listener) => listener(state));
  },
  addEventListener(_event: string, listener: (state: string) => void) {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  },
};
mock.module("react-native", () => ({
  AppState: appState,
  ActivityIndicator: host("div"),
  FlatList,
  useWindowDimensions: () => ({ width: 390, height: 780, fontScale: 1 }),
  TextInput: ({ value, onChangeText, ...props }: Props) =>
    React.createElement("input", {
      value,
      onInput: (event: any) => onChangeText?.(event.target.value),
      "aria-label": props.accessibilityLabel,
      disabled: props.editable === false,
    }),
  Keyboard: {
    dismiss: () => {},
    isVisible: () => false,
    addListener: () => ({ remove: () => {} }),
  },
  LayoutAnimation: { configureNext: () => {}, Types: {} },
  Platform: {
    OS: "ios",
    select: <T>(spec: { ios?: T; native?: T; default?: T }) =>
      "ios" in spec ? spec.ios : "native" in spec ? spec.native : spec.default,
  },
  PixelRatio: { get: () => 3 },
  View: host("div"),
  Text: host("span"),
  Pressable: host("button"),
  ScrollView: host("div"),
  Modal: host("div"),
  Linking: { openURL: async () => {} },
  KeyboardAvoidingView: host("div"),
  RefreshControl: () => null,
  Switch: host("input"),
  Image: ({ source }: Props) => React.createElement("img", { src: JSON.stringify(source) }),
  Alert: {
    alert: (title: string, body: string, buttons: Props[]) => alerts.push({ title, body, buttons }),
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Appearance: { getColorScheme: () => "dark" },
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module("expo-crypto", () => ({
  randomUUID: () => crypto.randomUUID(),
  getRandomBytes: (length: number) => crypto.getRandomValues(new Uint8Array(length)),
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: async (_: string, bytes: ArrayBuffer) =>
    new Uint8Array(createHash("sha256").update(new Uint8Array(bytes)).digest()).buffer,
}));
