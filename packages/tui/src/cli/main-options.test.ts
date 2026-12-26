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
    [["--trust-project", "run", "task"], { trustProject: true }],
    [["run", "--trust-project", "task"], { trustProject: true }],
  ] as const)("routes explicit options to the run handler for %j", (args, expected) => {
    // Exercise Commander in a fresh process. Stop at the handler, before any model setup.
    const cli = fileURLToPath(new URL(".", import.meta.url));
    const script = `
      import { mock } from "bun:test";
      mock.module("./commands/run.ts", () => ({
        runCommand: ({ task, effort, trustProject }) =>
          console.log(JSON.stringify({ task, effort, trustProject })),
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
    expect(JSON.parse(run.stdout)).toEqual({ task: "task", ...expected });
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
