export type Point = { x: number; y: number };
export type Transform = Point & { scale: number };
export type Box = { width: number; height: number };
export const fit: Transform = { scale: 1, x: 0, y: 0 };

/** Preserve the source point under the fingers as they move and spread.
 * Anchor and focal coordinates are relative to the center of the viewport. */
export function zoomImage(
  start: Transform,
  anchor: Point,
  focal: Point,
  next: number,
  viewport: Box,
  source?: Box,
): Transform {
  const scale = Math.max(1, Math.min(8, next));
  if (scale === 1) return fit;
  const image = source?.width && source.height ? source : viewport;
  if (!image.width || !image.height) return fit;
  const factor = Math.min(viewport.width / image.width, viewport.height / image.height) * scale;
  function limit(value: number, size: number, visible: number) {
    const max = Math.max(0, (size * factor - visible) / 2);
    if (!max) return 0;
    return Math.min(max, Math.max(-max, value));
  }
  const change = scale / start.scale;
  return {
    scale,
    x: limit(focal.x + (start.x - anchor.x) * change, image.width, viewport.width),
    y: limit(focal.y + (start.y - anchor.y) * change, image.height, viewport.height),
  };
}
