import { asRecord, firstString, LinkProviderResponseTooLargeError } from "@cjhyy/code-shell-link";
import { requestOnce } from "./request-once.js";

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const LOCAL_LINK_ALLOWED_HOSTS = new Set([
  "api.github.com",
  "gitlab.com",
  "api.figma.com",
  "api.notion.com",
  "api.linear.app",
  "slack.com",
  "sentry.io",
  "api.airtable.com",
  "api.todoist.com",
  "api.vercel.com",
  "open.feishu.cn",
]);

export class LinkProviderHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LinkProviderHttpError";
  }
}

export interface LinkHttpRequest {
  url: URL;
  method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  headers: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Reviewed provider adapters may opt into a bounded larger JSON document. */
  maxResponseBytes?: number;
  responseTooLargeMessage?: string;
}

async function linkResponse(request: LinkHttpRequest): Promise<Response> {
  if (
    request.url.protocol !== "https:" ||
    !LOCAL_LINK_ALLOWED_HOSTS.has(request.url.hostname.toLowerCase())
  ) {
    throw new Error(`Link provider host is not allowed: ${request.url.hostname}`);
  }
  const fetchImpl =
    request.fetchImpl ?? ((request.method ?? "GET") !== "GET" ? requestOnce : fetch);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  return fetchImpl(request.url, {
    method: request.method ?? "GET",
    headers: {
      Accept: "application/json",
      ...request.headers,
      ...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
    redirect: "error",
    signal,
  });
}

/** Fixed status-only endpoints may legitimately return empty or non-JSON bodies. */
export async function linkRequestStatus(
  request: LinkHttpRequest,
  accepted: readonly number[],
): Promise<number> {
  const response = await linkResponse(request);
  const text = await readResponseText(response, request);
  if (accepted.includes(response.status)) return response.status;
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  throw new LinkProviderHttpError(response.status, normalizeProviderError(response.status, data));
}

export async function linkRequestJson(request: LinkHttpRequest): Promise<unknown> {
  const response = await linkResponse(request);
  const text = await readResponseText(response, request);
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new LinkProviderHttpError(
      response.status,
      `Link provider returned invalid JSON (HTTP ${response.status})`,
    );
  }
  if (!response.ok) {
    throw new LinkProviderHttpError(response.status, normalizeProviderError(response.status, data));
  }
  return data;
}

async function readResponseText(response: Response, request: LinkHttpRequest): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const maxResponseBytes = request.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) {
        await reader.cancel();
        throw new LinkProviderResponseTooLargeError(
          request.responseTooLargeMessage ??
            `Link provider response exceeded ${maxResponseBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function normalizeProviderError(status: number, data: unknown): string {
  const record = asRecord(data);
  const nested = asRecord(record?.error);
  const message = firstString(
    record?.message,
    record?.error_description,
    nested?.message,
    nested?.type,
  );
  return message
    ? `Link provider request failed (HTTP ${status}): ${message.slice(0, 300)}`
    : `Link provider request failed (HTTP ${status})`;
}

export {
  LinkProviderResponseTooLargeError,
  asRecord,
  asArray,
  firstString,
  stringParam,
  assertPathSegment,
  pathSegmentParam,
  pathParam,
  intParam,
  pick,
} from "@cjhyy/code-shell-link";
