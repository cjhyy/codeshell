import type { SessionItem, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import { check, type Options } from "./protocol.js";

type Read = Options<"session-v2/items/read">;
type Detail = SessionV3Result<"session-v2/items/read">;

export function imageRequest(options: Read, item?: SessionItem) {
  const r = options.range;
  if (r?.field !== "image") return;
  check(
    options.itemIds.length === 1 &&
      !options.filePage &&
      r.path === undefined &&
      Number.isSafeInteger(r.imageIndex) &&
      r.imageIndex !== undefined &&
      r.imageIndex >= 0 &&
      Number.isSafeInteger(r.offset) &&
      r.offset >= 0 &&
      Number.isSafeInteger(r.length) &&
      r.length > 0 &&
      r.length <= 256 * 1024 &&
      item &&
      item.updatedOrdinal === r.updatedOrdinal &&
      "images" in item &&
      !item.withheld,
    "Invalid image request",
  );
  const image = item.images?.[r.imageIndex];
  check(
    image &&
      image.totalLength > 0 &&
      image.totalLength <= 16 * 1024 * 1024 &&
      r.offset <= image.totalLength &&
      ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.mediaType),
    "Invalid image",
  );
  return image;
}

// No image body is merged into the normalized store, even on the last page.
export function checkImage(options: Read, answer: Detail, current?: SessionItem) {
  const part = answer.range,
    r = options.range;
  if (r?.field !== "image") {
    check(part?.status !== "ok" || part.field !== "image", "Unexpected image");
    return;
  }
  const expected = imageRequest(options, current);
  check(expected && current && "images" in current && part, "Missing image");
  if (part.status !== "ok") return;
  const item = answer.data[0];
  const image = item && "images" in item && !item.withheld && item.images?.[r.imageIndex!];
  const through = part.offset + part.text.length;
  check(
    item &&
      "images" in item &&
      item.toolCallId === current.toolCallId &&
      item.source.agentId === current.source.agentId &&
      image &&
      image.mediaType === expected.mediaType &&
      image.totalLength === expected.totalLength &&
      part.field === "image" &&
      part.imageIndex === r.imageIndex &&
      part.updatedOrdinal === r.updatedOrdinal &&
      part.totalLength === expected.totalLength &&
      part.offset === r.offset &&
      part.text.length <= r.length &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(part.text) &&
      (!part.text.includes("=") || part.offset + part.text.indexOf("=") >= part.totalLength - 2) &&
      (part.end
        ? through === part.totalLength
        : part.text.length > 0 && through < part.totalLength),
    "Wrong image segment",
  );
}
