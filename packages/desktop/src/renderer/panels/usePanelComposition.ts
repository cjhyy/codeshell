import { useRef, useState } from "react";
import type { CompositionEvent, KeyboardEvent, SyntheticEvent } from "react";

// After focus leaves a text field the IME can finish on a button. Chromium
// still activates it on Enter down or Space up, even with keyCode 229.
export function guardPanelActivation(event: KeyboardEvent) {
  // An Enter press can move focus, e.g. from Review to a panel title.
  // Its auto-repeats must not activate the new target or toggle a setting twice.
  const enter = event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter";
  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  if (!composing && !(enter && event.repeat)) return;
  if (!enter && event.key !== " " && event.code !== "Space") return;
  const target = event.target;
  if (
    !(target instanceof HTMLElement) ||
    target.isContentEditable ||
    !target.matches('button,[role="menuitem"],[role="option"]')
  )
    return;
  event.preventDefault();
  event.stopPropagation();
}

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

/** Chromium can cancel a replacement by removing both the candidate and
 * the selection it replaced. Restore only that exact deletion, never a
 * committed replacement, a blur or another input's text. This helper is
 * for text fields we own. An xterm manages its own input and selection. */
export function usePanelTextComposition(restore?: (value: string) => void) {
  const ime = usePanelComposition();
  const [confirmed, setConfirmed] = useState<string>();
  const saved = useRef<{
    input: HTMLInputElement;
    value: string;
    start: number;
    end: number;
    direction: HTMLInputElement["selectionDirection"];
  } | null>(null);
  const clear = () => {
    saved.current = null;
    setConfirmed(undefined);
  };
  return {
    confirmed,
    ownsKey: ime.ownsKey,
    handlers: {
      onCompositionStartCapture(event: CompositionEvent<HTMLInputElement>) {
        ime.handlers.onCompositionStartCapture(event);
        const input = event.currentTarget;
        const {
          value,
          selectionStart: start,
          selectionEnd: end,
          selectionDirection: direction,
        } = input;
        setConfirmed(value);
        saved.current =
          start !== null && end !== null && start !== end
            ? { input, value, start, end, direction }
            : null;
      },
      onCompositionEndCapture(event: CompositionEvent<HTMLInputElement>) {
        ime.handlers.onCompositionEndCapture(event);
        const previous = saved.current;
        clear();
        if (!previous || event.data !== "" || previous.input !== event.currentTarget) return;
        const { input, value, start, end, direction } = previous;
        if (input.value !== value.slice(0, start) + value.slice(end)) return;
        input.value = value;
        input.setSelectionRange(start, end, direction ?? "none");
        restore?.(value);
      },
      onBlurCapture(event: SyntheticEvent) {
        ime.handlers.onBlurCapture(event);
        clear();
      },
    },
  };
}
