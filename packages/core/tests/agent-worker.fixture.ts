/**
 * The worker process a host starts for its sessions, with a model that answers
 * every request with "ok". Tests point HOME at a fixture first, so that the
 * plugins they install and approve are the ones the worker sees.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";

const ENTRY = join(import.meta.dir, "../src/cli/agent-server-stdio.ts");

interface Response {
  id: number;
  error?: { message: string };
}

export class AgentWorker {
  private child!: ChildProcess;
  private stderr = "";
  private lastId = 0;
  private readonly pending = new Map<number, (response: Response) => void>();

  private constructor(
    private readonly model: Server,
    /** What the model has been sent, in the order it arrived. */
    readonly prompts: string[],
    private readonly codeShellHome: string,
  ) {}

  /** `cwd` is where the process runs, which need not be the directory of any session. */
  static async start(cwd: string, execArgv: string[] = []): Promise<AgentWorker> {
    const prompts: string[] = [];
    const model = createServer(async (request, response) => {
      prompts.push(await text(request));
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason }],
          ...(finish_reason ? { usage } : {}),
        })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ role: "assistant", content: "ok" }, null));
      response.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    const worker = new AgentWorker(model, prompts, process.env.CODE_SHELL_HOME!);
    worker.saveSettings({});
    worker.launch(cwd, execArgv);
    return worker;
  }

  /** Replace the user's settings file. */
  saveSettings(settings: object): void {
    const baseUrl = `http://127.0.0.1:${(this.model.address() as AddressInfo).port}/v1`;
    mkdirSync(this.codeShellHome, { recursive: true });
    writeFileSync(
      join(this.codeShellHome, "settings.json"),
      JSON.stringify({
        credentials: [{ id: "key", catalogId: "deepseek", apiKey: "fixture-key", baseUrl }],
        modelConnections: [
          {
            id: "model",
            catalogId: "deepseek",
            tag: "text",
            model: "deepseek-v4-flash",
            credentialId: "key",
          },
        ],
        defaults: { text: "model" },
        ...settings,
      }),
    );
  }

  /** One turn of a session, from the prompt to the answer. */
  async run(sessionId: string, cwd: string): Promise<void> {
    await this.request("agent/run", { sessionId, task: "hello", cwd, permissionMode: "default" });
  }

  /** What hosts send after a setting or a plugin has changed. */
  async reload(): Promise<void> {
    await this.request("agent/configure", { reloadSettings: true });
  }

  async stop(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise((resolve) => this.child.once("exit", resolve));
      this.child.kill("SIGKILL");
      await exited;
    }
    this.model.closeAllConnections();
    await new Promise((resolve) => this.model.close(resolve));
  }

  private launch(cwd: string, execArgv: string[]): void {
    this.child = spawn(process.execPath, [...execArgv, ENTRY], {
      cwd,
      // Spelled out, so that nothing of the developer's own setup gets in.
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        HOME: process.env.HOME,
        CODE_SHELL_HOME: this.codeShellHome,
        CODE_SHELL_LOG: "0",
        CODE_SHELL_CREDENTIAL_ACCESS: "local",
        CODE_SHELL_CAPABILITY_MODULES: "",
        AGENT_CWD: cwd,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr!.on("data", (chunk) => (this.stderr += chunk));
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      const message = JSON.parse(line) as Partial<Response> & { method?: string };
      if (message.id !== undefined && !message.method) this.settle(message as Response);
    });
    this.child.once("exit", (code, signal) => {
      for (const id of this.pending.keys())
        this.settle({ id, error: { message: `worker ended (${code ?? signal}): ${this.stderr}` } });
    });
  }

  private settle(response: Response): void {
    this.pending.get(response.id)?.(response);
    this.pending.delete(response.id);
  }

  private request(method: string, params: object): Promise<void> {
    const id = ++this.lastId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, ({ error }) =>
        error ? reject(new Error(`${method}: ${error.message}`)) : resolve(),
      );
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
}
