import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import {
  answering,
  startToolRun,
  type ToolRunOptions,
  workingSandbox,
} from "../../../tests/tool-run.fixture.js";
import { resolveWritePolicy } from "../../automation/write-policy.js";
import { HeadlessApprovalBackend, InteractiveApprovalBackend } from "../permission.js";
import { defaultSandboxTempRoots } from "./index.js";

/** The built-in tools that run what the model wrote, each running one shell command. */
const RUN: Record<string, (command: string) => Record<string, unknown>> = {
  Bash: (command) => ({ command }),
  REPL: (command) => ({
    language: "javascript",
    code: `console.log(require("child_process").execSync(${JSON.stringify(command)}).toString())`,
  }),
  PowerShell: (command) => ({ command }),
};
const TOOLS = Object.keys(RUN);

const mode = workingSandbox();
let fixture = "";
let project = "";
let originalPath: string | undefined;
let server: Server | undefined;

beforeEach(() => {
  // Temporary folders are writable in the sandbox, and CI keeps its test home in /tmp.
  const home = realpathSync(homedir());
  const temporary = defaultSandboxTempRoots().some((root) => home.startsWith(root + sep));
  const parent = temporary ? realpathSync(process.cwd()) : home;
  fixture = mkdtempSync(join(parent, ".codeshell-sandbox tools-"));
  project = join(fixture, "project");
  for (const name of ["project", "private", "bin"]) mkdirSync(join(fixture, name));
  writeFileSync(join(fixture, "private", "note.txt"), "private words\n");
  // Stands in for PowerShell, which few test machines have: runs its -Command in sh.
  writeFileSync(join(fixture, "bin", "pwsh"), '#!/bin/sh\nexec /bin/sh -c "$4"\n');
  chmodSync(join(fixture, "bin", "pwsh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${join(fixture, "bin")}:${originalPath}`;
  process.env.EXAMPLE_API_KEY = "example key";
});

afterEach(() => {
  process.env.PATH = originalPath;
  delete process.env.EXAMPLE_API_KEY;
  server?.close();
  server = undefined;
  rmSync(fixture, { recursive: true, force: true });
});

describe.skipIf(!mode)("every tool that runs commands stays inside the sandbox", () => {
  /** A command that calls a local server, and the number of calls that arrived. */
  async function localCall() {
    let calls = 0;
    server = createServer((_, response) => {
      calls++;
      response.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
      command: `node -e "require('http').get('${url}').on('error', () => {})"`,
      calls: () => calls,
    };
  }

  test.each(TOOLS)("%s", async (tool) => {
    const run = await startToolRun({
      cwd: project,
      permissionMode: "bypassPermissions",
      approvalBackend: answering(true).backend,
      sandbox: { mode, network: "deny", deniedReads: [join(fixture, "private")] },
    });
    const call = (command: string) => run.call(tool, RUN[tool]!(command));
    const network = await localCall();

    const inside = await call(`echo new > '${join(project, "inside.txt")}'`);
    expect(existsSync(join(project, "inside.txt"))).toBe(true);

    const outside = await call(`echo new > '${join(fixture, "outside.txt")}'`);
    expect(existsSync(join(fixture, "outside.txt"))).toBe(false);
    expect(outside.error ?? outside.result).toContain(`[sandbox:${mode}]`);

    const read = await call(`cat '${join(fixture, "private", "note.txt")}'`);
    expect(read.error ?? read.result).not.toContain("private words");

    const env = await call('echo "key: $EXAMPLE_API_KEY"');
    expect(env.result?.trim()).toBe("key:");

    await call(network.command);
    expect(network.calls()).toBe(0);
    expect(inside.sandbox).toEqual({ backend: mode!, network: "deny" });
  });

  test("the commands of these tests do reach out without a sandbox", async () => {
    const run = await startToolRun({
      cwd: project,
      permissionMode: "bypassPermissions",
      approvalBackend: answering(true).backend,
    });
    const network = await localCall();
    for (const tool of TOOLS) {
      await run.call(tool, RUN[tool]!(`echo new > '${join(fixture, tool)}'`));
      expect([tool, existsSync(join(fixture, tool))]).toEqual([tool, true]);
      await run.call(tool, RUN[tool]!(network.command));
    }
    expect(network.calls()).toBe(TOOLS.length);
  });
});

describe.skipIf(process.platform === "win32")("a computer that has no sandbox", () => {
  /** Starts a run as on a system that no sandbox backend supports. */
  async function startWithoutSandbox(options: Omit<ToolRunOptions, "cwd">) {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "freebsd" });
    try {
      return await startToolRun({ cwd: project, ...options });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  }
  const create = (tool: string) => RUN[tool]!(`touch '${join(project, tool)}'`);
  const created = () => TOOLS.filter((tool) => existsSync(join(project, tool)));

  test("full access asks before running a command unprotected", async () => {
    const { asked, backend } = answering(false);
    const run = await startWithoutSandbox({
      permissionMode: "bypassPermissions",
      approvalBackend: backend,
      sandbox: { mode: "auto" },
    });
    for (const tool of TOOLS) {
      const result = await run.call(tool, create(tool));
      expect(result.isError).toBe(true);
    }
    expect(created()).toEqual([]);
    expect(asked.map((request) => request.toolName)).toEqual(TOOLS);
    for (const request of asked) expect(request.description).toContain("without the sandbox");

    // Looking around needs no protection.
    expect((await run.call("Bash", { command: "ls" })).isError).toBeFalsy();
    expect(asked).toHaveLength(TOOLS.length);
  });

  test("the command runs once the user agrees", async () => {
    const run = await startWithoutSandbox({
      permissionMode: "bypassPermissions",
      approvalBackend: answering(true).backend,
      sandbox: { mode: "auto" },
    });
    for (const tool of TOOLS) await run.call(tool, create(tool));
    expect(created()).toEqual(TOOLS);
  });

  test("a remembered answer covers the next command", async () => {
    const asked: string[] = [];
    const backend = new InteractiveApprovalBackend();
    backend.setPromptFn(async ({ toolName }) => {
      asked.push(toolName);
      return { approved: true, always: true };
    });
    const run = await startWithoutSandbox({
      permissionMode: "bypassPermissions",
      approvalBackend: backend,
      sandbox: { mode: "auto" },
      context: { sessionId: "remembers" },
    });
    for (const tool of [...TOOLS, ...TOOLS]) await run.call(tool, create(tool));
    expect(asked).toEqual(TOOLS);
  });

  test("a run that nobody watches does not answer for the user", async () => {
    const full = resolveWritePolicy("full");
    for (const options of [
      { ...full, hostSandbox: full.sandboxMode },
      {
        permissionMode: "bypassPermissions" as const,
        approvalBackend: new HeadlessApprovalBackend("approve-all"),
      },
    ]) {
      const run = await startWithoutSandbox({ ...options, sandbox: { mode: "auto" } });
      for (const tool of TOOLS) {
        const result = await run.call(tool, create(tool));
        expect(result.error).toContain("sandbox");
      }
      expect(created()).toEqual([]);
    }
  });

  test("a sandbox that only the host would like is not missed", async () => {
    const full = resolveWritePolicy("full");
    const run = await startWithoutSandbox({ ...full, hostSandbox: full.sandboxMode });
    for (const tool of TOOLS) await run.call(tool, create(tool));
    expect(created()).toEqual(TOOLS);
  });
});
