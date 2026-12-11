import type { MobileClientEvent, MobileAttachment } from "./types.js";
import { isMobileImage, validMobileUpload, MAX_MOBILE_ATTACHMENTS } from "./mobile-limits.js";

type JsonRecord = Record<string, unknown>;

const PERMISSION_MODES = new Set(["default", "acceptEdits", "bypassPermissions"]);
const KINDS = new Set(["claude-code", "codex"]);
const SCOPES = new Set(["once", "session", "project"]);
const PATH_SCOPES = new Set(["file", "dir", "tool"]);
const MAX_ID_LENGTH = 512;
const MAX_NAME_LENGTH = 512;
const MAX_PATH_LENGTH = 32_768;
const MAX_MESSAGE_LENGTH = 512 * 1024;
const MAX_HISTORY_LIMIT = 500;
const MAX_ASK_USER_ANSWERS = 32;
const MAX_TERMINAL_INPUT_LENGTH = 64 * 1024;
const MAX_TERMINAL_DIMENSION = 1000;

/** Runtime validation at the WebSocket boundary; TypeScript types do not validate JSON. */
export function parseMobileClientEvent(value: unknown): MobileClientEvent | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  const event = value;
  let valid: boolean;

  switch (event.type) {
    case "push.set": {
      const registration = event.registration;
      valid =
        boundedString(event.requestId, 128) &&
        (event.refresh === undefined || (event.refresh === true && registration !== null)) &&
        (registration === null ||
          (isRecord(registration) &&
            ((registration.platform === "ios" &&
              typeof registration.token === "string" &&
              registration.token.length <= 4096 &&
              /^(?:[0-9a-fA-F]{2})+$/.test(registration.token)) ||
              (registration.platform === "android" &&
                typeof registration.token === "string" &&
                registration.token.length <= 4096 &&
                /^[\x21-\x7e]+$/.test(registration.token)))));
      break;
    }
    case "auth.device":
      valid = boundedString(event.deviceId, MAX_ID_LENGTH) && boundedString(event.secretHash, 4096);
      break;
    case "pair.complete":
      valid =
        boundedString(event.token, MAX_ID_LENGTH) &&
        boundedTrimmedString(event.name, MAX_NAME_LENGTH) &&
        boundedString(event.secretHash, 4096);
      break;
    case "chat.send":
      valid =
        event.configuredModel === undefined &&
        event.model === undefined &&
        optionalMember(event.permissionMode, PERMISSION_MODES) &&
        boundedOptionalEmptyString(event.text, MAX_MESSAGE_LENGTH) &&
        (event.nativeConnectionId === undefined ||
          (boundedTrimmedString(event.nativeConnectionId, MAX_ID_LENGTH) &&
            !/[\r\n\0]/.test(event.nativeConnectionId))) &&
        !(event.modelKey !== undefined && event.nativeConnectionId !== undefined) &&
        (event.modelKey === undefined ||
          (boundedString(event.modelKey, MAX_ID_LENGTH) &&
            /^(codex|claude-code)\/[^\r\n\0]*$/.test(event.modelKey))) &&
        optionalBoundedString(event.sessionId, MAX_ID_LENGTH) &&
        (event.modelTraceSource === undefined ||
          (typeof event.modelTraceSource === "string" &&
            /^panel:[a-z][a-z0-9-]{0,63}$/.test(event.modelTraceSource))) &&
        optionalBoundedString(event.clientMessageId, MAX_ID_LENGTH) &&
        optionalQueueFlag(event.queue) &&
        optionalAttachments(event.attachments);
      break;
    case "attachment.upload.begin":
      valid =
        boundedString(event.clientId, MAX_ID_LENGTH) &&
        boundedString(event.name, MAX_NAME_LENGTH) &&
        validMobileUpload(event.mime, event.size);
      break;
    case "session.select":
      valid =
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        optionalBoundedString(event.recoveryId, 128);
      break;
    case "session.recovery.cancel":
      valid = true;
      break;
    case "session.outputRecovery.plan":
    case "session.outputRecovery.apply":
      valid =
        boundedString(event.sessionId, 128) &&
        boundedString(event.requestId, 128) &&
        (event.type === "session.outputRecovery.plan" ||
          (boundedString(event.planId, 128) && event.acceptHistoricalGap === true)) &&
        Object.keys(event).every((key) =>
          (event.type === "session.outputRecovery.plan"
            ? ["type", "sessionId", "requestId"]
            : ["type", "sessionId", "requestId", "planId", "acceptHistoricalGap"]
          ).includes(key),
        );
      break;
    case "session.legacyBase":
      valid =
        boundedString(event.sessionId, 128) &&
        boundedString(event.recoveryId, 128) &&
        boundedString(event.requestId, 128) &&
        ((boundedString(event.throughEventId, 512) && event.cursor === undefined) ||
          (boundedString(event.cursor, 2048) && event.throughEventId === undefined));
      break;
    case "session.browserActivity":
      valid =
        boundedString(event.sessionId, 128) &&
        boundedString(event.recoveryId, 128) &&
        boundedString(event.requestId, 128) &&
        Array.isArray(event.ids) &&
        event.ids.length > 0 &&
        event.ids.length <= 32 &&
        event.ids.every((id) => boundedString(id, 256)) &&
        Object.keys(event).every((key) =>
          ["type", "sessionId", "recoveryId", "requestId", "ids"].includes(key),
        );
      break;
    case "session.historyView":
    case "session.historyDetail":
      valid =
        boundedString(event.sessionId, 128) &&
        boundedString(event.recoveryId, 128) &&
        boundedString(event.requestId, 128) &&
        (event.type === "session.historyView"
          ? optionalBoundedString(event.before, 2048) &&
            Object.keys(event).every((key) =>
              ["type", "sessionId", "recoveryId", "requestId", "before"].includes(key),
            )
          : boundedString(event.ref, 2048) &&
            optionalBoundedString(event.cursor, 2048) &&
            Object.keys(event).every((key) =>
              ["type", "sessionId", "recoveryId", "requestId", "ref", "cursor"].includes(key),
            ));
      break;
    case "session.outputJournal":
      valid =
        boundedString(event.sessionId, 128) &&
        boundedString(event.recoveryId, 128) &&
        boundedString(event.requestId, 128) &&
        optionalBoundedString(event.after, 2048) &&
        optionalBoundedString(event.through, 2048) &&
        (event.frozenSnapshot === undefined || event.frozenSnapshot === true) &&
        (event.maxFrames === undefined ||
          (isPositiveInteger(event.maxFrames) && event.maxFrames <= 2048));
      break;
    case "session.history":
      valid = boundedString(event.sessionId, MAX_ID_LENGTH);
      break;
    case "session.create":
      valid =
        (event.inheritDesktopPermission === undefined || event.inheritDesktopPermission === true) &&
        optionalMember(event.permissionMode, PERMISSION_MODES) &&
        optionalBoundedString(event.clientRequestId, MAX_ID_LENGTH) &&
        (event.cwd === undefined || event.cwd === null || boundedPath(event.cwd)) &&
        (event.projectId === undefined ||
          event.projectId === null ||
          boundedString(event.projectId, MAX_ID_LENGTH)) &&
        optionalBoundedString(event.rootId, MAX_ID_LENGTH) &&
        (event.rootId === undefined || typeof event.projectId === "string") &&
        !(event.projectId === null && event.rootId !== undefined) &&
        optionalBoundedString(event.name, MAX_NAME_LENGTH);
      break;
    case "run.stop":
      valid = optionalBoundedString(event.sessionId, MAX_ID_LENGTH);
      break;
    case "approval.respond":
      valid =
        boundedString(event.approvalId, MAX_ID_LENGTH) &&
        (event.decision === "approve" || event.decision === "reject") &&
        optionalBoundedString(event.sessionId, MAX_ID_LENGTH) &&
        optionalBoundedString(event.connectionId, MAX_ID_LENGTH) &&
        (event.generation === undefined ||
          (Number.isSafeInteger(event.generation) && (event.generation as number) >= 0)) &&
        optionalBoundedString(event.reason, MAX_MESSAGE_LENGTH) &&
        optionalBoundedString(event.answer, MAX_MESSAGE_LENGTH) &&
        optionalMember(event.scope, SCOPES) &&
        optionalMember(event.pathScope, PATH_SCOPES);
      break;
    case "approval.keepWaiting":
      valid =
        boundedString(event.approvalId, MAX_ID_LENGTH) &&
        optionalBoundedString(event.sessionId, MAX_ID_LENGTH) &&
        optionalBoundedString(event.connectionId, MAX_ID_LENGTH) &&
        (event.generation === undefined ||
          (Number.isSafeInteger(event.generation) && (event.generation as number) >= 0));
      break;
    case "session.list":
      valid =
        optionalBoundedString(event.requestId, 128) &&
        optionalBoundedString(event.cursor, 2048) &&
        (event.cwds === undefined ||
          (Array.isArray(event.cwds) &&
            event.cwds.length > 0 &&
            event.cwds.length <= 256 &&
            event.cwds.every(boundedPath)));
      break;
    case "room.list":
      valid =
        event.includePendingApprovals === undefined ||
        typeof event.includePendingApprovals === "boolean";
      break;
    case "room.projects":
      valid = true;
      break;
    case "session.sync":
      valid =
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        optionalNonNegativeInteger(event.sinceSeq) &&
        (event.epoch === undefined || boundedTrimmedString(event.epoch, MAX_ID_LENGTH));
      break;
    case "permission.setMode":
      valid =
        optionalBoundedString(event.sessionId, MAX_ID_LENGTH) &&
        member(event.mode, PERMISSION_MODES);
      break;
    case "model.set":
      valid = boundedString(event.model, MAX_ID_LENGTH);
      break;
    case "runtime.models":
      valid =
        optionalBoundedString(event.sessionId, MAX_ID_LENGTH) &&
        optionalBoundedString(event.requestId, MAX_ID_LENGTH);
      break;
    case "goal.extend":
      valid =
        optionalBoundedString(event.requestId, MAX_ID_LENGTH) &&
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        optionalPositiveInteger(event.addTurns) &&
        optionalPositiveInteger(event.addTokenBudget) &&
        optionalPositiveInteger(event.addTimeBudgetMs) &&
        optionalPositiveInteger(event.addStopBlocks) &&
        [event.addTurns, event.addTokenBudget, event.addTimeBudgetMs, event.addStopBlocks].some(
          (amount) => amount !== undefined,
        );
      break;
    case "goal.get":
      valid =
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        boundedString(event.requestId, MAX_ID_LENGTH);
      break;
    case "goal.update":
      valid =
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        boundedString(event.requestId, MAX_ID_LENGTH) &&
        event.paused === false &&
        boundedString(event.expectedGoalId, MAX_ID_LENGTH) &&
        typeof event.expectedRevision === "number" &&
        optionalPositiveInteger(event.expectedRevision);
      break;
    case "goal.clear":
      valid =
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        optionalBoundedString(event.requestId, MAX_ID_LENGTH) &&
        ((event.expectedGoalId === undefined && event.expectedRevision === undefined) ||
          (boundedString(event.expectedGoalId, MAX_ID_LENGTH) &&
            typeof event.expectedRevision === "number" &&
            optionalPositiveInteger(event.expectedRevision)));
      break;
    case "room.create":
      valid =
        boundedPath(event.cwd) &&
        optionalBoundedString(event.name, MAX_NAME_LENGTH) &&
        optionalMember(event.kind, KINDS) &&
        optionalMember(event.permissionMode, PERMISSION_MODES) &&
        optionalBoundedString(event.requestId, MAX_ID_LENGTH);
      break;
    case "room.open":
    case "room.close":
      valid = boundedString(event.roomId, MAX_ID_LENGTH);
      break;
    case "room.send":
      valid =
        boundedString(event.roomId, MAX_ID_LENGTH) &&
        boundedOptionalEmptyString(event.text, MAX_MESSAGE_LENGTH) &&
        optionalBoundedString(event.clientMessageId, MAX_ID_LENGTH) &&
        optionalQueueFlag(event.queue) &&
        optionalAttachments(event.attachments);
      break;
    case "queue.sync":
    case "queue.clear":
    case "queue.resume":
      valid =
        queueTarget(event.target) &&
        Object.keys(event).every((key) => key === "type" || key === "target");
      break;
    case "queue.cancel":
    case "queue.retry":
      valid =
        queueTarget(event.target) &&
        boundedString(event.entryId, MAX_ID_LENGTH) &&
        Object.keys(event).every((key) => ["type", "target", "entryId"].includes(key));
      break;
    case "room.history":
      valid =
        boundedString(event.roomId, MAX_ID_LENGTH) &&
        optionalNonNegativeInteger(event.sinceSeq) &&
        (event.page === undefined || typeof event.page === "boolean") &&
        optionalBoundedString(event.cursor, 2048) &&
        optionalBoundedString(event.requestId, MAX_ID_LENGTH) &&
        (event.limit === undefined ||
          (Number.isSafeInteger(event.limit) &&
            (event.limit as number) >= 1 &&
            (event.limit as number) <= 500)) &&
        (event.cursor === undefined || (event.page === true && event.sinceSeq === undefined));
      break;
    case "ccRoom.inspectApproval":
      valid =
        boundedString(event.roomId, MAX_ID_LENGTH) &&
        boundedString(event.requestId, MAX_ID_LENGTH) &&
        boundedString(event.readId, MAX_ID_LENGTH);
      break;
    case "ccRoom.probe":
      valid =
        (event.force === undefined || typeof event.force === "boolean") &&
        optionalMember(event.kind, KINDS);
      break;
    case "ccRoom.listSessions":
      valid =
        boundedPath(event.cwd) &&
        optionalMember(event.kind, KINDS) &&
        (event.all === undefined || typeof event.all === "boolean");
      break;
    case "ccRoom.openSession":
      valid =
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        boundedPath(event.cwd) &&
        optionalMember(event.mode, PERMISSION_MODES) &&
        optionalMember(event.kind, KINDS) &&
        optionalBoundedString(event.roomId, MAX_ID_LENGTH) &&
        (event.modelKey === undefined ||
          (boundedString(event.roomId, MAX_ID_LENGTH) &&
            boundedString(event.requestId, MAX_ID_LENGTH) &&
            (event.modelKey === null ||
              (boundedString(event.modelKey, MAX_ID_LENGTH) &&
                /^(codex|claude-code)\/[^\r\n\0]+$/.test(event.modelKey))))) &&
        optionalBoundedString(event.requestId, MAX_ID_LENGTH) &&
        // A view never changes the model; subscribe-on-open is bounded like a subscribe.
        (event.view === undefined || (event.view === true && event.modelKey === undefined)) &&
        (event.transcriptLimit === undefined || isBoundedHistoryLimit(event.transcriptLimit));
      break;
    case "ccRoom.subscribeTranscript":
      valid =
        boundedString(event.roomId, MAX_ID_LENGTH) &&
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        boundedPath(event.cwd) &&
        isBoundedHistoryLimit(event.limit) &&
        optionalMember(event.kind, KINDS);
      break;
    case "ccRoom.unsubscribeTranscript":
      valid = boundedString(event.roomId, MAX_ID_LENGTH);
      break;
    case "ccRoom.readHistory":
      valid =
        boundedPath(event.cwd) &&
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        isBoundedHistoryLimit(event.limit) &&
        optionalMember(event.kind, KINDS) &&
        (event.before === undefined ||
          (Number.isSafeInteger(event.before) && (event.before as number) >= 0));
      break;
    case "session.subagents":
      valid =
        boundedString(event.requestId, MAX_ID_LENGTH) &&
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        (event.cursor === undefined || boundedString(event.cursor, 512));
      break;
    case "session.subagentControl":
      valid =
        boundedString(event.requestId, MAX_ID_LENGTH) &&
        boundedString(event.parentSessionId, MAX_ID_LENGTH) &&
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        typeof event.attempt === "string" &&
        /^[a-f0-9-]{36}$/.test(event.attempt) &&
        ((event.action === "stop" && event.prompt === undefined) ||
          (event.action === "guide" &&
            boundedString(event.prompt, 8000) &&
            (event.prompt as string).trim().length > 0));
      break;
    case "session.subagentTranscript":
      valid =
        boundedString(event.requestId, MAX_ID_LENGTH) &&
        boundedString(event.parentSessionId, MAX_ID_LENGTH) &&
        boundedString(event.sessionId, MAX_ID_LENGTH);
      break;
    case "ccRoom.takeOver":
      valid =
        boundedString(event.roomId, MAX_ID_LENGTH) &&
        boundedString(event.sessionId, MAX_ID_LENGTH) &&
        boundedPath(event.cwd) &&
        typeof event.kind === "string" &&
        KINDS.has(event.kind) &&
        boundedString(event.requestId, MAX_ID_LENGTH);
      break;
    case "ccRoom.respondApproval":
      valid =
        boundedString(event.roomId, MAX_ID_LENGTH) &&
        boundedString(event.requestId, MAX_ID_LENGTH) &&
        isRoomApprovalDecision(event.decision);
      break;
    case "terminal.list":
      valid = Object.keys(event).length === 1;
      break;
    case "terminal.open":
      valid =
        boundedString(event.requestId, MAX_ID_LENGTH) &&
        optionalTerminalId(event.terminalId) &&
        optionalBoundedString(event.projectId, MAX_ID_LENGTH) &&
        isTerminalDimension(event.cols) &&
        isTerminalDimension(event.rows);
      break;
    case "terminal.input":
      valid =
        isTerminalId(event.terminalId) &&
        (event.reply === undefined || event.reply === true) &&
        typeof event.data === "string" &&
        event.data.length > 0 &&
        event.data.length <= MAX_TERMINAL_INPUT_LENGTH;
      break;
    case "terminal.resize":
      valid =
        isTerminalId(event.terminalId) &&
        isTerminalDimension(event.cols) &&
        isTerminalDimension(event.rows);
      break;
    case "terminal.detach":
    case "terminal.kill":
      valid = isTerminalId(event.terminalId);
      break;
    default:
      valid = false;
  }

  return valid ? (event as MobileClientEvent) : undefined;
}

/** Same alphabet the Desktop pty layer accepts; anything else never reaches it. */
function isTerminalId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_ID_LENGTH &&
    value.startsWith("term:") &&
    !value.includes("..") &&
    /^[A-Za-z0-9_.:@-]+$/.test(value)
  );
}

function optionalTerminalId(value: unknown): boolean {
  return value === undefined || isTerminalId(value);
}

function isTerminalDimension(value: unknown): value is number {
  return isPositiveInteger(value) && value <= MAX_TERMINAL_DIMENSION;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function boundedOptionalEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength;
}

function boundedTrimmedString(value: unknown, maxLength: number): value is string {
  return boundedString(value, maxLength) && value.trim().length > 0 && !value.includes("\0");
}

function boundedPath(value: unknown): value is string {
  return boundedString(value, MAX_PATH_LENGTH) && !value.includes("\0");
}

function optionalBoundedString(value: unknown, maxLength: number): boolean {
  return value === undefined || boundedString(value, maxLength);
}

function member(value: unknown, values: ReadonlySet<string>): boolean {
  return typeof value === "string" && values.has(value);
}

function optionalMember(value: unknown, values: ReadonlySet<string>): boolean {
  return value === undefined || member(value, values);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function optionalNonNegativeInteger(value: unknown): boolean {
  return value === undefined || isNonNegativeInteger(value);
}

function optionalPositiveInteger(value: unknown): boolean {
  return value === undefined || isPositiveInteger(value);
}

function isBoundedHistoryLimit(value: unknown): value is number {
  return isPositiveInteger(value) && value <= MAX_HISTORY_LIMIT;
}

function optionalQueueFlag(value: unknown): boolean {
  return value === undefined || value === true;
}

function queueTarget(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (value.kind === "session")
    return (
      boundedTrimmedString(value.sessionId, MAX_ID_LENGTH) &&
      keys.every((key) => key === "kind" || key === "sessionId")
    );
  return (
    value.kind === "room" &&
    boundedTrimmedString(value.roomId, MAX_ID_LENGTH) &&
    keys.every((key) => key === "kind" || key === "roomId")
  );
}

function optionalAttachments(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.length <= MAX_MOBILE_ATTACHMENTS && value.every(isAttachment))
  );
}

function isAttachment(value: unknown): value is MobileAttachment {
  if (
    !isRecord(value) ||
    !boundedString(value.clientId, MAX_ID_LENGTH) ||
    !boundedString(value.name, MAX_NAME_LENGTH) ||
    !validMobileUpload(value.mime, value.size)
  ) {
    return false;
  }
  return value.transport === "inline"
    ? isMobileImage(value.mime) && boundedString(value.dataUrl, MAX_MESSAGE_LENGTH)
    : value.transport === "upload" && boundedString(value.uploadId, MAX_ID_LENGTH);
}

function isAnswerRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_ASK_USER_ANSWERS &&
    entries.every(
      ([question, answer]) =>
        question.length <= MAX_MESSAGE_LENGTH &&
        boundedOptionalEmptyString(answer, MAX_MESSAGE_LENGTH),
    )
  );
}

export function isRoomApprovalDecision(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.behavior === "allow") {
    return (
      Object.keys(value).every((k) =>
        ["behavior", "answer", "answers", "updatedInput"].includes(k),
      ) &&
      (value.answer === undefined ||
        boundedOptionalEmptyString(value.answer, MAX_MESSAGE_LENGTH)) &&
      (value.answers === undefined || isAnswerRecord(value.answers)) &&
      (value.updatedInput === undefined || isRecord(value.updatedInput))
    );
  }
  return (
    value.behavior === "deny" &&
    Object.keys(value).every((k) => k === "behavior" || k === "message") &&
    boundedOptionalEmptyString(value.message, MAX_MESSAGE_LENGTH)
  );
}
