import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  fixtureGit,
  fixtureRepository,
  PROGRAM_SETTINGS,
  repositoryNamingProgram,
} from "../../../../tests/helpers/repository-programs.js";

/** Runs of a real worker with the Coding module, for a model that uses no tool. */
describe.skipIf(process.platform === "win32")("Git context of a worker run", () => {
  let root: string;
  let model: ReturnType<typeof Bun.serve>;
  let worker: ChildProcess;
  let stderr = "";
  let sent = "";
  let id = 0;
  const waiting = new Map<number, (frame: { error?: unknown }) => void>();

  function request(method: string, params: object) {
    const call = ++id;
    return new Promise<void>((resolve, reject) => {
      const fail = (reason: string) => reject(new Error(`${reason}: ${stderr}`));
      const timer = setTimeout(() => fail(`${method} timed out`), 60_000);
      const closed = () => fail("worker exited");
      worker.once("close", closed);
      waiting.set(call, ({ error }) => {
        waiting.delete(call);
        worker.off("close", closed);
        clearTimeout(timer);
        if (error) fail(JSON.stringify(error));
        else resolve();
      });
      worker.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: call, method, params })}\n`);
    });
  }

  /** What the model is told at the start of a new Session in `cwd`. */
  async function told(cwd: string, projectTrusted: boolean): Promise<string> {
    // Like Desktop, publish the user's current decision for the worker's
    // second trust check when it takes the message off the queue.
    if (projectTrusted) writeFileSync(join(root, "granted"), cwd);
    else rmSync(join(root, "granted"), { force: true });
    sent = "";
    const sessionId = `run-${id}`;
    await request("agent/run", {
      sessionId,
      task: "say done",
      cwd,
      permissionMode: "default",
      projectTrusted,
    });
    return sent;
  }

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "worker-git-")));
    model = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(incoming) {
        sent += await incoming.text();
        const choice = { index: 0, delta: { content: "done" }, finish_reason: "stop" };
        return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const home = join(root, "home");
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    writeFileSync(
      join(home, ".code-shell/settings.json"),
      JSON.stringify({
        credentials: [{ id: "key", catalogId: "openai", apiKey: "fixture-key" }],
        modelConnections: [
          {
            id: "text",
            catalogId: "openai",
            tag: "text",
            model: "gpt-4o-mini",
            credentialId: "key",
            baseUrl: `http://127.0.0.1:${model.port}/v1`,
          },
        ],
        defaults: { text: "text" },
      }),
    );
    const module = pathToFileURL(join(import.meta.dir, "../index.capability.ts")).href;
    const trust = join(root, "trust.mjs");
    writeFileSync(
      trust,
      `import { readFileSync } from "node:fs";
import { setProjectTrustResolver } from ${JSON.stringify(import.meta.resolve("@cjhyy/code-shell-core/internal"))};
export function createModule() {
  setProjectTrustResolver(cwd => {
    try { return readFileSync(${JSON.stringify(join(root, "granted"))}, "utf8") === cwd; }
    catch { return false; }
  });
  return { id: "fixture-trust" };
}`,
    );
    worker = spawn(
      process.execPath,
      [fileURLToPath(import.meta.resolve("@cjhyy/code-shell-core/bin/agent-server-stdio"))],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          // Keep Bun from filling the fixture home with its transpiler cache.
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          AGENT_CWD: root,
          CODE_SHELL_WORKSPACE_ACCESS: "host",
          CODE_SHELL_CREDENTIAL_ACCESS: "local",
          CODE_SHELL_CAPABILITY_MODULES: `${pathToFileURL(trust).href},${module}#createCodingModule`,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    worker.stderr!.on("data", (chunk) => (stderr += chunk));
    createInterface({ input: worker.stdout! }).on("line", (line) => {
      const frame = JSON.parse(line);
      if (!frame.method) waiting.get(frame.id)?.(frame);
    });
    await request("initialize", {});
  }, 120_000);

  afterAll(async () => {
    const exited = new Promise((resolve) => worker.once("close", resolve));
    worker.stdin!.end();
    await exited;
    await model.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test.each(PROGRAM_SETTINGS)(
    "%s starts nothing until the project is trusted",
    async (setting) => {
      const project = join(root, setting.replaceAll(" ", "-"));
      const { ran } = repositoryNamingProgram(project, setting);
      const untrusted = await told(project, false);
      expect(ran()).toBe(false);
      expect(untrusted).toContain("say done");
      // The settings of a submodule do not keep the project around it from being read.
      expect(untrusted.includes("?? new.md")).toBe(setting === "a submodule");
      expect(await told(project, true)).toContain("?? new.md");
      expect(ran()).toBe(true);
    },
    120_000,
  );

  test("a clone keeps its Git context", async () => {
    const origin = fixtureRepository(join(root, "origin"));
    const project = join(root, "clone");
    fixtureGit(root, "clone", "--quiet", origin, project);
    writeFileSync(join(project, "new.md"), "new\n");
    expect(await told(project, false)).toContain("?? new.md");
  }, 120_000);
});
