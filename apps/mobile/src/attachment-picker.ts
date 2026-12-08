import type { PhoneTranslate } from "./phone-messages";
import { Platform } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { File as LocalFile, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { randomUUID } from "expo-crypto";
import type { MobileImageMime } from "@cjhyy/code-shell-core";
import {
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  MOBILE_MAX_IMAGE_BYTES,
  normalizeMobileImage,
} from "@codeshell/web/lib/mobileAttachments";
import type { PhoneAttachment } from "./message-draft";
import {
  knownByteSize,
  PHONE_IMAGE_ATTEMPTS,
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

function releaseRef(ref: ImageRef): void {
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
): Promise<{ file: LocalFile; size: number }> {
  const base = await ImageManipulator.manipulate(uri).renderAsync();
  const resized = new Map<number, ImageRef>();
  try {
    for (const [index, attempt] of PHONE_IMAGE_ATTEMPTS.entries()) {
      const resize = phoneImageResize(base.width, base.height, attempt.longEdge);
      let ref = base;
      if (resize) {
        ref =
          resized.get(attempt.longEdge) ??
          (await ImageManipulator.manipulate(base).resize(resize).renderAsync());
        resized.set(attempt.longEdge, ref);
      }
      const saved = await ref.saveAsync({ compress: attempt.quality, format: SaveFormat.JPEG });
      const file = new LocalFile(saved.uri);
      const size = await localFileSize(file);
      const verdict = phoneImageVerdict(size, index, {
        attempts: PHONE_IMAGE_ATTEMPTS.length,
        targetBytes: PHONE_IMAGE_TARGET_BYTES,
        maxBytes: MOBILE_MAX_IMAGE_BYTES,
      });
      if (verdict === "accept") return { file, size };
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

async function nativeImage(
  asset: PickedAsset,
  id: string,
  t: PhoneTranslate,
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
  let size: number;
  let normalizedName = name;
  let normalizedMime: MobileImageMime;
  let copy: LocalFile | undefined;
  try {
    if (mime === "image/gif") {
      // Re-encoding would drop the animation, so GIFs are sent as picked.
      size = await localFileSize(original, pickerFileSize(asset));
      const problem = phoneImageSizeProblem(size, MOBILE_MAX_IMAGE_BYTES);
      if (problem) throw new Error(t(problem === "empty" ? "imageEmpty" : "gifTooLarge"));
      normalizedMime = mime;
    } else {
      const compressed = await compressImage(asset.uri, t);
      source = compressed.file;
      size = compressed.size;
      normalizedMime = "image/jpeg";
      normalizedName = name.replace(/\.[^.]+$/, "") + ".jpg";
    }
    copy = new LocalFile(Paths.cache, `codeshell-image-${id}`);
    source.copy(copy);
    const owned = copy;
    return {
      clientId: id,
      file: {
        kind: "native-image",
        name: normalizedName,
        type: normalizedMime,
        size: knownByteSize(owned.size, size),
        arrayBuffer: () => owned.arrayBuffer(),
      },
      dispose: () => removeCachedFile(owned),
    };
  } catch (error) {
    if (copy) removeCachedFile(copy);
    throw error;
  } finally {
    if (source !== original) removeCachedFile(source);
  }
}

async function browserAttachment(
  asset: PickedAsset,
  asFile: boolean,
  t: PhoneTranslate,
): Promise<PhoneAttachment> {
  let file = asset.file;
  if (!file) {
    if (!/^(blob:|data:)/.test(asset.uri)) throw new Error(t("cannotReadAttachment"));
    const blob = await fetch(asset.uri).then((response) => response.blob());
    file = new File([blob], assetName(asset, t), { type: asset.mimeType || blob.type });
  }
  if (asFile) {
    if (file.size > MOBILE_MAX_ATTACHMENT_TOTAL_BYTES) throw new Error(t("fileSize"));
    return { clientId: randomUUID(), kind: "file", file };
  }
  return { clientId: randomUUID(), file: await normalizeMobileImage(file) };
}

function nativeFile(asset: PickedAsset, t: PhoneTranslate): PhoneAttachment {
  const source = new LocalFile(asset.uri);
  if (!source.exists || source.size > MOBILE_MAX_ATTACHMENT_TOTAL_BYTES)
    throw new Error(t("fileSize"));
  const id = randomUUID();
  const owned = new LocalFile(Paths.cache, `codeshell-file-${id}`);
  try {
    source.copy(owned);
    return {
      clientId: id,
      kind: "file",
      file: {
        kind: "native-file",
        name: assetName(asset, t),
        type: asset.mimeType || source.type || "application/octet-stream",
        size: owned.size,
        arrayBuffer: () => owned.arrayBuffer(),
      },
      dispose: () => removeCachedFile(owned),
    };
  } catch (error) {
    removeCachedFile(owned);
    throw error;
  }
}

export async function pickPhoneAttachments(
  kind: "photos" | "files",
  limit: number,
  t: PhoneTranslate,
): Promise<PhoneAttachment[]> {
  const result =
    kind === "photos"
      ? await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ["images"],
          allowsMultipleSelection: limit > 1,
          selectionLimit: limit,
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
            ? nativeFile(asset, t)
            : await nativeImage(asset, randomUUID(), t),
      );
    }
    return attachments;
  } catch (error) {
    for (const attachment of attachments) attachment.dispose?.();
    throw error;
  } finally {
    if (Platform.OS === "web") {
      for (const asset of result.assets)
        if (asset.uri.startsWith("blob:")) URL.revokeObjectURL(asset.uri);
    }
  }
}
