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
interface RpcReply {
  result?: { text?: string; reason?: string };
  error?: { message: string };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function startWorker(options: {
  /** Answers each request that offers tools; other requests are auxiliary. */
  reply(request: ModelRequest): ModelReply | Promise<ModelReply>;
  mcpServers?: Record<string, { command: string; args: string[] }>;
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
      mcpServers: options.mcpServers,
    }),
  );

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
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as RpcReply & { id?: number; method?: string };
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

  let nextId = 0;
  return {
    project,
    stderr: () => stderr,
    run(sessionId: string, task: string): Promise<RpcReply> {
      if (exited) return Promise.resolve({ error: { message: exited } });
      const id = ++nextId;
      const params = {
        sessionId,
        task,
        cwd: project,
        permissionMode: "bypassPermissions",
        projectTrusted: true,
      };
      return new Promise((settle) => {
        pending.set(id, settle);
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method: "agent/run", params })}\n`,
        );
      });
    },
  };
}

const toolResults = (request: ModelRequest) =>
  request.messages.filter((message) => message.role === "tool").map((message) => message.content);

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
      mcpServers: { files: { command: process.execPath, args: [MCP_SERVER, "files", "read"] } },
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
});
