import { describe, expect, test } from "bun:test";
import {
  keepExplicitEffort,
  ReasoningEffortUnsupportedError,
  withReasoningEffort,
} from "./reasoning-effort.js";
import { reasoningControlFor } from "./capabilities/reasoning-control.js";
import type { LLMConfig } from "./types.js";

const base = (providerKind: string, model: string): LLMConfig =>
  ({
    provider: "openai",
    providerKind,
    model,
    apiKey: "k",
    baseUrl: "http://example.invalid",
  }) as LLMConfig;

describe("withReasoningEffort", () => {
  test("no effort leaves the identity untouched", () => {
    const llm = base("openai", "gpt-5");
    expect(withReasoningEffort(llm, undefined)).toBe(llm);
  });

  test("a level the model offers is applied as an explicit effort setting", () => {
    const llm = base("openai", "gpt-5");
    const control = reasoningControlFor("openai", "gpt-5");
    expect(control.kind).toBe("effort");
    const level = control.kind === "effort" ? control.options[0]! : "low";
    expect(withReasoningEffort(llm, level).reasoning).toEqual({ mode: "effort", effort: level });
    expect(llm.reasoning).toBeUndefined();
  });

  test("an unsupported level or a model without effort control is refused, never dropped", () => {
    expect(() => withReasoningEffort(base("openai", "gpt-5"), "ludicrous")).toThrow(
      ReasoningEffortUnsupportedError,
    );
    const plain = base("openai", "gpt-4o");
    expect(reasoningControlFor("openai", "gpt-4o").kind).not.toBe("effort");
    try {
      withReasoningEffort(plain, "high");
      throw new Error("expected refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ReasoningEffortUnsupportedError);
      expect((error as ReasoningEffortUnsupportedError).code).toBe("REASONING_EFFORT_UNSUPPORTED");
      expect((error as Error).message).toContain("gpt-4o");
    }
  });
});

describe("keepExplicitEffort", () => {
  test("a run-boundary rebind of the same connection keeps an explicit effort only", () => {
    const keyed = (key: string): LLMConfig => ({ ...base("openai", "gpt-5"), modelKey: key });
    const control = reasoningControlFor("openai", "gpt-5");
    const level = control.kind === "effort" ? control.options[0]! : "low";
    const explicit = withReasoningEffort(keyed("conn"), level);
    const rebound = keepExplicitEffort(explicit, keyed("conn"));
    expect(rebound.reasoning).toEqual({ mode: "effort", effort: level });
    // Rebinding again from the kept identity still keeps it.
    expect(keepExplicitEffort(rebound, keyed("conn")).reasoning).toEqual(rebound.reasoning);
    // Another connection, or a catalog-default setting, is never carried over.
    expect(keepExplicitEffort(explicit, keyed("other")).reasoning).toBeUndefined();
    const catalogDefault = {
      ...keyed("conn"),
      reasoning: { mode: "effort", effort: level },
    } as LLMConfig;
    expect(keepExplicitEffort(catalogDefault, keyed("conn")).reasoning).toBeUndefined();
  });
});
