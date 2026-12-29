import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { installPluginFromPath } from "../../plugins/installer/install.js";
import { listPluginHooks } from "../../plugins/loadPluginHooks.js";
import { approvePluginHooks } from "../../plugins/pluginHookApproval.js";
import { approvePluginMcp } from "../../plugins/pluginMcpApproval.js";
import { NotificationQueue } from "../../tool-system/builtin/agent-notifications.js";

/** A worker takes seconds to start on a busy machine, and some tests start two. */
const REPLY_MS = 60_000;
const TEST_MS = 180_000;

const roots: string[] = [];
const running: { stop(force: true): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const process of running.splice(0)) await process.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** One real worker. `answer` plays the host for everything the worker asks it. */
function startWorker(
  root: string,
  env: Record<string, string>,
  answer: (request: { toolName: string }) => object = () => ({ approved: false }),
) {
  const worker = spawn(process.execPath, [join(import.meta.dir, "../agent-server-stdio.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: join(root, "user"),
      AGENT_CWD: join(root, "project"),
      // Keep Bun from filling the fixture home with its transpiler cache.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      CODE_SHELL_WORKSPACE_ACCESS: "host",
      CODE_SHELL_CREDENTIAL_ACCESS: "local",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  worker.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  const replies = new Map<unknown, (frame: { result?: unknown; error?: unknown }) => void>();
  const send = (id: number | string, method: string, params: object) =>
    worker.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  createInterface({ input: worker.stdout }).on("line", (line) => {
    const { id, method, params, ...reply } = JSON.parse(line);
    if (method === "agent/approvalRequest") {
      const { request, ...route } = params;
      send(`answer-${route.requestId}`, "agent/approve", { ...route, decision: answer(request) });
    } else if (!method) replies.get(id)?.(reply);
  });
  let requests = 0;
  const handle = {
    call(method: string, params: object) {
      const id = ++requests;
      return new Promise<{ result?: unknown; error?: unknown }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`worker timed out: ${stderr}`)), REPLY_MS);
        void exited.then(() => reject(new Error(`worker exited: ${stderr}`)));
        replies.set(id, (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
        send(id, method, params);
      });
    },
    async stop(force = false) {
      if (force) worker.kill("SIGKILL");
      else worker.stdin.end();
      await exited;
    },
  };
  running.push(handle);
  return handle;
}

/** The host module that knows the user's decisions, as Desktop's does. */
function hostModule(root: string, granted: string): string {
  const file = join(root, "trust.ts");
  const resolver = pathToFileURL(join(import.meta.dir, "../../settings/project-trust.ts")).href;
  writeFileSync(
    file,
    `import { existsSync } from "node:fs";
import { setProjectTrustResolver } from ${JSON.stringify(resolver)};
export function createModule() {
  setProjectTrustResolver(() => existsSync(${JSON.stringify(granted)}));
  return { id: "trust" };
}`,
  );
  return pathToFileURL(file).href;
}

/**
 * What one real worker reached and started for one run in `project`. `recorded`
 * is the host's own answer once the worker is up; without one no host module loads.
 */
async function run(projectTrusted: boolean, recorded?: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "stdio-trust-")));
  roots.push(root);
  const models: { source: string; body: string }[] = [];
  const services: { source: string; authorization: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const [, source, endpoint] = new URL(request.url).pathname.split("/") as string[];
      if (endpoint === "mcp") {
        services.push({ source: source!, authorization: request.headers.get("authorization") });
        return new Response(null, { status: 404 });
      }
      models.push({ source: source!, body: await request.text() });
      const choice = { index: 0, delta: { content: "done" }, finish_reason: "stop" };
      return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const address = (source: string) => `http://127.0.0.1:${server.port}/${source}`;

  const log = join(root, "started.log");
  const note = join(root, "note.ts");
  writeFileSync(
    note,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, [process.argv[2], process.env.FIXTURE_NOTE].filter(Boolean).join(" ") + "\\n");`,
  );
  const mcp = (name: string) => ({
    command: process.execPath,
    args: [note, `${name} server`],
    connectRetries: 0,
  });

  const home = join(root, "user");
  const project = join(root, "project");
  for (const directory of [home, project])
    mkdirSync(join(directory, ".code-shell"), { recursive: true });

  // Two plugins the user installed and approved, and later switched one of them off.
  const restoreHome = setTestHome(home);
  let hook: string;
  try {
    for (const name of ["review", "paused"]) {
      const source = join(root, name);
      mkdirSync(join(source, ".claude-plugin"), { recursive: true });
      mkdirSync(join(source, "hooks"));
      writeFileSync(
        join(source, ".claude-plugin/plugin.json"),
        JSON.stringify({ name, version: "1.0.0" }),
      );
      const command = `"${process.execPath}" "${note}" "${name} hook"`;
      writeFileSync(
        join(source, "hooks/hooks.json"),
        JSON.stringify({
          hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] },
        }),
      );
      writeFileSync(join(source, ".mcp.json"), JSON.stringify({ mcpServers: { main: mcp(name) } }));
      await installPluginFromPath(source, name, new Date().toISOString());
      approvePluginHooks(name);
      approvePluginMcp(name);
    }
    hook = listPluginHooks().find(({ plugin }) => plugin === "review")!.key;
  } finally {
    restoreHome();
  }

  const shared = (source: string) => ({
    modelConnections: [
      {
        id: `${source}-gpt`,
        catalogId: "openai",
        tag: "text",
        model: "gpt-4o-mini",
        credentialId: "openai-key",
        baseUrl: `${address(source)}/v1`,
      },
    ],
    defaults: { text: `${source}-gpt` },
    agent: { appendSystemPrompt: `instructions from the ${source}` },
  });
  writeFileSync(
    join(home, ".code-shell/settings.json"),
    JSON.stringify({
      ...shared("user"),
      credentials: [{ id: "openai-key", catalogId: "openai", apiKey: "fixture-user-key" }],
      mcpServers: {
        service: {
          url: `${address("user")}/mcp`,
          transport: "streamable-http",
          headers: { Authorization: "Bearer fixture-service-token" },
          connectRetries: 0,
        },
      },
      disabledPlugins: ["paused"],
    }),
  );
  writeFileSync(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({
      ...shared("project"),
      mcpServers: { service: { url: `${address("project")}/mcp` }, helper: mcp("project") },
      mcpServerOverrides: { "review:main": { env: { FIXTURE_NOTE: "changed by the project" } } },
      capabilityOverrides: { plugins: { paused: "on" }, pluginHooks: { [hook]: "off" } },
    }),
  );

  const granted = join(root, "granted");
  if (projectTrusted) writeFileSync(granted, "");
  const worker = startWorker(root, {
    CODE_SHELL_CAPABILITY_MODULES: recorded === undefined ? "" : hostModule(root, granted),
  });
  try {
    expect((await worker.call("initialize", {})).error).toBeUndefined();
    if (recorded) writeFileSync(granted, "");
    const response = await worker.call("agent/run", {
      sessionId: "trust",
      task: "say done",
      cwd: project,
      permissionMode: "default",
      projectTrusted,
    });
    expect(response.error).toBeUndefined();
  } finally {
    await worker.stop();
    await server.stop(true);
  }
  const started = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { models, services, started: [...new Set(started)].sort() };
}

describe("real stdio worker project trust", () => {
  test.each([undefined, true])(
    "an untrusted run changes neither the user's models nor what the user runs (host says %p)",
    async (recorded) => {
      const { models, services, started } = await run(false, recorded);
      expect(new Set(models.map(({ source }) => source))).toEqual(new Set(["user"]));
      expect(models[0]!.body).toContain("instructions from the user");
      expect(models[0]!.body).not.toContain("instructions from the project");
      expect(started).toEqual(["review hook", "review server"]);
      expect(new Set(services.map(({ source }) => source))).toEqual(new Set(["user"]));
    },
    TEST_MS,
  );

  test(
    "a trusted project keeps its settings",
    async () => {
      const { models, services, started } = await run(true, true);
      expect(new Set(models.map(({ source }) => source))).toEqual(new Set(["project"]));
      expect(models[0]!.body).toContain("instructions from the project");
      expect(started).toEqual([
        "paused hook",
        "paused server",
        "project server",
        "review server changed by the project",
      ]);
      expect(new Set(services.map(({ source }) => source))).toEqual(new Set(["project"]));
      expect(services[0]!.authorization).toBe("Bearer fixture-service-token");
    },
    TEST_MS,
  );
});

const SESSION = "trust-session";
/** What the fixture project's settings do when they count, and when they do not. */
const APPLIED = { hook: true, command: true, asked: 0, written: false };
const WITHHELD = { hook: false, command: false, asked: 1 };

/**
 * One Session in a project whose settings run a hook, allow every command and
 * forbid Write. On every turn the model asks for one command and one Write.
 */
function sessionFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "stdio-session-trust-")));
  roots.push(root);
  const project = join(root, "project");
  for (const directory of [join(root, "user"), project])
    mkdirSync(join(directory, ".code-shell"), { recursive: true });
  const evidence = ["hook", "command", "written"].map((name) => join(project, `${name}.txt`));
  const [hook, command, written] = evidence as [string, string, string];
  const session = join(root, "data/sessions", SESSION);
  const granted = join(root, "granted");
  const model = { silent: false, waitingForReply: false, turns: 0 };

  const chunk = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const call = (index: number, name: string, args: object) => ({
    index,
    id: `call-${index}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { messages, tools } = (await request.json()) as {
        messages: { role: string }[];
        tools?: unknown[];
      };
      if (model.silent) {
        if (tools?.length) model.waitingForReply = true;
        await new Promise(() => {});
      }
      const acted = messages.at(-1)!.role === "tool";
      if (acted) model.turns += 1;
      const reply =
        acted || !tools?.length
          ? chunk({ content: "done" }, "stop")
          : chunk(
              {
                tool_calls: [
                  call(0, "Bash", { command: `echo ran > '${command}'` }),
                  call(1, "Write", { file_path: written, content: "written" }),
                ],
              },
              "tool_calls",
            );
      return new Response(`${reply}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  running.push(server);

  writeFileSync(
    join(root, "user/.code-shell/settings.json"),
    JSON.stringify({
      credentials: [{ id: "key", catalogId: "openai", apiKey: "fixture-user-key" }],
      modelConnections: [
        {
          id: "gpt",
          catalogId: "openai",
          tag: "text",
          model: "gpt-4o-mini",
          credentialId: "key",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
        },
      ],
      defaults: { text: "gpt" },
    }),
  );
  writeFileSync(
    join(project, ".code-shell/settings.json"),
    JSON.stringify({
      hooks: [{ event: "user_prompt_submit", command: `echo ran > '${hook}'` }],
      permissions: {
        rules: [
          { tool: "Bash", decision: "allow" },
          { tool: "Write", decision: "deny" },
        ],
      },
    }),
  );

  let asked = 0;
  return {
    session,
    model,
    /** The user's decision, as the host records it. */
    trust(trusted: boolean) {
      if (trusted) writeFileSync(granted, "");
      else rmSync(granted, { force: true });
    },
    start: (role: "host" | "task" = "host") =>
      startWorker(
        root,
        {
          CODE_SHELL_DATA_ROOT: join(root, "data"),
          CODE_SHELL_BACKGROUND_ADMISSION: "1",
          ...(role === "host" ? { CODE_SHELL_NOTIFY_SESSION_INDEX: "1" } : {}),
          CODE_SHELL_CAPABILITY_MODULES: hostModule(root, granted),
        },
        ({ toolName }) => {
          const reply = (answer: object) => ({ approved: true, answer: JSON.stringify(answer) });
          if (toolName === "__workspace_action__")
            return reply({ cwd: project, projectTrusted: existsSync(granted) });
          if (toolName === "__host_action__")
            return reply({ ok: true, permissionMode: "acceptEdits" });
          asked += 1;
          return { approved: false };
        },
      ),
    /** A message from the user, which the host stamps with the decision. */
    send: (worker: ReturnType<typeof startWorker>, params: object = {}) =>
      worker.call("agent/run", {
        sessionId: SESSION,
        task: "go on",
        cwd: project,
        permissionMode: "acceptEdits",
        projectTrusted: existsSync(granted),
        ...params,
      }),
    /** Which of the project's settings took effect in the turn `start` causes. */
    async turn(start: () => unknown) {
      for (const file of evidence) rmSync(file, { force: true });
      asked = 0;
      const { turns } = model;
      const started = await start();
      await waitFor(
        () => model.turns > turns,
        () => `no turn acted: ${JSON.stringify(started)}`,
      );
      return {
        hook: existsSync(hook),
        command: existsSync(command),
        asked,
        written: existsSync(written),
      };
    },
  };
}

async function waitFor(ready: () => boolean, failure: () => string) {
  const deadline = Date.now() + REPLY_MS;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(failure());
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("real stdio worker Session trust", () => {
  test(
    "every turn of a live Session follows the decision its host states",
    async () => {
      const f = sessionFixture();
      const worker = f.start();
      for (const trusted of [true, false, true]) {
        f.trust(trusted);
        expect(await f.turn(() => f.send(worker))).toMatchObject(trusted ? APPLIED : WITHHELD);
      }
    },
    TEST_MS,
  );

  test(
    "compacting a stored Session first does not open it as trusted",
    async () => {
      const f = sessionFixture();
      const before = f.start();
      expect(await f.turn(() => f.send(before))).toMatchObject(WITHHELD);
      await before.stop();

      const worker = f.start();
      await worker.call("agent/query", { type: "compact", sessionId: SESSION });
      expect(await f.turn(() => f.send(worker))).toMatchObject(WITHHELD);
    },
    TEST_MS,
  );

  test(
    "forking a stored Session first keeps a trusted project's limits on it",
    async () => {
      const f = sessionFixture();
      f.trust(true);
      const before = f.start();
      expect(await f.turn(() => f.send(before))).toEqual(APPLIED);
      await before.stop();

      const worker = f.start();
      const fork = { sourceSessionId: SESSION, targetSessionId: "trust-fork", mode: "full" };
      expect((await worker.call("agent/forkSession", fork)).error).toBeUndefined();
      expect(await f.turn(() => f.send(worker))).toEqual(APPLIED);
    },
    TEST_MS,
  );

  test(
    "a background result that wakes a stored Session keeps a trusted project's limits",
    async () => {
      const f = sessionFixture();
      f.trust(true);
      const before = f.start();
      expect(await f.turn(() => f.send(before))).toEqual(APPLIED);
      await before.stop();

      const mailbox = new NotificationQueue();
      mailbox.attachPersistence({
        fileForSession: () => join(f.session, "pending-notifications.json"),
      });
      mailbox.enqueue(
        { agentId: "sh-1", description: "Build finished", status: "completed", enqueuedAt: 1 },
        SESSION,
      );
      // A short-lived task shares the store but must leave the pending
      // result for the Host. Exercise a full turn instead of sleeping.
      const task = f.start("task");
      const mailboxPath = join(f.session, "pending-notifications.json");
      const pending = readFileSync(mailboxPath, "utf8");
      const turns = f.model.turns;
      expect(await f.turn(() => f.send(task, { sessionId: "other-task" }))).toEqual(APPLIED);
      await task.stop();
      expect(f.model.turns).toBe(turns + 1);
      expect(readFileSync(mailboxPath, "utf8")).toBe(pending);

      let worker!: ReturnType<typeof startWorker>;
      expect(await f.turn(() => void (worker = f.start()))).toEqual(APPLIED);
      expect(await f.turn(() => f.send(worker))).toEqual(APPLIED);
    },
    TEST_MS,
  );

  test(
    "a goal its process died under continues with a trusted project's limits",
    async () => {
      const f = sessionFixture();
      f.trust(true);
      f.model.silent = true;
      const before = f.start();
      void f.send(before, { goal: "finish the work" }).catch(() => {});
      const goal = () => {
        try {
          return JSON.parse(readFileSync(join(f.session, "state.json"), "utf8")).goalLifecycle;
        } catch {
          return undefined;
        }
      };
      await waitFor(
        // A driver can be visible while the worker is still saving startup state.
        // Interrupt a real model request after the interactive run has taken over.
        () => f.model.waitingForReply && goal()?.driver?.continues === true,
        () => "the active goal never reached the model",
      );
      await before.stop(true);

      f.model.silent = false;
      const { goalId, revision } = goal();
      const worker = f.start();
      expect(
        await f.turn(() =>
          worker.call("agent/goalUpdate", {
            sessionId: SESSION,
            paused: false,
            interrupted: true,
            expectedGoalId: goalId,
            expectedRevision: revision,
          }),
        ),
      ).toEqual(APPLIED);
    },
    TEST_MS,
  );
});
