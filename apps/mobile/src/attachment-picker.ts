import { imageDataUri } from "./chat-image-source";
import type { PhoneTranslate } from "./phone-messages";
import { PixelRatio, Platform } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { File as LocalFile, FileMode, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { CryptoDigestAlgorithm, digest, randomUUID } from "expo-crypto";
import type { MobileImageMime } from "@cjhyy/code-shell-core";
import {
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  MOBILE_MAX_IMAGE_BYTES,
  normalizeMobileImage,
} from "@codeshell/web/lib/mobileAttachments";
import { megabytes, type PhoneAttachment } from "./message-draft";
import {
  imageUploadMode,
  phoneThumbnailEdge,
  knownByteSize,
  PHONE_IMAGE_ATTEMPTS,
  PHONE_IMAGE_LONG_EDGE,
  PHONE_IMAGE_TARGET_BYTES,
  phoneImageResize,
  phoneImageSizeProblem,
  phoneImageVerdict,
} from "./image-compression";

type PickedAsset = ImagePicker.ImagePickerAsset | DocumentPicker.DocumentPickerAsset;

const mimes = new Map<string, MobileImageMime>([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
]);

function assetName(asset: PickedAsset, t: PhoneTranslate): string {
  return ("name" in asset ? asset.name : asset.fileName) ?? asset.file?.name ?? t("image");
}

function removeCachedFile(file: LocalFile): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // The cache may already have been reclaimed by the OS.
  }
}

type ImageRef = Awaited<ReturnType<ReturnType<typeof ImageManipulator.manipulate>["renderAsync"]>>;

function releaseRef(ref: { release(): void }): void {
  try {
    ref.release();
  } catch {
    // Already released by the native side.
  }
}

/** Byte length of a local file even when its metadata reports no size. */
async function localFileSize(file: LocalFile, ...hints: Array<number | null | undefined>) {
  const known = knownByteSize(file.size, ...hints);
  if (known) return known;
  try {
    return (await file.bytes()).byteLength;
  } catch {
    return 0;
  }
}

function pickerFileSize(asset: PickedAsset): number | undefined {
  return "fileSize" in asset ? asset.fileSize : "size" in asset ? asset.size : undefined;
}

/**
 * Re-encodes a photo as JPEG, shrinking it until it fits the upload target.
 * Dimensions come from the decoded image, not from picker metadata.
 */
async function compressImage(
  uri: string,
  t: PhoneTranslate,
  signal?: AbortSignal,
): Promise<LocalFile> {
  const base = await ImageManipulator.manipulate(uri, {
    maxWidth: PHONE_IMAGE_LONG_EDGE,
    maxHeight: PHONE_IMAGE_LONG_EDGE,
  }).renderAsync();
  const resized = new Map<number, ImageRef>();
  try {
    for (const [index, attempt] of PHONE_IMAGE_ATTEMPTS.entries()) {
      signal?.throwIfAborted();
      const resize = phoneImageResize(base.width, base.height, attempt.longEdge);
      let ref = base;
      if (resize) {
        ref =
          resized.get(attempt.longEdge) ??
          (await ImageManipulator.manipulate(base).resize(resize).renderAsync());
        resized.set(attempt.longEdge, ref);
      }
      signal?.throwIfAborted();
      const saved = await ref.saveAsync({ compress: attempt.quality, format: SaveFormat.JPEG });
      const file = new LocalFile(saved.uri);
      const size = await localFileSize(file);
      const verdict = phoneImageVerdict(size, index, {
        attempts: PHONE_IMAGE_ATTEMPTS.length,
        targetBytes: PHONE_IMAGE_TARGET_BYTES,
        maxBytes: MOBILE_MAX_IMAGE_BYTES,
      });
      if (verdict === "accept") return file;
      removeCachedFile(file);
      if (verdict === "empty") throw new Error(t("imageEmpty"));
      if (verdict === "tooLarge") throw new Error(t("imageTooLarge"));
    }
    throw new Error(t("imageTooLarge"));
  } finally {
    for (const ref of resized.values()) releaseRef(ref);
    releaseRef(base);
  }
}

/** A small local copy for chat thumbnails. Its bytes never enter the Host request. */
async function thumbnail(uri: string): Promise<string | undefined> {
  let context: ReturnType<typeof ImageManipulator.manipulate> | undefined;
  let base: ImageRef | undefined;
  let small: ImageRef | undefined;
  try {
    context = ImageManipulator.manipulate(uri, { maxWidth: 768, maxHeight: 768 });
    base = await context.renderAsync();
    const edge = phoneThumbnailEdge(base.width, base.height, PixelRatio.get());
    for (const limit of new Set([edge, Math.min(edge, 320)])) {
      const size = phoneImageResize(base.width, base.height, limit);
      if (size) small = await context.resize(size).renderAsync();
      const saved = await (small ?? base).saveAsync({
        format: SaveFormat.JPEG,
        compress: 0.86,
        base64: true,
      });
      if (Platform.OS !== "web") removeCachedFile(new LocalFile(saved.uri));
      else if (saved.uri.startsWith("blob:")) URL.revokeObjectURL(saved.uri);
      if (saved.base64 && saved.base64.length <= 256_000)
        return "data:image/jpeg;base64," + saved.base64;
      if (small) releaseRef(small);
      small = undefined;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (small) releaseRef(small);
    if (base) releaseRef(base);
    if (context) releaseRef(context);
  }
}

async function nativeImage(
  asset: PickedAsset,
  id: string,
  t: PhoneTranslate,
  fromFiles: boolean,
  signal?: AbortSignal,
): Promise<PhoneAttachment> {
  const name = assetName(asset, t);
  const original = new LocalFile(asset.uri);
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  const detectedType = (asset.mimeType || original.type || "").toLowerCase();
  const detectedMime = detectedType === "image/jpg" ? "image/jpeg" : detectedType;
  const mime =
    Array.from(mimes.values()).find((value) => value === detectedMime) ??
    ((!detectedType || detectedType === "application/octet-stream") && ext
      ? mimes.get(ext)
      : undefined);
  let source = original;
  let normalizedName = name;
  let normalizedMime: MobileImageMime;
  try {
    const size = await localFileSize(original, pickerFileSize(asset));
    if (mime && imageUploadMode(mime, size, MOBILE_MAX_IMAGE_BYTES) === "original") {
      // A thumbnail is a separate copy. Never flatten GIFs or recompress a
      // supported image that fits the upload limit.
      const problem = phoneImageSizeProblem(size, MOBILE_MAX_IMAGE_BYTES);
      if (problem) throw new Error(t(problem === "empty" ? "imageEmpty" : "gifTooLarge"));
      normalizedMime = mime;
    } else {
      source = await compressImage(asset.uri, t, signal);
      normalizedMime = "image/jpeg";
      normalizedName = name.replace(/\.[^.]+$/, "") + ".jpg";
    }
    // A draft can outlive the picker and the OS cache, including on an upload retry.
    signal?.throwIfAborted();
    const bytes = await source.arrayBuffer();
    signal?.throwIfAborted();
    const problem = phoneImageSizeProblem(bytes.byteLength, MOBILE_MAX_IMAGE_BYTES);
    if (problem) throw new Error(t(problem === "empty" ? "imageEmpty" : "imageTooLarge"));
    return {
      clientId: id,
      // Camera and photo picks stay in the app cache. Native Image decodes
      // those directly at tile size, without blocking Send on JPEG generation.
      // Document picker copies, however, are deleted as soon as we return.
      previewUri: !fromFiles
        ? original.uri
        : bytes.byteLength <= 512 * 1024
          ? imageDataUri(bytes, normalizedMime)
          : await thumbnail(source.uri),
      fullImage: async () => imageDataUri(bytes, normalizedMime),
      file: {
        kind: "native-image",
        name: normalizedName,
        type: normalizedMime,
        size: bytes.byteLength,
        arrayBuffer: async () => bytes,
        chunks: {
          read: async (offset, length) => new Uint8Array(bytes.slice(offset, offset + length)),
          sha256: async () =>
            Array.from(new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, bytes)), (byte) =>
              byte.toString(16).padStart(2, "0"),
            ).join(""),
        },
      },
    };
  } finally {
    if (source !== original) removeCachedFile(source);
  }
}

async function browserAttachment(
  asset: PickedAsset,
  asFile: boolean,
  t: PhoneTranslate,
): Promise<PhoneAttachment> {
  const maxBytes = MOBILE_MAX_ATTACHMENT_TOTAL_BYTES;
  let file = asset.file;
  if (!file) {
    if (!/^(blob:|data:)/.test(asset.uri)) throw new Error(t("cannotReadAttachment"));
    const blob = await fetch(asset.uri).then((response) => response.blob());
    file = new File([blob], assetName(asset, t), { type: asset.mimeType || blob.type });
  }
  if (asFile) {
    if (file.size > maxBytes) throw new Error(t("fileSize", { size: megabytes(maxBytes) }));
    return { clientId: randomUUID(), kind: "file", file };
  }
  const normalized = await normalizeMobileImage(file);
  const uri = URL.createObjectURL(normalized);
  try {
    return {
      clientId: randomUUID(),
      file: normalized,
      previewUri: await thumbnail(uri),
      fullImage: async () => imageDataUri(await normalized.arrayBuffer(), normalized.type),
    };
  } finally {
    URL.revokeObjectURL(uri);
  }
}

const OWNED_FILE = "codeshell-file-";
let sweptOwnedFiles = false;

/** Files of an earlier start of the app: no draft can use them again. */
function sweepOwnedFiles(): void {
  if (sweptOwnedFiles) return;
  sweptOwnedFiles = true;
  try {
    for (const entry of Paths.cache.list())
      if (entry instanceof LocalFile && entry.name.startsWith(OWNED_FILE)) removeCachedFile(entry);
  } catch {
    // The OS clears the cache too.
  }
}

async function nativeFile(
  asset: PickedAsset,
  maxBytes: number,
  t: PhoneTranslate,
): Promise<PhoneAttachment> {
  const source = new LocalFile(asset.uri);
  if (!source.exists || source.size > maxBytes)
    throw new Error(t("fileSize", { size: megabytes(maxBytes) }));
  const type = asset.mimeType || source.type || "application/octet-stream";
  const id = randomUUID();
  const owned = new LocalFile(Paths.cache, OWNED_FILE + id);
  try {
    // The picker already made a private copy. Take that one over instead of a second.
    await source.move(owned);
    return {
      clientId: id,
      kind: "file",
      file: {
        kind: "native-file",
        name: assetName(asset, t),
        type,
        size: owned.size,
        arrayBuffer: () => owned.arrayBuffer(),
        chunks: {
          async read(offset, length) {
            const handle = owned.open(FileMode.ReadOnly);
            try {
              handle.offset = offset;
              return await handle.readBytes(length);
            } finally {
              handle.close();
            }
          },
          sha256: async () => (await owned.digest("SHA-256")).toLowerCase(),
        },
      },
      dispose: () => removeCachedFile(owned),
    };
  } catch (error) {
    removeCachedFile(owned);
    throw error;
  }
}

export async function pickPhoneAttachments(
  kind: "camera" | "photos" | "files",
  limit: number,
  t: PhoneTranslate,
  /** What the connected computer accepts for one file. */
  maxBytes = MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  preparation?: {
    signal: AbortSignal;
    progress: (index: number, count: number) => void;
  },
): Promise<PhoneAttachment[]> {
  if (Platform.OS !== "web") sweepOwnedFiles();
  if (kind === "camera" && Platform.OS !== "web") {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) throw new Error(t("photoCameraDenied"));
  }
  const result =
    kind === "camera"
      ? await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 })
      : kind === "photos"
        ? await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ["images"],
            allowsMultipleSelection: limit > 1,
            selectionLimit: limit,
            preferredAssetRepresentationMode:
              ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
            quality: 1,
          })
        : await DocumentPicker.getDocumentAsync({
            type: "*/*",
            multiple: limit > 1,
            copyToCacheDirectory: true,
            base64: false,
          });
  if (result.canceled) return [];
  const attachments: PhoneAttachment[] = [];
  try {
    if (result.assets.length > limit) throw new Error(t("attachmentSlots", { count: limit }));
    for (const asset of result.assets) {
      preparation?.signal.throwIfAborted();
      preparation?.progress(attachments.length + 1, result.assets.length);
      const mime = (asset.mimeType || asset.file?.type || "").toLowerCase();
      const ext = assetName(asset, t).split(".").pop()?.toLowerCase();
      // iOS decodes HEIC/HEIF natively, so on the phone they are re-encoded like photos.
      const heic =
        Platform.OS !== "web" &&
        (mime === "image/heic" ||
          mime === "image/heif" ||
          ((!mime || mime === "application/octet-stream") && (ext === "heic" || ext === "heif")));
      const raster =
        heic ||
        [...mimes.values()].some((value) => value === mime) ||
        mime === "image/jpg" ||
        ((!mime || mime === "application/octet-stream") && !!ext && mimes.has(ext));
      const asFile = kind === "files" && !raster;
      attachments.push(
        Platform.OS === "web"
          ? await browserAttachment(asset, asFile, t)
          : asFile
            ? await nativeFile(asset, maxBytes, t)
            : await nativeImage(asset, randomUUID(), t, kind === "files", preparation?.signal),
      );
    }
    preparation?.signal.throwIfAborted();
    return attachments;
  } catch (error) {
    for (const attachment of attachments) attachment.dispose?.();
    throw error;
  } finally {
    if (Platform.OS === "web") {
      for (const asset of result.assets)
        if (asset.uri.startsWith("blob:")) URL.revokeObjectURL(asset.uri);
    } else if (kind === "files") {
      // What was not taken over, such as a file that is too large, is only a copy.
      for (const asset of result.assets) removeCachedFile(new LocalFile(asset.uri));
    }
  }
}
