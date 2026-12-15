/**
 * Pure keyboard layout math for the phone screens. React Native's own
 * KeyboardAvoidingView compares its parent-relative frame with the keyboard's
 * screen coordinates, so any header or safe-area padding above it is missed.
 * These helpers work in window coordinates instead.
 */

/** How far a view (measured in window coordinates) extends below the keyboard top. */
export function keyboardOverlap(view: {
  windowY: number;
  height: number;
  keyboardScreenY: number | undefined;
}): number {
  const { windowY, height, keyboardScreenY } = view;
  // iOS reports screenY 0 when "Prefer Cross-Fade Transitions" is on; nothing to avoid then.
  if (keyboardScreenY === undefined || keyboardScreenY <= 0) return 0;
  if (!Number.isFinite(windowY) || !Number.isFinite(height)) return 0;
  return Math.max(0, Math.round(windowY + height - keyboardScreenY));
}

/** Bottom padding under the composer: the home-indicator inset only matters while no keyboard covers it. */
export function composerBottomPadding(bottomInset: number, keyboardVisible: boolean): number {
  const minimum = 8;
  return keyboardVisible ? minimum : Math.max(bottomInset, minimum);
}

/** Place the last menu row just above the anchor. Taller menus scroll within that space. */
export function menuPosition(
  x: number,
  y: number,
  windowWidth: number,
  windowHeight: number,
  insets: { left: number; right: number; top: number },
) {
  const margin = 10;
  const top = insets.top + margin;
  const width = Math.min(232, windowWidth - insets.left - insets.right - 2 * margin);
  return {
    width,
    left: Math.max(insets.left + margin, Math.min(x, windowWidth - insets.right - margin - width)),
    bottom: Math.max(margin, windowHeight - y + 8),
    maxHeight: Math.max(0, y - 8 - top),
  };
}
