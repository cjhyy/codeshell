import * as ImagePicker from "expo-image-picker";
import { MOBILE_MAX_ATTACHMENTS } from "@codeshell/web/lib/mobileAttachments";

export interface PickedImage {
  clientId: string;
  /** Local preview for the composer thumbnail. */
  uri: string;
  file: File;
}

const EXTENSION_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
};

function bytesFromBase64(base64: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * The shared attachment pipeline expects a browser File. React Native's Blob
 * uploads as a request body, so it carries the File fields the pipeline reads:
 * name, type, size, lastModified and arrayBuffer (for small inline images).
 */
async function asFile(asset: ImagePicker.ImagePickerAsset, index: number): Promise<File> {
  const blob = await (await fetch(asset.uri)).blob();
  // The picker reports the library original's type (often HEIC) even when it
  // wrote a compressed JPEG, so the written file's extension decides.
  const ext = /\.([a-z0-9]+)(?:\?|$)/i.exec(asset.uri)?.[1]?.toLowerCase();
  const type =
    (ext && EXTENSION_TYPES[ext]) ||
    (asset.mimeType || blob.type || "image/jpeg").replace(/^image\/jpg$/i, "image/jpeg");
  const base = asset.fileName?.replace(/\.[^.]+$/, "") || `photo-${Date.now()}-${index}`;
  const name = type === "image/jpeg" ? `${base}.jpg` : asset.fileName || base;
  const bytes = asset.base64 ? bytesFromBase64(asset.base64) : undefined;
  const fields: Record<string, unknown> = {
    name,
    type,
    size: bytes?.byteLength ?? asset.fileSize ?? blob.size,
    lastModified: Date.now(),
    arrayBuffer: async () => {
      if (bytes) return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      throw new Error("图片读取失败，请重新选择。");
    },
  };
  for (const [key, value] of Object.entries(fields))
    Object.defineProperty(blob, key, { value, configurable: true });
  return blob as unknown as File;
}

/** Opens the photo library; returns no images when the person cancels. */
export async function pickImages(existing: number): Promise<PickedImage[]> {
  const room = MOBILE_MAX_ATTACHMENTS - existing;
  if (room <= 0) throw new Error(`一条消息最多 ${MOBILE_MAX_ATTACHMENTS} 张图片。`);
  // The system photo picker runs out of process and needs no library permission.
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: room > 1,
    selectionLimit: room,
    // JPEG at this quality keeps most photos small enough to send inline.
    quality: 0.7,
    base64: true,
    exif: false,
    // Ask iOS for JPEG instead of the library's HEIC original.
    preferredAssetRepresentationMode:
      ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
  });
  if (result.canceled) return [];
  return Promise.all(
    result.assets.slice(0, room).map(async (asset, index) => ({
      clientId: `img-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
      uri: asset.uri,
      file: await asFile(asset, index),
    })),
  );
}
