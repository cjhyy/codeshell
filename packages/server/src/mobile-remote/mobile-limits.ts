/** Pure transport limits shared by validation, upload ticketing, and materialization. */
export const MAX_MOBILE_ATTACHMENTS = 4;
export const MAX_MOBILE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_MOBILE_INLINE_IMAGE_BYTES = 256 * 1024;
export const MAX_MOBILE_INLINE_TOTAL_BYTES = 512 * 1024;
export const MAX_MOBILE_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function isMobileImage(mime: unknown): boolean {
  return typeof mime === "string" && IMAGE_MIMES.has(mime);
}

export function mobileUploadLimit(mime: string) {
  return isMobileImage(mime) ? MAX_MOBILE_IMAGE_BYTES : MAX_MOBILE_ATTACHMENT_TOTAL_BYTES;
}

/** A bare MIME token is safe to round-trip through the upload Content-Type header. */
export function validMobileUpload(mime: unknown, size: unknown): boolean {
  if (
    typeof mime !== "string" ||
    mime.length > 127 ||
    mime.trim() !== mime ||
    !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime)
  )
    return false;
  if (typeof size !== "number" || !Number.isSafeInteger(size)) return false;
  return size >= 0 && size <= mobileUploadLimit(mime) && (size > 0 || !isMobileImage(mime));
}
