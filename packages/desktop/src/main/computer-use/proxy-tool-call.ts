import { parseSessionLineage, SESSION_META_KEY } from "./input-gate-policy.js";

export type JsonRecord = Record<string, unknown>;

export function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

export function requestId(value: unknown): string | number | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  return undefined;
}

export interface ToolCall {
  id: string | number;
  name: string;
  args: JsonRecord;
  sessionIds: string[];
  /** Where the client wants progress of this call, when it asked for it. */
  progressToken?: string | number;
  /** Original message without this proxy's private `_meta` key, when present. */
  stripped?: JsonRecord;
  /** The user is not typing: their moving mouse does not keep a window back. */
  frontable?: boolean;
}

/** Recognise a JSON-RPC tools/call and peel off the caller's Session lineage. */
export function toolCall(message: unknown): ToolCall | undefined {
  const request = record(message);
  const params = record(request?.params);
  const id = requestId(request?.id);
  if (request?.method !== "tools/call" || id === undefined || typeof params?.name !== "string")
    return;
  const meta = record(params._meta);
  const sessionIds = parseSessionLineage(meta?.[SESSION_META_KEY]);
  let stripped: JsonRecord | undefined;
  if (meta && SESSION_META_KEY in meta) {
    const { [SESSION_META_KEY]: _lineage, ...restMeta } = meta;
    const { _meta: _old, ...restParams } = params;
    stripped = {
      ...request,
      params: Object.keys(restMeta).length ? { ...restParams, _meta: restMeta } : restParams,
    };
  }
  const progressToken = requestId(meta?.progressToken);
  return {
    id,
    name: params.name,
    args: record(params.arguments) ?? {},
    sessionIds,
    ...(progressToken !== undefined ? { progressToken } : {}),
    stripped,
  };
}

/**
 * Native workers attach the calling Session lineage to each request. An external
 * CLI does not, so its proxy is spawned for exactly one Session and stamps that
 * identity itself, replacing anything the caller sent: the Session's Stop and
 * its activity then apply to it exactly as they do to a native Session.
 */
export function pinSessionLineage(message: unknown, sessionId: string | undefined): unknown {
  const request = record(message);
  const params = record(request?.params);
  if (!sessionId || !request || request.method !== "tools/call" || !params) return message;
  return {
    ...request,
    params: { ...params, _meta: { ...record(params._meta), [SESSION_META_KEY]: [sessionId] } },
  };
}
