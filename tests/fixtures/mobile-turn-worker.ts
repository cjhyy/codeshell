/** Cold worker probe. The parent has shut down its manager and owns this isolated project. */
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { installFixtureNetworkGuard } from "../helpers/network-fixture.js";

const cwd = realpathSync(process.cwd());
if (dirname(cwd) !== realpathSync(tmpdir()) || !basename(cwd).startsWith("turn-model-scope-"))
  throw Error("expected a temporary turn-model fixture");
const network = installFixtureNetworkGuard();
const { Engine, ChatSessionManager, AgentServer, AgentClient, createInProcessTransport } =
  await import("@cjhyy/code-shell-core");
const sessionStorageDir = join(cwd, "sessions");
const calls: string[] = [];
const engine = new Engine({
  cwd,
  sessionStorageDir,
  headless: true,
  llm: { provider: "openai", model: "seed", modelKey: "normal" },
  settingsScope: "project",
  enabledBuiltinTools: [],
  maxTurns: 2,
  clientDefaults: {
    retryMaxAttempts: 1,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (!/^(normal|thinking|later)\.invalid$/.test(url.host))
        throw Error("unexpected fixture endpoint");
      const body = JSON.parse(String(init?.body));
      if (body.tools?.length) calls.push(url.hostname.split(".")[0] + "/" + body.reasoning_effort);
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  },
});
(engine as any).hooks.clear();
const manager = new ChatSessionManager({
  runtime: {} as never,
  engineFactory: () => engine,
  sessionStorageDir,
});
const [a, b] = createInProcessTransport();
const server = new AgentServer({ transport: b, chatManager: manager });
const client = new AgentClient({ transport: a });
try {
  const input = JSON.parse(await Bun.stdin.text());
  if (input.sessionId !== "s" || input.cwd !== cwd) throw Error("unexpected target");
  await client.run(input);
  console.log("fixture-calls=" + JSON.stringify(calls));
} finally {
  client.close();
  await server.close();
  await manager.closeAllAsync();
  network.restore();
}
