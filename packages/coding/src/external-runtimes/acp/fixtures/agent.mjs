import { createInterface } from "node:readline";

const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const input = createInterface({ input: process.stdin });
const sessionId = "fixture-session";
const linger = process.argv.includes("--linger");
let server;
let closed = false;
if (linger) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}

for await (const line of input) {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: linger
            ? {}
            : {
                mcpCapabilities: { http: true },
                sessionCapabilities: { close: {} },
              },
        },
      });
      break;
    case "session/new":
      if (params.mcpServers.length !== (linger ? 0 : 1))
        throw new Error("Wrong Host MCP bridge count");
      [server] = params.mcpServers;
      send({ id, result: { sessionId } });
      break;
    case "session/prompt": {
      if (params.sessionId !== sessionId) throw new Error("Wrong session ID");
      const url = new URL(server.url);
      if (
        server.type !== "http" ||
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        !url.port ||
        url.pathname !== "/mcp" ||
        url.search ||
        url.hash ||
        url.username ||
        url.password
      )
        throw new Error("Unexpected MCP origin");
      const rpc = async (method, id, params, authorize = true) => {
        const response = await fetch(url, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...(authorize
              ? Object.fromEntries(server.headers.map(({ name, value }) => [name, value]))
              : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
        });
        return authorize ? response.json() : response.status;
      };
      if ((await rpc("tools/list", 1, {}, false)) !== 401) throw new Error("Unscoped bridge");
      const catalog = await rpc("tools/list", 2, {});
      if (!catalog.result.tools.some(({ name }) => name === "AskUserQuestion")) {
        throw new Error("Host did not expose the question tool");
      }
      const answer = await rpc("tools/call", 3, {
        name: "AskUserQuestion",
        arguments: {
          question: "Which color?",
          options: [
            { label: "Blue", description: "Blue option" },
            { label: "Red", description: "Red option" },
          ],
        },
      });
      if (answer.result.isError) throw new Error("Question failed");
      const reply = answer.result.content[0].text;
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "answer",
            content: { type: "text", text: "Question answered: " + reply },
          },
        },
      });
      send({ id, result: { stopReason: "end_turn" } });
      break;
    }
    case "session/close":
      if (params.sessionId !== sessionId) throw new Error("Wrong close session ID");
      closed = true;
      send({ id, result: {} });
      input.close();
      process.stdin.pause();
      break;
    default:
      throw new Error("Unexpected ACP call " + method);
  }
}
if (!closed && !linger) throw new Error("Agent stdin ended without session/close");
