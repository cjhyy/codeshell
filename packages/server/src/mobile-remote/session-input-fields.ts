import type { MobileAttachment, MobileRemotePermissionMode } from "@cjhyy/code-shell-core";
import { isMobileImage, MAX_MOBILE_ATTACHMENTS, validMobileUpload } from "./mobile-limits.js";

type Fields = Record<string, unknown>;
export type MobileSessionInputFields = {
  text: string;
  permissionMode?: MobileRemotePermissionMode;
  nativeConnectionId?: string;
  modelKey?: string;
  modelTraceSource?: string;
  attachments?: MobileAttachment[];
};

export const MAX_MOBILE_INPUT_TEXT = 512 * 1024;
export const MOBILE_INPUT_PERMISSION_MODES: ReadonlySet<string> = new Set([
  "default",
  "acceptEdits",
  "bypassPermissions",
]);
const inputFields = new Set([
  "text",
  "attachments",
  "permissionMode",
  "nativeConnectionId",
  "modelKey",
  "modelTraceSource",
]);

function boundedToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function isInputRecord(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAttachment(file: unknown): file is MobileAttachment {
  if (!isInputRecord(file)) return false;
  if (
    !boundedToken(file.clientId) ||
    !boundedToken(file.name) ||
    !validMobileUpload(file.mime, file.size)
  )
    return false;
  return file.transport === "inline"
    ? isMobileImage(file.mime) &&
        typeof file.dataUrl === "string" &&
        file.dataUrl.length > 0 &&
        file.dataUrl.length <= MAX_MOBILE_INPUT_TEXT
    : file.transport === "upload" && boundedToken(file.uploadId);
}

export function optionalMobileInputAttachments(
  value: unknown,
): value is MobileAttachment[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.length <= MAX_MOBILE_ATTACHMENTS && value.every(isAttachment))
  );
}

/** Legacy envelopes and v2 commands validate the same input values. */
export function validMobileSessionInputFields(
  input: Fields,
): input is Fields & MobileSessionInputFields {
  const { text, permissionMode, nativeConnectionId, modelKey, modelTraceSource, attachments } =
    input;
  return (
    typeof text === "string" &&
    text.length <= MAX_MOBILE_INPUT_TEXT &&
    (permissionMode === undefined ||
      (typeof permissionMode === "string" && MOBILE_INPUT_PERMISSION_MODES.has(permissionMode))) &&
    (nativeConnectionId === undefined ||
      (boundedToken(nativeConnectionId) &&
        nativeConnectionId.trim().length > 0 &&
        !/[\r\n\0]/.test(nativeConnectionId))) &&
    (modelKey === undefined ||
      (nativeConnectionId === undefined &&
        boundedToken(modelKey) &&
        /^(codex|claude-code)\/[^\r\n\0]*$/.test(modelKey))) &&
    (modelTraceSource === undefined ||
      (typeof modelTraceSource === "string" &&
        /^panel:[a-z][a-z0-9-]{0,63}$/.test(modelTraceSource))) &&
    optionalMobileInputAttachments(attachments)
  );
}

export function parseMobileWorkSessionInput(input: Fields): MobileSessionInputFields | undefined {
  if (
    !Object.keys(input).every((field) => inputFields.has(field)) ||
    !validMobileSessionInputFields(input) ||
    (!input.text.trim() && !input.attachments?.length)
  )
    return;
  const { text, attachments, permissionMode, nativeConnectionId, modelKey, modelTraceSource } =
    input;
  return { text, attachments, permissionMode, nativeConnectionId, modelKey, modelTraceSource };
}
