import { botInput, type BotInput } from "@cjhyy/code-shell-core/session-v2";
import type { MobileAttachment, MobileRemotePermissionMode } from "@cjhyy/code-shell-core";
import { isMobileImage, MAX_MOBILE_ATTACHMENTS, validMobileUpload } from "./mobile-limits.js";

type Fields = Record<string, unknown>;
export type MobileSessionInputFields = {
  text: string;
  bot?: BotInput;
  turnModel?: import("@cjhyy/code-shell-core").MobileTurnModel;
  goalInput?: import("@cjhyy/code-shell-core").MobileGoalInput;
  command?: import("@cjhyy/code-shell-core").MobileCommandIntent;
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
  "bot",
  "text",
  "command",
  "turnModel",
  "goalInput",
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
    // The ticket it names was issued under its own limit.
    !validMobileUpload(file.mime, file.size, true)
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
  const bot = input.bot === undefined ? undefined : botInput.safeParse(input.bot);
  if (
    bot &&
    (!bot.success ||
      input.command !== undefined ||
      input.turnModel !== undefined ||
      nativeConnectionId ||
      modelKey ||
      modelTraceSource ||
      input.goalInput !== undefined)
  )
    return;
  const goal: unknown = input.goalInput;
  let goalInput: MobileSessionInputFields["goalInput"];
  if (goal !== undefined) {
    if (
      !isInputRecord(goal) ||
      input.command !== undefined ||
      nativeConnectionId ||
      modelKey ||
      modelTraceSource ||
      !text.trim() ||
      text.length > 8192 ||
      text.includes("\0") ||
      typeof goal.revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(goal.revision)
    )
      return;
    const { action, revision, expectedGoalId, expectedRevision } = goal;
    if (action === "create" && Object.keys(goal).length === 2) goalInput = { action, revision };
    else if (
      (action === "replace" || action === "continue") &&
      Object.keys(goal).length === 4 &&
      boundedToken(expectedGoalId) &&
      typeof expectedRevision === "number" &&
      Number.isSafeInteger(expectedRevision) &&
      expectedRevision > 0
    )
      goalInput = { action, revision, expectedGoalId, expectedRevision };
    else return;
  }
  const choice = input.turnModel;
  let turnModel: MobileSessionInputFields["turnModel"];
  if (choice !== undefined) {
    if (
      !isInputRecord(choice) ||
      Object.keys(choice).length !== 3 ||
      !boundedToken(choice.id) ||
      choice.id.trim() !== choice.id ||
      /[\r\n\0]/.test(choice.id) ||
      typeof choice.revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(choice.revision) ||
      !["minimal", "low", "medium", "high", "xhigh"].some((value) => value === choice.effort) ||
      nativeConnectionId ||
      modelKey
    )
      return;
    turnModel = {
      id: choice.id,
      revision: choice.revision,
      effort: choice.effort as NonNullable<MobileSessionInputFields["turnModel"]>["effort"],
    };
  }
  const selected = input.command;
  let command: MobileSessionInputFields["command"];
  if (selected !== undefined) {
    if (
      !isInputRecord(selected) ||
      Object.keys(selected).length !== 2 ||
      !boundedToken(selected.name) ||
      !/^\/[^\s/\0]+$/u.test(selected.name) ||
      typeof selected.revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(selected.revision) ||
      modelKey ||
      text.includes("\0") ||
      text.length > 8192 ||
      text.trim().split(/\s/, 1)[0] !== selected.name
    )
      return;
    command = { name: selected.name, revision: selected.revision };
  }
  return {
    text,
    attachments,
    permissionMode,
    nativeConnectionId,
    modelKey,
    modelTraceSource,
    ...(bot?.success && { bot: bot.data }),
    ...(goalInput && { goalInput }),
    ...(command && { command }),
    ...(turnModel && { turnModel }),
  };
}
