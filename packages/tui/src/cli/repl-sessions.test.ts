/**
 * Drives the real `code-shell` entry in a pseudo-terminal, with its own home directory and a
 * scripted local model. What a terminal's session holds is read from the requests it sends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";

const ENTRY = join(import.meta.dir, "main.ts");
const STEP_TIMEOUT_MS = 90_000;
const TEST_TIMEOUT_MS = 300_000;
const SUMMARY =
  "Summary: the user listed numbered facts and the assistant noted every one of them.";

interface Message {
  role: string;
  content?: unknown;
}

interface ModelRequest {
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

class Terminal {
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
    return this.child.exited;
  }

  async kill(): Promise<void> {
    this.child.kill("SIGKILL");
    await this.child.exited;
  }
}

class Sandbox {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-repl-sessions-")));
  readonly requests: ModelRequest[] = [];
  private readonly home = join(this.root, "home");
  private readonly state = join(this.home, ".code-shell");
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

  saveSettings(more: object): void {
    const baseUrl = `http://127.0.0.1:${this.model.port}/v1`;
    const connection = { catalogId: "deepseek", tag: "text", credentialId: "local" };
    writeFileSync(
      join(this.state, "settings.json"),
      JSON.stringify({
        credentials: [{ id: "local", catalogId: "deepseek", apiKey: "fixture-key", baseUrl }],
        modelConnections: [
          { ...connection, id: "small", model: "model-small" },
          { ...connection, id: "large", model: "model-large" },
        ],
        defaults: { text: "small" },
        ...more,
      }),
    );
  }

  project(name: string): string {
    const directory = join(this.root, name);
    mkdirSync(directory);
    return directory;
  }

  launch(directory: string, args: string[] = []): Terminal {
    const terminal = new Terminal(directory, args, {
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
    });
    this.terminals.push(terminal);
    return terminal;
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

/** Which of the words the user typed the model was shown, in the order asked for. */
function shown(request: ModelRequest, ...words: string[]): string[] {
  return words.filter((word) => request.text.includes(word));
}

let sandbox: Sandbox;
afterEach(() => sandbox?.close());

describe.skipIf(process.platform === "win32")("sessions of the interactive terminal", () => {
  test(
    "terminals open at the same time in two projects do not share a session",
    async () => {
      sandbox = new Sandbox();
      const firstProject = sandbox.project("first-project");
      const secondProject = sandbox.project("second-project");

      const first = sandbox.launch(firstProject);
      await first.submit("the first word is alpaca");
      await sandbox.turnWith("alpaca");

      // The first terminal is still open.
      const second = sandbox.launch(secondProject, ["--permission-mode", "bypassPermissions"]);
      await second.submit("which directory is this");
      const asked = await sandbox.turnWith("which directory");
      expect(shown(asked, "alpaca")).toEqual([]);
      const answered = await sandbox.turnWith('"role":"tool"');
      expect(JSON.stringify(answered.messages.at(-1))).toContain(secondProject);

      await first.submit("the second word is beluga");
      const continued = await sandbox.turnWith("beluga");
      expect(shown(continued, "alpaca", "which directory")).toEqual(["alpaca"]);

      expect([await first.exit(), await second.exit()]).toEqual([0, 0]);
      expect(sandbox.savedSessionIds(firstProject)).toHaveLength(1);
      expect(sandbox.savedSessionIds(secondProject)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "clearing the screen after logout cannot restore credentials from launch",
    async () => {
      sandbox = new Sandbox();
      const terminal = sandbox.launch(sandbox.project("logout"));
      await terminal.submit("/logout");
      await terminal.shows("Cleared saved auth");
      await terminal.submit("/clear");
      await terminal.submit("answer after logout");
      const outcome = await terminal.shows("Selected model connection", "Noted.");
      expect(sandbox.requests).toHaveLength(0);
      expect(outcome).not.toContain("Noted.");
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a model picked before the first message answers it and stays after /clear",
    async () => {
      sandbox = new Sandbox();
      const project = sandbox.project("project");
      const terminal = sandbox.launch(project);
      await terminal.submit("/model large");
      const switched = await terminal.shows("Switched to", "Failed to switch");
      await terminal.submit("the first word is alpaca");
      const first = await sandbox.turnWith("alpaca");

      // More new sessions than a terminal keeps loaded.
      sandbox.saveSettings({ agent: { appendSystemPrompt: "Answer like a librarian." } });
      for (let i = 0; i < 6; i++) await terminal.submit("/clear");
      await terminal.submit("the second word is beluga");
      const second = await sandbox.turnWith("beluga");

      expect({
        saidSwitched: switched.includes("Switched to"),
        first: first.model,
        second: second.model,
        secondIsShown: shown(second, "alpaca", "librarian"),
        sessions: sandbox.savedSessionIds(project).length,
      }).toEqual({
        saidSwitched: true,
        first: "model-large",
        second: "model-large",
        secondIsShown: ["librarian"],
        sessions: 2,
      });
      expect(await terminal.exit()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "--resume continues an earlier session, /compact summarizes it, /resume finds it after /clear",
    async () => {
      sandbox = new Sandbox();
      // Earlier versions kept every terminal conversation in this one session.
      const { transcript } = sandbox
        .savedSessions()
        .create(sandbox.project("project"), "model-small", "deepseek", "tui-main");
      for (let i = 0; i < 12; i++) {
        transcript.appendMessage("user", `fact ${i}: ${"detail ".repeat(60)}`);
        transcript.appendMessage("assistant", `fact ${i} is noted`);
      }

      const terminal = sandbox.launch(sandbox.project("elsewhere"), ["--resume", "tui-main"]);
      await terminal.submit("/compact");
      const compacted = await terminal.shows("Compacted:", "already compact", "Compaction failed");
      const summaries = sandbox.requests.filter((request) => request.isSummary);
      await terminal.submit("the first word is alpaca");
      const continued = await sandbox.turnWith("alpaca");

      await terminal.submit("/clear");
      await terminal.submit("the second word is beluga");
      const cleared = await sandbox.turnWith("beluga");

      await terminal.submit("/resume");
      const list = await terminal.shows("Resume session", "No sessions to resume");
      expect({
        saidCompacted: compacted.includes("Compacted:"),
        summaryRequests: summaries.length,
        continued: shown(continued, SUMMARY, "fact 3:"),
        cleared: shown(cleared, SUMMARY, "alpaca"),
        listed: list.includes("the first word is alpaca"),
      }).toEqual({
        saidCompacted: true,
        summaryRequests: 1,
        continued: [SUMMARY],
        cleared: [],
        listed: true,
      });

      const chosen = /❯ [^\r\n]*alpaca/;
      if (!chosen.test(list)) terminal.press("\x1b[B");
      await terminal.shows(chosen);
      terminal.press("\r");
      await terminal.shows("Resumed session tui-main");
      await terminal.submit("the third word is cassowary");
      const resumed = await sandbox.turnWith("cassowary");
      expect(shown(resumed, "alpaca", "beluga")).toEqual(["alpaca"]);
    },
    TEST_TIMEOUT_MS,
  );
});
