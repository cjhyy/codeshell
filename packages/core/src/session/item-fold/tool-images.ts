import type { SessionItemOf } from "../../protocol/session-v3-items.js";
import type { ContentBlock, ToolResult } from "../../types.js";
import { sessionItemLimits } from "./limits.js";

type Image = NonNullable<SessionItemOf<"toolCall">["images"]>[number];
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Check the encoded envelope and raster signature without decoding a large
// payload in the fold. Full pixel decoding belongs to the viewing client.
function raster(data: string, type: string): type is Image["mediaType"] {
  if (
    typeof data !== "string" ||
    data.length < 24 ||
    data.length > sessionItemLimits.toolImageBytes ||
    data.length % 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
  )
    return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (padding && alphabet.indexOf(data[data.length - padding - 1]!) & (padding === 2 ? 15 : 3))
    return false;
  let header = "";
  for (let i = 0; i < 24; i += 4) {
    const bits =
      (alphabet.indexOf(data[i]!) << 18) |
      (alphabet.indexOf(data[i + 1]!) << 12) |
      (alphabet.indexOf(data[i + 2]!) << 6) |
      alphabet.indexOf(data[i + 3]!);
    header += String.fromCharCode(bits >>> 16, (bits >>> 8) & 255, bits & 255);
  }
  switch (type) {
    case "image/png":
      return header.startsWith("\x89PNG\r\n\x1a\n\0\0\0\rIHDR") && data.length >= 60;
    case "image/jpeg":
      return header.startsWith("\xff\xd8\xff");
    case "image/gif":
      return header.startsWith("GIF87a") || header.startsWith("GIF89a");
    case "image/webp":
      return header.startsWith("RIFF") && header.slice(8, 15) === "WEBPVP8";
    default:
      return false;
  }
}

/** Do not copy an image back through a second, textual display field.
 * Only compare against structured bytes, never infer an image from prose. */
export function repeatsImage(text: string, block: ContentBlock) {
  const source = block?.type === "image" ? block.source : undefined;
  return (
    source?.type === "base64" &&
    typeof source.data === "string" &&
    source.data.length >= 24 &&
    text.includes(source.data)
  );
}

// The filtered index is stable because projection and verified reads walk
// the same top-level blocks in the same immutable journal event.
function* toolImages(result: ToolResult) {
  if (
    result.withheld ||
    result.sensitive ||
    result.uiVisibility === "hidden" ||
    !Array.isArray(result.contentBlocks)
  )
    return;
  for (const block of result.contentBlocks) {
    if (block?.type !== "image" || block.source?.type !== "base64") continue;
    const { media_type: mediaType, data } = block.source;
    if (!raster(data, mediaType)) continue;
    yield { mediaType, data };
  }
}

const pageSize = sessionItemLimits.toolImages;

export function imageMetadata(result: ToolResult) {
  const images: Image[] = [];
  let imageCount = 0;
  for (const { mediaType, data } of toolImages(result)) {
    if (imageCount++ < pageSize) images.push({ mediaType, totalLength: data.length });
  }
  return imageCount ? { images, imageCount } : {};
}

// Verify the indexed prefix and total against the effective event. Retain
// only the requested page or a reference to the selected encoded block.
export function selectToolImage(
  result: ToolResult,
  first: Image[],
  total: number,
  offset: number,
  page: boolean,
) {
  const images: Image[] = [];
  let selected: string | undefined;
  let index = 0;
  for (const { mediaType, data } of toolImages(result)) {
    if (index < pageSize) {
      const expected = first[index];
      if (expected?.mediaType !== mediaType || expected.totalLength !== data.length) return;
    }
    if (page && index >= offset && images.length < pageSize)
      images.push({ mediaType, totalLength: data.length });
    if (!page && index === offset) selected = data;
    index++;
  }
  if (index !== total || first.length !== Math.min(pageSize, total) || offset >= total) return;
  return page ? images : selected;
}
