import { z } from "zod";
import { sessionItemLimits } from "../session/item-fold/limits.js";
import { utf8Length } from "../session/item-fold/utf8.js";
import { createResponse, ErrorCodes, type RpcRequest } from "./types.js";
import {
  sessionV3CapabilityFields,
  sessionV3Methods,
  sessionV3Notifications,
  sessionV3ReadMethods,
  sessionVersion3,
} from "./session-v3.js";

export * from "./session-v3.js";
export * from "./session-v3-items.js";
// The fold is pure and dependency-free, so the Host projector, the live layer
// and the shared client reach it through this one entry.
export * from "../session/item-fold/index.js";

export const sessionVersion = 2;
export const sessionReadMethods = [
  "session-v2/projects/list",
  "session-v2/sessions/list",
  "session-v2/sessions/readOutput",
  "session-v2/sessions/readItem",
] as const;
export type SessionReadMethod = (typeof sessionReadMethods)[number];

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
export const sessionUpgradeRequired = -32020;
export const sessionDirectoryChanged = -32021;
export const sessionAccessRevoked = -32010;
/** Host-private workspace for ordinary Sessions explicitly created without a project. */
export const unassignedSessionProject = "session-v2:unassigned";

/** Mobile transport routing. The Host alone decides if a Session has a v2 registration. */
export const mobilePrepareInputAttachments = "session-v2/sessions/prepareAttachments";
export const mobileReadWorkspaceFile = "session-v2/sessions/readWorkspaceFile";
export type MobileHostReadMethod =
  | SessionV2Method
  | SessionHistoryReadMethod
  | SessionDirectoryMethod
  | typeof mobileReadWorkspaceFile;
export type MobileSessionReadMethod =
  | MobileHostReadMethod
  | SessionV3Method
  | typeof mobilePrepareInputAttachments;
// Optional metadata on the phone transport envelope only. The strict method
// results and their published Session v2 schema remain byte-compatible.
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
  steps: z
    .array(
      z.strictObject({
        itemId: z.string().min(1).max(256),
        stepId: z.string().length(64),
        name: z.string().min(1).max(128),
        status: z.enum(["started", "succeeded", "failed"]),
      }),
    )
    .max(64)
    .optional(),
  live: z.boolean().optional(),
});
export type MobileActivity = z.infer<typeof mobileActivity>;
export type MobileSessionReadReply =
  | { result: unknown; activity?: MobileActivity }
  | { error: { code: number; message: string } };

const id = z.string().min(1).max(256);
const sessionId = z.string().regex(/^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/);
export const mobileSessionReadRoute = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("legacy") }),
  z.strictObject({ kind: z.literal("fresh"), projectId: id }),
  z.strictObject({
    kind: z.literal("v2"),
    projectId: id,
    cwd: z.string().min(1).max(32_768).optional(),
  }),
]);
export type MobileSessionReadRoute = z.infer<typeof mobileSessionReadRoute>;
export const mobileSessionResolveParams = z.strictObject({
  hostId: id,
  sessionId,
  allowFresh: z.literal(true).optional(),
});
const cursor = z.string().min(1).max(1024);
const revision = z.number().int().nonnegative();
const scope = { hostId: id, projectId: id, sessionId };
const outputPosition = {
  after: cursor.optional(),
  through: cursor.optional(),
};
const attachmentId = z.string().regex(/^att_[0-9a-f]{16}_[0-9a-f-]{36}$/);
export const mobileRoomAttachmentParams = z.strictObject({
  hostId: id,
  roomId: z
    .string()
    .regex(/^room_[a-z0-9]+_[a-z0-9]+$/)
    .max(128),
  thread: z.string().max(4096),
  workspace: z.string().min(1).max(4096),
  seq: z.coerce.number().int().positive(),
  offset: z.coerce.number().int().nonnegative(),
  attachmentId,
});
export type MobileRoomAttachmentParams = z.infer<typeof mobileRoomAttachmentParams>;

export const sessionAttachmentParams = z.strictObject({
  ...scope,
  after: cursor,
  itemId: id,
  attachmentId,
});
export type SessionAttachmentParams = z.infer<typeof sessionAttachmentParams>;
const sessionAttachment = z.strictObject({
  attachmentId,
  name: z.string().min(1).max(512),
  mime: z.string().max(128),
  size: revision,
});
const scopedItem = z.strictObject({ ...scope, after: cursor, itemId: id });
export const mobileWorkspaceFile = scopedItem.extend({
  workspace: z.string().min(1).max(32768),
  target: z.string().min(1).max(4096),
});
export const mobileFilePreview = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ok"), text: z.string().max(524288) }),
  z.strictObject({ status: z.enum(["missing", "denied", "binary", "too-large", "unavailable"]) }),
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
      }),
    )
    .max(4),
};
export type MobileInputAttachmentBatch = z.infer<typeof mobileInputAttachmentBatch.params>;
const inputReceipt = z.discriminatedUnion("status", [
  z.strictObject({ ...receiptScope, status: z.literal("accepted"), turnId: id }),
  z.strictObject({ ...receiptScope, status: z.enum(["unknown", "missing"]) }),
  z.strictObject({ ...receiptScope, status: z.literal("rejected"), message: z.string().max(1024) }),
]);

const outputState = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("active") }),
  z.strictObject({ kind: z.literal("paused") }),
  z.strictObject({
    kind: z.literal("terminal"),
    reason: z.string(),
    completionKind: z.string().optional(),
  }),
  z.strictObject({ kind: z.literal("unknown"), reported: z.string().optional() }),
]);
const source = z.strictObject({
  runtime: z.literal("native"),
  producer: z.enum(["protocol", "host", "unknown"]),
  producerId: id.optional(),
  agentId: id.optional(),
});
const project = z.strictObject({ projectId: id, name: z.string().max(512) });
const session = z.strictObject({
  ...scope,
  source: z.literal("native"),
  title: z.string().max(512),
  createdAt: revision,
});
const item = z.strictObject({
  itemId: id,
  turnId: id.optional(),
  sequence: revision,
  source,
  kind: z.string().max(128),
  preview: z.string().max(2048).optional(),
  detail: scopedItem,
  attachments: z.array(sessionAttachment).max(12).optional(),
  attachmentsUnavailable: z.literal(true).optional(),
});
const turn = z.strictObject({
  turnId: id,
  sequence: revision,
  source,
  status: outputState,
});
const outputCoverage = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    from: cursor,
    through: cursor,
    next: cursor,
    complete: z.boolean(),
    historicalGap: z.boolean(),
    earlier: z.boolean().optional(),
  }),
  z.strictObject({
    status: z.enum(["gap", "expired", "invalid_cursor", "unavailable"]),
  }),
]);
const capabilities = z.strictObject({
  methods: z.array(z.enum(sessionReadMethods)),
  maxPageFrames: z.literal(64),
  inputReceipts: z.literal(true).optional(),
  ordinaryInput: z.literal(true).optional(),
});
export const sessionV2 = {
  initialize: {
    params: z.strictObject({
      sessionVersions: z.array(revision).min(1).max(16),
      inputReceipts: z.literal(true).optional(),
      ordinaryInput: z.literal(true).optional(),
    }),
    result: z.strictObject({ sessionVersion: z.literal(sessionVersion), hostId: id, capabilities }),
  },
  "session-v2/resolve": {
    params: mobileSessionResolveParams,
    result: mobileSessionReadRoute,
  },
  "session-v2/sessions/submitInput": {
    params: z.strictObject({
      ...receiptScope,
      channel: z.enum(["native", "external", "mobile"]),
      input: z.record(z.string(), z.json()),
    }),
    result: z.strictObject({ receipt: inputReceipt, execution: z.json().optional() }),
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
  "session-v2/sessions/list": {
    params: z.strictObject({ hostId: id, projectId: id, after: cursor.optional() }),
    result: z.strictObject({
      hostId: id,
      projectId: id,
      directoryVersion: revision,
      sessions: z.array(session).max(64),
      next: cursor.optional(),
    }),
  },
  "session-v2/sessions/readOutput": {
    params: z
      .strictObject({
        ...scope,
        ...outputPosition,
        history: z.strictObject({ before: cursor.optional() }).optional(),
        limit: z.number().int().min(1).max(64).optional(),
      })
      .refine(
        ({ history, after, through }) => !history || (after === undefined && through === undefined),
      ),
    result: z.strictObject({
      ...scope,
      state: z.strictObject({ stateVersion: revision, status: outputState }),
      journal: outputCoverage,
      turns: z.array(turn).max(64),
      items: z.array(item).max(64),
    }),
  },
  "session-v2/sessions/readItem": {
    params: scopedItem,
    result: z.strictObject({
      ...scope,
      itemId: id,
      status: z.enum(["ok", "gap", "expired", "invalid_cursor", "unavailable", "missing"]),
      text: z.string().max(65536).optional(),
      truncated: z.boolean().optional(),
    }),
  },
} as const;

export type SessionV2Method = keyof typeof sessionV2;
export type SessionV2Params<M extends SessionV2Method> = z.infer<(typeof sessionV2)[M]["params"]>;
export type SessionV2Result<M extends SessionV2Method> = z.infer<(typeof sessionV2)[M]["result"]>;
export type SessionOutputPage = SessionV2Result<"session-v2/sessions/readOutput">;
export type SessionInput = SessionV2Params<"session-v2/sessions/submitInput">;
export type SessionInputKey = z.infer<typeof inputKey>;
export type SessionInputReceipt = SessionV2Result<"session-v2/sessions/getInputReceipt">;

/** Canonical intent encoding shared by receipt lookup and admission. */
export function encodeSessionInputIntent({
  channel,
  input,
}: Pick<SessionInput, "channel" | "input">) {
  return JSON.stringify([channel, input], (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
}

/**
 * The complete version 3 surface: the turn and item methods, plus the input
 * and project methods that are the same in both versions. `sessions/list`
 * keeps its name but returns v3 directory rows. Version 2's `resolve`,
 * `readOutput` and `readItem` are not part of it.
 */
export const sessionV3 = {
  initialize: {
    params: sessionV2.initialize.params,
    result: z.strictObject({
      sessionVersion: z.literal(sessionVersion3),
      hostId: id,
      capabilities: z.strictObject({
        methods: z.array(z.enum(["session-v2/projects/list", ...sessionV3ReadMethods])),
        ...sessionV3CapabilityFields,
        inputReceipts: z.literal(true).optional(),
        ordinaryInput: z.literal(true).optional(),
      }),
    }),
  },
  "session-v2/sessions/submitInput": sessionV2["session-v2/sessions/submitInput"],
  "session-v2/sessions/getInputReceipt": sessionV2["session-v2/sessions/getInputReceipt"],
  "session-v2/projects/list": sessionV2["session-v2/projects/list"],
  ...sessionV3Methods,
} as const;
export type SessionV3Method = keyof typeof sessionV3;
export type SessionV3Params<M extends SessionV3Method> = z.infer<(typeof sessionV3)[M]["params"]>;
export type SessionV3Result<M extends SessionV3Method> = z.infer<(typeof sessionV3)[M]["result"]>;

/** Versions this build can speak while clients move from 2 to 3. */
export const supportedSessionVersions = [sessionVersion, sessionVersion3] as const;
export type SupportedSessionVersion = (typeof supportedSessionVersions)[number];

/**
 * The version an `initialize` settles on: the highest one both sides list.
 * `undefined` means answer with `sessionUpgradeRequired`. A Host or client
 * that has not moved yet passes its own `supported` list (`[2]`).
 */
export function negotiateSessionVersion(
  offered: readonly number[],
  supported: readonly SupportedSessionVersion[] = supportedSessionVersions,
): SupportedSessionVersion | undefined {
  return [...supported].sort((a, b) => b - a).find((version) => offered.includes(version));
}

const sessionTables = { [sessionVersion]: sessionV2, [sessionVersion3]: sessionV3 } as const;

/** Request methods of one version, without `initialize`. */
export function sessionMethodsForVersion(version: SupportedSessionVersion): string[] {
  return Object.keys(sessionTables[version]).filter((method) => method !== "initialize");
}

/** The gate a dispatcher applies after `initialize`: a method outside the version is unknown. */
export function sessionMethodAvailable(method: string, version: SupportedSessionVersion): boolean {
  return method !== "initialize" && Object.hasOwn(sessionTables[version], method);
}

/** Recognize wire requests even when this Host cannot dispatch them yet. */
export function isSessionMethod(method: unknown): method is SessionV2Method | SessionV3Method {
  return (
    typeof method === "string" &&
    (method === "initialize" ||
      supportedSessionVersions.some((version) => sessionMethodAvailable(method, version)))
  );
}

// The v2 sessions/list handler cannot serve the directory contract with the same name in v3.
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
const hostV3Methods = [...hostV3Reads, ...sessionInputMethods];
type SessionHostMethod =
  | Exclude<SessionV2Method, "initialize">
  | SessionHistoryReadMethod
  | SessionDirectoryMethod
  | SessionSubscriptionMethod;

/** Synchronous Hosts use the same enabled history subset here and in initialize. */
export function sessionHostMethodAvailable(
  method: string,
  version: SupportedSessionVersion | undefined,
  history: readonly SessionHistoryReadMethod[] = [],
  directory?: { push: boolean },
  live = false,
): method is SessionHostMethod {
  if (version === sessionVersion) return sessionMethodAvailable(method, version);
  return (
    version === sessionVersion3 &&
    (method === projectsMethod ||
      (live === true && isSessionSubscriptionMethod(method)) ||
      (!!directory &&
        directoryMethods.some((name, i) => name === method && (directory.push || i < 3))) ||
      sessionInputMethods.some((name) => name === method) ||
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
  }: Pick<SessionV2Params<"initialize">, "inputReceipts" | "ordinaryInput">,
  history: readonly SessionHistoryReadMethod[] = [],
  directory?: { push: boolean },
  live = false,
) {
  const input = {
    ...(inputReceipts && { inputReceipts }),
    ...(ordinaryInput && { ordinaryInput }),
  };
  const capabilities =
    version === sessionVersion
      ? { methods: sessionReadMethods, maxPageFrames: 64, ...input }
      : {
          methods: hostV3Reads.filter((m) =>
            sessionHostMethodAvailable(m, version, history, directory, live),
          ),
          push: live === true || directory?.push === true,
          maxTurnsPage: sessionItemLimits.turnsPageMax,
          maxItemsPage: sessionItemLimits.itemsPageMax,
          ...input,
        };
  return sessionTables[version].initialize.result.parse({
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
    if (this.selected !== sessionVersion3) return sessionHostMethodAvailable(method, this.selected);
    return this.reads.has(method) || sessionInputMethods.some((name) => name === method);
  }

  /** Continuous reads keep their grants. Each new hello retires session watches. */
  readGrant(method: string) {
    return this.reads.get(method);
  }

  /** A new hello may have completed while this request was awaiting the Host. */
  acceptsResult(method: string, result: unknown, grant?: symbol): boolean {
    if (grant !== undefined && grant !== this.reads.get(method)) return false;
    if (!this.methodAvailable(method)) return false;
    if (this.selected === sessionVersion3) validateSessionV3HostResult(method, result);
    return true;
  }

  begin(params: unknown) {
    const attempt = ++this.attempt;
    return (result: unknown, expectedHostId?: string) => {
      if (attempt !== this.attempt) return false;
      const hello = sessionV2.initialize.params.parse(params);
      const version = negotiateSessionVersion(hello.sessionVersions);
      if (!version) throw new Error("Unexpected session version");
      const reply = sessionTables[version].initialize.result.parse(result);
      if (expectedHostId !== undefined && reply.hostId !== expectedHostId)
        throw new Error("Unexpected session Host");
      const reads = new Map<string, symbol>();
      if (reply.sessionVersion === sessionVersion3) {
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
      }
      this.hostId = reply.hostId;
      this.reads = reads;
      this.selected = version;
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
 * Snapshot of the payloads of both versions and the v3 notifications
 * (`tests/fixtures/session-v2.schema.json`). JSON-RPC framing is inherited
 * from Desktop Host. Regenerate after a contract change with:
 *
 *   bun -e 'import {sessionV2JsonSchema as s} from "./packages/core/src/protocol/session-v2.ts";
 *   await Bun.write("tests/fixtures/session-v2.schema.json", JSON.stringify(s(), null, 2) + "\n")'
 */
export function sessionV2JsonSchema() {
  return z.toJSONSchema(
    z.strictObject({
      version2: methodTableSchema(sessionV2),
      version3: methodTableSchema(sessionV3),
      notifications3: z.strictObject(sessionV3Notifications),
    }),
    { reused: "ref" },
  );
}
