import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  sessionAttachmentParams,
  sessionAttachmentParamsV3,
  mobileRoomAttachmentParams,
  type MobileRoomAttachmentParams,
  type SessionAttachmentParams,
  type SessionAttachmentParamsV3,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionAttachmentRead } from "@cjhyy/code-shell-host/session-v2";
import { HubConfigurationError } from "../hub/configuration.js";
import { MAX_STAGED_FILE_BYTES } from "../attachment-service.js";
import { isMobileImage } from "../mobile-remote/mobile-limits.js";

export const sessionAttachmentPath = "/api/v1/session-attachments/content";
type AttachmentLoader<Input> = (
  deviceId: string,
  input: Input,
  signal: AbortSignal,
) => Promise<SessionAttachmentRead>;
export type RoomAttachmentLoader = AttachmentLoader<MobileRoomAttachmentParams>;
export type SessionAttachmentLoader = AttachmentLoader<SessionAttachmentParams>;
export type SessionAttachmentLoaderV3 = AttachmentLoader<SessionAttachmentParamsV3>;
export type SessionAttachmentThumbnail = (image: {
  bytes: Uint8Array;
  mime: string;
}) => { bytes: Uint8Array; mime: string } | undefined;

export function createSessionAttachmentHttp(
  load: SessionAttachmentLoader | undefined,
  thumbnail?: SessionAttachmentThumbnail,
  roomLoad?: RoomAttachmentLoader,
  loadV3?: SessionAttachmentLoaderV3,
) {
  let active = 0;
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    deviceId: string,
    isAuthorized: () => boolean,
  ) => {
    res.setHeader("cache-control", "no-store");

    if (req.method !== "GET") {
      res.setHeader("allow", "GET");
      throw new HubConfigurationError(405, "附件读取只接受 GET。");
    }
    const params = new URLSearchParams(url.searchParams);
    const variants = params.getAll("variant");
    params.delete("variant");
    const schema = params.has("roomId")
      ? mobileRoomAttachmentParams
      : params.has("turnId")
        ? sessionAttachmentParamsV3
        : sessionAttachmentParams;
    const parsed = schema.safeParse(Object.fromEntries(params));
    // 三种严格地址的字段均为必填，按原始参数总数检查被 fromEntries 合并的重复键。
    if (
      !parsed.success ||
      params.size !== Object.keys(schema.shape).length ||
      (variants.length !== 0 && (variants.length !== 1 || variants[0] !== "thumbnail"))
    )
      throw new HubConfigurationError(400, "会话附件引用无效。");
    if (active >= 4) throw new HubConfigurationError(429, "附件读取繁忙，请稍后重试。");
    active++;
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    const deadline = setTimeout(() => {
      controller.abort();
      if (res.headersSent) res.destroy();
    }, 20_000);
    deadline.unref();
    res.once("close", disconnect);
    try {
      if (res.destroyed) return;
      if (!isAuthorized()) throw new HubConfigurationError(401, "设备连接已失效，请重新连接桌面。");
      const result =
        "roomId" in parsed.data
          ? await roomLoad?.(deviceId, parsed.data, controller.signal)
          : "turnId" in parsed.data
            ? await loadV3?.(deviceId, parsed.data, controller.signal)
            : await load?.(deviceId, parsed.data, controller.signal);
      if (!result) throw new HubConfigurationError(404, "这台电脑尚未提供会话附件读取。");
      if (res.destroyed) return;
      if (!isAuthorized()) throw new HubConfigurationError(401, "设备连接已失效，请重新连接桌面。");
      if (controller.signal.aborted) throw new HubConfigurationError(504, "读取附件超时，请重试。");
      if (result.status === "denied")
        throw new HubConfigurationError(403, "会话或项目授权已失效。");
      if (result.status !== "ok")
        throw new HubConfigurationError(410, "该条目没有可读取的附件，或原始文件已不可用。");
      if (result.bytes.byteLength > MAX_STAGED_FILE_BYTES)
        throw new HubConfigurationError(413, "附件超过读取上限。");
      // Derive only from the original bytes that the scoped reader already verified.
      const selected = variants.length ? isMobileImage(result.mime) && thumbnail?.(result) : result;
      if (!selected) throw new HubConfigurationError(410, "该附件没有可用的缩略图。");
      if (
        variants.length &&
        (selected.mime !== "image/png" || selected.bytes.byteLength > 256 * 1024)
      )
        throw new HubConfigurationError(410, "该附件没有可用的缩略图。");
      const mime = /^(?:image\/(?:png|jpeg|gif|webp)|application\/pdf)$/.test(selected.mime)
        ? selected.mime
        : "application/octet-stream";
      const filename = encodeURIComponent(
        Buffer.from(result.name, "utf8").toString("utf8"),
      ).replace(/['()*]/g, (char) => "%" + char.charCodeAt(0).toString(16));
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("content-type", mime);
      res.setHeader("content-length", selected.bytes.byteLength);
      res.setHeader(
        "content-disposition",
        variants.length ? "inline" : "attachment; filename*=UTF-8''" + filename,
      );
      const { bytes } = selected;
      function* chunks() {
        const chunkSize = 256 * 1024;
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
          if (!isAuthorized()) throw new Error("Attachment transfer authority was revoked");
          yield bytes.subarray(offset, offset + chunkSize);
        }
      }
      await pipeline(Readable.from(chunks(), { objectMode: false }), res, {
        signal: controller.signal,
      });
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      if (controller.signal.aborted) throw new HubConfigurationError(504, "读取附件超时，请重试。");
      throw error;
    } finally {
      clearTimeout(deadline);
      res.off("close", disconnect);
      active--;
    }
  };
}
