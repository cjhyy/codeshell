import { spawn } from "node:child_process";
import { roomProcessTransport } from "@cjhyy/code-shell-host/external-rooms";
// Spawns a stub CLI (a shell script, never a real Claude/Codex binary) to pin
// the argv each room permission mode really launches with, and that a mode
// handoff waits until the old process is gone.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexRoomAgent } from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";
import { ResidentAgentProcess } from "@cjhyy/code-shell-capability-coding/external-runtimes/legacy-rooms";

const dirs: string[] = [];
const previousArgsFile = process.env.CS_MOCK_CLI_ARGS_FILE;
afterEach(() => {
  if (previousArgsFile === undefined) delete process.env.CS_MOCK_CLI_ARGS_FILE;
  else process.env.CS_MOCK_CLI_ARGS_FILE = previousArgsFile;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mockCli() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "room-mock-cli-")));
  dirs.push(dir);
  const command = join(dir, "mock-cli");
  // Record argv, then hold stdin open like a resident CLI until EOF/signal.
  const source = '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$CS_MOCK_CLI_ARGS_FILE.tmp"\nmv "$CS_MOCK_CLI_ARGS_FILE.tmp" "$CS_MOCK_CLI_ARGS_FILE"\nwhile read -r line; do :; done\n';
  writeFileSync(command, source, { flag: "wx" });
  chmodSync(command, 0o755);
  const process = roomProcessTransport((path, args, options) => {
    const stat = lstatSync(command);
    if (
      path !== command || realpathSync(command) !== command || !stat.isFile() ||
      stat.isSymbolicLink() || stat.nlink !== 1 || stat.mode % 0o1000 !== 0o755 ||
      !/^\/(?:usr\/)?bin\/(?:sh|dash|bash)$/.test(realpathSync("/bin/sh")) || readFileSync(command, "utf8") !== source ||
      options.cwd !== dir
    ) throw Error("Unregistered mock room CLI");
    return spawn(path, args, options);
  });
  return { dir, command, process };
}

async function argsWritten(file: string): Promise<string[]> {
  // A loaded machine can take seconds to exec the stub shell; 2s flaked locally.
  for (let i = 0; i < 1000 && !existsSync(file); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  return readFileSync(file, "utf8").trimEnd().split("\n");
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("room CLI agents under a stub CLI", () => {
  for (const mode of ["default", "acceptEdits", "bypassPermissions"] as const)
    test(`Claude Code ${mode}: actual argv carries --permission-mode ${mode} and stop waits for exit`, async () => {
      const cli = mockCli();
      const argsFile = join(cli.dir, `claude-${mode}.args`);
      process.env.CS_MOCK_CLI_ARGS_FILE = argsFile;
      const agent = new ResidentAgentProcess({
        process: cli.process,
        command: cli.command,
        cwd: cli.dir,
        permissionMode: mode,
        resumeSessionId: "claude-session-1",
        model: "fixture-model",
        onEvent: () => undefined,
      });
      agent.start();
      await agent.whenStarted();
      const args = await argsWritten(argsFile);
      expect(args).toEqual(
        ResidentAgentProcess.argsFor({
          permissionMode: mode,
          resumeSessionId: "claude-session-1",
          model: "fixture-model",
        }),
      );
      expect(args.slice(-2)).toEqual(["--permission-mode", mode]);
      expect(args).toContain("--resume");
      expect(args[args.indexOf("--model") + 1]).toBe("fixture-model");
      const pid = (agent as unknown as { lastChild?: { pid?: number } }).lastChild?.pid;
      expect(alive(pid)).toBe(true);
      await expect(agent.stopAndWait(5_000)).resolves.toBe(true);
      expect(alive(pid)).toBe(false);
    });

  for (const [mode, expected] of [
    ["default", ["--sandbox", "read-only"]],
    ["acceptEdits", ["--sandbox", "workspace-write"]],
    ["bypassPermissions", ["--dangerously-bypass-approvals-and-sandbox"]],
  ] as const)
    test(`Codex ${mode}: the turn process really launches with ${expected.join(" ")}`, async () => {
      const cli = mockCli();
      const argsFile = join(cli.dir, `codex-${mode}.args`);
      process.env.CS_MOCK_CLI_ARGS_FILE = argsFile;
      const agent = new CodexRoomAgent({
        process: cli.process,
        command: cli.command,
        cwd: cli.dir,
        permissionMode: mode,
        resumeThreadId: "thread-1",
        model: "fixture-model",
        onEvent: () => undefined,
      });
      agent.start();
      // start() only configures the next turn; no process exists yet.
      expect(agent.isBusy()).toBe(false);
      expect(agent.send("hello")).toBe(true);
      const args = await argsWritten(argsFile);
      expect(args.slice(0, 5)).toEqual([
        "exec",
        "--json",
        "--color",
        "never",
        "--skip-git-repo-check",
      ]);
      expect(args.slice(5, 5 + expected.length)).toEqual([...expected]);
      expect(args.slice(-5)).toEqual(["--model", "fixture-model", "resume", "thread-1", "-"]);
      if (mode !== "bypassPermissions")
        expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
      await expect(agent.stopAndWait(5_000)).resolves.toBe(true);
      expect(agent.isBusy()).toBe(false);
    });
});
