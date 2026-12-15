import { type ComponentRef, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Keyboard,
  LayoutAnimation,
  Platform,
  View,
  type KeyboardEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { keyboardOverlap } from "./keyboard-layout";

const SHOW_EVENT = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
const HIDE_EVENT = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";

/** True while the software keyboard is (about to be) on screen. */
export function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    if (Platform.OS === "web" && typeof window !== "undefined") {
      // Mobile browsers resize the viewport instead of emitting native IME events.
      let baseline = window.innerHeight;
      let width = window.innerWidth;
      const resize = () => {
        if (width !== window.innerWidth) {
          width = window.innerWidth;
          baseline = window.innerHeight;
        }
        baseline = Math.max(window.innerHeight, baseline);
        setVisible(baseline - window.innerHeight > 140);
      };
      window.addEventListener("resize", resize);
      return () => window.removeEventListener("resize", resize);
    }
    const show = Keyboard.addListener(SHOW_EVENT, () => setVisible(true));
    const hide = Keyboard.addListener(HIDE_EVENT, () => setVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return visible;
}

/**
 * Bottom-padding keyboard avoidance measured in window coordinates.
 *
 * The view is re-measured with measureInWindow on every keyboard frame event and
 * whenever its own layout changes (for example when the tab bar below it hides),
 * so headers, notices and safe-area padding above it are always accounted for.
 * A fixed keyboardVerticalOffset would go stale when something above the parent
 * changes height, because that does not fire this view's onLayout and RN's
 * KeyboardAvoidingView never recomputes when only the offset prop changes.
 * The style must give the view a parent-determined height (flex: 1): the padding
 * is applied inside it, so a content-sized view would grow with its own padding.
 * Android keeps relying on the window's adjustResize.
 */
export function KeyboardAvoidingBox({
  style,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const keyboard = useRef<KeyboardEvent | null>(null);
  const [bottom, setBottom] = useState(0);
  const bottomRef = useRef(0);
  const ios = Platform.OS === "ios";

  const update = useCallback((animate: boolean) => {
    const event = keyboard.current;
    const apply = (next: number) => {
      if (next === bottomRef.current) return;
      bottomRef.current = next;
      if (animate && event?.duration) {
        const duration = Math.max(event.duration, 10);
        LayoutAnimation.configureNext({
          duration,
          update: { duration, type: LayoutAnimation.Types[event.easing] ?? "keyboard" },
        });
      }
      setBottom(next);
    };
    if (!event || !ref.current) {
      apply(0);
      return;
    }
    ref.current.measureInWindow((_x, windowY, _width, height) => {
      // Ignore a measurement that arrives after the keyboard already went away.
      if (keyboard.current !== event) return;
      apply(keyboardOverlap({ windowY, height, keyboardScreenY: event.endCoordinates.screenY }));
    });
  }, []);

  useEffect(() => {
    if (!ios) return;
    const change = (event: KeyboardEvent) => {
      keyboard.current = event;
      update(true);
    };
    const hide = (event: KeyboardEvent) => {
      keyboard.current = null;
      if (event.duration) {
        const duration = Math.max(event.duration, 10);
        LayoutAnimation.configureNext({
          duration,
          update: { duration, type: LayoutAnimation.Types[event.easing] ?? "keyboard" },
        });
      }
      update(false);
    };
    const subscriptions = [
      Keyboard.addListener("keyboardWillChangeFrame", change),
      Keyboard.addListener("keyboardWillHide", hide),
    ];
    return () => subscriptions.forEach((s) => s.remove());
  }, [ios, update]);

  return (
    <View
      ref={ref}
      style={[style, ios && bottom > 0 ? { paddingBottom: bottom } : null]}
      onLayout={ios ? () => update(false) : undefined}
    >
      {children}
    </View>
  );
}
