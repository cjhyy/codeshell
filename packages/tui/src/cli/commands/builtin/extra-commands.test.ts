import { setTestHome } from "../../../../../../tests/helpers/test-home.js";
import { stagedPath, withFixedUuid } from "../../../../../../tests/helpers/staged-file-faults.js";
import { afterEach, beforeEach, describe, it, expect, spyOn } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  installReviewedLocalPanelApp,
  invalidateSkillCache,
  previewLocalPanelApp,
} from "@cjhyy/code-shell-core";
import {
  FixtureMarketplace,
  writeVersionedPlugin,
} from "../../../../../core/tests/plugin-marketplace.fixture.js";
import type { CommandContext } from "../registry.js";
import { clearAuthSettingsFile, extraCommands, loginConfigureParams } from "./extra-commands.js";

describe("/skills", () => {
  it("shows a bound Panel package Skill without opening the Panel, respecting disable and binding", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-tui-panel-skills-"));
    const home = join(root, "home");
    const restoreHome = setTestHome(home);
    try {
      const source = join(root, "source");
      const cwd = join(root, "workspace");
      const id = "runtime-fixture";
      for (const dir of [".codeshell-panel", "app", "agent/skills/project-runtime"]) {
        mkdirSync(join(source, dir), { recursive: true });
      }
      mkdirSync(join(cwd, ".code-shell"), { recursive: true });
      writeFileSync(join(source, "app/index.html"), "<body>Fixture</body>");
      writeFileSync(
        join(source, "agent/skills/project-runtime/SKILL.md"),
        "---\nname: project-runtime\ndescription: Operate on project data without opening a Panel\n---\nUse the selected package runtime.\n",
      );
      writeFileSync(
        join(source, ".codeshell-panel/panel.json"),
        JSON.stringify({
          schemaVersion: 2,
          id,
          version: "1.0.0",
          title: { default: "Runtime Fixture" },
          entry: "app/index.html",
          permissions: [],
          agent: { tools: [], skills: ["agent/skills/project-runtime/SKILL.md"] },
        }),
      );
      const input = { kind: "dir" as const, path: source };
      const preview = await previewLocalPanelApp(input);
      const installed = await installReviewedLocalPanelApp(
        input,
        preview.reviewToken,
        "2026-10-13T00:00:00.000Z",
      );
      const statuses: string[] = [];
      const ctx = { cwd, addStatus: (message: string) => statuses.push(message) } as CommandContext;
      const command = extraCommands.find((item) => item.name === "/skills")!;
      invalidateSkillCache();
      await command.execute("", ctx);
      expect(statuses.at(-1)).toContain("No skills found");

      writeFileSync(
        join(cwd, ".code-shell/settings.json"),
        JSON.stringify({
          panelAppBindings: [id],
          panelAppPins: {
            [id]: { version: installed.version, packageDigest: installed.packageDigest },
          },
        }),
      );
      await command.execute("", ctx);
      expect(statuses.at(-1)).toBe(
        "Panel App skills (1):\n  runtime-fixture:project-runtime — Operate on project data without opening a Panel",
      );

      writeFileSync(
        join(home, ".code-shell/settings.json"),
        JSON.stringify({ disabledPanelApps: [id] }),
      );
      await command.execute("", ctx);
      expect(statuses.at(-1)).toContain("No skills found");
    } finally {
      restoreHome();
      invalidateSkillCache();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("/plugin", () => {
  it("reloads the running session after a plugin was installed or removed", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-tui-plugin-"));
    const restoreHome = setTestHome(join(root, "home"));
    try {
      const market = new FixtureMarketplace(join(root, "market"));
      writeVersionedPlugin(join(market.dir, "tool"), "1.0.0");
      await market.publish({ tool: "./tool" });
      const statuses: string[] = [];
      const ctx = {
        cwd: root,
        sessionId: "session",
        addStatus: (message: string) => statuses.push(message),
        client: { configure: async (params: object) => statuses.push(JSON.stringify(params)) },
      } as unknown as CommandContext;
      const command = extraCommands.find((item) => item.name === "/plugin")!;
      const reload = JSON.stringify({ sessionId: "session", reloadSettings: true });

      await command.execute("install tool@shop", ctx);
      expect(statuses).toEqual([reload, expect.stringContaining("Installed tool@shop")]);
      statuses.length = 0;
      await command.execute("uninstall tool@shop", ctx);
      expect(statuses).toEqual([reload, expect.stringContaining("Uninstalled tool@shop")]);
      statuses.length = 0;
      await command.execute("uninstall tool@shop", ctx);
      expect(statuses).toEqual(["tool@shop was not installed"]);
    } finally {
      restoreHome();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("/login", () => {
  it("reloads models and switches the current session to the active/default connection", () => {
    expect(loginConfigureParams("sess-1", "conn-text")).toEqual({
      sessionId: "sess-1",
      reloadModels: true,
      model: "conn-text",
    });
  });
});

describe("/logout", () => {
  it("clears legacy and unified auth/model settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "codeshell-logout-"));
    const file = join(dir, "settings.json");
    writeFileSync(
      file,
      JSON.stringify({
        model: { provider: "openai" },
        models: { a: {} },
        providers: { openai: {} },
        arena: { models: [] },
        activeKey: "a",
        credentials: [{ id: "key", apiKey: "sk-test" }],
        modelConnections: [{ id: "conn", credentialId: "key" }],
        defaults: { text: "conn" },
        mcpServers: { keep: { command: "x" } },
      }),
    );

    const cleared = clearAuthSettingsFile(file);
    expect(cleared.sort()).toEqual([
      "activeKey",
      "arena",
      "credentials",
      "defaults",
      "model",
      "modelConnections",
      "models",
      "providers",
    ]);
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({
      mcpServers: { keep: { command: "x" } },
    });
  });
});

describe("/login and /logout on a settings file that cannot be used", () => {
  const saved = {
    defaults: { text: "conn" },
    modelConnections: [{ id: "conn", credentialId: "key" }],
    credentials: [{ id: "key", apiKey: "old-example-key" }],
    permissions: { deny: ["Bash(rm:*)"] },
  };
  let root: string;
  let file: string;
  let restore: () => void;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-tui-auth-")));
    const restoreHome = setTestHome(root);
    const cwd = spyOn(process, "cwd").mockReturnValue(join(root, "project"));
    restore = () => {
      cwd.mockRestore();
      restoreHome();
      rmSync(root, { recursive: true, force: true });
    };
    file = join(root, ".code-shell", "settings.json");
    mkdirSync(join(root, ".code-shell"));
    writeFileSync(file, JSON.stringify(saved));
  });
  afterEach(() => restore());

  async function run(name: "/login" | "/logout"): Promise<string> {
    const statuses: string[] = [];
    const ctx = {
      addStatus: (message: string) => statuses.push(message),
      client: { configure: async () => ({}) },
    } as unknown as CommandContext;
    const command = extraCommands.find((item) => item.name === name)!;
    await command.execute(name === "/login" ? "new-example-key" : "", ctx);
    return statuses.join("\n");
  }

  async function expectSavedOnceUsable() {
    expect(await run("/login")).toContain("API key saved");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      ...saved,
      credentials: [{ id: "key", apiKey: "new-example-key" }],
    });
    expect(await run("/logout")).toContain("Cleared saved auth");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ permissions: saved.permissions });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  }

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says it could not be opened and leaves it alone",
    async () => {
      chmodSync(file, 0o000);
      try {
        for (const name of ["/login", "/logout"] as const)
          expect(await run(name)).toContain("EACCES");
      } finally {
        chmodSync(file, 0o600);
      }
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
      await expectSavedOnceUsable();
    },
  );

  it("says it is damaged, keeps one copy and leaves it alone", async () => {
    const cut = JSON.stringify(saved).slice(0, -20);
    writeFileSync(file, cut);
    for (const name of ["/login", "/logout"] as const)
      expect(await run(name)).toContain("settings.json is damaged");
    expect(readFileSync(file, "utf8")).toBe(cut);
    const [copy, ...others] = readdirSync(join(root, ".code-shell")).filter((entry) =>
      entry.startsWith("settings.json.corrupt-"),
    );
    expect(others).toEqual([]);
    expect(readFileSync(join(root, ".code-shell", copy!), "utf8")).toBe(cut);
    writeFileSync(file, JSON.stringify(saved));
    await expectSavedOnceUsable();
  });

  it("/logout clears the files it can and names the one it could not", async () => {
    const project = join(root, "project", ".code-shell", "settings.json");
    mkdirSync(join(root, "project", ".code-shell"), { recursive: true });
    writeFileSync(project, "{ damaged");
    const report = await run("/logout");
    expect(report).toContain("Cleared saved auth");
    expect(report).toContain(`${project} is damaged`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ permissions: saved.permissions });
    expect(readFileSync(project, "utf8")).toBe("{ damaged");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "/logout names a read-only project only when it holds a login",
    async () => {
      const project = join(root, "project");
      mkdirSync(join(project, ".code-shell"), { recursive: true });
      const report = async (settings: object) => {
        writeFileSync(join(project, ".code-shell", "settings.json"), JSON.stringify(settings));
        writeFileSync(file, JSON.stringify(saved));
        chmodSync(project, 0o500);
        try {
          return await run("/logout");
        } finally {
          chmodSync(project, 0o700);
        }
      };
      const nothingToClear = await report({ permissions: saved.permissions });
      expect(nothingToClear).toContain("Cleared saved auth");
      expect(nothingToClear).not.toContain("Not cleared");
      expect(await report(saved)).toContain("Not cleared");
    },
  );

  it("keeps the previous settings when the new ones cannot be written", async () => {
    // Nothing can be staged beside the file, as on a full disk.
    writeFileSync(stagedPath(file), "");
    await withFixedUuid(async () => {
      for (const name of ["/login", "/logout"] as const) {
        expect(await run(name)).toContain("EEXIST");
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
      }
    });
    rmSync(stagedPath(file));
    await expectSavedOnceUsable();
  });
});
