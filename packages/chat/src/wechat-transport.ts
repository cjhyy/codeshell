import { randomBytes } from "node:crypto";

export const GET_UPDATES = "ilink/bot/getupdates";

interface WechatRequestOptions {
  fetchFn: typeof fetch;
  baseUrl: string;
  endpoint: string;
  method: "GET" | "POST";
  body?: unknown;
  token?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  protocolVersion: string;
  commonHeadersOnly?: boolean;
}

export class WechatRequestTimeoutError extends Error {}

export class WechatHttpError extends Error {
  constructor(readonly status: number) {
    super(`微信 API 返回 HTTP ${status}`);
  }
}

export async function requestWechatJson<T>(options: WechatRequestOptions): Promise<T> {
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  let timedOut = false;
  let interruptPoll: ((reason: unknown) => void) | undefined;
  const abort = () => {
    controller.abort();
    interruptPoll?.(controller.signal.reason);
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    abort();
  }, options.timeoutMs);
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    // Some transports ignore abort while connecting or reading the body. Only
    // the read-only poll can safely be abandoned and retried from the last
    // committed cursor. A late result must never reach the inbound handler.
    if (options.endpoint === GET_UPDATES) {
      const interrupted = new Promise<never>((_, reject) => {
        interruptPoll = reject;
      });
      return await Promise.race([fetchWechatJson<T>(options, controller.signal), interrupted]);
    }
    return await fetchWechatJson<T>(options, controller.signal);
  } catch (error) {
    if (timedOut) throw new WechatRequestTimeoutError("微信 API 请求超时", { cause: error });
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
}

async function fetchWechatJson<T>(options: WechatRequestOptions, signal: AbortSignal): Promise<T> {
  const response = await options.fetchFn(
    new URL(options.endpoint, `${options.baseUrl.replace(/\/$/, "")}/`),
    {
      method: options.method,
      headers: buildWechatHeaders({
        token: options.token,
        protocolVersion: options.protocolVersion,
        commonOnly: options.commonHeadersOnly,
      }),
      ...(options.method === "POST" ? { body: JSON.stringify(options.body ?? {}) } : {}),
      signal,
      // An automatic redirect could forward the bearer token away from the
      // already-validated API origin. iLink expresses regional redirects in
      // its JSON protocol, so HTTP redirects are never required here.
      redirect: "manual",
    },
  );
  if (!response.ok) throw new WechatHttpError(response.status);
  try {
    const parsed: unknown = await response.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("微信 API 返回的 JSON 不是对象");
    }
    return parsed as T;
  } catch (error) {
    if (error instanceof Error && error.message === "微信 API 返回的 JSON 不是对象") {
      throw error;
    }
    throw new Error("微信 API 返回了无效 JSON", { cause: error });
  }
}

function buildWechatHeaders(options: {
  token?: string;
  protocolVersion: string;
  commonOnly?: boolean;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String(encodeClientVersion(options.protocolVersion)),
  };
  if (options.commonOnly) return headers;
  headers["Content-Type"] = "application/json";
  headers.AuthorizationType = "ilink_bot_token";
  headers["X-WECHAT-UIN"] = Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString(
    "base64",
  );
  if (options.token?.trim()) headers.Authorization = `Bearer ${options.token.trim()}`;
  return headers;
}

function encodeClientVersion(version: string): number {
  const [major = 0, minor = 0, patch = 0] = version
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}
