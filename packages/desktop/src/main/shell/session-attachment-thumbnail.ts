import { nativeImage } from "electron";
import { probeImageBytes } from "@cjhyy/code-shell-server/storage";

const edge = 160;
const maxSourceBytes = 2 * 1024 * 1024;
const maxSourcePixels = 4 * 1024 * 1024;

/** Only decode a bounded, already authorized staged image for the history list. */
export function sessionAttachmentThumbnail({ bytes, mime }: { bytes: Uint8Array; mime: string }) {
  if (!mime.startsWith("image/") || bytes.byteLength > maxSourceBytes) return;
  try {
    const { width, height } = probeImageBytes(mime, bytes);
    if (width * height > maxSourcePixels) return;
    const image = nativeImage.createFromBuffer(Buffer.from(bytes));
    if (image.isEmpty()) return;
    const size = image.getSize();
    if (size.width * size.height > maxSourcePixels) return;
    const thumbnail =
      Math.max(size.width, size.height) <= edge
        ? image
        : image.resize(size.width >= size.height ? { width: edge } : { height: edge });
    return { bytes: thumbnail.toPNG(), mime: "image/png" };
  } catch {
    // Undecodable images still use the existing authenticated original request.
  }
}
