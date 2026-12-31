import stringWidth from "string-width";
import { getGraphemeSegmenter } from "./intl.js";

// Split out controls so both the opening styles and their resets survive clipping.
const controls = /(\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)))/g;

/** Keep whole graphemes contained in the half-open interval of display columns. */
export default function sliceAnsi(
  text: string,
  start: number,
  end = Infinity,
  measure = stringWidth,
): string {
  if (end <= start) return "";
  let column = 0;
  let result = "";
  let visible = false;
  for (const [index, part] of text.split(controls).entries()) {
    if (index % 2) {
      result += part;
      continue;
    }
    if (column >= end) continue;
    for (const { segment } of getGraphemeSegmenter().segment(part)) {
      const next = column + measure(segment);
      if (column >= start && next <= end) {
        result += segment;
        visible = true;
      }
      column = next;
      if (column >= end) break;
    }
  }
  return visible ? result : "";
}
