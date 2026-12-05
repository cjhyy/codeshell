/**
 * Model接入 Catalog — declarative provider templates (design doc:
 * docs/superpowers/specs/2026-06-11-model-catalog-design.md).
 *
 * A {@link CatalogEntry} is a *template* the user can pick in the 连接 page to
 * create a configured instance (stored in settings.imageGen/videoGen.providers[]).
 * Catalog = "能配哪些"; providers[] = "配了哪些". The two are decoupled.
 *
 * For text entries, `adapterKind` is the provider/gateway capability identity
 * ("openai"/"openrouter"/"deepseek"/…), while `protocol` selects the wire
 * client. For image/video it remains the concrete runtime adapter selector
 * ("openai"/"google"/"fal"). `shape` is documentation/future only.
 */

import { z } from "zod";
import { PROMPT_CACHING_CAPABILITIES } from "../llm/capabilities/types.js";

const id = z.string().min(1).max(128);
const shortText = z.string().max(256);
const longText = z.string().max(32_768);
const boundedNumber = z.number().finite().min(0).max(1_000_000_000);

/**
 * How the param maps onto the outgoing request body. `field` is the request
 * field this param lands on — same param name can land differently per
 * adapter (reasoning → `reasoning_effort` on OpenAI vs
 * `thinking.budget_tokens` on Anthropic), so the divergence lives in data, not
 * in `if (kind === ...)` branches in the engine. Minimal v1: field only.
 */
export const wireSpecSchema = z.object({
  field: id,
});

/**
 * One **generic** declarative param — no special-casing per param. reasoning
 * is not its own variant: it's `control: "enum"` (OpenAI effort levels) or
 * `control: "number"` (Anthropic token budget), decided by the entry's data.
 * The connection page renders by `switch(control)`; `doc` is woven into the
 * tool description so the agent knows what a configured model accepts.
 * See docs/superpowers/specs/2026-06-15-unified-model-catalog-design.md §3.2.
 */
export const paramSpecSchema = z.object({
  /** Logical name, e.g. "reasoning" / "size" / "quality" / "temperature". */
  name: id,
  /** UI control label (falls back to `name`). */
  label: shortText.optional(),
  control: z.enum(["enum", "number", "toggle", "text"]),
  /** control=enum allowed values, e.g. ["low","medium","high","xhigh"]. */
  options: z.array(shortText).max(64).optional(),
  /** control=number bounds. */
  min: boundedNumber.optional(),
  max: boundedNumber.optional(),
  default: z.union([shortText, boundedNumber, z.boolean()]).optional(),
  /** Natural-language usage note → injected into the tool description. */
  doc: z.string().max(4_096).optional(),
  /** How this param lands on the request body. */
  wire: wireSpecSchema.optional(),
});

export type ParamSpec = z.infer<typeof paramSpecSchema>;

/**
 * A known model under an entry, carrying its own param schema
 * (per-entry-per-model — the same modelId via OpenRouter vs the official API
 * can expose different params, since gateways normalize differently).
 */
export const modelPresetSchema = z.object({
  value: id,
  label: shortText.optional(),
  maxContextTokens: boundedNumber.optional(),
  maxOutputTokens: boundedNumber.optional(),
  supportsVision: z.boolean().optional(),
  /** Cache support for this exact provider/model, including custom deployments. */
  promptCaching: z.enum(PROMPT_CACHING_CAPABILITIES).optional(),
  /** Params this model supports; absent → no adjustable knobs. */
  params: z.array(paramSpecSchema).max(64).optional(),
});

export type ModelPreset = z.infer<typeof modelPresetSchema>;

export const catalogEntrySchema = z.object({
  /** Template id, e.g. "openai" / "openai-images" / "fal-video". */
  id,
  /** Which 连接 page group this lands in. (audio = speech-to-text / voice input.) */
  tag: z.enum(["text", "image", "video", "audio", "speech"]),
  /**
   * Provider/gateway identity for text (distinct from `protocol`), or concrete
   * runtime adapter for image/video. OpenRouter is `openrouter` even though its
   * text protocol is `openai-compat`.
   */
  adapterKind: id,
  /** LLM client protocol (text entries). */
  protocol: z.enum(["openai-compat", "openai-responses", "anthropic-style"]).optional(),
  /** HTTP shape — documentation/future only; runtime dispatches on adapterKind. */
  shape: z.enum(["generic-sync", "fal-queue"]).optional(),
  displayName: z.string().min(1).max(256),
  description: z.string().max(4_096),
  defaultBaseUrl: z.string().max(4_096),
  defaultModel: shortText.optional(),
  /** Whether this provider needs an API key (ollama/local = false). */
  needsKey: z.boolean().optional(),
  /**
   * How a user entry with the same id as a built-in provider contributes model
   * presets. Absent/"replace" preserves the legacy full-override behavior;
   * "merge" treats modelPresets as per-model additions/overrides keyed by
   * `value`, so future built-in models remain visible.
   */
  modelPresetsMode: z.enum(["replace", "merge"]).optional(),
  modelPresets: z.array(modelPresetSchema).max(512).optional(),
  signupUrl: z.string().max(4_096).optional(),
  /** Whether the 连接 card offers a "测试" button (image=true, video=false). */
  test: z.boolean().optional(),
  /**
   * Natural-language note on the params/usage this entry supports — surfaced to
   * the agent via the dynamic GenerateImage/GenerateVideo tool description so it
   * knows what a configured model accepts (different models differ).
   */
  paramsDoc: longText.optional(),
});

export type CatalogEntry = z.infer<typeof catalogEntrySchema>;

/** A user-catalog file is just an array of entries (zod-validated on load). */
export const userCatalogFileSchema = z.array(catalogEntrySchema).max(256);
