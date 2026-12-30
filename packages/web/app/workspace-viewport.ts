/**
 * Some mobile keyboards cover the layout viewport instead of resizing it.
 * Track that difference without moving the page during pinch zoom, or
 * re-rendering the transcript on each frame of the keyboard animation.
 */
export function watchWorkspaceViewport(root: HTMLDivElement | null) {
  const viewport = window.visualViewport;
  if (!root || !viewport) return;
  const restore = () => {
    delete root.dataset.keyboard;
    root.style.removeProperty("--visible-height");
    root.style.removeProperty("--visible-top");
  };
  const update = () => {
    const { height, offsetTop, scale } = viewport;
    // Ignore browser toolbar movement and keyboards already handled by dvh.
    if (scale !== 1 || height <= 0 || window.innerHeight - height < 80) {
      if (root.dataset.keyboard) restore();
      return;
    }
    const active = root.ownerDocument.activeElement;
    const field = active?.matches("textarea, input") && root.contains(active) ? active : null;
    if (!field && !root.dataset.keyboard) return;
    const nextHeight = Math.floor(height) + "px";
    const resized = nextHeight !== root.style.getPropertyValue("--visible-height");
    // If the last line was in view, follow it as the field shrinks. Preserve a
    // deliberate scroll back through the draft or a selection in the middle.
    const follow =
      resized &&
      field instanceof HTMLTextAreaElement &&
      field.selectionStart === field.value.length &&
      field.scrollHeight - field.clientHeight - field.scrollTop < 2;
    root.dataset.keyboard = height < 320 ? "short" : "open";
    root.style.setProperty("--visible-height", nextHeight);
    root.style.setProperty("--visible-top", Math.max(0, offsetTop) + "px");

    if (follow) field.scrollTop = field.scrollHeight;

    // A modal lives in the top layer and has its own scroll position.
    const dialog = field?.closest("dialog.cloud-model-dialog");
    if (field && dialog) {
      const bounds = dialog.getBoundingClientRect();
      const box = field.getBoundingClientRect();
      if (
        box.bottom > bounds.bottom - 12 ||
        box.top < bounds.top + 12 ||
        (resized && field.matches('[type="password"]'))
      ) {
        dialog.scrollTop += box.top - bounds.top - (bounds.height - box.height) / 2;
      }
    }
  };
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  window.addEventListener("resize", update);
  root.addEventListener("focusin", update);
  update();
  return () => {
    viewport.removeEventListener("resize", update);
    viewport.removeEventListener("scroll", update);
    window.removeEventListener("resize", update);
    root.removeEventListener("focusin", update);
    restore();
  };
}
