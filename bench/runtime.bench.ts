import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runs = Number(process.argv[2] ?? 9);
if (!Number.isSafeInteger(runs) || runs < 1) {
  throw new Error("Usage: bun bench/runtime.bench.ts [runs]");
}

const workspace = mkdtempSync(join(tmpdir(), "codeshell-runtime-bench-"));
process.env.CODE_SHELL_HOME = join(workspace, "home");
process.env.CODE_SHELL_LOG = "0";

const [{ createServer, createClient }, { createInProcessTransport }] = await Promise.all([
  import("../packages/core/src/protocol/factories.js"),
  import("../packages/core/src/protocol/transport.js"),
]).catch((error) => {
  rmSync(workspace, { recursive: true, force: true });
  throw error;
});
const origin = "http://127.0.0.1:1";
const ids = ["fast", "slow"] as const;

interface ToolTiming {
  start: number;
  end?: number;
  resultPublished?: number;
  statePublished?: number;
}

function streamChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "runtime-fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "runtime-fixture",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

async function measure(index: number) {
  const cwd = join(workspace, String(index));
  mkdirSync(cwd);
  const tools = new Map<string, ToolTiming>();
  const modelActivityMs: number[] = [];
  let toolSummaryRequests = 0;
  const provider: typeof fetch = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin) throw new Error("The benchmark uses a local provider fixture");
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "") as {
      messages: Array<{ role: string; content: unknown }>;
      stream?: boolean;
      tools?: unknown[];
    };
    if (!body.tools?.length) {
      const system = body.messages.find((message) => message.role === "system")?.content;
      if (typeof system === "string" && system.includes("summary of what these tools did")) {
        toolSummaryRequests += 1;
      }
      return Response.json({
        id: "fixture-auxiliary",
        object: "chat.completion",
        model: "runtime-fixture",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Runtime benchmark" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      });
    }
    if (!body.stream) throw new Error("The fixture expects a streaming model step");
    const started = performance.now();
    await Bun.sleep(8);
    modelActivityMs.push(performance.now() - started);
    const complete = body.messages.some((message) => message.role === "tool");
    const output = complete
      ? streamChunk({ content: "Completed" }) + streamChunk({}, "stop")
      : streamChunk({
          tool_calls: ids.map((id, toolIndex) => ({
            index: toolIndex,
            id,
            type: "function",
            function: { name: "Read", arguments: JSON.stringify({ id }) },
          })),
        }) + streamChunk({}, "tool_calls");
    return new Response(output + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;

  const [serverTransport, clientTransport] = createInProcessTransport();
  const host = createServer({
    transport: serverTransport,
    llm: {
      provider: "openai",
      model: "runtime-fixture",
      apiKey: "fixture-only",
      baseUrl: `${origin}/v1`,
    },
    cwd,
    engineOverrides: {
      sessionStorageDir: join(cwd, "sessions"),
      enabledBuiltinTools: [],
      clientDefaults: { fetch: provider, retryMaxAttempts: 1 },
    },
  });
  const client = createClient({ transport: clientTransport });
  try {
    host.engine.registerCustomTool(
      {
        name: "Read",
        description: "Read a synthetic fixture",
        source: "builtin",
        permissionDefault: "allow",
        isReadOnly: true,
        isConcurrencySafe: true,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string", enum: [...ids] } },
          required: ["id"],
        },
      },
      async (args) => {
        const id = String(args.id);
        const timing: ToolTiming = { start: performance.now() };
        tools.set(id, timing);
        await Bun.sleep(id === "fast" ? 5 : 45);
        timing.end = performance.now();
        return `synthetic ${id} result`;
      },
    );
    client.onStreamEvent(({ event }) => {
      if (event.type === "tool_result") {
        const timing = tools.get(event.result.id);
        if (timing) timing.resultPublished = performance.now();
      }
      // Keep the baseline runnable before the optional settlement event is available.
      const observation = event as { type: string; toolCallId?: string };
      if (observation.type === "tool_execution_settled" && observation.toolCallId) {
        const timing = tools.get(observation.toolCallId);
        if (timing) timing.statePublished = performance.now();
      }
    });
    const start = performance.now();
    const result = await client.run(
      "Read both synthetic fixtures and report completion.",
      `runtime-bench-${index}`,
    );
    const totalMs = performance.now() - start;
    const fast = tools.get("fast");
    const slow = tools.get("slow");
    if (
      result.text !== "Completed" ||
      modelActivityMs.length !== 2 ||
      fast?.end === undefined ||
      fast.resultPublished === undefined ||
      slow?.end === undefined
    ) {
      throw new Error("The benchmark did not observe both tool handlers and the second model step");
    }
    return {
      totalMs,
      modelFixtureWaitMs: modelActivityMs.reduce((sum, duration) => sum + duration, 0),
      fastToolMs: fast.end - fast.start,
      slowToolMs: slow.end - slow.start,
      fastResultPublicationMs: fast.resultPublished - fast.end,
      fastStatePublicationMs:
        fast.statePublished === undefined ? null : fast.statePublished - fast.end,
      toolSummaryRequests,
    };
  } finally {
    client.close();
    await host.close();
  }
}

function percentile(samples: number[], fraction: number): number | null {
  if (samples.length === 0) return null;
  const sorted = samples.slice().sort((a, b) => a - b);
  return Math.round(sorted[Math.ceil(samples.length * fraction) - 1]! * 100) / 100;
}

try {
  await measure(0);
  type Sample = Awaited<ReturnType<typeof measure>>;
  const results: Sample[] = [];
  for (let index = 1; index <= runs; index++) results.push(await measure(index));
  const summary = Object.fromEntries(
    Object.keys(results[0]!).map((key) => {
      const values = results
        .map((sample) => sample[key as keyof Sample])
        .filter((value): value is number => value !== null);
      return [key, { p50: percentile(values, 0.5), p95: percentile(values, 0.95) }];
    }),
  );
  process.stdout.write(JSON.stringify({ runs, warmupRuns: 1, summary }, null, 2) + "\n");
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
