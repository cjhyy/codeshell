import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

/** Real worker processes, real background commands and a local model fixture. */
const START = "start the dev server";
const LIMIT_MS = 240_000;

let root: string;
let model: ReturnType<typeof Bun.serve>;
const workers: Worker[] = [];
const groups = new Set<number>();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "stdio-shells-")));
  model = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch: answer });
  mkdirSync(join(root, "project"));
  mkdirSync(join(root, "home", ".code-shell"), { recursive: true });
  writeFileSync(
    join(root, "home", ".code-shell", "settings.json"),
    JSON.stringify({
      credentials: [
        {
          id: "fixture-key",
          catalogId: "deepseek",
          apiKey: "fixture-key",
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
    }),
  );
});

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop("SIGKILL");
  for (const group of groups) if (alive(group)) process.kill(-group, "SIGKILL");
  groups.clear();
  await model.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** Starts one background command per new Session, and otherwise just answers. */
async function answer(request: Request): Promise<Response> {
  const body = (await request.json()) as { messages: { role: string }[]; tools?: unknown[] };
  const starts =
    !!body.tools?.length &&
    !body.messages.some(({ role }) => role === "tool") &&
    JSON.stringify(body.messages).includes(START);
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "fixture",
      object: "chat.completion.chunk",
      model: "fixture",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const command = {
    command: "sleep 600",
    run_in_background: true,
    background_behavior: "continue",
  };
  const reply = starts
    ? chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "start",
            type: "function",
            function: { name: "Bash", arguments: JSON.stringify(command) },
          },
        ],
      }) + chunk({}, "tool_calls")
    : chunk({ role: "assistant", content: "ok" }) + chunk({}, "stop");
  return new Response(`${reply}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

interface Shell {
  shellId: string;
  status: string;
}

class Worker {
  readonly child: ChildProcess;
  private readonly waiting = new Map<number, (frame: any) => void>();
  private stderr = "";
  private lastId = 0;

  /** `host` marks a worker whose Host follows all its work, as Desktop and Hub do. */
  constructor(host: boolean) {
    const home = join(root, "home");
    this.child = spawn(
      process.execPath,
      [resolve(import.meta.dir, "..", "agent-server-stdio.ts")],
      {
        cwd: join(root, "project"),
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          HOME: home,
          CODE_SHELL_HOME: join(home, ".code-shell"),
          AGENT_CWD: join(root, "project"),
          CODE_SHELL_CAPABILITY_MODULES: "",
          CODE_SHELL_CREDENTIAL_ACCESS: "local",
          CODE_SHELL_LOG: "0",
          ...(host ? { CODE_SHELL_NOTIFY_SESSION_INDEX: "1" } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    workers.push(this);
    this.child.stderr!.on("data", (chunk) => (this.stderr += chunk));
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      const frame = JSON.parse(line);
      if (frame.method) return;
      this.waiting.get(frame.id)?.(frame);
      this.waiting.delete(frame.id);
    });
  }

  async call(method: string, params: Record<string, unknown>): Promise<any> {
    const id = ++this.lastId;
    const frame = await new Promise<any>((done, fail) => {
      this.waiting.set(id, done);
      this.child.once("exit", () => fail(new Error(`Worker exited: ${this.stderr.slice(-2_000)}`)));
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    if (frame.error) throw new Error(`${method}: ${frame.error.message}`);
    return frame.result;
  }

  async run(sessionId: string, task: string): Promise<void> {
    const result = await this.call("agent/run", {
      sessionId,
      task,
      cwd: join(root, "project"),
      permissionMode: "bypassPermissions",
      projectTrusted: true,
    });
    expect(result.reason).toBe("completed");
  }

  async shells(sessionId: string): Promise<Shell[]> {
    const { shells } = await this.call("agent/backgroundShells", { sessionId, action: "list" });
    return shells.map(({ shellId, status }: Shell) => ({ shellId, status }));
  }

  async stop(signal: "SIGTERM" | "SIGKILL"): Promise<number | null> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill(signal);
      await once(this.child, "exit");
    }
    return this.child.exitCode;
  }
}

function alive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

function records(sessionId: string): Record<string, any>[] {
  const dir = join(root, "home", ".code-shell", "bg-shells", sessionId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
}

/** Runs a turn that leaves a command running and returns its id and process group. */
async function startCommand(worker: Worker, sessionId: string) {
  await worker.run(sessionId, START);
  const [record, ...rest] = records(sessionId);
  expect(rest).toEqual([]);
  groups.add(record!.pgid);
  expect(alive(record!.pgid)).toBe(true);
  return { shellId: record!.shellId as string, group: record!.pgid as number };
}

test(
  "a worker that starts later leaves another worker's commands alone, unless the user ends them",
  async () => {
    const first = new Worker(true);
    const kept = await startCommand(first, "s-kept");
    const stopped = await startCommand(first, "s-stopped");
    const deleted = await startCommand(first, "s-deleted");

    const second = new Worker(true);
    expect(await second.shells("s-kept")).toEqual([]);
    await second.call("agent/backgroundShells", {
      sessionId: "s-stopped",
      action: "kill",
      shellId: stopped.shellId,
    });
    expect(alive(stopped.group)).toBe(false);
    await second.call("agent/closeSession", { sessionId: "s-deleted" });
    expect(alive(deleted.group)).toBe(false);
    expect(records("s-deleted")).toEqual([]);

    expect(await second.stop("SIGTERM")).toBe(0);
    expect(alive(kept.group)).toBe(true);
    expect(await first.shells("s-kept")).toEqual([{ shellId: kept.shellId, status: "running" }]);
    expect(await first.stop("SIGTERM")).toBe(0);
    expect(alive(kept.group)).toBe(false);
  },
  LIMIT_MS,
);

test(
  "after a crash one following Host worker takes the command over and ends it on exit",
  async () => {
    const crashed = new Worker(true);
    const left = await startCommand(crashed, "s-left");
    await crashed.stop("SIGKILL");

    // A worker for one task comes first. The command is not its business.
    const task = new Worker(false);
    await task.run("s-task", "summarize");
    expect(await task.shells("s-left")).toEqual([]);
    expect(await task.stop("SIGTERM")).toBe(0);
    expect(alive(left.group)).toBe(true);

    // Both start at once, and only one of them may answer for the command.
    const rivals = [new Worker(true), new Worker(true)];
    const lists = await Promise.all(rivals.map((worker) => worker.shells("s-left")));
    expect(lists.flat()).toEqual([{ shellId: left.shellId, status: "orphaned" }]);
    const [owner, other] = lists[0]!.length ? rivals : rivals.reverse();
    expect(records("s-left")[0]!.owner.pid).toBe(owner!.child.pid);
    expect(await other!.stop("SIGTERM")).toBe(0);
    expect(alive(left.group)).toBe(true);

    // The first command of every process has an id of its own: neither hides the other.
    const own = await startCommand(owner!, "s-own");
    expect(await owner!.shells("s-left")).toEqual([{ shellId: left.shellId, status: "orphaned" }]);
    expect(await owner!.stop("SIGTERM")).toBe(0);
    expect(alive(left.group)).toBe(false);
    expect(alive(own.group)).toBe(false);
    expect(records("s-left")).toEqual([]);
  },
  LIMIT_MS,
);

test(
  "opening a Session takes over what a crashed worker left in it, and only that",
  async () => {
    const crashed = new Worker(true);
    const opened = await startCommand(crashed, "s-opened");
    const elsewhere = await startCommand(crashed, "s-elsewhere");
    await crashed.stop("SIGKILL");

    const worker = new Worker(false);
    await worker.run("s-opened", "continue");
    expect(await worker.shells("s-opened")).toEqual([
      { shellId: opened.shellId, status: "orphaned" },
    ]);
    expect(await worker.stop("SIGTERM")).toBe(0);
    expect(alive(opened.group)).toBe(false);
    expect(alive(elsewhere.group)).toBe(true);
  },
  LIMIT_MS,
);

test(
  "a command without a recorded owner is listed and can be stopped, but outlives an exit",
  async () => {
    // Versions before the owner was recorded left records like these behind.
    const commands = ["bg_kept", "bg_stopped"].map((shellId) => {
      const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
      child.unref();
      groups.add(child.pid!);
      return { shellId, pgid: child.pid! };
    });
    const dir = join(root, "home", ".code-shell", "bg-shells", "s-old");
    mkdirSync(dir, { recursive: true });
    for (const { shellId, pgid } of commands)
      writeFileSync(
        join(dir, `${shellId}.json`),
        JSON.stringify({
          shellId,
          pgid,
          command: "sleep 600",
          startedAt: Date.now(),
          sessionId: "s-old",
        }),
      );
    const [kept, stopped] = commands;

    const worker = new Worker(true);
    expect((await worker.shells("s-old")).sort((a, b) => (a.shellId < b.shellId ? -1 : 1))).toEqual(
      [
        { shellId: "bg_kept", status: "orphaned" },
        { shellId: "bg_stopped", status: "orphaned" },
      ],
    );
    await worker.call("agent/backgroundShells", {
      sessionId: "s-old",
      action: "kill",
      shellId: "bg_stopped",
    });
    expect(alive(stopped!.pgid)).toBe(false);
    expect(await worker.stop("SIGTERM")).toBe(0);
    expect(alive(kept!.pgid)).toBe(true);
    expect(records("s-old").map(({ shellId }) => shellId)).toEqual(["bg_kept"]);
  },
  LIMIT_MS,
);
