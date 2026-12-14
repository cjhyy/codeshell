import { replayScope } from "./replay-scope.js";
import { createHash } from "node:crypto";
import type { ToolCall } from "../types.js";
import type { LLMConfig } from "./types.js";

type Detail = Record<string, unknown>;

/** Opaque provider state. Never surface it in UI stream deltas or timing data. */
export interface OpenRouterReplay {
  version: 1;
  fingerprint: string;
  details?: Detail[];
  reasoning?: string;
}

export function routerFingerprint(config: LLMConfig, text: string, calls: ToolCall[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "openrouter/chat/v1",
        replayScope(),
        config.modelKey,
        config.baseUrl,
        config.providerKind,
        config.model,
        text,
        calls.map((c) => [c.id, c.toolName, c.args]),
      ]),
    )
    .digest("hex");
}

/** Combine indexed stream fragments in arrival order. Preserve unknown fields
 * and do not concatenate IDs, type tags or signatures. */
export class RouterReasoning {
  private readonly details: Detail[] = [];
  private readonly byIndex = new Map<number, Detail>();
  private reasoning = "";

  add(value: Detail, streaming: boolean): void {
    if (typeof value.reasoning === "string") this.reasoning += value.reasoning;
    if (!Array.isArray(value.reasoning_details)) return;
    for (const detail of value.reasoning_details) {
      if (!detail || typeof detail !== "object" || Array.isArray(detail)) continue;
      const indexed = streaming && Number.isSafeInteger(detail.index);
      const prev = indexed && this.byIndex.get(detail.index);
      if (
        prev &&
        (!detail.type || !prev.type || prev.type === detail.type) &&
        (!detail.id || !prev.id || prev.id === detail.id)
      ) {
        for (const [key, fragment] of Object.entries(detail)) {
          if (key === "__proto__") continue;
          if (
            typeof fragment === "string" &&
            typeof prev[key] === "string" &&
            (key === "text" || key === "data" || key === "summary")
          ) {
            prev[key] += fragment;
          } else if (fragment != null) prev[key] = fragment;
        }
      } else {
        const block = { ...detail };
        this.details.push(block);
        if (indexed) this.byIndex.set(detail.index, block);
      }
    }
  }

  finish(config: LLMConfig, text: string, calls: ToolCall[]): OpenRouterReplay | undefined {
    if (
      (!this.details.length && !this.reasoning) ||
      !calls.length ||
      calls.some((c) => c.invalidArguments)
    )
      return;
    return {
      version: 1,
      fingerprint: routerFingerprint(config, text, calls),
      ...(this.details.length ? { details: this.details } : { reasoning: this.reasoning }),
    };
  }
}
