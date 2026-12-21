import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "./engine.js";

for (const target of [
  {
    providerKind: "deepseek",
    model: "deepseek-v4-flash",
    apiKey: "sk-synthetic-deepseek",
    baseUrl: "https://api.deepseek.com/v1",
  },
  {
    providerKind: "openrouter",
    model: "deepseek/deepseek-v4-flash",
    apiKey: "sk-or-synthetic",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    providerKind: "openai",
    model: "gpt-6.2-sol",
    apiKey: "sk-synthetic-openai",
    baseUrl: "https://api.openai.com/v1",
    openaiApi: "responses" as const,
  },
]) {
  test(`isolated Engine preserves the supplied ${target.providerKind} destination, model and protocol`, async () => {
    const root = mkdtempSync(join(tmpdir(), "engine-isolated-model-"));
    const calls: unknown[] = [];
    // Replace the transport before constructing the Engine. No real network or credentials.
    const capture = (async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json();
      calls.push({
        url: request.url,
        model: body.model,
        hasTools: body.tools?.length > 0,
        keyMatches: request.headers.get("authorization") === "Bearer " + target.apiKey,
      });
      return Response.json(
        { error: { type: "invalid_request_error", code: "invalid_api_key", message: "fixture" } },
        { status: 401 },
      );
    }) as typeof fetch;
    const engine = new Engine({
      cwd: root,
      llm: { provider: "openai", ...target },
      clientDefaults: { fetch: capture, retryMaxAttempts: 1 },
      settingsScope: "isolated",
      sessionStorageDir: join(root, "sessions"),
      headless: true,
      behaviorProfiles: [
        { id: "isolated-model", disableSessionTitle: true, disableHooks: true, disableMcp: true },
      ],
    });
    try {
      const initial = engine.getCurrentModel();
      engine.reloadModelPool();
      const result = await engine.run("fixture", {
        sessionId: "isolated-model",
        behaviorMode: "isolated-model",
        toolAllowlist: ["Read"],
      });
      expect(calls).toEqual([
        {
          url: target.baseUrl + (target.openaiApi ? "/responses" : "/chat/completions"),
          model: target.model,
          hasTools: true,
          keyMatches: true,
        },
      ]);
      expect(initial).toBe(target.model);
      expect(engine.getCurrentModel()).toBe(target.model);
      expect(result.reason).toBe("model_error");
    } finally {
      await engine.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
