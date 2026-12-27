import { useRef } from "react";
import type { KeyboardEvent, SyntheticEvent } from "react";

/** Let the input method finish choosing text before handling panel shortcuts.
 * Some confirmation keys arrive without isComposing or just report keyCode 229.
 * Scope the fallback to the focused input so a background tab can't block keys. */
export function usePanelComposition() {
  const composing = useRef<EventTarget | null>(null);
  const clear = ({ target }: SyntheticEvent) => {
    if (target === composing.current) composing.current = null;
  };
  return {
    handlers: {
      onCompositionStartCapture: ({ target }: SyntheticEvent) => {
        composing.current = target;
      },
      onCompositionEndCapture: clear,
      onBlurCapture: clear,
    },
    ownsKey: ({ nativeEvent, target }: KeyboardEvent) =>
      nativeEvent.isComposing ||
      nativeEvent.keyCode === 229 ||
      (composing.current !== null && composing.current === target),
  };
}
