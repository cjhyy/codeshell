import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const [name, log] = process.argv.slice(2);
const sessionId = "session-" + name;
const input = createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const reply = (id, result) => send({ id, result });
const done = (id, stopReason) => reply(id, { stopReason });
const update = (text) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "message",
        content: { type: "text", text },
      },
    },
  });
let active;
let mcp;
let cwd;

async function reviewedRead() {
  const url = new URL(mcp.url);
  if (
    mcp.type !== "http" ||
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.pathname !== "/mcp" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw Error("Unexpected MCP origin");
  const call = async (method, id, params) => {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...Object.fromEntries(mcp.headers.map(({ name, value }) => [name, value])),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
    });
    return (await response.json()).result;
  };
  const names = (await call("tools/list", 1, {})).tools.map(({ name }) => name);
  if (!names.includes("Read") || names.includes("AskUserQuestion"))
    throw Error("Wrong tool exposure");
  const question = await call("tools/call", 2, {
    name: "AskUserQuestion",
    arguments: { question: "Should stay hidden" },
  });
  if (!question.isError) throw Error("Unreviewed question unexpectedly ran");
  const read = await call("tools/call", 3, {
    name: "Read",
    arguments: { file_path: join(cwd, "proof.txt") },
  });
  if (read.isError || !read.content[0].text.includes("workspace proof"))
    throw Error("Reviewed read failed");
}

for await (const line of input) {
  const message = JSON.parse(line);
  const { method, params, id, result } = message;
  // Keep MCP headers and all secrets out of the log.
  appendFileSync(log, JSON.stringify({ method, id, result }) + "\n");
  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: 1,
        agentCapabilities:
          name === "limited"
            ? {}
            : {
                mcpCapabilities: { http: true },
                sessionCapabilities: { resume: {}, close: {} },
              },
      });
      break;
    case "session/new":
      [mcp] = params.mcpServers;
      cwd = params.cwd;
      reply(id, { sessionId });
      break;
    case "session/resume":
      if (params.sessionId !== sessionId) throw Error("Wrong ACP session identity");
      reply(id, {});
      break;
    case "session/prompt": {
      if (params.sessionId !== sessionId) throw Error("Wrong ACP prompt session");
      active = id;
      const text = params.prompt[0].text;
      if (text === "hold" || text === "lost") {
        update("started");
        if (text === "lost") setTimeout(() => process.exit(2), 20);
      } else if (text === "approval") {
        const approval = {
          id: "approval-1",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "tool-1", title: "read fixture" },
            options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
          },
        };
        send(approval);
        send(approval);
      } else if (text === "reviewed-read") {
        await reviewedRead();
        update("reviewed bridge");
        done(id, "end_turn");
      } else {
        throw Error("Unexpected replay");
      }
      break;
    }
    case "session/cancel":
      done(active, "cancelled");
      break;
    case "session/close":
      reply(id, {});
      input.close();
      process.stdin.pause();
      break;
    default:
      if (id !== "approval-1" || result?.outcome.optionId !== "once") throw Error("Wrong approval");
      update("approved once");
      done(active, "end_turn");
  }
}
