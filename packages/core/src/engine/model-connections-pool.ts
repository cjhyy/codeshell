/**
 * Bridge settings.modelConnections[] (the unified instance store) into
 * ModelPool entries, so the engine sends requests using the new catalog-driven
 * model selection. Pure: instances + catalog → ModelEntry[]. apiKeyRef is
 * dereferenced via resolveInstance; protocol/baseUrl/token limits come from the
 * resolved catalog entry + preset.
 */
import { resolveInstance, type ModelInstance, type Credential } from "../model-catalog/resolve.js";
import { applyParams } from "../model-catalog/params.js";
import type { CatalogEntry } from "../model-catalog/index.js";
import type { ModelEntry } from "../llm/model-pool.js";
import type { ReasoningSetting } from "../llm/reasoning-setting.js";
import { requiresOpenAIResponsesApi } from "../llm/openai-direct-responses.js";

export type { ModelInstance, Credential } from "../model-catalog/resolve.js";

/** Map a catalog entry's protocol to the ModelPool `provider` (LLM client). */
function clientProvider(entry: CatalogEntry): string {
  return entry.protocol === "anthropic-style" ? "anthropic" : "openai";
}

/**
 * The catalog protocol, except that a direct OpenAI Chat connection whose
 * effective endpoint (connection → credential → catalog default) is the
 * official API and whose model needs Responses for function tools uses the
 * existing Responses client. The URL is never rewritten; explicit Responses
 * templates are already selected, and every other endpoint keeps Chat.
 */
function openaiApi(entry: CatalogEntry, baseUrl: string, model: string): "responses" | undefined {
  if (entry.protocol === "openai-responses") return "responses";
  return requiresOpenAIResponsesApi({
    provider: clientProvider(entry),
    providerKind: entry.adapterKind,
    baseUrl,
    model,
  })
    ? "responses"
    : undefined;
}

/**
 * Map a connection's `paramValues.reasoning` to the engine's ReasoningSetting,
 * so the new param store flows through the existing reasoning request pipeline
 * (no new request-layer plumbing). enum→effort, number→budget, boolean→on/off.
 */
function reasoningFromParamValues(
  paramValues: Record<string, unknown> | undefined,
): ReasoningSetting | undefined {
  const v = paramValues?.reasoning;
  if (typeof v === "string") {
    return { mode: "effort", effort: v as Extract<ReasoningSetting, { mode: "effort" }>["effort"] };
  }
  if (typeof v === "number") return { mode: "budget", budgetTokens: v };
  if (typeof v === "boolean") return v ? { mode: "on" } : { mode: "off" };
  return undefined;
}

/**
 * Convert text model connections into ModelPool register entries. Non-text
 * instances and ones whose catalogId doesn't resolve are skipped.
 */
export function modelEntriesFromConnections(
  connections: ModelInstance[],
  credentials: Credential[],
  catalog: CatalogEntry[],
): ModelEntry[] {
  const out: ModelEntry[] = [];
  for (const inst of connections) {
    if (inst.tag !== "text") continue;
    const resolved = resolveInstance(inst, credentials, catalog);
    if (!resolved) continue;
    const { entry, preset } = resolved;
    const reasoning = reasoningFromParamValues(inst.paramValues);
    // Generic param passthrough: map the connection's paramValues to request-body
    // fields via each ParamSpec's wire.field. Exclude `reasoning` — it rides the
    // dedicated entry.reasoning path (per-model dynamic translation in the client);
    // emitting it here too would double-send it.
    const passthroughParams = (preset?.params ?? []).filter((p) => p.name !== "reasoning");
    const extraBody = applyParams(inst.paramValues ?? {}, passthroughParams);
    const api = openaiApi(entry, resolved.baseUrl, resolved.model);
    const e: ModelEntry = {
      key: inst.id,
      configuredConnectionId: inst.id,
      provider: clientProvider(entry),
      ...(api ? { openaiApi: api } : {}),
      providerKind: entry.adapterKind,
      model: resolved.model,
      ...(preset?.supportsVision !== undefined ? { supportsVision: preset.supportsVision } : {}),
      ...(preset?.promptCaching !== undefined ? { promptCaching: preset.promptCaching } : {}),
      baseUrl: resolved.baseUrl,
      needsKey: resolved.needsKey,
      ...(resolved.apiKey !== undefined ? { apiKey: resolved.apiKey } : {}),
      ...(preset?.maxContextTokens !== undefined
        ? { maxContextTokens: preset.maxContextTokens }
        : {}),
      ...(preset?.maxOutputTokens !== undefined ? { maxOutputTokens: preset.maxOutputTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(Object.keys(extraBody).length > 0 ? { extraBody } : {}),
    };
    out.push(e);
  }
  return out;
}
