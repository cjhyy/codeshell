import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

describe("interactive command options", () => {
  test("keeps resume and prefill available on both interactive entry points", () => {
    const entrypoint = fileURLToPath(new URL("./main.ts", import.meta.url));
    const helpFor = (args: string[]) =>
      spawnSync(process.execPath, [entrypoint, ...args, "--help"], {
        encoding: "utf-8",
        timeout: 10_000,
      });
    const root = helpFor([]);
    const repl = helpFor(["repl"]);

    expect(root.status).toBe(0);
    expect(root.stdout).toMatch(/^\s+run\b/m);
    expect(root.stdout).not.toMatch(/^\s+runs\b/m);
    expect(repl.status).toBe(0);
    for (const result of [root, repl]) {
      expect(result.stdout).toContain("--resume <sessionId>");
      expect(result.stdout).toContain("--prefill <text>");
    }
  });

  test.each([
    [["--effort", "low", "run", "task"], { effort: "low" }],
    [["--effort", "low", "run", "--effort", "high", "task"], { effort: "high" }],
    [["--effort", "medium", "task"], { effort: "medium" }],
    [["--max-turns", "4", "--output", "json", "run", "task"], { maxTurns: 4, output: "json" }],
    [["--max-turns", "4", "run", "--max-turns", "2", "task"], { maxTurns: 2 }],
    [["--permission-mode", "plan", "run", "task"], { permissionMode: "plan" }],
    [
      ["--permission-mode", "acceptEdits", "run", "--permission-mode", "plan", "task"],
      { permissionMode: "plan" },
    ],
    [
      [
        "--provider",
        "openai",
        "--model",
        "fixture",
        "--base-url",
        "http://localhost:1234",
        "run",
        "task",
      ],
      { provider: "openai", model: "fixture", baseUrl: "http://localhost:1234" },
    ],
    [["--trust-project", "run", "task"], { trustProject: true }],
    [["run", "--trust-project", "task"], { trustProject: true }],
  ] as const)("routes explicit options to the run handler for %j", (args, expected) => {
    // Exercise Commander in a fresh process. Stop at the handler, before any model setup.
    const cli = fileURLToPath(new URL(".", import.meta.url));
    const script = `
      import { mock } from "bun:test";
      mock.module("./commands/run.ts", () => ({
        runCommand: ({ task, effort, trustProject, permissionMode, provider, model, baseUrl, maxTurns, output }) =>
          console.log(JSON.stringify({ task, effort, trustProject, permissionMode, provider, model, baseUrl, maxTurns, output })),
      }));
      mock.module("./commands/repl.ts", () => ({
        replCommand: ({ prefill }) => console.log(JSON.stringify({ prefill })),
      }));
      mock.module("../bootstrap/setup.ts", () => ({ setup: async () => {} }));
      process.execArgv = [];
      process.argv = [process.execPath, "main.ts", ...${JSON.stringify(args)}];
      await import("./main.ts");
    `;
    const run = spawnSync(process.execPath, ["-e", script], {
      cwd: cli,
      encoding: "utf-8",
      timeout: 10_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      task: "task",
      maxTurns: 100,
      output: "text",
      ...expected,
    });
  });

  test.each([
    [["repl", "--prefill", "hello"], "hello"],
    [["--prefill", "from-root"], "from-root"],
  ] as const)("routes prefill to the interactive handler for %j", (args, expected) => {
    const script = `
      import { mock } from "bun:test";
      mock.module("./commands/repl.ts", () => ({
        replCommand: ({ prefill }) => console.log(prefill),
      }));
      mock.module("../bootstrap/setup.ts", () => ({ setup: async () => {} }));
      process.execArgv = [];
      process.argv = [process.execPath, "main.ts", ...${JSON.stringify(args)}];
      await import("./main.ts");
    `;
    const run = spawnSync(process.execPath, ["-e", script], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe(expected);
  });

  test("interactive setup and the session receive the same explicit mode", () => {
    const script = `
      import { mock } from "bun:test";
      mock.module("./commands/repl.ts", () => ({
        replCommand: ({ permissionMode }) => console.log("repl " + permissionMode),
      }));
      mock.module("../bootstrap/setup.ts", () => ({
        setup: ({ permissionMode }) => console.log("setup " + permissionMode),
      }));
      process.execArgv = [];
      process.argv = [process.execPath, "main.ts", "--permission-mode", "default", "repl", "--permission-mode", "plan"];
      await import("./main.ts");
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(["setup plan", "repl plan"]);
  });

  test("rejects an unknown reasoning effort before starting a run", () => {
    const entrypoint = fileURLToPath(new URL("./main.ts", import.meta.url));
    const run = spawnSync(process.execPath, [entrypoint, "run", "--effort", "unknown", "task"], {
      encoding: "utf-8",
      timeout: 10_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Allowed choices are low, medium, high, max");
  });

  test("does not advertise or accept the retired Arena subcommand", () => {
    const entrypoint = fileURLToPath(new URL("./main.ts", import.meta.url));
    const help = spawnSync(process.execPath, [entrypoint, "--help"], {
      encoding: "utf-8",
      timeout: 10_000,
    });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).not.toMatch(/\barena\b/i);

    const retired = spawnSync(process.execPath, [entrypoint, "arena", "review changes"], {
      encoding: "utf-8",
      timeout: 10_000,
    });
    expect(retired.status).toBe(1);
    expect(retired.stderr).toContain("too many arguments");
  });
});
