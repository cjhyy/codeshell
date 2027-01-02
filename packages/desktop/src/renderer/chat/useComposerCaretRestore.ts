import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

interface PendingRestore {
  frame: number;
  dispose: () => void;
  expectedDraft?: string;
  inline?: { field: HTMLTextAreaElement; at: number };
}

export function useComposerCaretRestore(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  draft: string,
  scope: string,
) {
  const pending = useRef<PendingRestore | null>(null);
  const cancelCaretRestore = useCallback(() => {
    const previous = pending.current;
    if (!previous) return;
    pending.current = null;
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(previous.frame);
    previous.dispose();
  }, []);

  useLayoutEffect(() => cancelCaretRestore, [scope, cancelCaretRestore]);
  useLayoutEffect(() => {
    const restore = pending.current;
    if (restore?.expectedDraft === undefined) return;
    if (restore.expectedDraft !== draft) return cancelCaretRestore();
    // A controlled textarea resets its caret to the end when React commits
    // the replacement. A fast beforeinput can arrive before the next frame.
    // Restore the insertion point now, without transferring focus.
    if (restore.inline) {
      const { field, at } = restore.inline;
      if (
        textareaRef.current === field &&
        field.isConnected &&
        field.ownerDocument.activeElement === field &&
        field.value === draft
      ) {
        field.setSelectionRange(at, at);
      }
    }
  }, [draft, cancelCaretRestore, textareaRef]);

  const restoreCaret = useCallback(
    (position: number | "end", expectedDraft?: string) => {
      cancelCaretRestore();
      const textarea = textareaRef.current;
      if (!textarea) return;
      const document = textarea.ownerDocument;
      const window = document.defaultView;
      const onFocus = (event: FocusEvent) => {
        if (event.target !== textarea) cancelCaretRestore();
      };
      const events = ["keydown", "beforeinput", "pointerdown"] as const;
      const restore: PendingRestore = {
        frame: 0,
        expectedDraft,
        inline:
          typeof position === "number" &&
          expectedDraft !== undefined &&
          position < expectedDraft.length &&
          document.activeElement === textarea
            ? { field: textarea, at: position }
            : undefined,
        dispose: () => {
          for (const event of events) document.removeEventListener(event, cancelCaretRestore, true);
          document.removeEventListener("focusin", onFocus, true);
          textarea.removeEventListener("blur", cancelCaretRestore);
          window?.removeEventListener("blur", cancelCaretRestore);
        },
      };
      // A pick's own mousedown/keydown has already run. Any later interaction
      // owns the selection and focus, even before React commits another draft.
      for (const event of events) document.addEventListener(event, cancelCaretRestore, true);
      document.addEventListener("focusin", onFocus, true);
      textarea.addEventListener("blur", cancelCaretRestore);
      window?.addEventListener("blur", cancelCaretRestore);
      pending.current = restore;
      restore.frame = requestAnimationFrame(() => {
        // Keep this guard even after cancelAnimationFrame: a superseded callback
        // must never act on a newer composer or steal an intentional selection.
        if (pending.current !== restore) return;
        pending.current = null;
        restore.dispose();
        if (
          textareaRef.current !== textarea ||
          !textarea.isConnected ||
          (expectedDraft !== undefined && textarea.value !== expectedDraft)
        )
          return;
        // Native text replacement can select the draft without any key or
        // pointer event. Keep that range until the following beforeinput.
        if (textarea.selectionStart !== textarea.selectionEnd) return;
        const caret = position === "end" ? textarea.value.length : position;
        textarea.focus();
        if (textarea.selectionStart !== caret || textarea.selectionEnd !== caret) {
          textarea.setSelectionRange(caret, caret);
        }
      });
    },
    [textareaRef, cancelCaretRestore],
  );

  return { cancelCaretRestore, restoreCaret };
}
