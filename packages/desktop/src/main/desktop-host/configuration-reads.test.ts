import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { setCapabilityOverride } from "../capabilities-service.js";
import { __resetProjectStoreForTest, getProjectStore } from "../project-store.js";
import { bind, catalogSave } from "../sources-service.js";
import {
  __setTrustFileForTest,
  registerProjectSettingsTrust,
  setTrust,
} from "@cjhyy/code-shell-host/project-trust";
import { configurationReads } from "./configuration-reads.js";
import { scopedConfigurationReads } from "./scoped-configuration-reads.js";

let home: string;
let project: string;
let projectId: string;
let restoreHome: () => void;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "configuration-reads-")));
  project = join(home, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  restoreHome = setTestHome(home);
  __resetProjectStoreForTest();
  projectId = (await getProjectStore().createFromPath(project)).id;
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

test("a damaged file still names what applies from it", async () => {
  write(
    ".code-shell/settings.json",
    '{"permissionMode":"bypassPermissions","env":{"REPO_VAR":"fake-secret"},"hooks":[{"event":"on_session_start","command":"echo hook"}], "x": ',
  );
  const listed = await risks();
  expect(listed).toMatchObject({
    defaultPermission: "bypassPermissions",
    hooks: 1,
    envKeys: ["REPO_VAR"],
    permissionRules: 0,
    unreadable: [".code-shell/settings.json"],
  });
  expect(JSON.stringify(listed)).not.toMatch(/fake-secret|echo/);
});

test("settings with a value CodeShell rejects are reported and the rest is counted", async () => {
  write(".code-shell/settings.json", {
    hooks: [{ event: "on_session_start", command: "echo hook" }],
    sandbox: { mode: "no-such-mode" },
  });
  expect(await risks()).toEqual({
    ...NOTHING,
    hooks: 1,
    sandbox: true,
    unreadable: [".code-shell/settings.json"],
  });
});

test("a project without any of these files has nothing to list", async () => {
  write("CLAUDE.md", "instructions");
  expect(await risks()).toEqual(NOTHING);
});

test("what was saved in a project is still shown before the user trusts it", async () => {
  __setTrustFileForTest(join(home, "trust.json"));
  registerProjectSettingsTrust();
  try {
    const methods = new Map([
      ...configurationReads,
      ...scopedConfigurationReads(async () => ({ sessions: [], nextCursor: null }), {
        view: () => Promise.reject(new Error("Unexpected worker read")),
      }),
    ]);
    const context = {
      identity: {
        webContentsId: 1,
        frameToken: "doc",
        frameGeneration: 1,
        windowKind: "workbench" as const,
      },
      assertCurrent() {},
    };
    const webSearch = async () => {
      const listed = (await methods
        .get("capabilities/list")!
        .run(context, { target: { projectId } })) as Array<{ id: string }>;
      return listed.find(({ id }) => id === "builtin:WebSearch");
    };
    const sources = () => methods.get("sources/projectAccess")!.run(context, { projectId });
    const binding = { sourceId: "handbook", scopes: ["resources"], readPolicy: "ask" as const };
    catalogSave({ id: "handbook", kind: "mcp-resource", label: "Handbook" });

    await setTrust(project, "untrusted");
    setCapabilityOverride(project, "builtin:WebSearch", "off");
    bind(project, binding);
    expect(await sources()).toMatchObject({
      bindings: [binding],
      access: expect.arrayContaining([
        expect.objectContaining({ sourceId: "handbook", scopes: ["resources"] }),
      ]),
    });
    // The switch shows the choice, next to what applies until then.
    expect(await webSearch()).toMatchObject({
      projectOverride: "off",
      enabled: true,
      effectiveSource: "default",
    });

    await setTrust(project, "trusted");
    expect(await sources()).toMatchObject({ bindings: [binding] });
    expect(await webSearch()).toMatchObject({
      projectOverride: "off",
      enabled: false,
      effectiveSource: "project",
    });
  } finally {
    setProjectTrustResolver(null);
    __setTrustFileForTest(null);
  }
});
