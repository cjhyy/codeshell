import { useEffect, useState, type DragEvent } from "react";
import { classifyPath } from "../tool-cards/attachments";
import { CODESHELL_PATH_DND_MIME } from "./attachments";

export function useChatDrop({
  composerDisabled,
  localRuntime,
  attachDroppedImagePath,
  addLocalFilePaths,
  acceptComposerFiles,
}: {
  composerDisabled: boolean;
  localRuntime: boolean;
  attachDroppedImagePath(path: string): Promise<void>;
  addLocalFilePaths(paths: string[], origin: "file-panel"): void;
  acceptComposerFiles(files: File[], origin: "os-drop"): Promise<void>;
}) {
  const [dragOver, setDragOver] = useState(false);
  // A native file drag can leave the BrowserWindow and finish in another app.
  // Electron does not guarantee that the original element receives a drop or
  // dragend in that case, so never let the full-screen drop affordance survive
  // a window blur. dragend/drop cover drags that originate or finish here.
  useEffect(() => {
    if (!dragOver) return;
    const clearDragOver = (): void => setDragOver(false);
    window.addEventListener("blur", clearDragOver);
    window.addEventListener("dragend", clearDragOver);
    window.addEventListener("drop", clearDragOver);
    return () => {
      window.removeEventListener("blur", clearDragOver);
      window.removeEventListener("dragend", clearDragOver);
      window.removeEventListener("drop", clearDragOver);
    };
  }, [dragOver]);

  // Drop handlers live on the whole chat surface, not just the composer.
  // Users drag a screenshot into the window expecting it to "land" — having
  // to aim at a 50px-tall composer is annoying. The composer still gets a
  // visual highlight via the same `dragOver` state, but the actual catcher
  // is the chat root. We DON'T pull this up to App because then Sidebar
  // drops (e.g. dragging a project folder onto the sidebar) would silently
  // become image attachments.
  // A drag is acceptable if it's an OS file drop OR an internal file-panel
  // image drag (carries our custom path MIME — TODO 2.1).
  const dragHasAcceptable = (dt: DataTransfer | null): boolean => {
    if (composerDisabled) return false;
    if (!dt) return false;
    if (Array.from(dt.items ?? []).some((it) => it.kind === "file")) return true;
    return localRuntime && Array.from(dt.types ?? []).includes(CODESHELL_PATH_DND_MIME);
  };
  const onChatDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (dragHasAcceptable(e.dataTransfer)) {
      e.preventDefault();
      setDragOver(true);
    }
  };
  const onChatDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (dragHasAcceptable(e.dataTransfer)) {
      e.preventDefault();
    }
  };
  const onChatDragLeave = (e: DragEvent<HTMLDivElement>) => {
    // Only kill the highlight when the cursor exits the chat surface
    // entirely — sub-element transitions fire dragleave/dragenter pairs
    // that we don't want to interpret as "left, then re-entered".
    const next = e.relatedTarget as Node | null;
    if (!next || !e.currentTarget.contains(next)) setDragOver(false);
  };
  const onChatDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (composerDisabled) return;
    // Internal file-panel drag. Image → native image attachment; everything
    // else → a literal local-path reference, matching desktop/CLI semantics.
    const draggedPath = e.dataTransfer?.getData(CODESHELL_PATH_DND_MIME);
    if (draggedPath && localRuntime) {
      if (classifyPath(draggedPath) === "image") {
        void attachDroppedImagePath(draggedPath);
      } else {
        addLocalFilePaths([draggedPath], "file-panel");
      }
      return;
    }
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    void acceptComposerFiles(files, "os-drop");
  };

  return { dragOver, onChatDragEnter, onChatDragOver, onChatDragLeave, onChatDrop };
}
