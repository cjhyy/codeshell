import type { LLMConfig } from "@cjhyy/code-shell-core";

// Never print error bodies, headers, URLs, provider prose or notice text.
const providerCodes = new Set([
  "invalid_request_error",
  "invalid_request",
  "invalid_api_key",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "invalid_model",
  "model_not_found",
  "invalid_parameter",
  "context_length_exceeded",
  "insufficient_balance",
  "insufficient_quota",
  "billing_error",
  "rate_limit_error",
  "rate_limit_exceeded",
  "server_error",
  "api_error",
  "overloaded_error",
  "internal_error",
  "unsupported_parameter",
  "invalid_value",
  "invalid_type",
  "ENOTFOUND",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);
const safeCode = (code: unknown) =>
  typeof code === "string" && providerCodes.has(code) ? code : "unknown";

/** Check the actual SDK request against the resolved connection before any I/O. */
export function smokeModelFetch(
  {
    baseUrl,
    model,
    provider,
    openaiApi,
  }: Pick<LLMConfig, "baseUrl" | "model" | "provider" | "openaiApi">,
  report: (value: string) => void,
  send: (request: Request) => Promise<Response> = fetch,
): typeof fetch {
  if (!baseUrl) throw Error("模型连接缺少请求地址");
  const base = new URL(baseUrl);
  const api = provider === "anthropic" ? "messages" : (openaiApi ?? "chat");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const target = new URL(api === "chat" ? "chat/completions" : api, base);
  return (async (input, init) => {
    const request = new Request(input, { ...init, redirect: "error" });
    const body = await request
      .clone()
      .json()
      .catch(() => null);
    if (request.method !== "POST" || request.url !== target.href || body?.model !== model) {
      report("模型、地址或协议不符，已阻止请求");
      throw Error("Unexpected model request");
    }
    let response: Response;
    try {
      response = await send(request);
    } catch (error) {
      const cause = (error as { cause?: { code?: string } })?.cause;
      report(api + " network=" + safeCode(cause?.code));
      throw error;
    }
    const status = api + " HTTP " + response.status;
    if (response.ok) {
      report(status);
    } else {
      let detail: { type?: unknown; code?: unknown } | undefined;
      try {
        const body = await response.clone().json();
        detail = body?.error;
      } catch {
        // Non-JSON errors still have a status.
      }
      report(status + " type=" + safeCode(detail?.type) + " code=" + safeCode(detail?.code));
    }
    return response;
  }) as typeof fetch;
}
