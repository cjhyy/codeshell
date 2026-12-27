import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { __resetProjectStoreForTest, getProjectStore } from "../project-store.js";
import { configurationReads } from "./configuration-reads.js";

let home: string;
let project: string;
let restoreHome: () => void;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "configuration-reads-")));
  project = join(home, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  restoreHome = setTestHome(home);
  __resetProjectStoreForTest();
  await getProjectStore().createFromPath(project);
});

afterEach(() => {
  __resetProjectStoreForTest();
  restoreHome();
  rmSync(home, { recursive: true, force: true });
});

function write(file: string, content: unknown): void {
  const target = join(project, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
}

/** What the trust question is told about the project. */
const risks = () =>
  new Map(configurationReads)
    .get("projects/trustRisks")!
    .run({} as never, { path: project }) as Promise<Record<string, unknown>>;

const NOTHING = {
  permissionRules: 0,
  hooks: 0,
  setupScripts: false,
  mcpServers: [],
  envKeys: [],
  credentialEnvKeys: [],
  credentialsWithoutAsking: false,
  modelConnections: [],
  sandbox: false,
  capabilities: [],
  panels: [],
  otherSettings: [],
  agents: [],
  unreadable: [],
};

test("the trust question lists everything trust would switch on, as it is merged", async () => {
  write(".code-shell/settings.json", {
    permissionMode: "bypass",
    permissions: { rules: [{ tool: "Bash", decision: "allow" }] },
    hooks: [{ event: "on_session_start", command: "echo first-hook" }],
    mcpServers: { shared: { command: "shared-server" } },
    env: { SHARED_FLAG: "shared-value" },
    localEnvironment: { setupScripts: { default: "echo setup-script" }, env: { TREE_FLAG: "1" } },
    modelConnections: [
      { id: "team-model", catalogId: "team", tag: "text", model: "m", baseUrl: "https://m.test" },
    ],
    sandbox: { mode: "off" },
    credentialUse: { autoApprove: true },
    capabilityOverrides: { plugins: { "team-plugin": "on" }, skills: { "house-style": "off" } },
    panelAppBindings: ["team-panel"],
    search: { provider: "searxng", baseUrl: "https://search.test" },
    memories: { autoExtract: false },
  });
  // Empty objects in the later file leave the earlier one in force.
  write(".code-shell/settings.local.json", {
    permissions: {},
    env: {},
    hooks: [{ event: "on_agent_start", command: "echo second-hook" }],
    mcpServers: { local: { url: "https://mcp.test" } },
  });
  write(".code-shell/credentials.json", {
    version: 1,
    credentials: [
      { id: "t", type: "token", label: "t", secret: "fake-secret", exposeAsEnv: "TEAM_TOKEN" },
    ],
  });

  const listed = await risks();
  expect(listed).toEqual({
    ...NOTHING,
    defaultPermission: "bypass",
    permissionRules: 1,
    hooks: 2,
    setupScripts: true,
    mcpServers: ["shared", "local"],
    envKeys: ["TREE_FLAG", "SHARED_FLAG"],
    credentialEnvKeys: ["TEAM_TOKEN"],
    credentialsWithoutAsking: true,
    modelConnections: ["team-model"],
    sandbox: true,
    capabilities: ["house-style", "team-plugin"],
    panels: ["team-panel"],
    // Asking for fewer automatic memories applies without trust, so it is not listed.
    otherSettings: ["search"],
  });
  // Names and counts only.
  expect(JSON.stringify(listed)).not.toMatch(/fake-secret|shared-value|echo|shared-server|https:/);
});

test("a setting without a line of its own is named, also when it only clears the user's", async () => {
  write(".code-shell/settings.json", {
    hooks: null,
    disabledPlugins: [],
    futureSetting: { anything: true },
  });
  expect(await risks()).toEqual({
    ...NOTHING,
    otherSettings: ["hooks", "disabledPlugins", "futureSetting"],
  });
});

test("the trust question names what the project carries for Claude Code and Codex", async () => {
  const command = { type: "command", command: "echo agent-hook" };
  write(".claude/settings.json", {
    $schema: "https://schema.test",
    hooks: { SessionStart: [{ hooks: [command, command] }] },
    apiKeyHelper: "echo fake-secret",
    permissions: { allow: ["Bash(ls:*)"] },
  });
  write(".claude/settings.local.json", {
    hooks: { Stop: [{ matcher: "", hooks: [command] }] },
    statusLine: command,
  });
  write(".mcp.json", { mcpServers: { "repo-tools": { command: "repo-server" } } });
  write(
    ".codex/config.toml",
    [
      'model = "team-model"',
      'notify = ["notify-command"]',
      "[mcp_servers.repo]",
      'command = "repo-server"',
      "[[hooks.PreToolUse]]",
      'hooks = [{ type = "command", command = "echo agent-hook" }]',
    ].join("\n"),
  );

  const listed = await risks();
  expect(listed).toEqual({
    ...NOTHING,
    agents: [
      {
        agent: "claude-code",
        hooks: 3,
        mcpServers: ["repo-tools"],
        commands: ["apiKeyHelper", "statusLine"],
        otherSettings: ["permissions"],
      },
      {
        agent: "codex",
        hooks: 1,
        mcpServers: ["repo"],
        commands: ["notify"],
        otherSettings: ["model"],
      },
    ],
  });
  expect(JSON.stringify(listed)).not.toMatch(/fake-secret|echo|repo-server|notify-command|https:/);
});

test("the trust question names the files it cannot read", async () => {
  write(".code-shell/settings.json", "{ not json");
  write("elsewhere.json", { hooks: [] });
  symlinkSync(join(project, "elsewhere.json"), join(project, ".code-shell", "settings.local.json"));
  write(".code-shell/credentials.json", "{ not json");
  write(".claude/settings.json", "{ not json");
  write(".mcp.json", "[]");
  write(".codex/config.toml", "not toml");
  expect(await risks()).toEqual({
    ...NOTHING,
    unreadable: [
      ".code-shell/settings.json",
      ".code-shell/settings.local.json",
      ".code-shell/credentials.json",
      ".claude/settings.json",
      ".mcp.json",
      ".codex/config.toml",
    ],
  });
});

test("settings with a value CodeShell rejects are reported and still named", async () => {
  write(".code-shell/settings.json", {
    hooks: [{ event: "on_session_start", command: "echo hook" }],
    sandbox: { mode: "no-such-mode" },
  });
  expect(await risks()).toEqual({
    ...NOTHING,
    sandbox: true,
    otherSettings: ["hooks"],
    unreadable: [".code-shell/settings.json"],
  });
});

test("a project without any of these files has nothing to list", async () => {
  write("CLAUDE.md", "instructions");
  expect(await risks()).toEqual(NOTHING);
});
