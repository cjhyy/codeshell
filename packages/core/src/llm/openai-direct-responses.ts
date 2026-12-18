import type { LLMConfig } from "../types.js";

/**
 * Direct OpenAI models whose function tools only work on `/v1/responses`.
 *
 * GPT-5.6 and GPT-6.x reject function tools on `/v1/chat/completions` while
 * reasoning is active (omitting `reasoning_effort` keeps the default reasoning
 * and fails the same way), and several of them do not accept `none` there.
 * The decision uses structured identity only: the OpenAI provider kind, the
 * effective endpoint, and the deterministic version component of the model id.
 * Gateways, proxies, Azure, custom paths and older families keep their
 * configured protocol.
 * Source: https://developers.openai.com/api/docs/guides/function-calling
 */
const OFFICIAL_OPENAI_ORIGIN = "https://api.openai.com";

/** True only for exactly `https://api.openai.com/v1` (one optional trailing slash). */
export function isOfficialOpenAIEndpoint(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== "string") return false;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.origin === OFFICIAL_OPENAI_ORIGIN &&
    (url.pathname === "/v1" || url.pathname === "/v1/")
  );
}

/** `gpt-<major>[.<minor>][-<variant>]`, decimal components without leading zeros. */
const OPENAI_GPT_VERSION = /^gpt-(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:-[a-z0-9][a-z0-9.-]*)?$/;

function gptVersion(model: string): { major: number; minor: number } | undefined {
  const match = OPENAI_GPT_VERSION.exec(model);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: match[2] === undefined ? 0 : Number(match[2]) };
}

/** GPT-5.6+ within the 5 family and the whole GPT-6 family. */
export function isOpenAIResponsesToolFamily(model: string): boolean {
  const version = gptVersion(model);
  if (!version) return false;
  return (version.major === 5 && version.minor >= 6) || version.major === 6;
}

/**
 * Whether a direct OpenAI connection must use the Responses API.
 * `providerKind` falls back to `provider` for explicit SDK configs.
 */
export function requiresOpenAIResponsesApi(
  config: Pick<LLMConfig, "provider" | "providerKind" | "baseUrl" | "model">,
): boolean {
  return (
    config.provider === "openai" &&
    (config.providerKind ?? config.provider) === "openai" &&
    isOfficialOpenAIEndpoint(config.baseUrl) &&
    isOpenAIResponsesToolFamily(config.model)
  );
}
