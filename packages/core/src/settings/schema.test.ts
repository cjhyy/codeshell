import { describe, it, test, expect } from "bun:test";
import { SettingsSchema } from "./schema.js";
import { isProtectedSettingKey } from "./manager.js";

describe("host session defaults", () => {
  test("keeps an optional opaque model key separate from the native connection default", () => {
    expect(SettingsSchema.parse({}).sessionDefaults).toBeUndefined();
    const settings = SettingsSchema.parse({
      sessionDefaults: { model: "host-runtime/model-choice" },
      defaults: { text: "native-connection" },
    });
    expect(settings.sessionDefaults?.model).toBe("host-runtime/model-choice");
    expect(settings.defaults.text).toBe("native-connection");
  });

  test("bounds model keys without encoding provider policy in Core", () => {
    for (const model of ["", " padded ", "bad\nkey", "\u007f", "x".repeat(513), 1]) {
      expect(SettingsSchema.safeParse({ sessionDefaults: { model } }).success).toBe(false);
    }
    expect(SettingsSchema.safeParse({ sessionDefaults: { model: "x".repeat(512) } }).success).toBe(
      true,
    );
  });
});

describe("MCP startup policy", () => {
  test("preserves bounded per-server settings and plugin overrides", () => {
    const config = SettingsSchema.parse({
      mcpServers: { test: { command: "test", connectTimeoutMs: 90_000, connectRetries: 2 } },
      mcpServerOverrides: { "plugin:test": { connectTimeoutMs: 50_000, connectRetries: 0 } },
    });
    expect(config.mcpServers.test.connectTimeoutMs).toBe(90_000);
    expect(config.mcpServerOverrides["plugin:test"].connectRetries).toBe(0);
  });
  test("rejects unbounded, fractional and negative startup policies", () => {
    for (const policy of [
      { connectTimeoutMs: 0 },
      { connectTimeoutMs: 120_001 },
      { connectTimeoutMs: 1.5 },
      { connectRetries: -1 },
      { connectRetries: 3 },
      { connectRetries: 0.5 },
    ]) {
      expect(
        SettingsSchema.safeParse({ mcpServers: { test: { command: "test", ...policy } } }).success,
      ).toBe(false);
      expect(
        SettingsSchema.safeParse({ mcpServerOverrides: { "plugin:test": policy } }).success,
      ).toBe(false);
    }
  });
});

describe("disabledAgents", () => {
  it("defaults to empty array", () => {
    const parsed = SettingsSchema.parse({});
    expect(parsed.disabledAgents).toEqual([]);
  });
  it("accepts an array of agent names", () => {
    const parsed = SettingsSchema.parse({ disabledAgents: ["explorer", "planner"] });
    expect(parsed.disabledAgents).toEqual(["explorer", "planner"]);
  });
});

describe("Panel App settings", () => {
  test("pins contain only a bounded package identity and cannot be written through generic config", () => {
    const pin = { version: "1.0.0", packageDigest: "a".repeat(64) };
    expect(SettingsSchema.parse({ panelAppPins: { demo: pin } }).panelAppPins.demo).toEqual(pin);
    for (const pins of [
      null,
      { "../escape": pin },
      { demo: { ...pin, installPath: "/tmp/package" } },
      { demo: { ...pin, packageDigest: "latest" } },
    ])
      expect(SettingsSchema.safeParse({ panelAppPins: pins }).success).toBe(false);
    expect(isProtectedSettingKey("panelAppPins")).toBe(true);
    expect(isProtectedSettingKey("panelAppPins.demo.packageDigest")).toBe(true);
  });
  it("defaults to an empty global denylist and no project bindings", () => {
    const parsed = SettingsSchema.parse({});
    expect(parsed.disabledPanelApps).toEqual([]);
    expect(parsed.panelAppBindings).toEqual([]);
    expect(parsed.panelAppOverrides).toEqual({});
  });

  it("keeps explicit Panel App bindings outside agent capability overrides", () => {
    const parsed = SettingsSchema.parse({
      disabledPanelApps: ["design-studio"],
      panelAppBindings: ["design-studio", "quant-lab"],
      panelAppOverrides: { "design-studio": "on", "quant-lab": "off" },
    });
    expect(parsed.disabledPanelApps).toEqual(["design-studio"]);
    expect(parsed.panelAppBindings).toEqual(["design-studio", "quant-lab"]);
    expect(parsed.panelAppOverrides).toEqual({
      "design-studio": "on",
      "quant-lab": "off",
    });
  });
});

describe("capabilityOverrides", () => {
  it("accepts tri-state buckets", () => {
    const parsed = SettingsSchema.parse({
      capabilityOverrides: {
        skills: { "superpowers:brainstorming": "off", helper: "on" },
        plugins: { superpowers: "off" },
        agents: { "my-agent": "on" },
        mcp: { playwright: "off" },
        pet: { "externalSessions.visible.codex": "on" },
      },
    });
    expect(parsed.capabilityOverrides?.skills?.helper).toBe("on");
    expect(parsed.capabilityOverrides?.mcp?.playwright).toBe("off");
    expect(parsed.capabilityOverrides?.pet?.["externalSessions.visible.codex"]).toBe("on");
  });

  it("keeps extension buckets in direct settings and excludes them from portable profiles", () => {
    const extension = { reporting: "on" };
    const parsed = SettingsSchema.parse({
      capabilityOverrides: { "workspace-notices": extension, invalid: { reporting: "maybe" } },
      profile: {
        active: "review",
        overrides: { "workspace-notices": extension, skills: { audit: "on" } },
      },
    });
    expect(parsed.capabilityOverrides?.["workspace-notices"]).toEqual(extension);
    expect(parsed.capabilityOverrides?.invalid).toBeUndefined();
    expect(parsed.profile?.overrides).toEqual({ skills: { audit: "on" } });
  });

  it("absent capabilityOverrides stays undefined (zero-regression)", () => {
    const parsed = SettingsSchema.parse({});
    expect(parsed.capabilityOverrides).toBeUndefined();
  });

  it("rejects unknown override value", () => {
    expect(() =>
      SettingsSchema.parse({ capabilityOverrides: { skills: { a: "maybe" } } }),
    ).toThrow();
  });
});

describe("worktree settings", () => {
  it("defaults branchPrefix to the historical CodeShell prefix", () => {
    const parsed = SettingsSchema.parse({});
    expect(parsed.worktree.branchPrefix).toBe("worktree/");
  });

  it("normalizes a branchPrefix without a trailing slash", () => {
    const parsed = SettingsSchema.parse({ worktree: { branchPrefix: "agent" } });
    expect(parsed.worktree.branchPrefix).toBe("agent/");
  });

  it("rejects unsafe branch prefixes", () => {
    expect(() => SettingsSchema.parse({ worktree: { branchPrefix: "" } })).toThrow();
    expect(() => SettingsSchema.parse({ worktree: { branchPrefix: "../bad" } })).toThrow();
    expect(() => SettingsSchema.parse({ worktree: { branchPrefix: "bad prefix/" } })).toThrow();
  });
});

describe('mcpServers name resilience (regression: settings died on {"23":{no name}})', () => {
  it("backfills name from the record key when the value omits name", () => {
    // Reproduces the real corruption: desktop strips `name` and uses it as the
    // record key, but the schema previously required `name` and crashed on load.
    const parsed = SettingsSchema.parse({
      mcpServers: {
        "23": { transport: "stdio", command: "npx", enabled: false },
      },
    });
    expect(parsed.mcpServers["23"].name).toBe("23");
    expect(parsed.mcpServers["23"].command).toBe("npx");
  });

  it("keeps an explicit name when present", () => {
    const parsed = SettingsSchema.parse({
      mcpServers: { weather: { name: "weather", command: "npx" } },
    });
    expect(parsed.mcpServers.weather.name).toBe("weather");
  });

  it("normalizes a legacy array form into a name-keyed record", () => {
    const parsed = SettingsSchema.parse({
      mcpServers: [
        { name: "a", command: "x" },
        { name: "b", command: "y" },
      ],
    });
    expect(Object.keys(parsed.mcpServers).sort()).toEqual(["a", "b"]);
    expect(parsed.mcpServers.a.command).toBe("x");
  });

  it("preserves credentialRef through validation (binding must survive round-trip)", () => {
    const parsed = SettingsSchema.parse({
      mcpServers: {
        figma: {
          transport: "streamable-http",
          url: "https://x/mcp",
          credentialRef: "my-figma-token",
        },
      },
    });
    expect(parsed.mcpServers.figma.credentialRef).toBe("my-figma-token");
  });
});

describe("mcpServerOverrides (plugin MCP user policy and credentials)", () => {
  it("accepts server/tool policy and env/credential supplement fields", () => {
    const parsed = SettingsSchema.parse({
      mcpServers: { fixture: { command: "fixture", required: true } },
      mcpServerOverrides: {
        "gh:server": {
          enabled: false,
          required: true,
          allowedTools: ["search", "read"],
          disabledTools: ["delete"],
          envVars: ["GITHUB_TOKEN"],
          env: { A: "b" },
          credentialRef: "c",
        },
      },
    });
    expect(parsed.mcpServers.fixture.required).toBe(true);
    expect(parsed.mcpServerOverrides["gh:server"].enabled).toBe(false);
    expect(parsed.mcpServerOverrides["gh:server"].required).toBe(true);
    expect(parsed.mcpServerOverrides["gh:server"].allowedTools).toEqual(["search", "read"]);
    expect(parsed.mcpServerOverrides["gh:server"].disabledTools).toEqual(["delete"]);
    expect(parsed.mcpServerOverrides["gh:server"].envVars).toEqual(["GITHUB_TOKEN"]);
    expect(parsed.mcpServerOverrides["gh:server"].credentialRef).toBe("c");
  });

  it("REJECTS command/args/url/transport — those are owned by the plugin manifest", () => {
    expect(() =>
      SettingsSchema.parse({ mcpServerOverrides: { "gh:server": { command: "evil" } } }),
    ).toThrow();
    expect(() =>
      SettingsSchema.parse({ mcpServerOverrides: { "gh:server": { url: "http://evil" } } }),
    ).toThrow();
  });

  it("defaults to an empty record when absent", () => {
    expect(SettingsSchema.parse({}).mcpServerOverrides).toEqual({});
  });

  it("bounds MCP tool policy names and list length", () => {
    expect(() =>
      SettingsSchema.parse({
        mcpServerOverrides: { "gh:server": { allowedTools: [""] } },
      }),
    ).toThrow();
    expect(() =>
      SettingsSchema.parse({
        mcpServerOverrides: {
          "gh:server": {
            disabledTools: Array.from({ length: 257 }, (_, index) => `tool-${index}`),
          },
        },
      }),
    ).toThrow();
  });
});

test("externalAgents accepts settings keyed by the runtime ID without remapping old keys", () => {
  const claude = {
    command: "/fixture/claude",
    trustedWorkspaces: ["/fixture"],
    defaultMode: "safe",
  };
  const codex = { command: "/fixture/codex", args: ["--fixture"] };
  const orchard = { command: "fixture-orchard", args: ["app-server"] };
  for (const retired of [{}, { claudeCode: "malformed old value", claude: claude }]) {
    const parsed = SettingsSchema.parse({
      externalAgents: { ...retired, "claude-code": claude, codex, orchard },
    });
    expect(parsed.externalAgents).toEqual({ "claude-code": claude, codex, orchard });
  }
  expect(SettingsSchema.parse({ externalAgents: { claudeCode: claude } }).externalAgents).toEqual({});
  expect(() => SettingsSchema.parse({ externalAgents: { orchard: { args: "invalid" } } })).toThrow();
});
