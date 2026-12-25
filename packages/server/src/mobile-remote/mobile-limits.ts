/** Pure transport limits shared by validation, upload ticketing, and materialization. */
export const MAX_MOBILE_ATTACHMENTS = 4;
export const MAX_MOBILE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_MOBILE_INLINE_IMAGE_BYTES = 256 * 1024;
export const MAX_MOBILE_INLINE_TOTAL_BYTES = 512 * 1024;
/** One message of a phone that cannot resume uploads. */
export const MAX_MOBILE_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;
/** One file, and one message, sent as resumable chunks. */
export const MAX_MOBILE_LARGE_UPLOAD_BYTES = 200 * 1024 * 1024;
export const MOBILE_UPLOAD_CHUNK_BYTES = 1024 * 1024;
export const MOBILE_LARGE_UPLOADS = {
  maxBytes: MAX_MOBILE_LARGE_UPLOAD_BYTES,
  chunkBytes: MOBILE_UPLOAD_CHUNK_BYTES,
};
/** Left free for the computer itself, on top of what an upload still needs. */
export const MOBILE_UPLOAD_DISK_RESERVE_BYTES = 1024 * 1024 * 1024;
/** Left free instead when a message also fits the path without resume. Its workspace copy fits too. */
export const MOBILE_UPLOAD_DISK_MARGIN_BYTES = 32 * 1024 * 1024;

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function isMobileImage(mime: unknown): boolean {
  return typeof mime === "string" && IMAGE_MIMES.has(mime);
}

export function mobileUploadLimit(mime: string, resumable = false) {
  if (isMobileImage(mime)) return MAX_MOBILE_IMAGE_BYTES;
  return resumable ? MAX_MOBILE_LARGE_UPLOAD_BYTES : MAX_MOBILE_ATTACHMENT_TOTAL_BYTES;
}

/** A bare MIME token is safe to round-trip through the upload Content-Type header. */
export function validMobileUpload(mime: unknown, size: unknown, resumable = false): boolean {
  if (
    typeof mime !== "string" ||
    mime.length > 127 ||
    mime.trim() !== mime ||
    !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime)
  )
    return false;
  if (typeof size !== "number" || !Number.isSafeInteger(size)) return false;
  return (
    size >= 0 && size <= mobileUploadLimit(mime, resumable) && (size > 0 || !isMobileImage(mime))
  );
}
