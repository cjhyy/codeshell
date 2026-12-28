// A stdio MCP server for tests: mcp-server.fixture.mjs <label> <tool name>...
// A call answers with the label and the tool, or with `bytes` characters; `hold` leaves it open.
import { createInterface } from "node:readline";

const [label, ...names] = process.argv.slice(2);
const reply = (id, result) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize")
    reply(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: label, version: "1" },
    });
  else if (method === "tools/list")
    reply(id, { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) });
  else if (method === "tools/call" && !params.arguments.hold) {
    const { bytes } = params.arguments;
    const text = bytes ? "x".repeat(bytes) : `${label} answered ${params.name}`;
    reply(id, { content: [{ type: "text", text }] });
  }
});
