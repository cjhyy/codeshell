import type {
  MobileAttachment,
  MobileAttachmentSummary,
  MobileImageMime,
} from "@cjhyy/code-shell-core";
import {
  MobileUploadError,
  uploadResumable,
  type MobileChunkSource,
  type MobileResumableUpload,
  type MobileUploadFetch,
  type MobileUploadTicket,
} from "./mobileChunkUpload.js";

export const MOBILE_INLINE_IMAGE_BYTES = 256 * 1024;
export const MOBILE_INLINE_TOTAL_BYTES = 512 * 1024;
export const MOBILE_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MOBILE_MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;
export const MOBILE_MAX_ATTACHMENTS = 4;

const SUPPORTED_MIMES = new Set<MobileImageMime>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** An already-normalized image from the native picker. Its URI stays on device. */
export interface MobileNativeImage {
  kind: "native-image";
  name: string;
  type: MobileImageMime;
  size: number;
  /** The whole content. Only for what is sent in one piece. */
  arrayBuffer(): Promise<ArrayBuffer>;
  /** Present when it can be sent to a computer that takes resumable uploads. */
  chunks?: MobileChunkSource;
}

export interface MobileNativeFile extends Omit<MobileNativeImage, "kind" | "type"> {
  kind: "native-file";
  type: string;
}

type MobileInput = File | MobileNativeImage | MobileNativeFile;

export interface MobileComposerAttachment {
  clientId: string;
  file: MobileInput;
  /** A file chosen as original bytes, including unsupported image formats. */
  kind?: "file";
}

function nativeInput(file: MobileInput): file is MobileNativeImage | MobileNativeFile {
  return "kind" in file;
}

export type { MobileUploadTicket };

interface PrepareOptions {
  beginUpload: (metadata: MobileAttachmentSummary) => Promise<MobileUploadTicket>;
  /** When supported, the Host authorizes the entire work input before issuing any ticket. */
  prepareUploads?: (
    uploads: MobileAttachmentSummary[],
  ) => Promise<MobileUploadTicket[]> | undefined;
  fetch: MobileUploadFetch;
  /** Set only while the computer advertises resumable uploads. */
  resumable?: MobileResumableUpload;
  /** Aborts an upload already in flight, e.g. when its connection is lost. */
  signal?: AbortSignal;
}

function jpegName(name: string): string {
  return /\.[^.]+$/.test(name) ? name.replace(/\.[^.]+$/, ".jpg") : `${name}.jpg`;
}

async function canvasJpeg(file: File): Promise<File> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    throw new Error(`Unsupported image format: ${file.type || file.name}`);
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error(`Unsupported image format: ${file.type || file.name}`);
  }
  try {
    const maxEdge = 4096;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image conversion is unavailable");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (next) => (next ? resolve(next) : reject(new Error("Image conversion failed"))),
        "image/jpeg",
        0.88,
      ),
    );
    return new File([blob], jpegName(file.name), {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });
  } finally {
    bitmap.close();
  }
}

export async function normalizeMobileImage(file: File): Promise<File> {
  // An accepted MIME alias still follows the ordinary conversion/size rules.
  // Wrap the Blob directly to preserve bytes without an extra full-buffer copy.
  if (file.type.toLowerCase() === "image/jpg") {
    file = new File([file], file.name, {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });
  }
  const mime = file.type.toLowerCase();
  if (SUPPORTED_MIMES.has(mime as MobileImageMime) && file.size <= MOBILE_MAX_IMAGE_BYTES) {
    return file;
  }
  // Preserve supported animated GIFs rather than silently flattening them.
  if (mime === "image/gif") throw new Error("Image exceeds the 10 MiB limit");
  const converted = await canvasJpeg(file);
  if (converted.size > MOBILE_MAX_IMAGE_BYTES) throw new Error("Image exceeds the 10 MiB limit");
  return converted;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function readBytes(file: MobileInput): Promise<ArrayBuffer> {
  const bytes = await file.arrayBuffer();
  if (bytes.byteLength !== file.size) throw new Error("Attachment changed after selection");
  return bytes;
}

async function dataUrl(file: MobileInput): Promise<string> {
  const bytes = new Uint8Array(await readBytes(file));
  return `data:${file.type};base64,${bytesToBase64(bytes)}`;
}

export async function prepareMobileAttachments(
  attachments: MobileComposerAttachment[],
  options: PrepareOptions,
): Promise<MobileAttachment[]> {
  if (attachments.length > MOBILE_MAX_ATTACHMENTS) {
    throw new Error(`At most ${MOBILE_MAX_ATTACHMENTS} attachments can be sent`);
  }
  const normalized: Array<{ clientId: string; file: MobileInput; mime: string; isImage: boolean }> =
    [];
  let total = 0;
  for (const attachment of attachments) {
    const original = attachment.file;
    const file =
      nativeInput(original) || attachment.kind === "file"
        ? original
        : await normalizeMobileImage(original);
    const mime = file.type.toLowerCase().split(";")[0]?.trim() || "application/octet-stream";
    const isImage = SUPPORTED_MIMES.has(mime as MobileImageMime);
    if (!isImage && attachment.kind !== "file")
      throw new Error(`Unsupported image format: ${file.type}`);
    if (!Number.isSafeInteger(file.size) || file.size < 0)
      throw new Error("Invalid attachment size");
    if (isImage && (file.size === 0 || file.size > MOBILE_MAX_IMAGE_BYTES))
      throw new Error("Image size must be between 1 byte and 10 MiB");
    total += file.size;
    normalized.push({ clientId: attachment.clientId, file, mime, isImage });
  }
  // Browser files have no chunk reader and keep the ordinary path and limit.
  const chunkSource = (file: MobileInput) => (nativeInput(file) ? file.chunks : undefined);
  const resumable = normalized.every(({ file }) => chunkSource(file))
    ? options.resumable
    : undefined;
  const limit = resumable?.maxBytes ?? MOBILE_MAX_ATTACHMENT_TOTAL_BYTES;
  if (total > limit)
    throw new MobileUploadError(
      "tooLarge",
      `Attachments exceed the ${Math.floor(limit / 1024 / 1024)} MiB message limit`,
    );

  let inlineBytes = 0;
  const plan = normalized.map(({ clientId, file, mime, isImage }) => {
    const inline =
      isImage &&
      file.size <= MOBILE_INLINE_IMAGE_BYTES &&
      inlineBytes + file.size <= MOBILE_INLINE_TOTAL_BYTES;
    if (inline) inlineBytes += file.size;
    return {
      file,
      isImage,
      inline,
      metadata: { clientId, name: file.name, mime, size: file.size },
    };
  });
  const uploads = plan.filter(({ inline }) => !inline).map(({ metadata }) => metadata);
  const complete =
    resumable && uploads.length
      ? await uploadResumable(
          plan.flatMap(({ inline, file, metadata }) =>
            inline ? [] : [{ metadata, source: chunkSource(file)! }],
          ),
          resumable,
        )
      : undefined;
  const tickets =
    complete ?? (uploads.length ? await options.prepareUploads?.(uploads) : undefined);
  if (
    tickets &&
    (tickets.length !== uploads.length ||
      tickets.some(
        (ticket, index) =>
          ticket.clientId !== uploads[index]?.clientId ||
          ticket.putUrl !== `/api/mobile/uploads/${ticket.uploadId}`,
      ))
  )
    throw new Error("Invalid work attachment tickets");

  const descriptors: MobileAttachment[] = [];
  let ticketIndex = 0;
  for (const { file, isImage, inline, metadata: base } of plan) {
    if (!complete) options.signal?.throwIfAborted();
    const mime = base.mime;
    if (inline) {
      descriptors.push({
        ...base,
        mime: mime as MobileImageMime,
        transport: "inline",
        dataUrl: await dataUrl(file),
      });
      continue;
    }
    const ticket = tickets ? tickets[ticketIndex++]! : await options.beginUpload(base);
    if (complete) {
      descriptors.push({ ...base, transport: "upload", uploadId: ticket.uploadId });
      continue;
    }
    const response = await options.fetch(ticket.putUrl, {
      method: "PUT",
      headers: { "Content-Type": mime },
      body: nativeInput(file) ? await readBytes(file) : file,
      credentials: "same-origin",
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok)
      throw new Error(`${isImage ? "Image" : "File"} upload failed (${response.status})`);
    descriptors.push({ ...base, transport: "upload", uploadId: ticket.uploadId });
  }
  return descriptors;
}
