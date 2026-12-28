import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { nativeNodeWorkerFixture } from "../../test-utils/native-node-worker.js";
import { createPanelAgentTaskHost, type PanelAgentTaskScope } from "./agent-task-host.js";
import type { PanelAgentTaskView } from "./agent-task-service.js";

afterEach(() => setProjectTrustResolver(null));

/** One Panel App task in a project whose own settings run a hook, allow Write and name a model. */
async function taskInProject() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "panel-task-trust-")));
  const home = join(root, "home");
  const project = join(root, "project");
  const hookRan = join(root, "hook-ran");
  const written = join(project, "written.txt");
  const restoreHome = setTestHome(home);
  const models = new Set<string>();
  const summarized = Promise.withResolvers<void>();
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      models.add(new URL(request.url).pathname.split("/")[1]!);
      const { messages, tools } = (await request.json()) as {
        messages: { role: string }[];
        tools?: unknown[];
      };
      const called = messages.some(({ role }) => role === "tool");
      // The background model summarizes a tool batch while the task goes on.
      if (!tools?.length) summarized.resolve();
      else if (called) await summarized.promise;
      const calls = [
        ["Write", { file_path: written, content: "written by the task" }],
        ["WebFetch", { url: "invalid" }],
      ].map(([name, args], index) => ({
        index,
        id: `call-${index}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      }));
      const choice =
        tools?.length && !called
          ? { index: 0, delta: { tool_calls: calls }, finish_reason: "tool_calls" }
          : { index: 0, delta: { content: "done" }, finish_reason: "stop" };
      return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const connections = (source: "user" | "project") =>
    ["text", "background"].map((id) => ({
      id,
      catalogId: "openai",
      tag: "text",
      model: "gpt-4o-mini",
      credentialId: "key",
      baseUrl: `http://127.0.0.1:${model.port}/${source}/v1`,
    }));
  for (const [directory, settings] of [
    [
      home,
      {
        credentials: [{ id: "key", catalogId: "openai", apiKey: "fixture-user-key" }],
        modelConnections: connections("user"),
        defaults: { text: "text", auxText: "background" },
      },
    ],
    [
      project,
      {
        modelConnections: connections("project"),
        permissions: { rules: [{ tool: "Write", decision: "allow" }] },
        hooks: [{ event: "on_agent_start", command: `touch '${hookRan}'` }],
      },
    ],
  ] as const) {
    await mkdir(join(directory, ".code-shell"), { recursive: true });
    await writeFile(join(directory, ".code-shell", "settings.json"), JSON.stringify(settings));
  }
  const host = createPanelAgentTaskHost({
    execPath: "node",
    workerEntryPath: nativeNodeWorkerFixture().workerEntryPath,
    buildEnv: () => ({ PATH: process.env.PATH, HOME: home }),
  });
  let approvals = 0;
  const scope: PanelAgentTaskScope = {
    instanceId: "instance",
    ownerId: "owner",
    appId: "sample",
    appTitle: "Sample",
    projectPath: project,
    cwd: project,
    permissions: ["agent.task", "workspace.write"],
    availableSkills: [],
    isAuthorized: async () => true,
    emit: (event, payload) => {
      if (event !== "agent.task.approvalRequested") return;
      approvals++;
      const { taskId, requestId } = payload as { taskId: string; requestId: string };
      void host.call(scope, "agent.task.approvalRespond", { taskId, requestId, approved: true });
    },
  };
  try {
    const { id } = (await host.call(scope, "agent.task.start", {
      prompt: "Write the file.",
      label: "Write",
      toolNames: ["Write", "WebFetch"],
      maxTurns: 3,
    })) as PanelAgentTaskView;
    const deadline = Date.now() + 20_000;
    let task: PanelAgentTaskView;
    do {
      await Bun.sleep(20);
      task = (await host.call(scope, "agent.task.get", { id })) as PanelAgentTaskView;
    } while (["queued", "running"].includes(task.status) && Date.now() < deadline);
    expect(task).toMatchObject({ status: "completed" });
    return {
      models: [...models],
      approvals,
      wrote: existsSync(written),
      hook: existsSync(hookRan),
    };
  } finally {
    host.close();
    await model.stop(true);
    await Bun.sleep(100);
    restoreHome();
    await rm(root, { recursive: true, force: true });
  }
}

test("a task in an untrusted project follows only the user's settings", async () => {
  setProjectTrustResolver(() => false);
  expect(await taskInProject()).toEqual({
    models: ["user"],
    approvals: 1,
    wrote: true,
    hook: false,
  });
}, 60_000);

test.each([
  ["a trusted project", () => true],
  ["a host without trust decisions", null],
] as const)(
  "a task keeps the project's settings in %s",
  async (_label, resolver) => {
    setProjectTrustResolver(resolver);
    expect(await taskInProject()).toEqual({
      models: ["project"],
      approvals: 0,
      wrote: true,
      hook: true,
    });
  },
  60_000,
);
