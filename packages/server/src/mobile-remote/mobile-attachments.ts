import {
  stageFileFromSpool,
  stageImageBytes,
  type InputAttachmentMeta,
} from "../attachment-service.js";
import type { MobileAttachmentSummary, MobileAttachment } from "./types.js";
import type {
  ClaimedMobileUpload,
  MobileUploadService,
  MobileWorkUploadOwner,
} from "./mobile-upload-service.js";
import {
  isMobileImage,
  validMobileUpload,
  MAX_MOBILE_ATTACHMENTS,
  MAX_MOBILE_ATTACHMENT_TOTAL_BYTES,
  MAX_MOBILE_LARGE_UPLOAD_BYTES,
  MAX_MOBILE_INLINE_IMAGE_BYTES,
  MAX_MOBILE_INLINE_TOTAL_BYTES,
} from "./mobile-limits.js";
import { assertDiskSpace, freeDiskBytes } from "./mobile-upload-transfer.js";
export {
  MAX_MOBILE_ATTACHMENTS,
  MAX_MOBILE_ATTACHMENT_TOTAL_BYTES,
  MAX_MOBILE_INLINE_IMAGE_BYTES,
  MAX_MOBILE_INLINE_TOTAL_BYTES,
} from "./mobile-limits.js";

interface MaterializeInput {
  deviceId: string;
  cwd: string;
  sessionId: string;
  attachments?: MobileAttachment[];
  uploadOwner?: MobileWorkUploadOwner;
  uploads: Pick<MobileUploadService, "release"> & {
    claim(
      deviceId: string,
      uploadId: string,
      owner?: MobileWorkUploadOwner,
    ): ClaimedMobileUpload | Promise<ClaimedMobileUpload>;
  };
}

interface PreparedInline {
  descriptor: MobileAttachment & { transport: "inline" };
  bytes: Buffer;
}

interface PreparedUpload {
  descriptor: MobileAttachment & { transport: "upload" };
  upload: ClaimedMobileUpload;
}

function decodeInline(descriptor: MobileAttachment & { transport: "inline" }): Buffer {
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(descriptor.dataUrl);
  if (!match || String(match[1]).toLowerCase() !== descriptor.mime) {
    throw new Error("inline image MIME does not match its data URL");
  }
  const base64 = String(match[2] ?? "").replace(/\s+/g, "");
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new Error("invalid inline image base64");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength !== descriptor.size) {
    throw new Error("inline image size does not match its decoded bytes");
  }
  if (bytes.byteLength > MAX_MOBILE_INLINE_IMAGE_BYTES) {
    throw new Error("inline image exceeds the inline size limit");
  }
  return bytes;
}

function assertBaseFields(descriptor: MobileAttachment): void {
  if (!descriptor.clientId?.trim()) throw new Error("attachment clientId is required");
  if (!descriptor.name?.trim()) throw new Error("attachment name is required");
  // Uploads were held to the limit of their own ticket when it was issued.
  if (!validMobileUpload(descriptor.mime, descriptor.size, descriptor.transport === "upload"))
    throw new Error("attachment MIME or size is invalid");
  if (descriptor.transport === "inline" && !isMobileImage(descriptor.mime))
    throw new Error("only supported images may be sent inline");
}

/** Validate phone descriptors, resolve spools, and stage canonical attachment metadata. */
export async function materializeMobileAttachments(input: MaterializeInput): Promise<{
  metas: InputAttachmentMeta[];
  claims: ClaimedMobileUpload[];
  summaries: MobileAttachmentSummary[];
}> {
  const descriptors = input.attachments ?? [];
  if (descriptors.length > MAX_MOBILE_ATTACHMENTS) {
    throw new Error(`at most ${MAX_MOBILE_ATTACHMENTS} attachments are allowed`);
  }
  const seen = new Set<string>();
  const prepared: Array<PreparedInline | PreparedUpload> = [];
  const claims: ClaimedMobileUpload[] = [];
  let inlineTotal = 0;
  let total = 0;

  try {
    for (const descriptor of descriptors) {
      assertBaseFields(descriptor);
      if (seen.has(descriptor.clientId)) throw new Error("duplicate attachment clientId");
      seen.add(descriptor.clientId);
      if (descriptor.transport === "inline") {
        const bytes = decodeInline(descriptor);
        inlineTotal += bytes.byteLength;
        total += bytes.byteLength;
        prepared.push({ descriptor, bytes });
      } else if (descriptor.transport === "upload") {
        if (!descriptor.uploadId?.trim()) throw new Error("uploadId is required");
        const upload = await input.uploads.claim(
          input.deviceId,
          descriptor.uploadId,
          input.uploadOwner,
        );
        claims.push(upload);
        if (
          upload.clientId !== descriptor.clientId ||
          upload.name !== descriptor.name ||
          upload.mime !== descriptor.mime ||
          upload.size !== descriptor.size
        ) {
          throw new Error("uploaded attachment metadata does not match its descriptor");
        }
        total += upload.size;
        prepared.push({ descriptor, upload });
      } else {
        throw new Error("unsupported attachment transport");
      }
    }
    if (inlineTotal > MAX_MOBILE_INLINE_TOTAL_BYTES) {
      throw new Error("inline image total exceeds the message limit");
    }
    if (total > MAX_MOBILE_LARGE_UPLOAD_BYTES) {
      throw new Error("attachment total exceeds the message limit");
    }

    // The workspace can be on another disk than the uploads.
    if (total > MAX_MOBILE_ATTACHMENT_TOTAL_BYTES) assertDiskSpace(freeDiskBytes(input.cwd), total);
    const metas: InputAttachmentMeta[] = [];
    for (const item of prepared) {
      const common = {
        cwd: input.cwd,
        sessionId: input.sessionId,
        name: item.descriptor.name,
        mime: item.descriptor.mime,
        origin: "mobile" as const,
      };
      if ("bytes" in item) {
        metas.push(await stageImageBytes({ ...common, bytes: item.bytes }));
      } else {
        const source = { ...common, sourceFile: item.upload.path };
        metas.push(
          isMobileImage(common.mime)
            ? await stageImageBytes(source)
            : await stageFileFromSpool(common, item.upload),
        );
      }
    }
    return {
      metas,
      claims,
      summaries: descriptors.map(({ clientId, name, mime, size }) => ({
        clientId,
        name,
        mime,
        size,
      })),
    };
  } catch (error) {
    await Promise.allSettled(
      claims.map((claim) => input.uploads.release(input.deviceId, claim.uploadId, claim.claimId)),
    );
    throw error;
  }
}
