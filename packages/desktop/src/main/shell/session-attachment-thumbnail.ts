import { nativeImage } from "electron";
import { probeImageBytes } from "@cjhyy/code-shell-server/storage";

// A tall screenshot fills a 106 pt wide tile on a 3× display. Scale from
// the original on every attempt so a noisy photo can still fit the wire cap.
const edges = [768, 512, 384, 256, 192];
const maxPreviewBytes = 256 * 1024;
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
    const longest = Math.max(size.width, size.height);
    let previous = Infinity;
    for (const limit of edges) {
      const edge = Math.min(longest, limit);
      if (edge >= previous) continue;
      previous = edge;
      const thumbnail =
        edge === longest
          ? image
          : image.resize(
              size.width >= size.height
                ? { width: edge, quality: "best" }
                : { height: edge, quality: "best" },
            );
      const png = thumbnail.toPNG();
      if (png.byteLength <= maxPreviewBytes) return { bytes: png, mime: "image/png" };
    }
  } catch {
    // Undecodable images still use the existing authenticated original request.
  }
}
