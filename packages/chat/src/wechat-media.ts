import { AttachmentTooLargeError } from "./channel.js";

export function safeWechatFileName(value: string): string {
  const normalized = value
    .replace(/[\\/\u0000-\u001f\u007f]+/gu, "_")
    .trim()
    .slice(0, 255);
  return normalized || "attachment";
}

export function decodeWechatAesKey(
  preferredHexKey: string | undefined,
  encoded: string | undefined,
): Buffer {
  if (preferredHexKey && /^[a-f0-9]{32}$/i.test(preferredHexKey)) {
    return Buffer.from(preferredHexKey, "hex");
  }
  if (!encoded) throw new Error("微信附件缺少 AES 密钥");
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.byteLength === 16) return decoded;
  const asText = decoded.toString("utf-8");
  if (/^[a-f0-9]{32}$/i.test(asText)) return Buffer.from(asText, "hex");
  throw new Error("微信附件 AES 密钥格式无效");
}

export async function readBoundedWechatResponse(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new AttachmentTooLargeError("微信附件超过大小限制");
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new AttachmentTooLargeError("微信附件超过大小限制");
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new AttachmentTooLargeError("微信附件超过大小限制");
    }
    chunks.push(value);
  }
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    total,
  );
}
