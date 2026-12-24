import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core/extension";

const fixtures = join(import.meta.dir, "__fixtures__");
const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

type Line = { id?: number; result?: any; error?: string; event?: string; [key: string]: unknown };

/** Start the Host in real Node; `next` returns the first unread line of a kind. */
async function startHost(cwd: string, sessionId: string, env: NodeJS.ProcessEnv) {
  const child = spawn("node", [join(fixtures, "node-host.mjs"), cwd, sessionId], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanups.push(() => child.kill("SIGKILL"));
  const lines: Line[] = [];
  let stderr = "";
  let wake = Promise.withResolvers<void>();
  const notify = () => {
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  child.stderr.on("data", (chunk) => (stderr += chunk));
  createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(JSON.parse(line));
    notify();
  });
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => {
      resolve();
      notify();
    }),
  );
  const take = async (matches: (line: Line) => boolean): Promise<Line> => {
    for (;;) {
      const index = lines.findIndex(matches);
      if (index >= 0) return lines.splice(index, 1)[0]!;
      if (child.exitCode !== null || child.signalCode) throw new Error(`Host exited: ${stderr}`);
      await wake.promise;
    }
  };
  let nextId = 0;
  return {
    next: (event: string) => take((line) => line.event === event),
    async call(name: string, ...args: unknown[]) {
      const id = ++nextId;
      child.stdin.write(`${JSON.stringify([id, name, ...args])}\n`);
      const reply = await take((line) => line.id === id);
      if (reply.error) throw new Error(reply.error);
      return reply.result;
    },
    async crash() {
      child.kill("SIGKILL");
      await exited;
    },
    async close() {
      child.stdin.end();
      await exited;
    },
  };
}

test("a plain Node Host sends, approves, stops and recovers an external session", async () => {
  const root = await mkdtemp(join(tmpdir(), "node-external-host-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const cwd = join(root, "project");
  const home = join(root, "home");
  for (const directory of [bin, cwd, home]) await mkdir(directory);
  await copyFile(join(fixtures, "codex-app-server.mjs"), join(bin, "codex"));
  await chmod(join(bin, "codex"), 0o755);
  const log = join(root, "codex.jsonl");
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    HOME: home,
    CODE_SHELL_HOME: home,
    FIXTURE_LOG: log,
  };
  const codexEvents = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const sessionId = "node-host-session";

  const first = await startHost(cwd, sessionId, env);
  expect(await first.next("ready")).toMatchObject({ electron: null });
  await first.call("start");

  // Send, then approve the command it asks for.
  const sent = first.call("send", "first message", "message-1");
  await first.next("approval");
  await first.call("approve", true);
  expect(await sent).toMatchObject({ ok: true });
  expect((await first.next("text")).text).toEndWith("done");
  expect(await first.next("complete")).toMatchObject({ reason: "completed" });

  // Stop a turn that is waiting for its approval.
  const stopped = first.call("send", "second message", "message-2");
  await first.next("approval");
  await first.call("interrupt");
  expect(await stopped).toMatchObject({ ok: false });
  expect(await first.call("running")).toBe(false);
  expect((await codexEvents()).filter(({ event }) => event === "interrupt")).toHaveLength(1);

  // The Host dies while a turn is open.
  void first.call("send", "third message", "message-3").catch(() => {});
  await first.next("approval");
  await first.crash();

  const second = await startHost(cwd, sessionId, env);
  await second.next("ready");
  expect(await second.call("start")).toMatchObject({ runtimeSessionId: "fixture-thread" });
  expect(await second.call("running")).toBe(false);
  const resumed = second.call("send", "fourth message", "message-4");
  await second.next("approval");
  await second.call("approve", true);
  expect(await resumed).toMatchObject({ ok: true });
  await second.call("close");
  await second.close();

  const events = await codexEvents();
  expect(
    events.filter(({ event }) => event.startsWith("thread/")).map(({ event }) => event),
  ).toEqual(["thread/start", "thread/resume"]);
  expect(events.filter(({ event }) => event === "turn")).toHaveLength(4);
  const transcript = new SessionManager(join(home, "sessions")).resume(sessionId).transcript;
  const users = transcript
    .getEvents()
    .filter((event) => event.type === "message" && event.data.role === "user")
    .map((event) => event.data.clientMessageId);
  expect(users).toEqual(["message-1", "message-2", "message-3", "message-4"]);
}, 45_000);
