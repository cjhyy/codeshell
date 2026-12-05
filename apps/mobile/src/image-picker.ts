import { Image, Platform } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { File as LocalFile, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { manipulateAsync, SaveFormat } from "expo-image-manipulator";
import { randomUUID } from "expo-crypto";
import type { MobileImageMime } from "@cjhyy/code-shell-core";
import { MOBILE_MAX_IMAGE_BYTES, normalizeMobileImage } from "@codeshell/web/lib/mobileAttachments";
import type { PhoneImage } from "./message-draft";

type PickedImage = ImagePicker.ImagePickerAsset | DocumentPicker.DocumentPickerAsset;

const mimes = new Map<string, MobileImageMime>([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
]);

function pictureName(asset: PickedImage): string {
  return ("name" in asset ? asset.name : asset.fileName) ?? asset.file?.name ?? "图片";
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

async function nativeImage(asset: PickedImage, id: string): Promise<PhoneImage> {
  const name = pictureName(asset);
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
      if (mime === "image/gif") throw new Error("GIF 超过 10 MB，请选择较小的动图。");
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
      throw new Error("图片为空或超过 10 MB。");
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

async function browserImage(asset: PickedImage): Promise<PhoneImage> {
  let file = asset.file;
  if (!file) {
    if (!/^(blob:|data:image\/)/.test(asset.uri)) throw new Error("无法读取所选图片。");
    const blob = await fetch(asset.uri).then((response) => response.blob());
    file = new File([blob], pictureName(asset), { type: asset.mimeType || blob.type });
  }
  return { clientId: randomUUID(), file: await normalizeMobileImage(file) };
}

export async function pickPhoneImages(
  kind: "photos" | "files",
  limit: number,
): Promise<PhoneImage[]> {
  const result =
    kind === "photos"
      ? await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ["images"],
          allowsMultipleSelection: limit > 1,
          selectionLimit: limit,
          quality: 1,
        })
      : await DocumentPicker.getDocumentAsync({
          type: "image/*",
          multiple: limit > 1,
          copyToCacheDirectory: true,
          base64: false,
        });
  if (result.canceled) return [];
  const images: PhoneImage[] = [];
  try {
    if (result.assets.length > limit) throw new Error(`还可添加 ${limit} 张图片。`);
    for (const asset of result.assets)
      images.push(
        Platform.OS === "web" ? await browserImage(asset) : await nativeImage(asset, randomUUID()),
      );
    return images;
  } catch (error) {
    for (const image of images) image.dispose?.();
    throw error;
  } finally {
    if (Platform.OS === "web") {
      for (const asset of result.assets)
        if (asset.uri.startsWith("blob:")) URL.revokeObjectURL(asset.uri);
    }
  }
}
