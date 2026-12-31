import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "@cjhyy/code-shell-core";
import { applyRunLlmOverrides } from "./run-llm-config.js";

describe("applyRunLlmOverrides", () => {
  let dir: string | undefined;
  let engine: Engine | undefined;

  afterEach(async () => {
    await engine?.dispose();
    engine = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  test("run selects the Chat Completions adapter with OpenRouter wire semantics", () => {
    const llm = applyRunLlmOverrides(
      { provider: "openai", model: "fixture", apiKey: "local" },
      { provider: "openrouter", effort: "high" },
    );
    expect(llm.provider).toBe("openai");
    expect(llm.providerKind).toBe("openrouter");
    expect(llm.reasoning).toEqual({ mode: "effort", effort: "high" });
  });

  test("explicit flags win over the seed Engine's catalog default", () => {
    dir = mkdtempSync(join(tmpdir(), "cs-run-llm-"));
    mkdirSync(join(dir, ".code-shell"));
    writeFileSync(
      join(dir, ".code-shell", "settings.json"),
      JSON.stringify({
        credentials: [
          {
            id: "saved-key",
            catalogId: "openai",
            apiKey: "saved-api-key",
            baseUrl: "https://saved.example.invalid/v1",
          },
        ],
        modelConnections: [
          {
            id: "saved",
            catalogId: "openai",
            tag: "text",
            model: "gpt-4o",
            credentialId: "saved-key",
          },
        ],
        defaults: { text: "saved" },
      }),
    );
    // The seed re-resolves the catalog default in its constructor, whatever llm it was given.
    engine = new Engine({
      cwd: dir,
      settingsScope: "full",
      headless: true,
      sessionStorageDir: join(dir, "sessions"),
      llm: { provider: "openai", model: "bootstrap" },
    });
    const seed = engine.getConfig().llm;
    expect(seed.model).toBe("gpt-4o");

    const llm = applyRunLlmOverrides(seed, {
      model: "flag-model",
      baseUrl: "https://flag.example.invalid/v1",
      apiKey: "flag-api-key",
    });

    expect(llm).toMatchObject({
      provider: "openai",
      model: "flag-model",
      baseUrl: "https://flag.example.invalid/v1",
      apiKey: "flag-api-key",
    });
    // A pool binding would re-resolve the saved connection at the next run boundary.
    expect(llm.modelKey).toBeUndefined();
  });

  test("a standalone resume keeps the explicit endpoint when key discovery populates the pool", () => {
    dir = mkdtempSync(join(tmpdir(), "cs-resume-llm-"));
    const llm = {
      provider: "openai",
      model: "explicit",
      apiKey: "sk-ant-fixture",
      baseUrl: "http://127.0.0.1:8321/v1",
    };
    engine = new Engine({
      cwd: dir,
      sessionStorageDir: join(dir, "sessions"),
      llm,
      overrideSessionModel: true,
    });
    expect(engine.getModelPool().list().length).toBeGreaterThan(0);
    expect(engine.getConfig().llm).toEqual(llm);
  });

  test("keeps the resolved connection untouched without flags", () => {
    const resolved = { provider: "openai", model: "gpt-4o", modelKey: "saved", maxTokens: 4096 };
    expect(applyRunLlmOverrides(resolved, {})).toBe(resolved);
  });

  test("an explicit effort overrides only the selected connection’s reasoning for this run", () => {
    const base = {
      provider: "openai",
      model: "o3",
      modelKey: "saved",
      maxTokens: 4096,
      reasoning: { mode: "off" as const },
    };
    expect(applyRunLlmOverrides(base, {})).toBe(base);
    expect(applyRunLlmOverrides(base, { effort: "low" })).toEqual({
      provider: "openai",
      model: "o3",
      maxTokens: 4096,
      reasoning: { mode: "effort", effort: "low" },
    });
    expect(applyRunLlmOverrides(base, { model: "other", effort: "max" }).reasoning).toEqual({
      mode: "effort",
      effort: "max",
    });
    expect(base.reasoning).toEqual({ mode: "off" });
  });

  test("a model override drops the saved model's per-model limits", () => {
    const llm = applyRunLlmOverrides(
      {
        provider: "openai",
        model: "gpt-4o",
        modelKey: "saved",
        apiKey: "saved-api-key",
        maxTokens: 4096,
        maxContextTokens: 128_000,
        supportsVision: true,
        promptCaching: "openai-hybrid",
      },
      { model: "other-model" },
    );
    expect(llm).toEqual({ provider: "openai", model: "other-model", apiKey: "saved-api-key" });
  });

  test("a base URL on another origin never inherits the saved API key", () => {
    const saved = {
      provider: "openai",
      model: "gpt-4o",
      apiKey: "saved-api-key",
      baseUrl: "https://saved.example.invalid/v1",
    };
    expect(() =>
      applyRunLlmOverrides(saved, { baseUrl: "https://other.example.invalid/v1" }),
    ).toThrow("--api-key");
    expect(
      applyRunLlmOverrides(saved, { baseUrl: "https://saved.example.invalid/proxy/v1" }).apiKey,
    ).toBe("saved-api-key");
    expect(
      applyRunLlmOverrides(saved, {
        baseUrl: "https://other.example.invalid/v1",
        apiKey: "flag-api-key",
      }).apiKey,
    ).toBe("flag-api-key");
  });

  test("run applies the flags after the seed Engine resolves the catalog", () => {
    const runSource = readFileSync(new URL("./run.ts", import.meta.url), "utf-8");
    expect(runSource).toContain(
      "const resolvedLlmConfig = applyRunLlmOverrides(seedEngine.getConfig().llm, options);",
    );
  });
});
