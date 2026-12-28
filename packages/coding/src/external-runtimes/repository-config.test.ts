import { execFileSync } from "node:child_process";
import { claudeRepositoryArgs, codexRepositoryArgs } from "./shared/repository-config.js";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { claudeAdapter, codexAdapter } from "../cc-orchestrator/agent-adapter.js";
import { runAgentOnce } from "../cc-orchestrator/external-agent-driver.js";
import { startExternalRuntimeSession } from "./session-factory.js";

const roots: string[] = [];
const original = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
afterEach(() => {
  setProjectTrustResolver(null);
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

// Record only configuration selection. No bridge addresses, arguments or secrets.
function fixture(remembered: boolean) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cs-provider-settings-")));
  roots.push(dir);
  const cwd = join(dir, process.platform === "win32" ? "workspace 中文" : 'workspace "docs" 中文');
  mkdirSync(cwd);
  mkdirSync(join(cwd, ".git"));
  const command = join(dir, "engine.mjs");
  const marker = join(dir, "result");
  process.env.CODEX_HOME = dir;
  process.env.CLAUDE_CONFIG_DIR = dir;
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({
    projects: { [cwd]: { hasTrustDialogAccepted: remembered } },
  }));
  writeFileSync(join(dir, "config.toml"), remembered ?
    `[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n` : "");
  writeFileSync(command, `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const project = args.find((s) => s.startsWith("projects="));
const missing = args.indexOf("--setting-sources");
writeFileSync(${JSON.stringify(marker)}, project ?? (missing < 0 ? "" : args[missing + 1]));
const send = (row) => console.log(JSON.stringify(row));
if (args.includes("app-server")) {
  createInterface({input: process.stdin}).on("line", (line) => {
    const { method, id } = JSON.parse(line);
    if (id == null) return;
    send({ id, result: method === "thread/start" ? {thread: {id:"thread"}} : {userAgent: "fixture"} });
  });
} else if (args.includes("exec")) {
  send({type:"thread.started",thread_id:"thread"});
  send({type:"turn.completed"});
} else {
  send({type:"result",subtype:"success",is_error:false,result:"ok",session_id:"fixture"});
}
`, { mode: 0o755 });
  return { command, marker, cwd };
}

for (const kind of ["claude-code", "codex"] as const) {
  for (const [label, decision, remembered, allowed] of [
    ["trusted", true, false, true],
    ["view only", false, true, false],
    ["previously trusted by the provider", undefined, true, true],
    ["undecided", undefined, false, false],
  ] as const) {
    for (const route of ["session", "delegation"]) {
      test(`${kind} ${route} follows project settings for ${label}`, async () => {
        const { command, marker, cwd } = fixture(remembered);
        setProjectTrustResolver(() => decision);
        if (route === "delegation") {
          await runAgentOnce(kind === "codex" ? codexAdapter : claudeAdapter, {
            cwd, command, prompt: "fixture", permissionMode: "default",
          });
        } else {
          const session = await startExternalRuntimeSession({
            kind, cwd, businessSessionId: "session-settings", permissionMode: "default",
            presetRules: [], projectTrusted: decision === true, planMode: false,
            visibility: { cwd, hasGoal: false, host: "desktop", isSubAgent: false },
            registry: new ToolRegistry({ builtinTools: ["Panel"] }),
            ...(kind === "codex" ? { codexClient: { command, args: ["app-server"] } } : { claudeCommand: command }),
          });
          try {
            if (kind === "claude-code") await (await session.send({ text: "fixture" })).done;
          } finally {
            await session.close();
          }
        }
        const selected = readFileSync(marker, "utf8");
        if (allowed) expect(selected).toBe("");
        else if (kind === "codex") expect(selected).toContain(`${JSON.stringify(cwd)}={trust_level="untrusted"}`);
        else expect(selected).toBe("user");
      });
    }
  }
}

test("a linked checkout and a symlinked subfolder follow the main project decision", () => {
  const { cwd: main } = fixture(true);
  const parent = join(main, "..");
  const checkout = join(parent, "linked");
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
  git("init", "--quiet");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base", "--allow-empty");
  git("worktree", "add", "--quiet", "--detach", checkout);
  const sub = join(checkout, "sub");
  const alias = join(parent, "alias");
  mkdirSync(sub);
  symlinkSync(sub, alias, "dir");
  const launch = { cwd: alias, projectFolders: [main] };
  let decision: boolean | undefined;
  setProjectTrustResolver((dir) => dir === main ? decision : undefined);
  // With no host decision, the providers remember the main repository.
  expect(claudeRepositoryArgs(launch)).toEqual([]);
  expect(codexRepositoryArgs(launch)).toEqual([]);
  decision = false;
  expect(claudeRepositoryArgs(launch)).toEqual(["--setting-sources", "user"]);
  for (const dir of [sub, checkout]) {
    expect(codexRepositoryArgs(launch)[1]).toContain(JSON.stringify(dir));
  }
  decision = true;
  expect(codexRepositoryArgs(launch)).toEqual([]);
  expect(claudeRepositoryArgs(launch)).toEqual([]);
  // The nested repository is outside the main checkout's trust scope.
  mkdirSync(join(sub, ".git"));
  expect(claudeRepositoryArgs(launch)).toContain("user");
  expect(codexRepositoryArgs(launch)[1]).toContain(JSON.stringify(sub));
});

test("a failed Host decision cannot be replaced with remembered permission", () => {
  const { cwd } = fixture(true);
  setProjectTrustResolver(() => { throw new Error("trust file unavailable"); });
  expect(claudeRepositoryArgs({ cwd })).toContain("user");
  expect(codexRepositoryArgs({ cwd })[1]).toContain(JSON.stringify(cwd));
  setProjectTrustResolver(null);
  expect(claudeRepositoryArgs({ cwd })).toEqual([]);
  expect(codexRepositoryArgs({ cwd })).toEqual([]);
});
