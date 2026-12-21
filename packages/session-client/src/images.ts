import type {
  SessionItem,
  SessionItemOf,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { check, type Options } from "./protocol.js";

type Read = Options<"session-v2/items/read">;
type Detail = SessionV3Result<"session-v2/items/read">;
type Image = NonNullable<SessionItemOf<"toolCall">["images"]>[number];
/** An item that can carry tool images. Named so declarations do not inline it. */
type Imaged = Extract<SessionItem, { images?: unknown }>;
const pageSize = 12;
function validLength(n: number) {
  return Number.isSafeInteger(n) && n > 0 && n <= 16 * 1024 * 1024 && n % 4 === 0;
}
function validImage(image: Image) {
  return (
    image &&
    Object.keys(image).length === 2 &&
    validLength(image.totalLength) &&
    ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.mediaType)
  );
}

export function imageRequest(
  options: Read,
  item?: SessionItem,
): { item: Imaged; images: Image[]; total: number } | undefined {
  const { range: r, imagePage: page } = options;
  if (!page && r?.field !== "image") return;
  check(
    options.itemIds.length === 1 &&
      !options.filePage &&
      item &&
      "images" in item &&
      !item.withheld &&
      !!item.toolCallId &&
      item.updatedOrdinal === (page ?? r)?.updatedOrdinal &&
      Number.isSafeInteger(item.updatedOrdinal) &&
      item.updatedOrdinal > 0 &&
      item.imageCount &&
      Number.isSafeInteger(item.imageCount) &&
      item.images?.length === Math.min(pageSize, item.imageCount) &&
      item.images.every(validImage),
    "Invalid image item",
  );
  if (page) {
    check(
      !r &&
        Object.keys(page).length === 2 &&
        Number.isSafeInteger(page.offset) &&
        page.offset > 0 &&
        page.offset % pageSize === 0 &&
        page.offset < item.imageCount,
      "Invalid image page",
    );
  } else {
    check(
      r &&
        r.path === undefined &&
        Number.isSafeInteger(r.imageIndex) &&
        r.imageIndex !== undefined &&
        r.imageIndex >= 0 &&
        r.imageIndex < item.imageCount &&
        Number.isSafeInteger(r.offset) &&
        r.offset >= 0 &&
        r.offset <= (item.images[r.imageIndex]?.totalLength ?? 16 * 1024 * 1024) &&
        Number.isSafeInteger(r.length) &&
        r.length > 0 &&
        r.length <= 256 * 1024,
      "Invalid image range",
    );
  }
  return { item, images: item.images, total: item.imageCount };
}

// Continuations belong only to the reader. Never replace the normalized
// prefix, even when moving back from the last page.
export function checkImage(options: Read, answer: Detail, current?: SessionItem): void {
  const { range: r, imagePage: page } = options;
  const { range: part, imagePage: returned } = answer;
  const expected = imageRequest(options, current);
  if (!expected) {
    check(!returned && (part?.status !== "ok" || part.field !== "image"), "Unexpected image");
    return;
  }
  const item = answer.data[0];
  check(!!page === !!returned && !!r === !!part, "Missing image detail");
  const detail = returned ?? part;
  check(
    detail && ["ok", "missing", "archived", "withheld"].includes(detail.status),
    "Invalid image status",
  );
  if (!item) {
    check(
      detail.status === "missing" &&
        answer.missing.length === 1 &&
        answer.missing[0] === options.itemIds[0],
      "Wrong missing item",
    );
    return;
  }
  check(
    "images" in item &&
      !item.withheld &&
      item.toolCallId === expected.item.toolCallId &&
      item.source.agentId === expected.item.source.agentId &&
      item.imageCount === expected.total &&
      item.images?.length === expected.images.length &&
      item.images.every(
        (image, i) =>
          validImage(image) &&
          image.mediaType === expected.images[i]!.mediaType &&
          image.totalLength === expected.images[i]!.totalLength,
      ),
    "Wrong image prefix",
  );
  if (detail.status !== "ok") {
    check(
      detail.status === "archived" && Object.keys(detail).length === 1,
      "Invalid unavailable image",
    );
    return;
  }
  if (page) {
    check(
      returned?.status === "ok" &&
        Object.keys(returned).length === 4 &&
        returned.updatedOrdinal === page.updatedOrdinal &&
        returned.offset === page.offset &&
        Array.isArray(returned.images) &&
        returned.images.length === Math.min(pageSize, expected.total - page.offset) &&
        returned.images.every(validImage),
      "Wrong image page",
    );
    return;
  }
  check(
    r && part?.status === "ok" && typeof part.text === "string" && typeof part.end === "boolean",
    "Missing image",
  );
  const first = expected.images[r.imageIndex!];
  const through = part.offset + part.text.length;
  check(
    part.field === "image" &&
      part.imageIndex === r.imageIndex &&
      part.updatedOrdinal === r.updatedOrdinal &&
      validLength(part.totalLength) &&
      (!first || first.totalLength === part.totalLength) &&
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
