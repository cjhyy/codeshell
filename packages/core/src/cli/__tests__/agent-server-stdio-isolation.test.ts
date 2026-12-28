/**
 * Every session of a host runs in one stdio worker, so a bad file or reply in
 * one session must stay that session's problem. These cases drive the real
 * worker entry point against a local model.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const WORKER = resolve(import.meta.dir, "../agent-server-stdio.ts");
const MCP_SERVER = resolve(import.meta.dir, "../../tool-system/mcp-server.fixture.mjs");
/** Far above a healthy worker. */
const MAX_WORKER_RSS_KB = 1_500_000;

interface ModelRequest {
  messages: Array<{ role: string; content?: unknown }>;
  tools?: unknown[];
}
type ModelReply = string | { tool: string; args: Record<string, unknown> };
type McpServers = Record<string, { command: string; args: string[] }>;
interface RpcReply {
  result?: { text?: string; reason?: string };
  error?: { message: string };
}
interface ApprovalPrompt {
  requestId: string;
  sessionId: string;
  request: { toolName: string; description: string };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function startWorker(options: {
  /** Answers each request that offers tools; other requests are auxiliary. */
  reply(request: ModelRequest): ModelReply | Promise<ModelReply>;
  mcpServers?: McpServers;
  /** Answers approval prompts; without it nothing is asked. */
  decide?(prompt: ApprovalPrompt): object;
  /** A read without end must not take the machine with it. */
  limitMemory?: boolean;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "stdio-isolation-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".code-shell"), { recursive: true });
  mkdirSync(project);

  let calls = 0;
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as ModelRequest;
      const reply = body.tools?.length ? await options.reply(body) : "ok";
      const delta =
        typeof reply === "string"
          ? { role: "assistant", content: reply }
          : {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  index: 0,
                  id: `call_${++calls}`,
                  type: "function",
                  function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
                },
              ],
            };
      const chunk = (choice: object) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`;
      return new Response(
        chunk({ delta, finish_reason: null }) +
          chunk({ delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }) +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  cleanups.push(() => model.stop(true));
  const configure = (mcpServers?: McpServers) =>
    writeFileSync(
      join(home, ".code-shell", "settings.json"),
      JSON.stringify({
        credentials: [
          {
            id: "fixture-key",
            catalogId: "deepseek",
            apiKey: "fixture",
            baseUrl: `http://127.0.0.1:${model.port}/v1`,
          },
        ],
        modelConnections: [
          {
            id: "fixture-model",
            catalogId: "deepseek",
            tag: "text",
            model: "deepseek-v4-flash",
            credentialId: "fixture-key",
          },
        ],
        defaults: { text: "fixture-model" },
        mcpServers,
      }),
    );
  configure(options.mcpServers);

  const child = spawn(process.execPath, [WORKER], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CODE_SHELL_HOME: join(home, ".code-shell"),
      AGENT_CWD: root,
      CODE_SHELL_CREDENTIAL_ACCESS: "local",
      CODE_SHELL_CAPABILITY_MODULES: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  const pending = new Map<number, (reply: RpcReply) => void>();
  let exited: string | undefined;
  child.once("close", (code, signal) => {
    exited = `worker exited (${code ?? signal}): ${stderr.slice(-2_000)}`;
    for (const settle of pending.values()) settle({ error: { message: exited } });
  });
  let nextId = 0;
  const send = (method: string, params: object) => {
    const id = ++nextId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return id;
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as RpcReply & { id?: number; method?: string };
    if (message.method === "agent/approvalRequest") {
      const { params } = message as unknown as { params: ApprovalPrompt };
      const { requestId, sessionId } = params;
      send("agent/approve", { requestId, sessionId, decision: options.decide?.(params) });
    }
    if (message.method || message.id === undefined) return;
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  cleanups.push(() => child.kill("SIGKILL"));
  if (options.limitMemory) {
    const watchdog = setInterval(() => {
      try {
        const rss = Number(execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)]).toString());
        if (rss > MAX_WORKER_RSS_KB) child.kill("SIGKILL");
      } catch {
        // The worker has exited.
      }
    }, 100);
    cleanups.push(() => clearInterval(watchdog));
  }

  return {
    project,
    configure,
    stderr: () => stderr,
    run(sessionId: string, task: string): Promise<RpcReply> {
      if (exited) return Promise.resolve({ error: { message: exited } });
      const permissionMode = options.decide ? "default" : "bypassPermissions";
      const params = { sessionId, task, cwd: project, permissionMode, projectTrusted: true };
      return new Promise((settle) => pending.set(send("agent/run", params), settle));
    },
  };
}

const toolResults = (request: ModelRequest) =>
  request.messages.filter((message) => message.role === "tool").map((message) => message.content);
const mcpServer = (label: string, ...tools: string[]) => ({
  command: process.execPath,
  args: [MCP_SERVER, label, ...tools],
});

describe("one stdio worker for every session", () => {
  test("skips skill files it cannot use and keeps the others available", async () => {
    const requests: ModelRequest[] = [];
    const worker = startWorker({
      limitMemory: true,
      reply(request) {
        requests.push(request);
        return toolResults(request).length ? "done" : { tool: "Skill", args: { skill: "good" } };
      },
    });
    const skills = join(worker.project, ".code-shell", "skills");
    const skillFile = (name: string) => {
      mkdirSync(join(skills, name), { recursive: true });
      return join(skills, name, "SKILL.md");
    };
    writeFileSync(skillFile("good"), "---\ndescription: a usable skill\n---\nusable instructions");
    symlinkSync("/dev/zero", skillFile("device"));
    symlinkSync("SKILL.md", skillFile("loop"));
    mkdirSync(skillFile("directory"));
    writeFileSync(join(worker.project, "README.md"), "not a skill");
    symlinkSync("../../README.md", join(skills, "README.md"));

    const reply = await worker.run("skills", "use the good skill");

    expect(reply.error).toBeUndefined();
    expect(reply.result).toMatchObject({ reason: "completed", text: "done" });
    expect(JSON.stringify(requests[0])).toContain("a usable skill");
    expect(String(toolResults(requests.at(-1)!))).toContain("usable instructions");
    for (const name of ["device", "loop", "directory", "README.md"])
      expect(worker.stderr()).toContain(join(skills, name));
  }, 60_000);

  test("ends only the MCP connection whose reply is over the limit", async () => {
    let bystanderAsked!: () => void;
    let readerFinished!: () => void;
    const bystanderWaits = new Promise<void>((resolve) => (bystanderAsked = resolve));
    const bystanderMayAnswer = new Promise<void>((resolve) => (readerFinished = resolve));
    const read = (args: object) => ({ tool: "CallTool", args: { name: "mcp_files_read", args } });
    const steps: ModelReply[] = [
      { tool: "ToolSearch", args: { query: "select:mcp_files_read" } },
      read({ bytes: 11 * 1024 * 1024 }),
      read({}),
      "read done",
    ];
    let results: string[] = [];
    const worker = startWorker({
      mcpServers: { files: mcpServer("files", "read") },
      async reply(request) {
        if (JSON.stringify(request.messages).includes("bystander task")) {
          bystanderAsked();
          await bystanderMayAnswer;
          return "bystander done";
        }
        results = toolResults(request).map(String);
        return steps[results.length]!;
      },
    });

    const bystander = worker.run("bystander", "bystander task");
    await bystanderWaits;
    const reader = await worker.run("reader", "read the files");
    readerFinished();

    expect(reader.error).toBeUndefined();
    expect(reader.result).toMatchObject({ reason: "completed", text: "read done" });
    expect(results[1]).toContain("MCP response exceeded the 8 MiB limit");
    expect(results[2]).toContain("files answered read");
    expect((await bystander).result).toMatchObject({ reason: "completed", text: "bystander done" });
  }, 60_000);

  test("keeps an always-allow answer to the MCP server it was given for", async () => {
    const asked: string[] = [];
    let names = new Map<string, string>();
    let results: string[] = [];
    const call = (name: string, args = {}) => ({ tool: "CallTool", args: { name, args } });
    const byName = (server: string) => call(names.get(server) ?? "missing");
    const byServer = (server: string) => call("MCPTool", { server, tool: "send" });
    const sends = [byName, byServer].flatMap((send) =>
      ["微信", "微信", "飞书"].map((server) => () => send(server)),
    );
    const steps: Array<() => ModelReply> = [
      () => ({ tool: "ToolSearch", args: { query: "send" } }),
      () => ({
        tool: "ToolSearch",
        args: { query: `select:${["MCPTool", ...names.values()].join(",")}` },
      }),
      ...sends,
      () => "sent",
    ];
    const worker = startWorker({
      mcpServers: { 微信: mcpServer("wechat", "send"), 飞书: mcpServer("feishu", "send") },
      decide({ request }) {
        asked.push(request.description);
        return { approved: true, scope: "project" };
      },
      reply(request) {
        results = toolResults(request).map(String);
        const found = (results[0] ?? "").matchAll(/### (\S+)\nSource: mcp \((.+)\)/g);
        names = new Map([...found].map(([, name, server]) => [server!, name!]));
        return steps[results.length]!();
      },
    });

    const reply = await worker.run("sender", "send both");

    expect(reply.result).toMatchObject({ reason: "completed", text: "sent" });
    expect([...names.keys()].sort()).toEqual(["微信", "飞书"].sort());
    const answers = ["wechat", "wechat", "feishu"].map((label) =>
      expect.stringContaining(`${label} answered send`),
    );
    expect(results.slice(2)).toEqual([...answers, ...answers]);
    // Once for each server, by the name of its tool and again through MCPTool.
    const questions = ["微信", "飞书"].map((server) => `MCP server "${server}", tool "send"`);
    expect(asked).toEqual([...questions, ...questions]);
  }, 60_000);

  test("asks again when another MCP server takes over a tool name", async () => {
    const name = "mcp_a_b_c";
    const asked: string[] = [];
    let results: string[] = [];
    const worker = startWorker({
      mcpServers: { a_b: mcpServer("first", "c") },
      decide({ request }) {
        asked.push(request.toolName);
        return { approved: true, scope: "project" };
      },
      reply(request) {
        results = toolResults(request).map(String);
        if (results.length === 0) return { tool: "ToolSearch", args: { query: `select:${name}` } };
        return results.length === 1 ? { tool: "CallTool", args: { name, args: {} } } : "done";
      },
    });

    await worker.run("one", "use the tool");
    expect(results[1]).toContain("first answered c");
    await worker.run("two", "use the tool");
    expect(results[1]).toContain("first answered c");
    expect(asked).toEqual([name]);

    worker.configure({ a: mcpServer("second", "b_c") });
    await worker.run("three", "use the tool");
    expect(results[1]).toContain("second answered b_c");
    expect(asked).toEqual([name, name]);
  }, 60_000);
});
