/** Closed hit polygons in viewport CSS pixels. Each pair is x,y. */
export type MimiPointerRegions = number[][];

export function validPointerRegions(value: unknown): value is MimiPointerRegions {
  if (!Array.isArray(value) || value.length > 16) return false;
  return value.every((points) => {
    if (!Array.isArray(points) || points.length < 6 || points.length > 1024 || points.length % 2)
      return false;
    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity;
    for (let i = 0; i < points.length; i += 2) {
      const x = points[i],
        y = points[i + 1];
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        Math.abs(x) > 100000 ||
        Math.abs(y) > 100000
      )
        return false;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    return right > left && bottom > top && right - left <= 2048 && bottom - top <= 2048;
  });
}

export function hitsMimiRegion(regions: MimiPointerRegions, x: number, y: number): boolean {
  return regions.some((points) => {
    let inside = false;
    for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
      const ax = points[i],
        ay = points[i + 1],
        bx = points[j],
        by = points[j + 1];
      if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
    }
    return inside;
  });
}
