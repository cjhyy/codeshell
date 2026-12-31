import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { installLocalNetworkGuard } from "../../../../scripts/runtime-cost-smoke-isolation.mjs";

test("a headless one-shot task continues the seeded session and returns just the result", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "one-shot-engine-"));
  const sessionStorageDir = join(cwd, "sessions");
  const sessionId = randomUUID();
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push(await req.text());
      const chunks = [
        { delta: { role: "assistant", content: "Fixture answer" }, finish_reason: null },
        { delta: {}, finish_reason: "stop" },
      ].map((choice) => ({
        id: "chatcmpl-fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture",
        choices: [{ index: 0, ...choice }],
      }));
      return new Response(
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const originalFetch = globalThis.fetch;
  const originals = [http.request, http.get, https.request, https.get] as const;
  const guard = Symbol.for("codeshell.cost-smoke.network-guard");
  const previousGuard = Object.getOwnPropertyDescriptor(globalThis, guard);
  try {
    installLocalNetworkGuard(server.url.origin);
    const { DEFAULT_AGENT_PRESET, EngineRunner, HeadlessApprovalBackend } =
      await import("@cjhyy/code-shell-core");
    const { seedSandboxForkSession } = await import("./one-shot-session.js");
    seedSandboxForkSession(sessionStorageDir, cwd, sessionId, "fixture", "seeded handoff", {
      ref: "refs/heads/topic",
      commit: "a".repeat(40),
      sourceRange: { sessionId: "desktop", fromEventId: "start", toEventId: "end" },
      sourceEventCount: 2,
    });
    const runner = new EngineRunner({
      llm: { provider: "openai", model: "fixture", apiKey: "fixture", baseUrl: `${server.url}v1` },
      clientDefaults: { timeout: 5000, retryMaxAttempts: 1 },
      approvalBackend: new HeadlessApprovalBackend("deny-all"),
      sessionStorageDir,
      appendSystemPrompt: "one-shot fixture",
    });
    const events: string[] = [];
    const execution = await runner.execute(
      { objective: "continue fixture", cwd, preset: DEFAULT_AGENT_PRESET, sessionId },
      {
        onStream(event) {
          events.push(event.type);
        },
        engineConfigOverrides: {
          settingsScope: "isolated",
          projectTrusted: false,
          isSubAgent: true,
        },
      },
    );
    expect(execution.result).toMatchObject({
      text: "Fixture answer",
      reason: "completed",
      sessionId,
    });
    expect(requests[0]).toContain("seeded handoff");
    expect(requests[0]).toContain("continue fixture");
    expect(requests[0]).toContain("one-shot fixture");
    expect(events.length).toBeGreaterThan(0);
    expect(Object.keys(execution)).toEqual(["result"]);
  } finally {
    globalThis.fetch = originalFetch;
    [http.request, http.get, https.request, https.get] = originals;
    if (previousGuard) Object.defineProperty(globalThis, guard, previousGuard);
    else Reflect.deleteProperty(globalThis, guard);
    syncBuiltinESMExports();
    server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
});
