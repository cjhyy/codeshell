import { companionSize, companionWidth } from "../../shared/mimi-companion.js";

export interface CompanionDisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Point = { x: number; y: number };

/** An unchanged-size window moves all its controls together. After a resize
 * the layout may have reflowed and only a newly observed control can place Mimi. */
export function windowTranslation(
  from?: CompanionDisplayBounds,
  to?: CompanionDisplayBounds,
): Point | undefined {
  if (!from || !to) return { x: 0, y: 0 };
  if (from.width !== to.width || from.height !== to.height) return undefined;
  return { x: to.x - from.x, y: to.y - from.y };
}

export function translatedPoint<T extends Point>(
  value: T | undefined,
  delta: Point | undefined,
): T | undefined {
  if (!value || !delta) return undefined;
  if (!delta.x && !delta.y) return value;
  return { ...value, x: value.x + delta.x, y: value.y + delta.y };
}

/** The steps of a batch go along with their window; those in another stay. */
export function translatedSteps<
  T extends { target?: Point; avoidRect?: Point; drop?: Point; elsewhere?: true },
>(steps: T[], delta: Point | undefined): T[] {
  return steps.map((step) =>
    step.elsewhere
      ? step
      : {
          ...step,
          target: translatedPoint(step.target, delta),
          avoidRect: translatedPoint(step.avoidRect, delta),
          ...(step.drop ? { drop: translatedPoint(step.drop, delta) } : {}),
        },
  );
}

/** `distance` to the side of `from`, within the display: she turns round when
 * there is no room that way, and goes as far as there is on a narrow one. */
export function roamedAnchor(
  area: CompanionDisplayBounds,
  width: number,
  from: Point,
  distance: number,
): Point {
  const least = area.x + 12;
  const most = Math.max(least, area.x + area.width - width - 12);
  const fits = (x: number) => x >= least && x <= most;
  const x = fits(from.x + distance) ? from.x + distance : from.x - distance;
  return { x: Math.round(Math.max(least, Math.min(most, x))), y: from.y };
}

/** CUA native AX bounds are global desktop logical points, not screenshot pixels. */
export function companionPlacement(
  display: CompanionDisplayBounds,
  size: number,
  target?: { x: number; y: number },
  avoidRect?: CompanionDisplayBounds,
): {
  position: { x: number; y: number };
  target?: { x: number; y: number };
  obstructed?: boolean;
} {
  const height = companionSize(size);
  const width = companionWidth(height);
  const local = target ? { x: target.x - display.x, y: target.y - display.y } : undefined;
  const clamp = (value: number, max: number) => Math.max(12, Math.min(Math.max(12, max), value));
  // Keep the character beside the target. The actor never covers the input point.
  const left = local
    ? local.x >= width + 40
      ? local.x - width - 24
      : local.x + 24
    : display.width - width - 24;
  const position = {
    x: clamp(left, display.width - width - 12),
    y: clamp(
      local ? local.y - height * 0.42 : display.height - height - 32,
      display.height - height - 32,
    ),
  };
  if (local && avoidRect) {
    const box = {
      x: avoidRect.x - display.x,
      y: avoidRect.y - display.y,
      width: avoidRect.width,
      height: avoidRect.height,
    };
    const gap = 24;
    const candidates = [
      { x: box.x - width - gap, y: position.y },
      { x: box.x + box.width + gap, y: position.y },
      { x: clamp(local.x - width / 2, display.width - width - 12), y: box.y + box.height + gap },
      { x: clamp(local.x - width / 2, display.width - width - 12), y: box.y - height - gap },
    ];
    const safe = candidates.find(
      (point) =>
        point.x >= 12 &&
        point.y >= 12 &&
        point.x + width <= display.width - 12 &&
        point.y + height <= display.height - 12 &&
        (point.x + width + gap <= box.x ||
          point.x >= box.x + box.width + gap ||
          point.y + height + gap <= box.y ||
          point.y >= box.y + box.height + gap),
    );
    // A full-screen editable surface can leave no free area. Temporarily hide
    // an automatically placed character rather than obscure its input.
    return { position: safe ?? position, target: local, ...(!safe ? { obstructed: true } : {}) };
  }
  return {
    position,
    ...(local ? { target: local } : {}),
  };
}
