import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { nativeNodeWorkerFixture } from "../../test-utils/native-node-worker.js";
import { createPanelAgentTaskHost, type PanelAgentTaskScope } from "./agent-task-host.js";
import type { PanelAgentTaskView } from "./agent-task-service.js";

const START = "start the dev server";

function groupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(ready: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

test.each([
  ["still runs", false],
  ["crashed", true],
])(
  "a finished panel task leaves another Session's command running when its worker %s",
  async (_state, crashed) => {
    const { workerEntryPath, codingCapabilityModule } = nativeNodeWorkerFixture();
    const root = await realpath(await mkdtemp(join(tmpdir(), "panel-shells-")));
    const workspace = join(root, "workspace");
    const home = join(root, "home");
    const taskWorkers = join(root, "task-workers");
    const reportPid = join(root, "report-pid.mjs");
    let group: number | undefined;

    const model = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      async fetch(request) {
        const body = (await request.json()) as { messages: { role: string }[]; tools?: unknown[] };
        const starts =
          !!body.tools?.length &&
          !body.messages.some(({ role }) => role === "tool") &&
          JSON.stringify(body.messages).includes(START);
        const args = {
          command: "sleep 600",
          run_in_background: true,
          background_behavior: "continue",
        };
        const call = {
          index: 0,
          id: "start",
          type: "function",
          function: { name: "Bash", arguments: JSON.stringify(args) },
        };
        const chunk = (delta: unknown, finish_reason: string | null = null) =>
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
        return new Response(
          (starts
            ? chunk({ role: "assistant", tool_calls: [call] }) + chunk({}, "tool_calls")
            : chunk({ role: "assistant", content: "done" }) + chunk({}, "stop")) +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const env = {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      HOME: home,
      CODE_SHELL_HOME: join(home, ".code-shell"),
      CODE_SHELL_CREDENTIAL_ACCESS: "local",
      CODE_SHELL_CAPABILITY_MODULES: codingCapabilityModule,
      CODE_SHELL_LOG: "0",
      // What the Host sets for its own worker, and a task worker must not inherit.
      CODE_SHELL_NOTIFY_SESSION_INDEX: "1",
    };
    await mkdir(workspace);
    await mkdir(join(home, ".code-shell"), { recursive: true });
    await writeFile(
      join(home, ".code-shell", "settings.json"),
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
    await writeFile(
      reportPid,
      `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(taskWorkers)}, process.pid + "\\n");`,
    );

    const worker = spawn("node", [workerEntryPath], {
      cwd: workspace,
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const host = createPanelAgentTaskHost({
      execPath: "node",
      workerEntryPath,
      buildEnv: () => ({
        ...env,
        NODE_OPTIONS: `--import=${JSON.stringify(pathToFileURL(reportPid).href)}`,
      }),
      models: () => ({
        defaultModel: "fixture-model",
        models: [
          {
            id: "fixture-model",
            providerId: "deepseek",
            provider: "deepseek",
            model: "deepseek-v4-flash",
            label: "Fixture",
          },
        ],
      }),
    });
    const scope: PanelAgentTaskScope = {
      instanceId: "fixture-instance",
      ownerId: "fixture-owner",
      appId: "sample",
      appTitle: "Sample",
      projectPath: workspace,
      cwd: workspace,
      permissions: ["agent.task"],
      availableSkills: [],
      isAuthorized: async () => true,
      emit: () => {},
    };
    try {
      const answered = new Promise<any>((done) =>
        createInterface({ input: worker.stdout }).on("line", (line) => {
          const frame = JSON.parse(line);
          if (frame.id === "start" && !frame.method) done(frame);
        }),
      );
      worker.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: "start",
          method: "agent/run",
          params: {
            sessionId: "s-main",
            task: START,
            cwd: workspace,
            permissionMode: "bypassPermissions",
            projectTrusted: true,
          },
        })}\n`,
      );
      expect((await answered).result?.reason).toBe("completed");
      const shells = join(home, ".code-shell", "bg-shells", "s-main");
      const [record] = (await readdir(shells)).filter((name) => name.endsWith(".json"));
      group = JSON.parse(await readFile(join(shells, record!), "utf8")).pgid as number;
      expect(groupAlive(group)).toBe(true);
      if (crashed) {
        worker.kill("SIGKILL");
        await once(worker, "exit");
      }

      const { id } = (await host.call(scope, "agent.task.start", {
        prompt: "Summarize the project.",
        label: "Summary",
        toolNames: ["Read"],
      })) as PanelAgentTaskView;
      const task = async () =>
        (await host.call(scope, "agent.task.get", { id })) as PanelAgentTaskView;
      await until(async () => (await task()).status !== "running", "the panel task");
      expect((await task()).status).toBe("completed");
      const [pid] = (await readFile(taskWorkers, "utf8")).split("\n").map(Number);
      await until(() => {
        try {
          process.kill(pid!, 0);
          return false;
        } catch {
          return true;
        }
      }, "the task worker to exit");

      expect(groupAlive(group)).toBe(true);
    } finally {
      host.close();
      worker.kill("SIGKILL");
      if (group && groupAlive(group)) process.kill(-group, "SIGKILL");
      await model.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
