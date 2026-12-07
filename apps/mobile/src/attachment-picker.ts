import type { PhoneTranslate } from "./phone-messages";
import { Image, Platform } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { File as LocalFile, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { manipulateAsync, SaveFormat } from "expo-image-manipulator";
import { randomUUID } from "expo-crypto";
import type { MobileImageMime } from "@cjhyy/code-shell-core";
import {
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
  MOBILE_MAX_IMAGE_BYTES,
  normalizeMobileImage,
} from "@codeshell/web/lib/mobileAttachments";
import type { PhoneAttachment } from "./message-draft";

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

function dimensions(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) =>
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject),
  );
}

async function nativeImage(
  asset: PickedAsset,
  id: string,
  t: PhoneTranslate,
): Promise<PhoneAttachment> {
  const name = assetName(asset, t);
  const original = new LocalFile(asset.uri);
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  const detectedType = (asset.mimeType || original.type).toLowerCase();
  const detectedMime = detectedType === "image/jpg" ? "image/jpeg" : detectedType;
  const mime =
    Array.from(mimes.values()).find((value) => value === detectedMime) ??
    ((!detectedType || detectedType === "application/octet-stream") && ext
      ? mimes.get(ext)
      : undefined);
  let source = original;
  let normalizedName = name;
  let normalizedMime = mime;
  let copy: LocalFile | undefined;
  try {
    if (!mime || original.size > MOBILE_MAX_IMAGE_BYTES) {
      if (mime === "image/gif") throw new Error(t("gifTooLarge"));
      const { width, height } = "width" in asset ? asset : await dimensions(asset.uri);
      const scale = Math.min(1, 4096 / Math.max(width, height));
      const result = await manipulateAsync(
        asset.uri,
        scale < 1 ? [{ resize: { width: Math.max(1, Math.round(width * scale)) } }] : [],
        { compress: 0.86, format: SaveFormat.JPEG },
      );
      source = new LocalFile(result.uri);
      normalizedMime = "image/jpeg";
      normalizedName = name.replace(/\.[^.]+$/, "") + ".jpg";
    }
    if (!source.size || source.size > MOBILE_MAX_IMAGE_BYTES || !normalizedMime)
      throw new Error(t("imageSize"));
    copy = new LocalFile(Paths.cache, `codeshell-image-${id}`);
    source.copy(copy);
    const owned = copy;
    return {
      clientId: id,
      file: {
        kind: "native-image",
        name: normalizedName,
        type: normalizedMime,
        size: owned.size,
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
      const raster =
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
