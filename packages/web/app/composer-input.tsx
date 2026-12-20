import { useWorkbenchLanguage } from "./workbench-i18n.js";
import React from "react";
import type { ChatItem } from "../src/lib/streamReducer.js";
import type { WorkbenchController } from "./workbench-types.js";

type KeyLike = {
  key: string;
  shiftKey?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  isComposing?: boolean;
};

/**
 * True while an input method (Chinese/Japanese IME) owns the Enter key. Safari
 * reports the confirming Enter with `isComposing === false` but keyCode 229, so
 * both signals are needed — the same guard Desktop's composer uses.
 */
export function isImeComposing(event: KeyLike): boolean {
  return (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}

/** Enter submits, Shift+Enter breaks the line; phones keep Enter as a newline. */
export function submitsOnEnter(event: KeyLike, narrow: boolean): boolean {
  return !narrow && event.key === "Enter" && !event.shiftKey && !isImeComposing(event);
}

/** Recall complete user text from the selected conversation into an editable draft. */
export function useComposerHistory(
  scope: string,
  items: readonly (ChatItem | import("./hub-session/rows.js").HubSessionRow)[],
  draft: string,
  setDraft: (value: string) => void,
) {
  const browsing = React.useRef<{ scope: string; entries: string[]; index: number } | null>(null);
  const reset = () => {
    browsing.current = null;
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      !["ArrowUp", "ArrowDown"].includes(event.key) ||
      isImeComposing(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    let cursor = browsing.current;
    if (cursor && (cursor.scope !== scope || cursor.entries[cursor.index] !== draft)) {
      reset();
      cursor = null;
    }
    if (!cursor) {
      if (event.key !== "ArrowUp" || draft !== "") return;
      const entries: string[] = [];
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        const text =
          item?.kind === "item" && item.item.type === "userMessage" && !item.item.text.truncated
            ? item.item.text.text
            : item?.kind === "user" && !item.textDetailRef
              ? item.text
              : undefined;
        if (text?.trim() && entries.at(-1) !== text) entries.push(text);
      }
      if (!entries.length) return;
      browsing.current = cursor = { scope, entries, index: -1 };
    }
    event.preventDefault();
    cursor.index =
      event.key === "ArrowDown"
        ? cursor.index - 1
        : Math.min(cursor.index + 1, cursor.entries.length - 1);
    if (cursor.index < 0) {
      reset();
      setDraft("");
    } else {
      setDraft(cursor.entries[cursor.index]!);
    }
  };
  return { reset, onKeyDown };
}

/** Pasted or dropped items that are real files (not plain text). */
export function transferredFiles(data: DataTransfer | null | undefined): FileList | null {
  return data?.files && data.files.length > 0 ? data.files : null;
}

/**
 * Paste and drag-and-drop attachments for the composer, matching Desktop: files
 * pasted into the textarea or dropped on the composer go through the same
 * `addFiles` path as the attach button. Plain-text paste is left alone.
 */
export function useComposerFileTransfer(
  enabled: boolean,
  addFiles: WorkbenchController["addFiles"],
) {
  const [dragging, setDragging] = React.useState(false);
  const depth = React.useRef(0);
  React.useEffect(() => {
    if (!enabled) {
      depth.current = 0;
      setDragging(false);
    }
  }, [enabled]);
  const hasFiles = (event: React.DragEvent) =>
    Array.from(event.dataTransfer?.types ?? []).includes("Files");
  return {
    dragging,
    onPaste: (event: React.ClipboardEvent) => {
      const files = enabled ? transferredFiles(event.clipboardData) : null;
      if (!files) return;
      event.preventDefault();
      void addFiles(files);
    },
    onDragEnter: (event: React.DragEvent) => {
      if (!enabled || !hasFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    onDragOver: (event: React.DragEvent) => {
      if (!enabled || !hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: () => {
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    },
    onDrop: (event: React.DragEvent) => {
      depth.current = 0;
      setDragging(false);
      const files = enabled ? transferredFiles(event.dataTransfer) : null;
      if (!files) return;
      event.preventDefault();
      void addFiles(files);
    },
  };
}

/** Connection status line; offers an immediate retry once the link is closed. */
export function ConnectionBanner({ controller }: { controller: WorkbenchController }) {
  const { translate } = useWorkbenchLanguage();
  const { connection } = controller;
  if (connection === "open") return null;
  return (
    <div className="banner" role="status">
      {controller.connectionMessage ||
        translate(connection === "connecting" ? "connectingNow" : "reconnectingNow")}
      {connection === "closed" && controller.retryConnection ? (
        <button className="ghost" onClick={() => controller.retryConnection?.()}>
          {translate("reconnectNow")}
        </button>
      ) : null}
    </div>
  );
}
