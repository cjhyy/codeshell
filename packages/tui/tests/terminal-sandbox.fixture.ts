/**
 * Runs the real `code-shell` entry, in a pseudo-terminal or behind pipes, with its own home
 * directory and a scripted local model. What a session holds is read from the requests it sends.
 */
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";

const ENTRY = join(import.meta.dir, "../src/cli/main.ts");
const STEP_TIMEOUT_MS = 90_000;
export const TEST_TIMEOUT_MS = 300_000;
export const SUMMARY =
  "Summary: the user listed numbered facts and the assistant noted every one of them.";

interface Message {
  role: string;
  content?: unknown;
}

export interface ModelRequest {
  /** Where the terminal sent it: every base path is served by the same model. */
  path: string;
  usedFixtureOverride: boolean;
  model: string;
  messages: Message[];
  text: string;
  /** Only a conversation turn offers tools; titles and summaries do not. */
  isTurn: boolean;
  isSummary: boolean;
}

function modelReply(request: ModelRequest) {
  if (request.isSummary) return { content: SUMMARY };
  const lastAnswer = request.messages.findLastIndex((message) => message.role === "assistant");
  const unanswered = JSON.stringify(request.messages.slice(lastAnswer + 1));
  if (request.isTurn && request.text.includes("write the mode fixture")) {
    const used = request.messages.filter((m) => m.role === "tool").length;
    const step = [
      { name: "ToolSearch", arguments: JSON.stringify({ query: "select:Write" }) },
      { name: "Write", arguments: JSON.stringify({ file_path: "mode.txt", content: "fixture" }) },
    ][used];
    if (step) return { tool_calls: [{ index: 0, id: "fixture-" + used, type: "function", function: step }] };
  }
  if (!request.isTurn || !unanswered.includes("which directory")) return { content: "Noted." };
  const call = { name: "Bash", arguments: JSON.stringify({ command: "pwd" }) };
  return { tool_calls: [{ index: 0, id: "call_pwd", type: "function", function: call }] };
}

async function until(done: () => boolean | Promise<boolean>, what: string, state: () => string) {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}\n${state()}`);
    await Bun.sleep(25);
  }
}

export class Terminal {
  private output = "";
  private rows = 40;
  private readonly decoder = new TextDecoder();
  private readonly child: Bun.Subprocess & {
    terminal: { write(data: string): void; resize(columns: number, rows: number): void };
  };

  constructor(cwd: string, args: string[], env: Record<string, string | undefined>) {
    this.child = Bun.spawn([process.execPath, "--no-install", ENTRY, ...args], {
      cwd,
      env,
      terminal: {
        cols: 120,
        rows: this.rows,
        data: (_terminal, data) => {
          this.output += this.decoder.decode(data, { stream: true });
        },
      },
    }) as never;
  }

  private drawnSince(position: number): string {
    return this.output
      .slice(position)
      .replace(/\x1b\[(\d+)C/g, (_match, columns) => " ".repeat(Number(columns)))
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  }

  /** Waits for text outside the conversation screen, and returns everything drawn so far. */
  async draws(text: string | RegExp): Promise<string> {
    const drawn = () => this.drawnSince(0);
    await until(
      () => (typeof text === "string" ? drawn().includes(text) : text.test(drawn())),
      `${text} in the terminal`,
      () => drawn().slice(-2_000),
    );
    return drawn();
  }

  /**
   * What is on screen now: a resize makes the UI draw one complete frame, footer last.
   * Never back to the height before, or the UI could miss both changes and draw nothing.
   */
  async screen(): Promise<string> {
    const position = this.output.length;
    this.rows = this.rows === 60 ? 40 : this.rows + 1;
    this.child.terminal.resize(120, this.rows);
    await until(
      () => this.drawnSince(position).includes("(shift+tab)"),
      "a complete frame",
      () => this.drawnSince(0).slice(-2_000),
    );
    return this.drawnSince(position);
  }

  /** Waits for one of the texts and returns the screen that shows it. */
  async shows(...texts: Array<string | RegExp>): Promise<string> {
    let screen = "";
    await until(
      async () => {
        screen = await this.screen();
        return texts.some((text) =>
          typeof text === "string" ? screen.includes(text) : text.test(screen),
        );
      },
      `${texts.join(" or ")} on screen`,
      () => screen,
    );
    return screen;
  }

  press(key: string): void {
    this.child.terminal.write(key);
  }

  /** Types a line into the empty prompt and sends it. */
  async submit(line: string): Promise<void> {
    await this.shows("Ask anything", "Interrupt…");
    this.press(line);
    // The project path in the header can already end in the command (e.g. /logout).
    // Wait for the input itself so Enter cannot arrive in the same paste as the text.
    await this.shows(`❯ ${line}`);
    this.press("\r");
  }

  async exit(): Promise<number> {
    await this.submit("/exit");
    return this.exited();
  }

  exited(): Promise<number> {
    return this.child.exited;
  }

  async kill(): Promise<void> {
    this.child.kill("SIGKILL");
    await this.child.exited;
  }
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class Sandbox {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-terminal-")));
  readonly requests: ModelRequest[] = [];
  readonly home = join(this.root, "home");
  readonly state = join(this.home, ".code-shell");
  private readonly terminals: Terminal[] = [];
  private readonly model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (incoming) => {
      const body = (await incoming.json()) as {
        model: string;
        stream?: boolean;
        tools?: [];
        messages: Message[];
      };
      const request: ModelRequest = {
        path: new URL(incoming.url).pathname,
        usedFixtureOverride: incoming.headers.get("authorization") === "Bearer fixture-override",
        model: body.model,
        messages: body.messages,
        text: JSON.stringify(body.messages),
        isTurn: (body.tools?.length ?? 0) > 0,
        isSummary: String(body.messages[0]?.content).includes("conversation summarizer"),
      };
      this.requests.push(request);
      const message = { role: "assistant", ...modelReply(request) };
      const finish = "tool_calls" in message ? "tool_calls" : "stop";
      if (!body.stream) {
        const choices = [{ index: 0, message, finish_reason: finish }];
        return Response.json({
          id: "reply",
          object: "chat.completion",
          model: body.model,
          choices,
        });
      }
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "reply", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return new Response(`${chunk(message, null)}${chunk({}, finish)}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  constructor() {
    mkdirSync(this.state, { recursive: true });
    this.saveSettings({});
  }

  endpoint(path: string): string {
    return `http://127.0.0.1:${this.model.port}${path}`;
  }

  /** Model connections as a settings file holds them, reaching the scripted model at `base`. */
  models(base: string): Record<string, unknown> {
    const baseUrl = this.endpoint(base);
    const connection = { catalogId: "deepseek", tag: "text", credentialId: "local" };
    return {
      credentials: [{ id: "local", catalogId: "deepseek", apiKey: "fixture-key", baseUrl }],
      modelConnections: [
        { ...connection, id: "small", model: "model-small" },
        { ...connection, id: "large", model: "model-large" },
      ],
      defaults: { text: "small" },
    };
  }

  saveSettings(more: object): void {
    writeFileSync(
      join(this.state, "settings.json"),
      JSON.stringify({ ...this.models("/v1"), ...more }),
    );
  }

  project(name: string): string {
    const directory = join(this.root, name);
    mkdirSync(directory);
    return directory;
  }

  private environment(): Record<string, string | undefined> {
    return {
      // Off: every launch would fill an empty one in the throwaway home.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      CODE_SHELL_CREDENTIAL_ACCESS: "local",
      CODE_SHELL_HOME: this.state,
      CODESHELL_NO_MODEL_SYNC: "1",
      DISABLE_AUTOUPDATER: "1",
      HOME: this.home,
      LANG: "en_US.UTF-8",
      PATH: process.env.PATH,
      TERM: "xterm-256color",
      TMPDIR: tmpdir(),
    };
  }

  launch(directory: string, args: string[] = []): Terminal {
    const terminal = new Terminal(directory, args, this.environment());
    this.terminals.push(terminal);
    return terminal;
  }

  /** Runs a command the way a script does: no terminal on either side. */
  async run(directory: string, ...args: string[]): Promise<CommandResult> {
    const child = Bun.spawn([process.execPath, "--no-install", ENTRY, ...args], {
      cwd: directory,
      env: this.environment(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: TEST_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  }

  savedSessions(): SessionManager {
    return new SessionManager(join(this.state, "sessions"));
  }

  savedSessionIds(project: string): string[] {
    const saved = this.savedSessions();
    return readdirSync(join(this.state, "sessions")).filter(
      (id) => !id.startsWith(".") && saved.readSessionMainRoot(id) === project,
    );
  }

  /** The first conversation turn whose messages hold `text`. */
  async turnWith(text: string): Promise<ModelRequest> {
    const find = () =>
      this.requests.find((request) => request.isTurn && request.text.includes(text));
    await until(
      () => find() !== undefined,
      `a turn with "${text}"`,
      () => this.requests.map(({ model, isTurn }) => `${model} ${isTurn}`).join("\n"),
    );
    return find()!;
  }

  async close(): Promise<void> {
    for (const terminal of this.terminals) await terminal.kill();
    await this.model.stop(true);
    rmSync(this.root, { recursive: true, force: true });
  }
}
