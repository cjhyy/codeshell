import { afterEach, describe, expect, test } from "bun:test";
import {
  statSync,
  symlinkSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandContext } from "../registry.js";
import {
  CONTEXT_CANARY,
  PUBLIC_PROMPT,
  PUBLIC_ANSWER,
  contextPrivacySession,
} from "../../../../../../tests/helpers/context-privacy.js";
import { getCurrentVersion } from "@cjhyy/code-shell-core/internal";
import { coreCommands } from "./core-commands.js";

const tempDirs: string[] = [];

function makeProjectSettings(settings: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-config-command-"));
  tempDirs.push(dir);
  const settingsDir = join(dir, ".code-shell");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(join(settingsDir, "settings.json"), JSON.stringify(settings), "utf-8");
  return dir;
}

function makeCtx(cwd: string): { ctx: CommandContext; statuses: string[] } {
  const statuses: string[] = [];
  const ctx = {
    cwd,
    addStatus: (msg: string) => statuses.push(msg),
  } as unknown as CommandContext;
  return { ctx, statuses };
}

function configCommand() {
  const cmd = coreCommands.find((entry) => entry.name === "/config");
  if (!cmd) throw new Error("missing /config command");
  return cmd;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("/version reports the installed CLI independent of the open project", async () => {
  const cwd = makeProjectSettings({});
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: "1.2.3-project" }));
  const { ctx, statuses } = makeCtx(cwd);
  await coreCommands.find((entry) => entry.name === "/version")!.execute("", ctx);
  expect(statuses).toEqual([`code-shell v${getCurrentVersion()}`]);
});

describe("/config command", () => {
  test("redacts saved secrets from show output", async () => {
    const cwd = makeProjectSettings({
      credentials: [{ id: "openai", catalogId: "openai", apiKey: "sk-project-secret" }],
      providers: {
        openai: { apiKey: "legacy-provider-secret" },
      },
      search: {
        provider: "serper",
        apiKey: "search-secret",
      },
      env: {
        OPENAI_API_KEY: "sk-env-secret",
        GITHUB_TOKEN: "ghp-secret",
        keyboardShortcut: "ctrl+k",
        keymap: "vim",
      },
      mcpServers: {
        browser: {
          headers: { "X-Api-Key": "header-secret" },
          authToken: "auth-token-secret",
          accessToken: "access-token-secret",
          refreshToken: "refresh-token-secret",
          clientSecret: "client-secret",
        },
      },
    });
    const { ctx, statuses } = makeCtx(cwd);

    await configCommand().execute("show", ctx);

    const output = statuses.join("\n");
    expect(output).not.toContain("sk-project-secret");
    expect(output).not.toContain("legacy-provider-secret");
    expect(output).not.toContain("search-secret");
    expect(output).not.toContain("sk-env-secret");
    expect(output).not.toContain("ghp-secret");
    expect(output).not.toContain("header-secret");
    expect(output).not.toContain("auth-token-secret");
    expect(output).not.toContain("access-token-secret");
    expect(output).not.toContain("refresh-token-secret");
    expect(output).not.toContain("client-secret");
    expect(output).toContain('"keyboardShortcut": "ctrl+k"');
    expect(output).toContain('"keymap": "vim"');
    expect(output).toContain("[REDACTED]");
  });

  test("redacts saved secrets from get output", async () => {
    const cwd = makeProjectSettings({
      credentials: [{ id: "openai", catalogId: "openai", apiKey: "sk-project-secret" }],
    });
    const { ctx, statuses } = makeCtx(cwd);

    await configCommand().execute("get credentials.0.apiKey", ctx);

    expect(statuses.join("\n")).toBe('credentials.0.apiKey = "[REDACTED]"');
  });

  test("redacts secret-shaped get keys", async () => {
    const cwd = makeProjectSettings({
      env: {
        OPENAI_API_KEY: "sk-env-secret",
      },
      mcpServers: {
        github: {
          env: { GITHUB_TOKEN: "ghp-secret" },
          headers: { Authorization: "Bearer secret" },
        },
      },
    });
    const { ctx, statuses } = makeCtx(cwd);

    await configCommand().execute("get env.OPENAI_API_KEY", ctx);
    await configCommand().execute("get mcpServers.github.env.GITHUB_TOKEN", ctx);
    await configCommand().execute("get mcpServers.github.headers.Authorization", ctx);

    expect(statuses).toEqual([
      'env.OPENAI_API_KEY = "[REDACTED]"',
      'mcpServers.github.env.GITHUB_TOKEN = "[REDACTED]"',
      'mcpServers.github.headers.Authorization = "[REDACTED]"',
    ]);
  });
});

describe("/export local context privacy", () => {
  function fixture(id = "sample") {
    const cwd = mkdtempSync(join(tmpdir(), "tui-fresh-export-"));
    tempDirs.push(cwd);
    const { ctx, statuses } = makeCtx(cwd);
    ctx.sessionId = id;
    ctx.client = {
      query: async () => ({
        data: {
          transcript: [
            {
              type: "message",
              data: {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "part", content: "x".repeat(3000) }],
              },
            },
          ],
        },
      }),
    } as unknown as CommandContext["client"];
    const cmd = coreCommands.find((entry) => entry.name === "/export")!;
    return { cwd, statuses, run: (format: string) => cmd.execute(format, ctx) };
  }

  test.each(["md", "json"])(
    "%s leaves an earlier file intact and names a fresh export",
    async (ext) => {
      const { cwd, run, statuses } = fixture();
      const old = join(cwd, "session-sample." + ext);
      writeFileSync(old, "saved by user");
      await run(ext);
      expect(readFileSync(old, "utf8")).toBe("saved by user");
      const fresh = readdirSync(cwd).filter(
        (name) => name.endsWith("." + ext) && join(cwd, name) !== old,
      );
      expect(fresh).toHaveLength(1);
      expect(statuses.at(-1)).toContain(fresh[0]!);
      if (process.platform !== "win32") expect(statSync(join(cwd, fresh[0]!)).mode & 0o077).toBe(0);
    },
  );

  test("a fresh Markdown export keeps its own attachments and links", async () => {
    const { cwd, run } = fixture();
    const old = join(cwd, "session-sample-attachments");
    mkdirSync(old);
    const path = join(old, "t1-i1-part.txt");
    writeFileSync(path, "old");
    await run("md");
    expect(readFileSync(path, "utf8")).toBe("old");
    const md = readdirSync(cwd).find((name) => name.endsWith(".md"))!;
    const rel = readFileSync(join(cwd, md), "utf8").match(/\]\(\.\/([^)]+)\)/)?.[1];
    if (!rel) throw Error("missing attachment link");
    expect(readFileSync(join(cwd, rel), "utf8")).toBe("x".repeat(3000));
    if (process.platform !== "win32") expect(statSync(join(cwd, rel)).mode & 0o077).toBe(0);
  });

  test.skipIf(process.platform === "win32")("never follows an occupied symbolic link", async () => {
    const { cwd, run } = fixture();
    const original = join(cwd, "notes");
    writeFileSync(original, "keep");
    symlinkSync(original, join(cwd, "session-sample.json"));
    await run("json");
    expect(readFileSync(original, "utf8")).toBe("keep");
  });

  test("refuses an invalid session id for both formats", async () => {
    const { cwd, run, statuses } = fixture("two words");
    await run("json");
    await run("md");
    expect(statuses.every((s) => s.includes("Export failed"))).toBe(true);
    expect(readdirSync(cwd)).toEqual([]);
  });

  test.each(["json", "md"])(
    "%s excludes local context even from an unfiltered client",
    async (format) => {
      const cwd = mkdtempSync(join(tmpdir(), "tui-context-export-"));
      tempDirs.push(cwd);
      const { bundle } = contextPrivacySession(join(cwd, "sessions"), cwd);
      const { ctx, statuses } = makeCtx(cwd);
      ctx.sessionId = bundle.state.sessionId;
      ctx.client = {
        query: async () => ({
          data: { state: bundle.state, transcript: bundle.transcript.getEvents() },
        }),
      } as unknown as CommandContext["client"];
      const command = coreCommands.find((entry) => entry.name === "/export")!;
      await command.execute(format, ctx);
      expect(statuses.join("\n")).toContain("Exported");
      const output = readFileSync(join(cwd, `session-${ctx.sessionId}.${format}`), "utf8");
      expect(output).not.toContain(CONTEXT_CANARY);
      expect(output).toContain(PUBLIC_PROMPT);
      expect(output).toContain(PUBLIC_ANSWER);
      expect(JSON.stringify(bundle.transcript.toMessages())).toContain(`${CONTEXT_CANARY}:rewrite`);
    },
  );
});

describe("conversation commands", () => {
  const command = (name: string) => coreCommands.find((entry) => entry.name === name)!;
  const saved = [
    { sessionId: "tui-main", preview: "compare it with 2b1f" },
    { sessionId: "tui-other", preview: "plan the garden" },
    { sessionId: "2b1f-abc", preview: "count the birds" },
  ];

  function conversation() {
    const queries: unknown[][] = [];
    const { ctx, statuses } = makeCtx("/work/here");
    ctx.sessionId = "tui-main";
    ctx.setSessionId = (sessionId) => {
      ctx.sessionId = sessionId;
    };
    ctx.client = {
      query: async (...query: unknown[]) => {
        queries.push(query);
        if (query[0] === "compact") return { data: { before: 90, after: 30 } };
        if (query[0] === "sessions") return { data: saved };
        const cwd = query[1] === "tui-other" ? "/work/there" : "/work/here";
        return { data: { state: { cwd, turnCount: 3 }, transcript: [] } };
      },
    } as unknown as CommandContext["client"];
    return { ctx, statuses, queries };
  }

  test("/compact compacts the conversation on screen", async () => {
    const { ctx, statuses, queries } = conversation();
    await command("/compact").execute("", ctx);
    expect(queries).toEqual([["compact", "tui-main"]]);
    expect(statuses.at(-1)).toContain("Compacted: 90 → 30 tokens");
  });

  test.each([
    ["an id that starts with a row number", "2b1f-abc", "2b1f-abc"],
    ["the start of an id", "2b1f-", "2b1f-abc"],
    ["a row number", "2", "tui-other"],
    ["words of the conversation", "garden", "tui-other"],
    ["an id that is not listed", "3-not-listed", "3-not-listed"],
  ])("/resume finds %s", async (_name, input, sessionId) => {
    const { ctx } = conversation();
    await command("/resume").execute(input, ctx);
    expect(ctx.sessionId).toBe(sessionId);
  });

  test("/resume names the directory of a conversation from another project", async () => {
    const { ctx, statuses } = conversation();
    await command("/resume").execute("2b1f-abc", ctx);
    expect(statuses.at(-1)).not.toContain("/work");
    await command("/resume").execute("tui-other", ctx);
    expect(statuses.at(-1)).toContain("in /work/there");
  });

  test("/resume shows the model that answered each turn, and none for older turns", async () => {
    const { ctx } = conversation();
    const say = (role: string, content: string) => ({ type: "message", data: { role, content } });
    const model = (id: string, effort?: string) => ({ type: "turn_model", data: { id, effort } });
    const transcript = [
      say("user", "old"),
      say("assistant", "a"),
      say("user", "first"),
      model("asked", "high"),
      model("answered", "high"),
      say("assistant", "b"),
      say("user", "second"),
      model("external"),
      say("assistant", "c"),
    ];
    ctx.client = {
      query: async (kind: string) =>
        kind === "sessions" ? { data: saved } : { data: { state: { turnCount: 3 }, transcript } },
    } as unknown as CommandContext["client"];
    let shown: (string | undefined)[] = [];
    ctx.loadChatEntries = (entries) => {
      shown = entries.map((entry) => entry.text);
    };
    await command("/resume").execute("2b1f-abc", ctx);
    expect(shown).toEqual(["old", "a", "first", "b", "answered · high", "second", "c", "external"]);
  });

  test("/session list tells the conversations apart", async () => {
    const { ctx, statuses } = conversation();
    await command("/session").execute("list", ctx);
    expect(statuses.at(-1)).toContain("plan the garden");
    expect(statuses.at(-1)).toContain("count the birds");
  });
});

test("/config reads user settings with project precedence and reports an overridden write", async () => {
  const home = makeProjectSettings({ output: { format: "json" } });
  const previous = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(home, ".code-shell");
  try {
    const cwd = makeProjectSettings({});
    const { ctx, statuses } = makeCtx(cwd);
    await configCommand().execute("get output.format", ctx);
    expect(statuses.pop()).toBe('output.format = "json"');
    await configCommand().execute("show", ctx);
    expect(JSON.parse(statuses.pop()!).output.format).toBe("json");
    writeFileSync(
      join(cwd, ".code-shell/settings.json"),
      JSON.stringify({ output: { format: "text" } }),
    );
    const { SettingsManager } = await import("@cjhyy/code-shell-core");
    const manager = new SettingsManager(cwd, "full");
    ctx.client = {
      async query(_type: string, key: string, value: unknown) {
        manager.saveUserSetting(key, value);
        return { type: "config_set", data: { key, value } };
      },
      async configure() {
        return { ok: true };
      },
    } as unknown as CommandContext["client"];
    await configCommand().execute("set output.format jsonl", ctx);
    expect(statuses.pop()).toContain('effective value: "text"');
    expect(
      JSON.parse(readFileSync(join(home, ".code-shell/settings.json"), "utf8")).output.format,
    ).toBe("jsonl");
  } finally {
    if (previous === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previous;
  }
});
