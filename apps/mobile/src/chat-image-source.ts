import { MOBILE_MAX_IMAGE_BYTES } from "@codeshell/web/lib/mobileAttachments";

/** An explicit tap can resolve a legacy image only in this conversation’s attachment directory. */
export function chatAttachmentPath(path: string | undefined, cwd: string | undefined, id: string) {
  if (!cwd || !path || !id || /[\\/]/.test(id) || id === "." || id === "..") return;
  const root = cwd.replace(/\\/g, "/").replace(/\/$/, "") + "/";
  const normalized = path.replace(/\\/g, "/");
  const relative = normalized.startsWith(root) ? normalized.slice(root.length) : normalized;
  const parts = relative.split("/");
  if (
    parts.length === 4 &&
    parts[0] === ".code-shell" &&
    parts[1] === "attachments" &&
    parts[2] === id &&
    /^[^/\u0000-\u001f]+\.(png|jpe?g|gif|webp)$/i.test(parts[3]!)
  )
    return relative;
}

export function imageDataUri(bytes: ArrayBuffer, mime: string) {
  if (
    !bytes.byteLength ||
    bytes.byteLength > MOBILE_MAX_IMAGE_BYTES ||
    !/^image\/(?:png|jpeg|webp|gif)$/i.test(mime)
  )
    throw new Error("Invalid image");
  return "data:" + mime + ";base64," + attachmentBase64(bytes);
}

export function attachmentBase64(bytes: ArrayBuffer) {
  const data = new Uint8Array(bytes);
  const chunks: string[] = [];
  for (let offset = 0; offset < data.length; offset += 0x8000)
    chunks.push(String.fromCharCode(...data.subarray(offset, offset + 0x8000)));
  return btoa(chunks.join(""));
}
