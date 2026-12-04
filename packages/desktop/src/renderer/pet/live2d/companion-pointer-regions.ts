import type { MimiPointerRegions } from "../../../shared/mimi-pointer-regions.js";

/** Read the layout independently of pointer events. The pose's SVG coordinate
 * system includes its animation, horizontal flip and every ancestor transform. */
export function companionPointerRegions(root: ParentNode): MimiPointerRegions {
  const regions: MimiPointerRegions = [];
  const selector =
    ".mimi-companion__body,.mimi-pose-body[data-hit],.mimi-pose-hit[data-hit],.mimi-companion__badge,.mimi-companion__handoff,.mimi-companion__menu";
  for (const el of root.querySelectorAll<HTMLElement>(selector)) {
    const css = getComputedStyle(el);
    if (css.pointerEvents === "none" || css.visibility !== "visible") continue;
    const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
    if (!width || !height) continue;
    if (el.classList.contains("mimi-pose-hit")) {
      const matrix = el.querySelector("svg")?.getScreenCTM();
      const clip = /^polygon\((.+)\)$/.exec(css.clipPath);
      if (!matrix || !clip) continue;
      const points: number[] = [];
      for (const pair of clip[1].split(",")) {
        const xy = /^\s*([\d.+-]+)%\s+([\d.+-]+)%\s*$/.exec(pair);
        if (!xy) {
          points.length = 0;
          break;
        }
        const at = new DOMPoint(Number(xy[1]), Number(xy[2])).matrixTransform(matrix);
        points.push(at.x, at.y);
      }
      if (points.length >= 6) regions.push(points);
    } else {
      const radiusValue = parseFloat(css.borderTopLeftRadius) || 0;
      const radius = Math.min(
        width / 2,
        height / 2,
        css.borderTopLeftRadius.endsWith("%")
          ? (radiusValue / 100) * Math.min(width, height)
          : radiusValue,
      );
      if (!radius) regions.push([left, top, right, top, right, bottom, left, bottom]);
      else {
        const corners = [
          [right - radius, top + radius],
          [right - radius, bottom - radius],
          [left + radius, bottom - radius],
          [left + radius, top + radius],
        ];
        const points: number[] = [];
        corners.forEach(([x, y], i) => {
          for (let step = 0; step <= 5; step++) {
            const a = ((i - 1 + step / 5) * Math.PI) / 2;
            points.push(x + radius * Math.cos(a), y + radius * Math.sin(a));
          }
        });
        regions.push(points);
      }
    }
  }
  return regions;
}
