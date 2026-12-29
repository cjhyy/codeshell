/**
 * Pure sizing and retry decisions for phone photo attachments. The native
 * picker code feeds these with what expo-image-manipulator actually decoded,
 * so nothing here depends on picker metadata that may be missing or zero.
 */

/**
 * Long edge photos are scaled down to. Large enough that screenshots and
 * photographed documents stay legible, small enough that a JPEG at quality
 * 0.8 normally lands well under the upload target; model vision inputs are
 * downscaled further by the providers anyway.
 */
export const PHONE_IMAGE_LONG_EDGE = 2560;

/** Pixel coverage for a 106 × 128 pt cover tile, including tall screenshots. */
export function phoneThumbnailEdge(width: number, height: number, density: number) {
  if (!(width > 0 && height > 0)) return 384;
  const scale = Math.max(106 / width, 128 / height) * Math.max(1, density);
  return Math.min(768, Math.ceil(Math.max(width, height) * scale));
}

/** Keep the picker's bytes when the Host can accept them directly. */
export function imageUploadMode(mime: string | undefined, size: number, limit: number) {
  if (mime === "image/gif") return "original";
  return mime && /^image\/(png|jpeg|webp)$/.test(mime) && size > 0 && size <= limit
    ? "original"
    : "convert";
}

/** Preferred encoded size, leaving headroom below the 10 MiB server limit. */
export const PHONE_IMAGE_TARGET_BYTES = 5 * 1024 * 1024;

export interface PhoneImageAttempt {
  longEdge: number;
  quality: number;
}

/** Tried in order until one encodes within the target. */
export const PHONE_IMAGE_ATTEMPTS: readonly PhoneImageAttempt[] = [
  { longEdge: PHONE_IMAGE_LONG_EDGE, quality: 0.8 },
  { longEdge: PHONE_IMAGE_LONG_EDGE, quality: 0.65 },
  { longEdge: 2048, quality: 0.6 },
  { longEdge: 1600, quality: 0.5 },
];

/**
 * Resize action that brings the long edge down to `longEdge`, preserving the
 * aspect ratio, or undefined when the image already fits or its dimensions are
 * unknown.
 */
export function phoneImageResize(
  width: number,
  height: number,
  longEdge: number,
): { width: number } | { height: number } | undefined {
  if (!(width > 0) || !(height > 0) || Math.max(width, height) <= longEdge) return undefined;
  return width >= height ? { width: longEdge } : { height: longEdge };
}

/** First positive, finite byte count among the candidates, otherwise 0. */
export function knownByteSize(...candidates: Array<number | null | undefined>): number {
  for (const value of candidates)
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return 0;
}

export type PhoneImageSizeProblem = "empty" | "tooLarge";

export function phoneImageSizeProblem(
  size: number,
  maxBytes: number,
): PhoneImageSizeProblem | undefined {
  if (!(size > 0)) return "empty";
  return size > maxBytes ? "tooLarge" : undefined;
}

export type PhoneImageVerdict = "accept" | "retry" | PhoneImageSizeProblem;

/**
 * What to do with the result of attempt `attempt` (0-based): keep it when it
 * is within the target, otherwise try the next attempt; after the last one,
 * anything the server would still accept is kept.
 */
export function phoneImageVerdict(
  size: number,
  attempt: number,
  options: { attempts: number; targetBytes: number; maxBytes: number },
): PhoneImageVerdict {
  if (!(size > 0)) return "empty";
  if (size <= options.targetBytes) return "accept";
  if (attempt < options.attempts - 1) return "retry";
  return size <= options.maxBytes ? "accept" : "tooLarge";
}
