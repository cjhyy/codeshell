/**
 * Loopback HTTP MCP bridge: the reverse channel a Codex thread uses to call
 * CodeShell tools (§11.2).
 *
 * Shape and constraints are not guesswork — they were established against a real
 * `codex-cli 0.145.0`:
 *
 *  - Codex sends `accept: text/event-stream, application/json`. Answering with a
 *    plain JSON body makes it report `user cancelled MCP tool call` — a
 *    thoroughly misleading error that reads like a user refusal but is a
 *    transport mismatch. So: reply as SSE whenever the client will take it.
 *  - Thread identity arrives in the JSON-RPC body as `_meta.threadId` (and
 *    `_meta["x-codex-turn-metadata"].thread_id`), NOT in any HTTP header. The
 *    only headers present are `mcp-protocol-version`, `accept`, `authorization`.
 *  - `bearer_token_env_var` is a real, shipping Codex config surface, so the
 *    token goes through the environment and never onto a command line.
 *
 * Everything the model controls — tool name, arguments, call ordering — is
 * untrusted. Session identity is bound out of band via the thread context store.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { SessionContextStore, SessionContextMissReason } from "./session-context-store.js";

/** What the bridge needs of a session tool host. Structural, so this module
 *  does not depend on core's concrete implementation. */
export interface BridgeToolHost {
  readonly businessSessionId: string;
  listTools(): readonly { name: string; description: string; inputSchema: unknown }[];
  execute(
    call: { id: string; name: string; input: unknown },
    signal?: AbortSignal,
  ): Promise<{
    result?: string;
    error?: string;
    isError?: boolean;
    /** Structured blocks (images) a tool returned alongside its text. */
    contentBlocks?: readonly BridgeContentBlock[];
  }>;
}

/** The subset of core's `ContentBlock` the bridge reads. Structural, like
 *  {@link BridgeToolHost}, so this module stays independent of core. */
export interface BridgeContentBlock {
  type: string;
  text?: string;
  source?: { type?: string; media_type?: string; data?: string };
}

type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/**
 * MCP `tools/call` content for a host result.
 *
 * The text always comes first and is always present: it is the tool's own
 * summary of what it loaded, and a client that drops images still gets it.
 * Image blocks then follow as MCP image content. Without them a browser
 * screenshot reached the external model only as "[screenshot loaded]".
 *
 * Only well-formed base64 `image/*` blocks are forwarded; anything else a tool
 * puts into `contentBlocks` is dropped rather than passed through in a shape
 * the client never agreed to. An error result stays text-only.
 */
export function mcpContentForResult(
  outcome: Awaited<ReturnType<BridgeToolHost["execute"]>>,
): McpContent[] {
  const content: McpContent[] = [
    { type: "text", text: String(outcome.result ?? outcome.error ?? "") },
  ];
  if (outcome.isError || outcome.error !== undefined) return content;
  for (const block of outcome.contentBlocks ?? []) {
    if (block.type === "text" && typeof block.text === "string") {
      content.push({ type: "text", text: block.text });
      continue;
    }
    const source = block.source;
    if (
      block.type === "image" &&
      source?.type === "base64" &&
      typeof source.data === "string" &&
      source.data.length > 0 &&
      typeof source.media_type === "string" &&
      source.media_type.startsWith("image/")
    ) {
      content.push({ type: "image", data: source.data, mimeType: source.media_type });
    }
  }
  return content;
}

export interface McpBridgeOptions {
  store: SessionContextStore<BridgeToolHost>;
  /** Logical MCP server name Codex is configured with. */
  serverName?: string;
  /**
   * Bind this bridge to exactly ONE session, for runtimes that do not send a
   * per-call thread identity.
   *
   * Codex injects `_meta.threadId`, which is what lets one shared bridge serve
   * many threads safely. Claude Code sends no equivalent — so for it the binding
   * has to be the PORT: one bridge, one session, and whatever arrives on this
   * socket belongs to that session by construction.
   *
   * This is not the "guess the foreground session" fallback that §11.3 and §22.5
   * forbid. The distinction is that nothing is being inferred: a request cannot
   * be misattributed, because there is only one possible attribution and it was
   * fixed before the port was opened. The cost is that a shared bridge is no
   * longer possible for such a runtime — which is exactly the §22.7 trade-off,
   * accepted here per-runtime rather than globally.
   */
  singleSessionThreadId?: string;
  /** Cap on a single request body. Prevents an oversized init/call. */
  maxBodyBytes?: number;
  /**
   * Structured log sink. Deliberately narrow: §12.4 forbids logging the bearer
   * token, full tool arguments, or full results, so only classifications and
   * identifiers get through here.
   */
  log?: (event: string, data: Record<string, unknown>) => void;
}

export interface McpBridgeHandle {
  /** `http://127.0.0.1:<port>/mcp` — pass to Codex as `mcp_servers.<n>.url`. */
  readonly url: string;
  /** Value for the env var named by `mcp_servers.<n>.bearer_token_env_var`. */
  readonly token: string;
  readonly tokenEnvVar: string;
  close(): Promise<void>;
}

const MCP_PATH = "/mcp";
const DEFAULT_MAX_BODY = 1024 * 1024;
export const CODEX_MCP_TOKEN_ENV_VAR = "CODESHELL_CODEX_MCP_TOKEN";

/** Loopback only. A bridge that answers off-host would expose CodeShell tools
 *  to the network; §11.2 requires 127.0.0.1 / ::1 and nothing else. */
function isLoopback(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress ?? "";
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address.startsWith("127.")
  );
}

export function threadIdFromMeta(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const meta = (params as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== "object") return undefined;
  const direct = (meta as { threadId?: unknown }).threadId;
  if (typeof direct === "string" && direct) return direct;
  const turn = (meta as Record<string, unknown>)["x-codex-turn-metadata"];
  if (turn && typeof turn === "object") {
    const nested = (turn as { thread_id?: unknown }).thread_id;
    if (typeof nested === "string" && nested) return nested;
  }
  return undefined;
}

/** Model-facing text for a routing refusal. Says what happened without leaking
 *  which other sessions exist. */
function missMessage(reason: SessionContextMissReason): string {
  switch (reason) {
    case "missing_thread_id":
      return "Refused: this tool call carried no thread identity, so it cannot be attributed to a session.";
    case "unknown_thread":
      return "Refused: this thread is not registered with the CodeShell host.";
    case "stale_generation":
      return "Refused: this thread belongs to a previous host generation and is no longer valid.";
    case "ambiguous_thread":
      return "Refused: a single batch may not span multiple threads.";
  }
}

export async function startLoopbackMcpBridge(options: McpBridgeOptions): Promise<McpBridgeHandle> {
  const token = randomBytes(32).toString("hex");
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const serverName = options.serverName ?? "codeshell_tools";
  const log = options.log ?? (() => {});
  const store = options.store;
  // Treat "" as unset explicitly. `??` only guards null/undefined, so an empty
  // string would silently fall back to caller-supplied `_meta` — restoring exactly
  // the caller-steered routing the pin exists to remove.
  const pinnedThreadId = options.singleSessionThreadId || undefined;
  if (options.singleSessionThreadId !== undefined && !pinnedThreadId) {
    throw new Error("singleSessionThreadId must be a non-empty string when provided.");
  }

  /**
   * Thread identity for a request. When the bridge is pinned to one session the
   * pin wins outright — a runtime that sends no `_meta.threadId` must not be able
   * to steer routing by supplying one either.
   */
  const threadIdFor = (params: unknown): string | undefined =>
    pinnedThreadId ?? threadIdFromMeta(params);

  /**
   * In-flight `tools/call` requests, so a client-side cancellation reaches the
   * tool. Without this a Codex tool timeout abandoned the call while a
   * foreground DriveAgent kept its child CLI running as an orphan.
   *
   * JSON-RPC ids are only unique per client, and one bridge can serve several
   * Codex threads, so entries are keyed by thread as well as request id.
   */
  const inFlight = new Set<{
    threadId: string | undefined;
    requestId: string;
    controller: AbortController;
  }>();
  const cancelInFlight = (params: unknown): void => {
    const raw = (params as { requestId?: unknown } | undefined)?.requestId;
    if (raw === undefined || raw === null) return;
    const requestId = JSON.stringify(raw);
    const threadId = threadIdFor(params);
    // An unattributed cancellation may only act when exactly one thread has
    // that request id in flight; guessing between two would cancel the wrong
    // session's tool.
    const matches = [...inFlight].filter(
      (entry) =>
        entry.requestId === requestId && (threadId === undefined || entry.threadId === threadId),
    );
    if (matches.length !== 1) return;
    const reason = (params as { reason?: unknown }).reason;
    matches[0]!.controller.abort(
      typeof reason === "string" && reason ? reason : "MCP request cancelled",
    );
  };

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      log("bridge.handler_failed", { error: error instanceof Error ? error.name : "unknown" });
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopback(req)) {
      log("bridge.rejected", { reason: "non_loopback" });
      res.writeHead(403).end();
      return;
    }
    if (req.url !== MCP_PATH) {
      res.writeHead(404).end();
      return;
    }
    // POST only. A GET with a valid token used to return 202, which is both
    // misleading (MCP Streamable HTTP reserves GET for opening an SSE stream,
    // which this bridge does not offer) and the natural shape for a
    // browser-originated probe.
    if (req.method !== "POST") {
      log("bridge.rejected", { reason: "method_not_allowed", method: req.method });
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    // Constant-shape check; the token never reaches the log.
    if (req.headers.authorization !== `Bearer ${token}`) {
      log("bridge.rejected", { reason: "unauthorized" });
      res.writeHead(401).end();
      return;
    }

    const body = await readBody(req, maxBody);
    if (body === null) {
      log("bridge.rejected", { reason: "body_too_large" });
      res.writeHead(413).end();
      return;
    }
    if (body === "") {
      res.writeHead(202).end();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      log("bridge.rejected", { reason: "malformed_json" });
      res.writeHead(400).end();
      return;
    }

    // JSON-RPC allows an array (batch). Left unhandled, a batch fell through
    // every branch below and got `{result:{}}` with HTTP 200 — no host reached,
    // so it failed closed, but it failed SILENTLY and told the client it had
    // succeeded. Refuse it explicitly and say why.
    //
    // Batches are not supported at all rather than resolved per item: a mixed
    // batch would touch two sessions on the strength of one authorization
    // (§11.3), and `store.resolveBatch()` exists for the day batching is added.
    if (Array.isArray(parsed)) {
      const threadIds = parsed.map((entry) =>
        threadIdFor((entry as { params?: unknown } | null)?.params),
      );
      const batch = store.resolveBatch(threadIds, store.generation);
      const reason = batch.ok ? "batch_unsupported" : batch.reason;
      log("bridge.rejected", { reason, itemCount: parsed.length });
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message:
              batch.ok || batch.reason === "ambiguous_thread"
                ? "Batched requests are not supported by this bridge."
                : missMessage(batch.reason),
          },
        }),
      );
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      log("bridge.rejected", { reason: "not_an_object" });
      res.writeHead(400).end();
      return;
    }
    const message = parsed as { id?: unknown; method?: unknown; params?: unknown };

    const reply = (result: unknown): void => {
      // `id` must always be present: JSON.stringify drops an undefined value,
      // and a reply with no id is spec-invalid and uncorrelatable.
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: message.id ?? null,
        result,
      });
      // SSE when the client accepts it — see the module header; a plain JSON body
      // makes Codex report the call as user-cancelled.
      if (String(req.headers.accept ?? "").includes("text/event-stream")) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(`event: message\ndata: ${payload}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
    };

    if (message.method === "initialize") {
      reply({
        protocolVersion:
          (message.params as { protocolVersion?: string } | undefined)?.protocolVersion ??
          "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: serverName, version: "1" },
      });
      return;
    }
    if (typeof message.method === "string" && message.method.startsWith("notifications/")) {
      if (message.method === "notifications/cancelled") cancelInFlight(message.params);
      res.writeHead(202).end();
      return;
    }

    if (message.method === "tools/list") {
      const resolved = store.resolve({
        threadId: threadIdFor(message.params),
        generation: store.generation,
      });
      if (!resolved.ok) {
        // Advertise nothing rather than guessing whose tools to show. A wrong
        // guess here would leak one session's surface into another's prompt.
        //
        // Observed against real codex-cli 0.145.0: the FIRST `tools/list` of a
        // run carries no `_meta.threadId` at all — the thread does not exist yet —
        // so on a SHARED bridge it necessarily lands here.
        //
        // An earlier note here claimed Codex reliably re-issues `tools/list` once
        // the thread exists. That was wrong: it does so only sometimes, and when
        // it does not, the tool is invisible for the entire session (measured
        // both ways on the same binary). Do not depend on the retry.
        //
        // The supported fix is `singleSessionThreadId`: one bridge per session,
        // where the port is the attribution, so the pre-thread `tools/list`
        // resolves. §22.7's trade-off, taken per-runtime. A shared bridge remains
        // correct for a runtime that identifies every call — it just cannot
        // advertise tools before the first thread exists.
        log("bridge.tools_list_refused", { reason: resolved.reason });
        reply({ tools: [] });
        return;
      }
      const tools = resolved.host.listTools().map((definition) => ({
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
      }));
      log("bridge.tools_list", {
        businessSessionId: resolved.host.businessSessionId,
        count: tools.length,
      });
      reply({ tools });
      return;
    }

    if (message.method === "tools/call") {
      const params = message.params as { name?: unknown; arguments?: unknown } | undefined;
      const threadId = threadIdFor(message.params);
      const resolved = store.resolve({ threadId, generation: store.generation });
      if (!resolved.ok) {
        log("bridge.call_refused", {
          reason: resolved.reason,
          threadIdPrefix: threadId?.slice(0, 8),
        });
        reply({ content: [{ type: "text", text: missMessage(resolved.reason) }], isError: true });
        return;
      }
      const name = typeof params?.name === "string" ? params.name : "";
      const started = Date.now();
      const pending = {
        threadId,
        requestId: JSON.stringify(message.id ?? null),
        controller: new AbortController(),
      };
      inFlight.add(pending);
      // A client that gives up drops the connection; treat that as cancellation.
      // Node emits this unfinished `close` on disconnect (Bun's node:http does
      // not, so the explicit notification above is the tested path). `req`'s
      // own `close` fires once the body is read and cannot be used here.
      const onClose = () => {
        if (!res.writableFinished) pending.controller.abort("MCP client disconnected");
      };
      res.once("close", onClose);
      let outcome: Awaited<ReturnType<BridgeToolHost["execute"]>>;
      try {
        // The host is the authorization boundary; the bridge only routes.
        outcome = await resolved.host.execute(
          {
            // One turn can contain many calls, including parallel ones. A turn id
            // aliases their transcript/UI entries and overwrites navigate with a
            // later observe error. Mint a host identity for each actual invocation.
            id: `mcp-${randomBytes(12).toString("hex")}`,
            name,
            input: params?.arguments ?? {},
          },
          pending.controller.signal,
        );
      } finally {
        inFlight.delete(pending);
        res.off("close", onClose);
      }
      log("bridge.call", {
        businessSessionId: resolved.host.businessSessionId,
        threadIdPrefix: threadId?.slice(0, 8),
        toolName: name,
        resultStatus: outcome.isError ? "error" : "ok",
        durationMs: Date.now() - started,
      });
      reply({ content: mcpContentForResult(outcome), isError: Boolean(outcome.isError) });
      return;
    }

    reply({});
  }

  // Streamable HTTP is a long-lived SSE stream. Node's default 5s keep-alive
  // severs the Codex connection mid-session; `headersTimeout` must stay >=
  // keepAliveTimeout, and 0 means unlimited for both. A Codex MCP request can
  // also be genuinely large (base64 images), so the per-request clock is off too
  // — body size is bounded explicitly in readBody() instead.
  //
  // Credit where due: this is one of two latent bugs found by reading the
  // `makecindy/cindy` reference implementation (§16). Without it the bridge
  // works in a fast test and drops out after five seconds in real use.
  server.keepAliveTimeout = 0;
  server.headersTimeout = 0;
  server.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Resolve only once actually listening: a caller that hands the url to a
    // spawned Codex before the socket is up gets a connection refused.
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${MCP_PATH}`,
    token,
    tokenEnvVar: CODEX_MCP_TOKEN_ENV_VAR,
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // Connections never time out here: one with a call still running would hold the server open.
      server.closeAllConnections();
      await closed;
    },
  };
}

async function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return await new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let aborted = false;
    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > limit) {
        // Stop accumulating, but do NOT destroy the socket: the caller still has
        // to send 413. Tearing the connection down here surfaces as ECONNRESET,
        // which tells the client nothing about what went wrong.
        aborted = true;
        req.pause();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => {
      if (!aborted) resolve("");
    });
  });
}

/**
 * Codex CLI config flags that point a thread at this bridge. The token travels
 * by environment variable, never in argv (§12.2).
 */
export function codexBridgeConfigArgs(
  handle: McpBridgeHandle,
  serverName = "codeshell_tools",
): string[] {
  return [
    "-c",
    `mcp_servers.${serverName}.url="${handle.url}"`,
    "-c",
    `mcp_servers.${serverName}.bearer_token_env_var="${handle.tokenEnvVar}"`,
  ];
}
