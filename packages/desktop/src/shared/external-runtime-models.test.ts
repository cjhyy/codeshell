import { builtinExternalRuntimes } from "@cjhyy/code-shell-capability-coding/external-runtimes";
const EXTERNAL_RUNTIME_MODELS = Object.fromEntries(
  builtinExternalRuntimes
    .list()
    .map(({ id, models }) => [id, models.map((model) => ({ ...model, model: model.id }))]),
);
import { externalRuntimeModelEntries } from "../../../coding/src/external-runtimes/host/__fixtures__/external-runtime-models.js";
/**
 * The key encoding is a routing decision, so it gets assertions.
 *
 * The failure that matters is NOT "Codex didn't start" — that is loud. It is a
 * native model key being mistaken for an external one: the user picks their
 * usual model and silently gets a different backend. Most of these tests exist
 * to pin that direction.
 */
import { describe, expect, test } from "bun:test";
import {
  EXTERNAL_RUNTIME_FALLBACK_CONTEXT_TOKENS,
  externalRuntimeModelKey,
  isExternalRuntimeModelKey,
  normalizeExternalRuntimeModelKey,
  parseExternalRuntimeModelKey,
  requiresExternalRuntimeTurnStart,
} from "@cjhyy/code-shell-core/browser/session";

describe("external runtime model keys", () => {
  test.each([
    ["external-runtime/claude-stream-json/local-print/fixture", true],
    ["external-runtime/claude-stream-json/local-print/", true],
    ["external-runtime/claude-stream-json/claude/fixture", false],
    ["external-runtime/codex-app-server/local-print/fixture", false],
    ["external-runtime/acp/local-print/", false],
    ["claude-code/sonnet", false],
    ["anthropic/claude-3", false],
  ])("uses the wire launch policy for %s", (key, requiresStart) => {
    expect(requiresExternalRuntimeTurnStart(key)).toBe(requiresStart);
  });

  test("parses a runtime key into kind + model", () => {
    expect(parseExternalRuntimeModelKey("codex/gpt-6-astra")).toEqual({
      kind: "codex",
      model: "gpt-6-astra",
    });
    expect(parseExternalRuntimeModelKey("claude-code/sonnet")).toEqual({
      kind: "claude-code",
      model: "sonnet",
    });
  });

  test("native model keys containing a slash stay native", () => {
    // The whole reason the check is an exact prefix match on a closed list.
    // "contains a slash" would reroute all of these to a runtime the user
    // never chose — silently, because the picker label would look unchanged.
    for (const key of [
      "openrouter/auto",
      "anthropic/claude-3-5-sonnet",
      "openai/gpt-4o",
      "meta-llama/llama-3-70b",
      "google/gemini-2.0-flash",
      "some-vendor/codex/weird",
    ]) {
      expect(parseExternalRuntimeModelKey(key)).toBeNull();
      expect(isExternalRuntimeModelKey(key)).toBe(false);
    }
  });

  test("a prefix that merely starts with a runtime name stays native", () => {
    // "codex-turbo" is a plausible future native model id. Only "codex/" routes.
    for (const key of ["codex-turbo", "codexy/thing", "claude-code-ish/x", "claude/sonnet"]) {
      expect(parseExternalRuntimeModelKey(key)).toBeNull();
    }
  });

  test("empty / missing keys are native, not a crash", () => {
    for (const key of [null, undefined, "", "   "]) {
      expect(parseExternalRuntimeModelKey(key)).toBeNull();
      expect(isExternalRuntimeModelKey(key)).toBe(false);
    }
  });

  test("a bare runtime prefix parses with no model rather than an empty one", () => {
    // `codex/` should mean "the runtime's own default", never model "".
    expect(parseExternalRuntimeModelKey("codex/")).toEqual({ kind: "codex" });
    expect(parseExternalRuntimeModelKey("codex/   ")).toEqual({ kind: "codex" });
  });

  test("key building round-trips through the parser", () => {
    for (const kind of ["codex", "claude-code"] as const) {
      for (const { model } of EXTERNAL_RUNTIME_MODELS[kind]) {
        const key = externalRuntimeModelKey(kind, model);
        expect(parseExternalRuntimeModelKey(key)).toEqual({ kind, model });
      }
    }
  });

  test("only installed runtimes produce entries", () => {
    // An entry for an uninstalled binary is worse than no entry: the user picks
    // it and gets a spawn failure on send.
    expect(externalRuntimeModelEntries([])).toEqual([]);

    const codexOnly = externalRuntimeModelEntries(["codex"]);
    expect(codexOnly.length).toBeGreaterThan(0);
    expect(codexOnly.every((e) => e.kind === "codex")).toBe(true);

    const both = externalRuntimeModelEntries(["codex", "claude-code"]);
    expect(both.length).toBe(
      EXTERNAL_RUNTIME_MODELS.codex.length + EXTERNAL_RUNTIME_MODELS["claude-code"].length,
    );
  });

  test("every generated entry is itself routable", () => {
    // Guards the pairing: if the catalog ever grew a key the parser rejects,
    // the picker would show an option that silently falls through to native.
    for (const entry of externalRuntimeModelEntries(["codex", "claude-code"])) {
      expect(parseExternalRuntimeModelKey(entry.key)?.kind).toBe(entry.kind);
      expect(entry.label.length).toBeGreaterThan(0);
    }
  });

  test("falls back to a 1000k context window when the catalog has no size", () => {
    const entries = externalRuntimeModelEntries(["codex", "claude-code"]);
    expect(EXTERNAL_RUNTIME_FALLBACK_CONTEXT_TOKENS).toBe(1_000_000);
    expect(
      entries
        .filter((entry) => entry.kind === "claude-code")
        .map((entry) => entry.maxContextTokens),
    ).toEqual([1_000_000, 1_000_000, 1_000_000]);
    expect(entries.find((entry) => entry.key === "codex/gpt-6.2-sol")?.maxContextTokens).toBe(
      500_000,
    );
    expect(entries.find((entry) => entry.key === "codex/gpt-6-astra")?.maxContextTokens).toBe(
      272_000,
    );
  });

  test("built-in fallback models accept images until discovery says otherwise", () => {
    // Before discovery lands, a Codex row must not block images: every model
    // the CLI serves accepts them, and discovery replaces the value when it
    // reports a text-only model.
    const entries = externalRuntimeModelEntries(["codex", "claude-code"]);
    expect(entries.every((entry) => entry.supportsVision)).toBe(true);
  });

  test("offers GPT-6.2 Sol first and keeps the GPT-5.6 choices", () => {
    expect(EXTERNAL_RUNTIME_MODELS.codex.map(({ model }) => model)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]);
    expect(EXTERNAL_RUNTIME_MODELS.codex.some(({ model }) => model.includes("5.1"))).toBe(false);
  });

  test("migrates saved 0.8.0 Codex choices to Sol", () => {
    for (const legacy of ["gpt-5.1-codex-max", "gpt-5.1-codex", "gpt-5.1"]) {
      const key = `codex/${legacy}`;
      expect(normalizeExternalRuntimeModelKey(key)).toBe("codex/gpt-5.6-sol");
      expect(parseExternalRuntimeModelKey(key)).toEqual({ kind: "codex", model: "gpt-5.6-sol" });
    }
    expect(normalizeExternalRuntimeModelKey("claude-code/opus")).toBe("claude-code/opus");
    expect(normalizeExternalRuntimeModelKey("openai/gpt-5.1")).toBe("openai/gpt-5.1");
  });
});
