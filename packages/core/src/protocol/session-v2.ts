import { botDirectoryMethod } from "../session/bot-conversation.js";
export * from "../session/bot-conversation.js";
export { validSessionMessagePlan } from "../session/validate-message-plan.js";
import { z } from "zod";
import { sessionIdSchema } from "../session/session-id-schema.js";
import { sessionItemLimits } from "../session/item-fold/limits.js";
import { utf8Length } from "../session/item-fold/utf8.js";
import { createResponse, ErrorCodes, type RpcRequest } from "./types.js";
import {
  sessionPermissionModes,
  sessionV3CapabilityFields,
  sessionV3Methods,
  sessionV3Notifications,
  sessionV3ReadMethods,
  sessionVersion3,
  sessionVersion4,
} from "./session-v3.js";

export type {
  LocalSessionPort,
  LocalSessionInput,
  LocalSessionResult,
  LocalSessionGoals,
} from "./session-local.js";
export type {
  MobileClientEvent,
  MobileServerEvent,
  MobileTurnQueueState,
} from "./mobile-remote-types.js";
export { sessionRoomWire } from "./session-rooms.js";
export { isPermissionMode, newSessionPermission } from "../permission-mode.js";
export { continuationPermission } from "../profile/permission-ceiling.js";
export * from "./session-v3.js";
export * from "./session-v3-items.js";
// The fold is pure and dependency-free, so the Host projector, the live layer
// and the shared client reach it through this one entry.
export * from "../session/item-fold/index.js";

/** The v3 history handlers a Host may opt into independently of the directory. */
export const sessionHistoryReadMethods = Object.freeze([
  "session-v2/sessions/open",
  "session-v2/turns/list",
  "session-v2/items/list",
  "session-v2/items/read",
  "session-v2/sessions/changes",
] as const satisfies readonly (keyof typeof sessionV3Methods)[]);
export type SessionHistoryReadMethod = (typeof sessionHistoryReadMethods)[number];

export function isSessionHistoryReadMethod(method: unknown): method is SessionHistoryReadMethod {
  return sessionHistoryReadMethods.some((name) => name === method);
}

export const sessionHistoryEnvelopeReserve = 1024;
export const sessionHistorySizeError = Object.freeze({
  code: ErrorCodes.InternalError,
  message: "会话历史读取响应超过字节上限",
});

/** 只扣掉 null 占位值，保留实际标识的 JSON 转义和整个成功信封。 */
export function sessionHistoryEnvelopeBytes(id: RpcRequest["id"]): number {
  return utf8Length(JSON.stringify(createResponse(id, null))) - 4;
}

// 同一标识在两种信封中的编码相同，固定差值只需计算一次。
const historyErrorExtraBytes =
  utf8Length(JSON.stringify({ jsonrpc: "2.0", id: 0, error: sessionHistorySizeError })) -
  sessionHistoryEnvelopeBytes(0);

/** 按请求视图确定整包上限，单轮降级不会改变本次请求的预算。 */
export function sessionHistoryPageBytes(
  method: SessionHistoryReadMethod,
  params: RpcRequest["params"],
) {
  if (method !== "session-v2/sessions/open") return sessionItemLimits.pageBytes;
  const page = params?.initialTurnsPage;
  const view = page && typeof page === "object" && "itemsView" in page ? page.itemsView : undefined;
  return view === "full" || view === "notLoaded" ? sessionItemLimits.pageBytes : 100 * 1024;
}

export function sessionHistoryResponseBudget(
  method: SessionHistoryReadMethod,
  params: RpcRequest["params"],
  id: RpcRequest["id"],
) {
  const envelopeBytes = sessionHistoryEnvelopeBytes(id);
  const limit = sessionHistoryPageBytes(method, params);
  return {
    envelopeBytes,
    errorFits: envelopeBytes + historyErrorExtraBytes <= limit,
    fitsResult(result: unknown) {
      // 分页已经为普通信封留出了空间。
      return (
        envelopeBytes <= sessionHistoryEnvelopeReserve ||
        envelopeBytes + utf8Length(JSON.stringify(result)) <= limit
      );
    },
  };
}

export const sessionInputMethods = [
  "session-v2/sessions/submitInput",
  "session-v2/sessions/getInputReceipt",
] as const;
export type SessionInputMethod = (typeof sessionInputMethods)[number];
export const sessionInputConflict = -32022;
export const sessionHistoryTooLarge = -32023;
/** The operation was declined before handoff. The Session grant is still valid. */
export const sessionOperationUnsupported = -32024;
/** A draft was promoted, is busy, or its preparation proof no longer matches. */
export const sessionDraftConflict = -32025;
export const sessionUpgradeRequired = -32020;
export const sessionDirectoryChanged = -32021;
export const sessionAccessRevoked = -32010;
/** The computer has too little free disk space for the requested phone uploads. */
export const mobileUploadNoSpace = -32026;
/** Host-private workspace for ordinary Sessions explicitly created without a project. */
export const unassignedSessionProject = "session-v2:unassigned";

/** Methods available only on a paired mobile transport. */
export const mobilePrepareInputAttachments = "session-v2/sessions/prepareAttachments";
export const mobileReadWorkspaceFile = "session-v2/sessions/readWorkspaceFile";
export type MobileHostReadMethod =
  | "initialize"
  | "session-v2/projects/list"
  | SessionInputMethod
  | "session-v2/sessions/bots"
  | "session-v2/sessions/resolveWriter"
  | "session-v2/sessions/queue"
  | "session-v2/sessions/inputCapabilities"
  | "session-v2/sessions/openQuickChat"
  | "session-v2/sessions/closeQuickChat"
  | "session-v2/sessions/stop"
  | SessionHistoryReadMethod
  | SessionDirectoryMethod
  | typeof mobileReadWorkspaceFile;
export type MobileSessionReadMethod =
  | MobileHostReadMethod
  | SessionV3Method
  | typeof mobilePrepareInputAttachments;
export const mobileActivity = z.strictObject({
  sessions: z
    .array(
      z.strictObject({
        sessionId: z.string().min(1).max(128),
        origin: z.enum(["desktop", "automation"]).optional(),
        runtime: z.enum(["codex", "claude-code", "acp"]).optional(),
        status: z.enum(["active", "paused", "completed", "failed", "stopped", "unknown"]),
        updatedAt: z.number().int().nonnegative().optional(),
        live: z.boolean().optional(),
      }),
    )
    .max(64)
    .optional(),
  media: z
    .array(
      z.strictObject({
        itemId: z.string().min(1).max(256),
        attachmentId: z.string().min(1).max(128).optional(),
        name: z.string().max(512).optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        preview: z.enum(["thumbnail", "original", "file", "unavailable"]),
      }),
    )
    .max(768)
    .optional(),
});
export type MobileActivity = z.infer<typeof mobileActivity>;
/** `data.delivery` is "not_sent" only when the Host proved that it registered nothing for this input. */
export type MobileSessionReadReply =
  | { result: unknown }
  | { error: { code: number; message: string; data?: unknown } };

const id = z.string().min(1).max(256);
const sessionId = sessionIdSchema();
const revision = z.number().int().nonnegative();
const scope = { hostId: id, projectId: id, sessionId };
export const mobileWorkspaceFile = z.strictObject({
  ...scope,
  turnId: z.string().min(1).max(512),
  itemId: z.string().min(1).max(512),
  workspace: z.string().min(1).max(32768),
  target: z.string().min(1).max(4096),
});
export const mobileFilePreview = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ok"), text: z.string().max(524288) }),
  // "unsupported" is a place previews never read; "denied" is lost authority. A
  // phone that predates "unsupported" reports such a file as unavailable.
  z.strictObject({
    status: z.enum(["missing", "denied", "unsupported", "binary", "too-large", "unavailable"]),
  }),
]);
export type MobileFilePreview = z.infer<typeof mobileFilePreview>;

/** Parse only an explicit link destination. Containment is checked on the Host. */
export function workspaceFileLink(target: string) {
  if (!target || target.length > 4096 || /%(?:2f|5c)/i.test(target)) return;
  let value: string;
  try {
    value = decodeURIComponent(target).replace(/\\/g, "/");
  } catch {
    return;
  }
  if (
    value !== value.trim() ||
    /[\u0000-\u001f\u007f<>?"|*]/u.test(value) ||
    value.startsWith("//")
  )
    return;
  const suffix = /(?::|#L)([1-9]\d{0,8})$/.exec(value);
  const path = suffix ? value.slice(0, suffix.index) : value;
  if (/[#:]/.test(path.replace(/^[a-z]:\//i, "")) || path.split("/").includes("..")) return;
  if (
    !/\.(?:md|markdown|mdx|txt|rst|[cm]?[jt]sx?|jsonc?|css|scss|html?|xml|ya?ml|toml|ini|sql|py|rb|rs|go|java|kt|swift|c|cpp|cc|h|hpp|cs|sh|vue|svelte|diff|patch|csv)$/i.test(
      path,
    )
  )
    return;
  return { path, line: suffix ? Number(suffix[1]) : undefined };
}

/** Only literal inline links are eligible. Skip images, escapes and code examples. */
export function* messageFileLinks(text: string) {
  const pattern =
    /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`|\[([^[\]\n]{1,512})\]\((?:<([^<>\n]{1,4096})>|([^()\n]{1,4096}))\)/g;
  for (const match of text.matchAll(pattern)) {
    const target = match[2] ?? match[3];
    if (!target || /[!\\]/.test(text[match.index! - 1] ?? "") || !workspaceFileLink(target))
      continue;
    yield { label: match[1]!, target, index: match.index!, length: match[0].length };
  }
}

const operationKey = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/);
const inputIds = { operationId: operationKey, inputId: operationKey };
const receiptScope = { ...scope, ...inputIds };
const inputKey = z.strictObject(receiptScope);
export const mobileInputAttachmentBatch = {
  params: inputKey.extend({
    modelKey: z.string().min(1).max(512).optional(),
    nativeConnectionId: z.string().min(1).max(512).optional(),
    /** Only sent after the Host advertised `largeUploads`. */
    resumable: z.literal(true).optional(),
    uploads: z
      .array(
        z.strictObject({
          clientId: z.string().min(1).max(512),
          name: z.string().min(1).max(512),
          mime: z.string().min(1).max(128),
          size: revision,
        }),
      )
      .min(1)
      .max(4),
  }),
  result: z
    .array(
      z.strictObject({
        clientId: z.string().min(1).max(512),
        uploadId: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
        putUrl: z.string().regex(/^\/api\/mobile\/uploads\/[A-Za-z0-9_-]{32}$/),
        expiresAt: revision,
        /** Confirmed bytes of an earlier attempt. Present only for `resumable` requests. */
        receivedBytes: revision.optional(),
      }),
    )
    .max(4),
};
export type MobileInputAttachmentBatch = z.infer<typeof mobileInputAttachmentBatch.params>;
const goalVersion = z.strictObject({
  goalId: id,
  revision: z.number().int().positive(),
});
/** An explicit change always names the version the author saw. A null
 * expected version means "only if there is no live Goal". */
export const sessionGoalAction = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("startGoal"),
    objective: z
      .string()
      .max(64 * 1024)
      .refine((text) => !!text.trim()),
    expected: goalVersion.nullable(),
  }),
  goalVersion.extend({ kind: z.literal("continueGoal") }),
  goalVersion
    .extend({
      kind: z.literal("answerGoal"),
      questionKey: z
        .string()
        .min(1)
        .max(512 * 1024),
    })
    .refine(({ questionKey, goalId, revision }) => {
      try {
        const parts: unknown = JSON.parse(questionKey);
        return (
          Array.isArray(parts) &&
          typeof parts[2] === "string" &&
          !!parts[2].trim() &&
          parts[2].length <= 64 * 1024 &&
          questionKey === JSON.stringify([goalId, revision, parts[2]])
        );
      } catch {
        return false;
      }
    }),
]);
export type SessionGoalAction = z.infer<typeof sessionGoalAction>;
const inputReceipt = z.discriminatedUnion("status", [
  z.strictObject({ ...receiptScope, status: z.literal("accepted"), turnId: id }),
  z.strictObject({ ...receiptScope, status: z.enum(["unknown", "missing"]) }),
  z.strictObject({ ...receiptScope, status: z.literal("rejected"), message: z.string().max(1024) }),
]);

const project = z.strictObject({ projectId: id, name: z.string().max(512) });
export type SessionInput = SessionV3Params<"session-v2/sessions/submitInput">;
export type SessionInputKey = z.infer<typeof inputKey>;
export type SessionInputReceipt = SessionV3Result<"session-v2/sessions/getInputReceipt">;

/** Canonical intent encoding shared by receipt lookup and admission. */
export function encodeSessionInputIntent({
  channel,
  input,
}: Pick<SessionInput, "channel" | "input">) {
  // The workbench regenerates the peer directory and loaded history on
  // every attempt. Keep both on the wire, outside the user's input identity.
  if (channel === "work") {
    const { sessionMessageTargets: _targets, initialContext: _history, ...intent } = input;
    input = intent;
  }
  return JSON.stringify([channel, input], (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
}

// Additional commands are probed after initialize. Older v3 peers strictly
// validate both halves of the handshake, including the read method enum.
const inputExtensions = [
  "session-v2/sessions/bots",
  "session-v2/sessions/resolveWriter",
  "session-v2/sessions/queue",
  "session-v2/sessions/runtimeCapabilities",
  "session-v2/sessions/control",
  "session-v2/sessions/inputCapabilities",
  "session-v2/sessions/prepareDraft",
  "session-v2/sessions/discardDraft",
  "session-v2/sessions/openQuickChat",
  "session-v2/sessions/closeQuickChat",
  "session-v2/sessions/stop",
] as const;
const inputCommands = [...sessionInputMethods, ...inputExtensions] as const;
const draftAddress = z.strictObject({ hostId: id, projectId: id, sessionId: id });
const quickView = { ref: id, viewId: id };
const quickChatId = z
  .string()
  .max(128)
  .regex(/^qchat-[a-zA-Z0-9-]+$/);
const inputValue = z.json();
const quickTarget = z.strictObject({ kind: z.literal("quickChat"), ref: id });
/** Only user content crosses this boundary. Attachment ownership is verified
 * by the authenticated transport before dispatch. */
export const sessionQuickChatInput = z
  .strictObject({
    target: quickTarget,
    text: z.string().max(512 * 1024),
    displayText: z
      .string()
      .max(512 * 1024)
      .optional(),
    attachments: z.array(inputValue).optional(),
  })
  .refine((value) => !!value.text.trim() || !!value.attachments?.length);

const legacyInput = z.strictObject({
  ...receiptScope,
  channel: z.enum(["work", "native", "external", "mobile"]),
  input: z.record(z.string(), inputValue),
});
// Keep the shared input envelope for callers, while publishing each channel's
// restrictions in the JSON schema as well as enforcing them on the wire.
type LegacyInput = z.infer<typeof legacyInput>;
const submitParams: z.ZodType<
  Omit<LegacyInput, "channel"> & {
    channel: LegacyInput["channel"] | "session";
  }
> = z.union([
  legacyInput,
  z.strictObject({
    ...receiptScope,
    sessionId: quickChatId,
    channel: z.literal("session"),
    input: sessionQuickChatInput,
  }),
]);

// Session commands are additional v3 methods. Keep them out of the strict
// read-method enum understood by already shipped clients.
const runtimeCapabilities = z.strictObject({
  permissionModes: z
    .array(z.enum(sessionPermissionModes))
    .min(1)
    .max(sessionPermissionModes.length),
  goal: z.boolean(),
  answerRunningGoal: z.boolean(),
  append: z.boolean(),
  quickChat: z.boolean(),
  effort: z.boolean(),
  compact: z.boolean(),
  handoff: z.boolean(),
  // Opt in because existing clients validate the exact shape of this reply.
  // Describes the runtime tool, never permission to contact a specific Session.
  sessionMessages: z.boolean().optional(),
});
// Queue commands share directory authority but do not expand the old hello enum.
const queueItem = {
  id: operationKey,
  inputId: operationKey,
  text: z.string().max(512 * 1024),
  payload: z.record(z.string(), inputValue).optional(),
};
const queueFence = { generation: id, expected: revision };
const queueAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read") }),
  z.strictObject({
    kind: z.literal("enqueue"),
    generation: id,
    item: z.strictObject(queueItem),
    priority: z.literal("goal").optional(),
    guideRunId: id.optional(),
    /** Read by the turn that is running, where its runtime can. Absent: a turn of its own. */
    deliver: z.literal("current").optional(),
    expected: revision.optional(),
  }),
  z.strictObject({ kind: z.literal("guide"), ...queueFence, expectedRunId: id }),
  z.strictObject({ kind: z.literal("move"), ...queueFence, id: operationKey, to: revision }),
  z.strictObject({ kind: z.literal("cancel"), ...queueFence, id: operationKey }),
  z.strictObject({ kind: z.literal("copyText"), ...queueFence, id: operationKey }),
  z.strictObject({ kind: z.literal("retry"), ...queueFence, id: operationKey }),
  z.strictObject({ kind: z.literal("pause"), ...queueFence }),
  z.strictObject({ kind: z.literal("resume"), ...queueFence }),
  z.strictObject({
    kind: z.literal("claim"),
    ...queueFence,
    id: operationKey,
    mode: z.enum(["offer", "send"]),
    relay: z.array(operationKey).min(1).max(19).optional(),
  }),
  z.strictObject({
    kind: z.literal("resolve"),
    generation: id,
    id: operationKey,
    token: id,
    outcome: z.enum(["queued", "delivered", "unconfirmed", "withdrawn", "rejected"]),
  }),
]);
const queueSnapshot = z.strictObject({
  dispatchInfo: z.literal(1).optional(),
  hostDispatch: z.literal(true).optional(),
  waitInfo: z.literal(1).optional(),
  hostId: id,
  sessionId: id,
  generation: id,
  version: revision,
  paused: z.boolean(),
  token: id.optional(),
  accessInfo: z.literal(1).optional(),
  copiedText: z
    .string()
    .max(512 * 1024)
    .optional(),
  items: z
    .array(
      z.strictObject({
        ...queueItem,
        mine: z.boolean(),
        createdAt: revision,
        status: z.enum(["queued", "unconfirmed", "rejected"]),
        removable: z.literal(true).optional(),
        retryable: z.literal(true).optional(),
        held: z.literal("access_removed").optional(),
        copyable: z.literal(true).optional(),
        deliver: z.literal("current").optional(),
        /** `insert`: the running turn has it and reads it at its next step.
         * `window`: its runtime starts only from an open window of the computer. */
        wait: z.enum(["insert", "window"]).optional(),
      }),
    )
    .max(20),
});

const goalExpected = { expectedGoalId: id, expectedRevision: revision };
const control = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("append"),
    expectedRunId: id,
    inputId: operationKey,
    id: operationKey,
    text: z.string().max(512 * 1024),
    queueOnly: z.literal(true).optional(),
    attachments: z.array(inputValue).max(64).optional(),
  }),
  z.strictObject({ kind: z.literal("withdraw"), id: operationKey }),
  z.strictObject({
    kind: z.literal("stop"),
    expectedRunId: id.optional(),
    keepGoal: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("goalGet") }),
  z.strictObject({ kind: z.literal("goalClear") }),
  z.strictObject({ kind: z.literal("goalDelete"), ...goalExpected }),
  z
    .strictObject({
      kind: z.literal("goalUpdate"),
      ...goalExpected,
      objective: z
        .string()
        .min(1)
        .max(512 * 1024)
        .optional(),
      paused: z.boolean().optional(),
      interrupted: z.literal(true).optional(),
    })
    .refine(
      (action) =>
        !action.interrupted || (action.paused === false && action.objective === undefined),
    ),
  z.strictObject({
    kind: z.literal("goalExtend"),
    addTurns: revision.optional(),
    addTokenBudget: revision.optional(),
    addTimeBudgetMs: revision.optional(),
    addStopBlocks: revision.optional(),
    operationId: operationKey.optional(),
  }),
]);
const controlResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("completed"), value: inputValue }),
  z.strictObject({ kind: z.literal("inserted"), turnId: id }),
  z.strictObject({ kind: z.literal("pending"), turnId: id }),
  z.strictObject({ kind: z.literal("queued"), turnId: id }),
  z.strictObject({ kind: z.literal("unsupported") }),
  z.strictObject({ kind: z.literal("stale") }),
  z.strictObject({ kind: z.literal("unknown") }),
]);
export type SessionRuntimeCapabilities = z.infer<typeof runtimeCapabilities>;
export type SessionControl = z.infer<typeof control>;
export type SessionControlResult = z.infer<typeof controlResult>;

export const sessionV3 = {
  initialize: {
    params: z.strictObject({
      sessionVersions: z.array(revision).min(1).max(16),
      inputReceipts: z.literal(true).optional(),
      ordinaryInput: z.literal(true).optional(),
    }),
    result: z.strictObject({
      sessionVersion: z.union([z.literal(sessionVersion3), z.literal(sessionVersion4)]),
      hostId: id,
      capabilities: z.strictObject({
        methods: z.array(z.enum(["session-v2/projects/list", ...sessionV3ReadMethods])),
        ...sessionV3CapabilityFields,
        inputReceipts: z.literal(true).optional(),
        ordinaryInput: z.literal(true).optional(),
      }),
    }),
  },
  "session-v2/sessions/bots": botDirectoryMethod(id, sessionId),
  "session-v2/sessions/inputCapabilities": {
    params: z.strictObject({ hostId: id }),
    result: z.strictObject({
      hostId: id,
      drafts: z.boolean(),
      goals: z.boolean(),
      quickChat: z.boolean(),
    }),
  },
  "session-v2/sessions/prepareDraft": {
    params: z.union([
      draftAddress,
      draftAddress.extend({
        // Only an update can carry a proof. The port supplies it, never the UI.
        draftId: id.optional(),
        settings: z.strictObject({
          model: z.string().min(1).max(512).optional(),
          permission: z.enum(sessionPermissionModes).optional(),
          effort: z.string().min(1).max(64).optional(),
        }),
      }),
    ]),
    result: draftAddress.extend({ draftId: id }),
  },
  "session-v2/sessions/discardDraft": {
    params: draftAddress.extend({ draftId: id }),
    result: z.strictObject({ discarded: z.literal(true) }),
  },
  "session-v2/sessions/openQuickChat": {
    params: draftAddress.extend({ draftId: id.optional(), ref: id.optional() }),
    result: z.discriminatedUnion("kind", [
      draftAddress.extend({
        kind: z.literal("open"),
        childSessionId: quickChatId,
        ...quickView,
      }),
      z.strictObject({ kind: z.literal("unsupported"), operation: z.literal("quickChat") }),
    ]),
  },
  "session-v2/sessions/closeQuickChat": {
    params: draftAddress.extend(quickView),
    result: z.strictObject({ closed: z.literal(true) }),
  },
  "session-v2/sessions/stop": {
    params: draftAddress.extend({ expectedRunId: id, target: quickTarget.optional() }),
    result: z.strictObject({ stopped: z.boolean() }),
  },
  "session-v2/sessions/submitInput": {
    params: submitParams,
    result: z.strictObject({ receipt: inputReceipt }),
  },
  "session-v2/sessions/getInputReceipt": {
    params: inputKey.extend({
      inputDigest: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    }),
    result: inputReceipt,
  },
  "session-v2/projects/list": {
    params: z.strictObject({ hostId: id }),
    result: z.strictObject({ hostId: id, projects: z.array(project) }),
  },
  ...sessionV3Methods,
  "session-v2/sessions/resolveWriter": {
    params: z.strictObject({
      hostId: id,
      sessionId: id,
      createdAt: revision,
      action: z.enum(["retry", "fork"]),
      operationId: operationKey,
    }),
    result: z.strictObject({
      hostId: id,
      sessionId: id,
      outcome: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("occupied") }),
        z.strictObject({ kind: z.literal("available") }),
        z.strictObject({ kind: z.literal("forked"), sessionId: id }),
        z.strictObject({ kind: z.literal("failed") }),
      ]),
    }),
  },
  "session-v2/sessions/queue": {
    params: z.strictObject({
      hostId: id,
      sessionId: id,
      accessInfo: z.literal(1).optional(),
      dispatchInfo: z.literal(1).optional(),
      waitInfo: z.literal(1).optional(),
      action: queueAction,
    }),
    result: queueSnapshot,
  },
  "session-v2/sessions/runtimeCapabilities": {
    params: z.strictObject({
      hostId: id,
      model: z.string().min(1).max(512).nullable(),
      includeSessionMessages: z.literal(true).optional(),
      target: z.union([
        z.strictObject({ sessionId: id }),
        z.strictObject({ projectId: id }),
        z.strictObject({ noRepo: z.literal(true) }),
      ]),
    }),
    result: z.strictObject({ hostId: id, capabilities: runtimeCapabilities.nullable() }),
  },
  "session-v2/sessions/control": {
    params: z.strictObject({ hostId: id, sessionId: id, action: control }),
    result: controlResult,
  },
} as const;
export type SessionV3Method = keyof typeof sessionV3;
export type SessionV3Params<M extends SessionV3Method> = z.infer<(typeof sessionV3)[M]["params"]>;
export type SessionV3Result<M extends SessionV3Method> = z.infer<(typeof sessionV3)[M]["result"]>;

/** Newest first: what a client offers and the order a Host chooses in. */
export const supportedSessionVersions = [sessionVersion4, sessionVersion3] as const;
export type SupportedSessionVersion = (typeof supportedSessionVersions)[number];

export function negotiateSessionVersion(offered: readonly number[]) {
  return supportedSessionVersions.find((version) => offered.includes(version));
}

/**
 * A result or notification as `version` defines it. Older clients parse every
 * reply strictly, so a field they do not know would cost them the whole Session.
 * Every connection passes what it sends through here.
 */
export function sessionPayload<T>(version: SupportedSessionVersion | undefined, payload: T): T {
  if (version === sessionVersion4 || !payload || typeof payload !== "object") return payload;
  const { turn, turns, data } = payload as { turn?: unknown; turns?: unknown; data?: unknown };
  // Most payloads carry none of them. They go out as they are, not as a copy.
  const strip = (list: unknown) => Array.isArray(list) && list.some(hasV4);
  if (!hasV4(turn) && !strip(turns) && !strip(data)) return payload;
  return {
    ...payload,
    ...(hasV4(turn) && { turn: withoutV4(turn) }),
    ...(strip(turns) && { turns: (turns as unknown[]).map(withoutV4) }),
    ...(strip(data) && { data: (data as unknown[]).map(withoutV4) }),
  };
}

/** What version 4 added to a turn. */
const turnFieldsV4 = ["model", "steps", "sources"] as const;
/** `stats` tells a turn from an item, whose own fields are left alone. */
function hasV4(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    "stats" in value &&
    turnFieldsV4.some((field) => field in value)
  );
}
function withoutV4(value: unknown) {
  if (!hasV4(value)) return value;
  const turn = { ...value };
  for (const field of turnFieldsV4) delete turn[field];
  return turn;
}

export function isSessionMethod(method: unknown): method is SessionV3Method {
  return typeof method === "string" && Object.hasOwn(sessionV3, method);
}

const projectsMethod = "session-v2/projects/list";
// Independently enabled by a trusted directory adapter, never by a history method list.
const directoryMethods = [
  "session-v2/sessions/list",
  "session-v2/sessions/updateSettings",
  "session-v2/sessions/updateMeta",
  "session-v2/sessions/subscribeDirectory",
  "session-v2/sessions/unsubscribeDirectory",
] as const;
export type SessionDirectoryMethod = (typeof directoryMethods)[number];
export const sessionSubscriptionMethods = [
  "session-v2/sessions/subscribe",
  "session-v2/sessions/unsubscribe",
] as const;
export type SessionSubscriptionMethod = (typeof sessionSubscriptionMethods)[number];
export function isSessionSubscriptionMethod(method: unknown): method is SessionSubscriptionMethod {
  return sessionSubscriptionMethods.some((m) => m === method);
}
const hostV3Reads = [
  projectsMethod,
  ...sessionHistoryReadMethods,
  ...directoryMethods,
  ...sessionSubscriptionMethods,
] as const;
const hostV3Methods = [...hostV3Reads, ...inputCommands];
type SessionHostMethod = (typeof hostV3Methods)[number];

/** Synchronous Hosts use the same enabled history subset here and in initialize. */
export function sessionHostMethodAvailable(
  method: string,
  version: SupportedSessionVersion | undefined,
  history: readonly SessionHistoryReadMethod[] = [],
  directory?: { push: boolean },
  live = false,
): method is SessionHostMethod {
  return (
    supportedSessionVersions.some((known) => known === version) &&
    (method === projectsMethod ||
      (live === true && isSessionSubscriptionMethod(method)) ||
      (!!directory &&
        directoryMethods.some((name, i) => name === method && (directory.push || i < 3))) ||
      inputCommands.some((name) => name === method) ||
      (isSessionHistoryReadMethod(method) && Array.isArray(history) && history.includes(method)))
  );
}

/** Validate the selected handler's result before it leaves a v3 connection. */
export function validateSessionV3HostResult(method: string, result: unknown) {
  const name = hostV3Methods.find((name) => name === method);
  if (!name) throw new Error("Unavailable session method");
  sessionV3[name].result.parse(result);
}

export function sessionHostInitialize(
  version: SupportedSessionVersion,
  hostId: string,
  {
    inputReceipts,
    ordinaryInput,
  }: Pick<SessionV3Params<"initialize">, "inputReceipts" | "ordinaryInput">,
  history: readonly SessionHistoryReadMethod[] = [],
  directory?: { push: boolean },
  live = false,
) {
  const input = {
    ...(inputReceipts && { inputReceipts }),
    ...(ordinaryInput && { ordinaryInput }),
  };
  const capabilities = {
    methods: hostV3Reads.filter((m) =>
      sessionHostMethodAvailable(m, version, history, directory, live),
    ),
    push: live === true || directory?.push === true,
    maxTurnsPage: sessionItemLimits.turnsPageMax,
    maxItemsPage: sessionItemLimits.itemsPageMax,
    ...input,
  };
  return sessionV3.initialize.result.parse({
    sessionVersion: version,
    hostId,
    capabilities,
  });
}

/** One per asynchronous transport connection. A later hello supersedes an
 * outstanding one. Failed attempts never replace the last successful version. */
export class SessionNegotiation {
  private attempt = 0;
  private selected?: SupportedSessionVersion;
  private hostId?: string;
  private reads = new Map<string, symbol>();

  get version() {
    return this.selected;
  }

  methodAvailable(method: string): method is SessionHostMethod {
    if (!this.selected) return false;
    if (method === "session-v2/sessions/bots") return !!this.readGrant(method);
    if (method === "session-v2/sessions/queue" || method === "session-v2/sessions/resolveWriter")
      return !!this.readGrant(method);
    return this.reads.has(method) || inputCommands.some((name) => name === method);
  }

  /** Continuous reads keep their grants. Each new hello retires session watches. */
  readGrant(method: string) {
    if (method === "session-v2/sessions/bots") return this.reads.get("session-v2/sessions/list");
    return this.reads.get(
      method === "session-v2/sessions/queue" || method === "session-v2/sessions/resolveWriter"
        ? "session-v2/sessions/updateSettings"
        : method,
    );
  }

  /** A new hello may have completed while this request was awaiting the Host. */
  acceptsResult(method: string, result: unknown, grant?: symbol): boolean {
    if (grant !== undefined && grant !== this.readGrant(method)) return false;
    if (!this.methodAvailable(method)) return false;
    validateSessionV3HostResult(method, result);
    return true;
  }

  begin(params: unknown) {
    const attempt = ++this.attempt;
    return (result: unknown, expectedHostId?: string) => {
      if (attempt !== this.attempt) return false;
      const hello = sessionV3.initialize.params.parse(params);
      const reply = sessionV3.initialize.result.parse(result);
      if (!hello.sessionVersions.includes(reply.sessionVersion))
        throw new Error("Unexpected session version");
      if (expectedHostId !== undefined && reply.hostId !== expectedHostId)
        throw new Error("Unexpected session Host");
      const reads = new Map<string, symbol>();
      for (const method of hostV3Reads) {
        if (
          !reply.capabilities.push &&
          (isSessionSubscriptionMethod(method) ||
            directoryMethods.slice(3).some((name) => name === method))
        )
          continue;
        if (reply.capabilities.methods.includes(method))
          reads.set(
            method,
            (!isSessionSubscriptionMethod(method) &&
              this.hostId === reply.hostId &&
              this.reads.get(method)) ||
              Symbol(method),
          );
      }
      this.hostId = reply.hostId;
      this.reads = reads;
      this.selected = reply.sessionVersion;
      return true;
    };
  }
}

function methodTableSchema(table: Record<string, { params: z.ZodType; result: z.ZodType }>) {
  return z.strictObject(
    Object.fromEntries(
      Object.entries(table).map(([name, method]) => [name, z.strictObject(method)]),
    ),
  );
}

/**
 * Snapshot of the session methods and notifications
 * (`tests/fixtures/session-v3.schema.json`). JSON-RPC framing is inherited
 * from Desktop Host. Regenerate after a contract change with:
 *
 *   bun -e 'import {sessionV3JsonSchema as s} from "./packages/core/src/protocol/session-v2.ts";
 *   await Bun.write("tests/fixtures/session-v3.schema.json", JSON.stringify(s(), null, 2) + "\n")'
 */
export function sessionV3JsonSchema() {
  return z.toJSONSchema(
    z.strictObject({
      version3: methodTableSchema(sessionV3),
      notifications3: z.strictObject(sessionV3Notifications),
    }),
    { reused: "ref" },
  );
}
export * from "../session/digital-human-team.js";
export * from "../session/digital-human-team-briefing.js";
export * from "../session/team-mentions.js";
export * from "../session/work-order.js";
