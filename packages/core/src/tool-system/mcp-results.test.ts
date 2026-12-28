import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MCPManager } from "./mcp-manager.js";
import {
  boundedMcpResult,
  boundMcpHttpResponse,
  MAX_MCP_RESULT_BYTES,
  McpResponseTooLargeError,
} from "./mcp-results.js";
import { ToolRegistry } from "./registry.js";

describe("MCP response budget", () => {
  test("cancels a pending body read and rejects authority changes while streaming", async () => {
    let cancelled = false;
    const source = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const response = boundMcpHttpResponse(
      new Response(source, { headers: { "Content-Type": "application/json" } }),
    );
    await Promise.resolve();
    await response.body!.cancel();
    expect(cancelled).toBe(true);
    let current = true;
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
      },
    });
    const result = boundMcpHttpResponse(
      new Response(stream, { headers: { "Content-Type": "application/json" } }),
      () => {
        if (!current) throw new Error("authority changed");
      },
    );
    const pending = result.text();
    await Promise.resolve();
    current = false;
    output.enqueue(new TextEncoder().encode("{}"));
    await expect(pending).rejects.toThrow("authority changed");
  });
  test("rejects a complete envelope rather than clipping structured or binary content", () => {
    const envelope = {
      content: [],
      structuredContent: { value: "x".repeat(MAX_MCP_RESULT_BYTES) },
    };
    expect(() => boundedMcpResult(envelope)).toThrow(McpResponseTooLargeError);
    const small = { contents: [{ uri: "test://blob", mimeType: "image/png", blob: "YWJj" }] };
    expect(boundedMcpResult(small)).toBe(small);
  });

  test("bounds JSON before parsing and cancels its upstream reader", async () => {
    let cancelled = false;
    const bytes = new TextEncoder().encode("x".repeat(MAX_MCP_RESULT_BYTES + 1));
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = boundMcpHttpResponse(
      new Response(source, { headers: { "Content-Type": "application/json; charset=utf-8" } }),
    );
    await expect(response.text()).rejects.toMatchObject({ code: "response_too_large" });
    expect(cancelled).toBe(true);
  });

  test("counts SSE events across chunks and permits multiple bounded messages", async () => {
    const event = `data: ${"x".repeat(MAX_MCP_RESULT_BYTES / 2)}\r\n\r\n`;
    const response = boundMcpHttpResponse(
      new Response(event.repeat(3), { headers: { "Content-Type": "text/event-stream" } }),
    );
    expect((await response.text()).length).toBe(event.length * 3);
    const encoder = new TextEncoder();
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${"x".repeat(MAX_MCP_RESULT_BYTES / 2)}`));
        controller.enqueue(encoder.encode("x".repeat(MAX_MCP_RESULT_BYTES / 2)));
        controller.close();
      },
    });
    await expect(
      boundMcpHttpResponse(
        new Response(source, { headers: { "Content-Type": "text/event-stream" } }),
      ).text(),
    ).rejects.toMatchObject({ code: "response_too_large" });
  });
});

describe("a server whose reply is over the limit", () => {
  const tooLarge = { code: "response_too_large" };
  const start = () =>
    new MCPManager(new ToolRegistry({ builtinTools: [] }), { defaultInstance: false });
  const text = async (reply: Promise<{ content: unknown[] }>) =>
    (await reply).content.map((block) => (block as { text?: string }).text).join();

  test("stdio: only that connection ends, and the next call opens it again", async () => {
    const manager = start();
    const server = (label: string) => ({
      name: label,
      command: process.execPath,
      args: [join(import.meta.dir, "mcp-server.fixture.mjs"), label, "read"],
    });
    try {
      await manager.connectAll({ files: server("files"), other: server("other") });
      const stop = new AbortController();
      let elsewhere = "waiting";
      manager
        .callToolEnvelope("other", "read", { hold: true }, stop.signal)
        .catch(() => (elsewhere = "ended"));

      const calls = await Promise.allSettled([
        manager.callToolEnvelope("files", "read", { hold: true }),
        manager.callToolEnvelope("files", "read", { bytes: 11 * 1024 * 1024 }),
      ]);
      for (const call of calls) expect(call).toMatchObject({ reason: tooLarge });

      expect(await text(manager.callToolEnvelope("files", "read", {}))).toBe("files answered read");
      expect(elsewhere).toBe("waiting");
      stop.abort();
      expect(await text(manager.callToolEnvelope("other", "read", {}))).toBe("other answered read");
    } finally {
      await manager.disconnectAll();
    }
  }, 60_000);

  test("event stream: the call fails at once and nothing asks for the reply again", async () => {
    const reply = (id: number, bytes: number) =>
      `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "x".repeat(bytes) }] } })}\n\n`;
    let resumed = 0;
    const events = { headers: { "Content-Type": "text/event-stream" } };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method === "GET") {
          if (!request.headers.has("last-event-id")) return new Response("", { status: 405 });
          resumed += 1;
          return new Response(reply(0, MAX_MCP_RESULT_BYTES), events);
        }
        const { id, method, params } = (await request.json()) as any;
        if (id === undefined) return new Response(null, { status: 202 });
        if (method === "tools/call")
          return new Response(
            // An event id makes the stream one that the client may resume.
            `id: 1\nretry: 1\ndata:\n\n${reply(id, params.arguments.bytes)}`,
            events,
          );
        const result =
          method === "initialize"
            ? {
                protocolVersion: params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "files", version: "1" },
              }
            : { tools: [{ name: "read", inputSchema: { type: "object" } }] };
        return Response.json({ jsonrpc: "2.0", id, result });
      },
    });
    const manager = start();
    try {
      await manager.connect("files", {
        name: "files",
        url: `http://127.0.0.1:${server.port}/mcp`,
      });
      const oversize = manager.callToolEnvelope("files", "read", { bytes: MAX_MCP_RESULT_BYTES });
      await expect(oversize).rejects.toMatchObject(tooLarge);
      expect(await text(manager.callToolEnvelope("files", "read", { bytes: 3 }))).toBe("xxx");
      await Bun.sleep(100);
      expect(resumed).toBe(0);
    } finally {
      await manager.disconnectAll();
      server.stop(true);
    }
  }, 90_000);
});
