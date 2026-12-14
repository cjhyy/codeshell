import { z } from "zod";

export const sessionVersion = 2;
export const sessionReadMethods = [
  "session-v2/projects/list",
  "session-v2/sessions/list",
  "session-v2/sessions/readOutput",
  "session-v2/sessions/readItem",
] as const;
export type SessionReadMethod = (typeof sessionReadMethods)[number];
export const sessionInputMethods = [
  "session-v2/sessions/submitInput",
  "session-v2/sessions/getInputReceipt",
] as const;
export type SessionInputMethod = (typeof sessionInputMethods)[number];
export const sessionInputConflict = -32022;
export const sessionUpgradeRequired = -32020;
export const sessionDirectoryChanged = -32021;
export const sessionAccessRevoked = -32010;
/** Host-private workspace for ordinary Sessions explicitly created without a project. */
export const unassignedSessionProject = "session-v2:unassigned";

/** Mobile transport routing. The Host alone decides if a Session has a v2 registration. */
export const mobilePrepareInputAttachments = "session-v2/sessions/prepareAttachments";
export type MobileSessionReadMethod = SessionV2Method | typeof mobilePrepareInputAttachments;
export type MobileSessionReadReply =
  | { result: unknown }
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
export const mobileSessionResolveParams = z.strictObject({ hostId: id, sessionId, allowFresh: z.literal(true).optional() });
const cursor = z.string().min(1).max(1024);
const revision = z.number().int().nonnegative();
const scope = { hostId: id, projectId: id, sessionId };
const outputPosition = {
  after: cursor.optional(),
  through: cursor.optional(),
};
const attachmentId = z.string().regex(/^att_[0-9a-f]{16}_[0-9a-f-]{36}$/);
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
    params: inputKey.extend({ inputDigest: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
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
export function encodeSessionInputIntent({ channel, input }: Pick<SessionInput, "channel" | "input">) {
  return JSON.stringify([channel, input], (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : value,
  );
}

/** Snapshot the method payloads. JSON-RPC framing is inherited from Desktop Host. */
export function sessionV2JsonSchema() {
  const methods = Object.entries(sessionV2).map(([name, method]) => [name, z.strictObject(method)]);
  return z.toJSONSchema(z.strictObject(Object.fromEntries(methods)), { reused: "ref" });
}
