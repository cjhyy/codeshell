import { describe, expect, it } from "bun:test";
import { isContextLimitRefusal } from "./context-limit.js";

describe("isContextLimitRefusal", () => {
  for (const [service, status, body] of [
    ["OpenAI", 400, { code: "context_length_exceeded", message: "Shorten the messages." }],
    ["Zhipu", 400, { code: "1261", message: "Prompt 超长" }],
    ["llama.cpp", 400, { code: 400, type: "exceed_context_size_error", message: "too large" }],
    ["Anthropic", 413, { type: "request_too_large", message: "Request exceeds the maximum size" }],
    ["a proxy", 413, undefined],
    [
      "OpenRouter",
      400,
      { code: 400, message: "Provider error", metadata: { error_type: "context_length_exceeded" } },
    ],
    [
      "a provider behind OpenRouter",
      400,
      {
        code: 400,
        message: "Provider returned error",
        metadata: { raw: '{"error":{"message":"This model\'s maximum context length is 8192"}}' },
      },
    ],
  ] as const) {
    it(`goes by what ${service} sends`, () => {
      expect(isContextLimitRefusal(status, body, body?.message ?? "")).toBe(true);
    });
  }

  for (const message of [
    "This model's maximum context length is 128000 tokens. However, you requested 130000 tokens.",
    "Your input exceeds the context window of this model. Please adjust your input and try again.",
    "prompt is too long: 213462 tokens > 200000 maximum",
    "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000",
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
    "Invalid request: Your request exceeded model token limit: 262144",
    "This model's maximum prompt length is 131072 but the request contains 537812 tokens.",
    "the request exceeds the available context size, try increasing it",
    "Input is too long for requested model.",
    "The request is longer than the maximum context of 32768 tokens.",
  ]) {
    it(`goes by the words when nothing else says so: ${message}`, () => {
      expect(isContextLimitRefusal(400, { code: null }, message)).toBe(true);
    });
  }

  for (const message of [
    "Invalid 'input[3].call_id': string too long. Expected a string with maximum length 64.",
    "max_tokens is too large: 200000. This model supports at most 16384 completion tokens.",
    "context deadline exceeded",
  ]) {
    it(`leaves other refusals alone: ${message}`, () => {
      expect(isContextLimitRefusal(400, { type: "invalid_request_error" }, message)).toBe(false);
    });
  }
});
