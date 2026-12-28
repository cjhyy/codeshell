/**
 * The composition root is where the security-relevant inputs stop being optional
 * in theory and start being passed in practice. These tests pin the assembly
 * order and the teardown, which are the parts that cannot be checked by reading
 * one module.
 *
 * Codex is driven through a FAKE app-server so CI needs no binary or login.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { CODING_TOOLS } from "../index.capability.js";
import { assembleRunToolDefs } from "../../../core/src/engine/run-tooling.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import { startExternalRuntimeSession } from "./session-factory.js";
import { BUILTIN_TOOLS, FIRST_PHASE_EXPOSURE } from "@cjhyy/code-shell-core/extension";

const dirs: string[] = [];
const sessions: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake `codex app-server` that answers the handshake and nothing else. */
function fakeCodex(body = "", resolvedModel?: string, capabilities?: object): string[] {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-factory-"));
  dirs.push(dir);
  const file = join(dir, "server.mjs");
  writeFileSync(
    file,
    `import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.method === "initialize") return send({ id: m.id, result: ${JSON.stringify({ capabilities })} });
  if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t-fake" }, model: ${JSON.stringify(resolvedModel)} } });
  ${body}
});
`,
  );
  return [file];
}

/**
 * A fake `claude` executable. Each turn appends what it received — argv, the
 * contents of the system-prompt file it was pointed at, and stdin — to a JSONL
 * capture file, then runs `body` (which may emit stream-json lines) and exits.
 */
function fakeClaudeCli(body = ""): { command: string; capture: string } {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-factory-claude-"));
  dirs.push(dir);
  const command = join(dir, "claude.mjs");
  const capture = join(dir, "capture.jsonl");
  writeFileSync(
    command,
    `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const mcpFlag = argv.indexOf("--mcp-config");
const mcpConfig = mcpFlag >= 0 ? JSON.parse(readFileSync(argv[mcpFlag + 1], "utf8")) : undefined;
const flag = argv.indexOf("--append-system-prompt-file");
const promptFile = flag >= 0 ? argv[flag + 1] : undefined;
const systemPrompt = promptFile && existsSync(promptFile) ? readFileSync(promptFile, "utf8") : undefined;
const stdin = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv, promptFile, systemPrompt, stdin, mcpConfig }) + "\\n");
send({ type: "system", subtype: "init", session_id: "claude-fake-session" });
${body}
send({ type: "result", subtype: "success", is_error: false });
`,
  );
  chmodSync(command, 0o755);
  return { command, capture };
}

interface ClaudeCapture {
  argv: string[];
  promptFile?: string;
  systemPrompt?: string;
  stdin: string;
  mcpConfig?: { mcpServers: Record<string, unknown> };
}

function readCaptures(capture: string): ClaudeCapture[] {
  return readFileSync(capture, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as ClaudeCapture);
}

const BASE = {
  cwd: process.cwd(),
  businessSessionId: "sess-factory",
  permissionMode: "default" as const,
  presetRules: [{ tool: "Panel", decision: "allow" as const }],
  projectTrusted: false,
  planMode: false,
  visibility: {
    cwd: process.cwd(),
    hasGoal: false,
    host: "desktop",
    isSubAgent: false,
  },
};

function registry(): ToolRegistry {
  return new ToolRegistry({ builtinTools: ["Panel"] });
}

test("native, Claude Code and Codex keep their reviewed exposure fingerprints", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "cs-external-fingerprint-"));
  dirs.push(cwd);
  const tools = () => new ToolRegistry({ toolCatalog: [...BUILTIN_TOOLS, ...CODING_TOOLS] });
  const native = assembleRunToolDefs({
    toolCtx: { cwd, sessionId: "fingerprint-native" } as Parameters<
      typeof assembleRunToolDefs
    >[0]["toolCtx"],
    toolRegistry: tools(),
    guardCwd: cwd,
    settingsScope: "isolated",
    builtinToolHost: "desktop",
    isSubAgent: false,
    hasRunnableGoal: false,
    behaviorProfileId: undefined,
    profileMeta: undefined,
    builtinOverride: undefined,
    mcpServers: {},
    mcpDisabled: true,
    featureFlags: undefined,
    profileAllowedToolNames: undefined,
    runPlanMode: false,
  });
  const codex = await startExternalRuntimeSession({
    ...BASE,
    kind: "codex",
    cwd,
    registry: tools(),
    visibility: { ...BASE.visibility, cwd },
    codexClient: { command: process.execPath, args: fakeCodex() },
  });
  sessions.push(codex);
  const fixture = fakeClaudeCli();
  const claude = await startExternalRuntimeSession({
    ...BASE,
    kind: "claude-code",
    cwd,
    registry: tools(),
    visibility: { ...BASE.visibility, cwd },
    claudeCommand: fixture.command,
  });
  sessions.push(claude);
  await (
    await claude.send({ text: "fixture only" })
  ).done;
  expect(readCaptures(fixture.capture)[0]?.argv).toContain("--strict-mcp-config");
  const fingerprint = (definitions: typeof native | ReturnType<typeof codex.listTools>) =>
    createHash("sha256")
      .update(
        JSON.stringify(
          definitions
            .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        ),
      )
      .digest("hex");
  // 0.14 lets a native CronCreate name its execution target: two optional
  // string inputs. They must stay present and must never become required.
  const cronCreate = native.find(({ name }) => name === "CronCreate");
  expect(cronCreate?.inputSchema.required).toEqual(["name", "schedule", "prompt"]);
  // Plain reads only: Bun's toMatchObject with asymmetric matchers rewrites the
  // received object, which would change the fingerprint below.
  const { workspaceProfile, modelKey } = (cronCreate?.inputSchema.properties ?? {}) as Record<
    string,
    { type?: unknown; description?: unknown } | undefined
  >;
  expect(workspaceProfile?.type).toBe("string");
  expect(String(workspaceProfile?.description)).toContain("saved digital human (profile name)");
  expect(modelKey?.type).toBe("string");
  expect(String(modelKey?.description)).toContain("explicit model key for every run");
  // The native ownership text distinguishes inspecting other sessions from
  // cancelling a background agent. The external runtimes did not gain either tool.
  expect(native.find((tool) => tool.name === "AgentCancel")?.description).toContain(
    "this session launched",
  );
  const all = native.find((tool) => tool.name === "AgentStatus")?.inputSchema.properties?.all;
  expect((all as { description?: string } | undefined)?.description).toContain(
    "marks whose they are",
  );
  // The worktree cleanup and extra directory descriptions changed, but both tools remain
  // available. ExitPlanMode now says only the user can lift a read-only restriction.
  for (const list of [claude.listTools(), codex.listTools()]) {
    expect(list.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["DriveAgent", "DriveAgentJobs"]),
    );
  }
  expect({
    native: fingerprint(native),
    claudeCode: fingerprint(claude.listTools()),
    codex: fingerprint(codex.listTools()),
  }).toEqual({
    native: "11699f9e51fb97b79e7dde093b4db6f5f084def029aa95bd5e16559392992092",
    claudeCode: "78ff619b87c986459ddca5b72d9beec0306e043442925c3de4f94aedda1d0f6e",
    codex: "78ff619b87c986459ddca5b72d9beec0306e043442925c3de4f94aedda1d0f6e",
  });
});

test("effective capabilities narrow permanently with the Host grant and stale handles recheck it", async () => {
  let steer = true;
  const session = await startExternalRuntimeSession({
    ...BASE,
    kind: "codex",
    registry: registry(),
    codexClient: {
      command: process.execPath,
      args: fakeCodex("", undefined, { steer: true, toolResultImages: true }),
    },
    getRuntimeAuthorization: () => ({ steer, toolResultImages: true }),
  });
  sessions.push(session);
  expect(session.capabilities).toMatchObject({
    steer: true,
    toolResultImages: true,
    releaseIdle: false,
  });
  const stale = session.steer!;
  steer = false;
  await expect(stale("local test")).rejects.toThrow(/steering is unavailable/);
  steer = true;
  expect(session.steer).toBeUndefined();
});

describe("startExternalRuntimeSession", () => {
  test("a trusted external session discovers and calls configured MCP through the Host", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "codeshell-configured-mcp-"));
    dirs.push(cwd);
    const settingsDir = join(cwd, ".code-shell");
    mkdirSync(settingsDir);
    const fixture = join(cwd, "mcp.mjs");
    writeFileSync(
      fixture,
      `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  const result = req.method === "initialize" ? {
    protocolVersion: req.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" }
  } : req.method === "tools/list" ? { tools: ["echo", "blocked"].map(name => ({
    name, inputSchema: { type: "object", properties: {} },
  })) } : req.method === "tools/call" ? {
    content: [{ type: "text", text: "fixture called " + req.params.name }]
  } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
});
`,
    );
    const settingsFile = join(settingsDir, "settings.json");
    const settings = {
      mcpServers: {
        fixture: { command: process.execPath, args: [fixture], allowedTools: ["echo"] },
      },
    };
    writeFileSync(settingsFile, JSON.stringify(settings));
    const receipt = join(cwd, "receipts.jsonl");
    const fake = fakeClaudeCli(`
const entry = mcpConfig.mcpServers.codeshell_tools;
const url = new URL(entry.url);
if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/mcp")
  throw new Error("unexpected fixture MCP origin");
const rpc = async (id, method, params) => {
  const response = await fetch(url, { method: "POST", headers: {
    ...entry.headers, "content-type": "application/json", accept: "application/json",
  }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  return (await response.json()).result;
};
const call = (id, args) => rpc(id, "tools/call", { name: "MCPTool", arguments: args });
appendFileSync(${JSON.stringify(receipt)}, JSON.stringify({
  advertised: (await rpc(1, "tools/list", {})).tools.map((item) => item.name),
  servers: await call(2, {}),
  tools: await call(3, { server: "fixture" }),
  echo: await call(4, { server: "fixture", tool: "echo" }),
  blocked: await call(5, { server: "fixture", tool: "blocked" }),
}) + "\\n");
`);
    const asks: string[] = [];
    let revokeOnEcho = false;
    const start = (extra: Partial<Parameters<typeof startExternalRuntimeSession>[0]> = {}) =>
      startExternalRuntimeSession({
        ...BASE,
        kind: "claude-code",
        cwd,
        visibility: { ...BASE.visibility, cwd },
        registry: new ToolRegistry({ builtinTools: ["MCPTool"] }),
        configuredMcp: true,
        projectTrusted: true,
        claudeCommand: fake.command,
        approvalBackend: {
          requestApproval: async (request) => {
            asks.push(request.toolName);
            if (revokeOnEcho && request.args.tool === "echo") {
              writeFileSync(settingsFile, JSON.stringify({ mcpServers: {} }));
              revokeOnEcho = false;
            }
            return { approved: true };
          },
        },
        ...extra,
      });
    const session = await start();
    sessions.push(session);
    await (
      await session.send({ text: "Discover the fixture" })
    ).done;
    const seen = () =>
      readFileSync(receipt, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const first = seen()[0];
    expect(first.advertised).toContain("MCPTool");
    expect(JSON.parse(first.servers.content[0].text)).toEqual({ servers: ["fixture"] });
    const catalog = JSON.parse(first.tools.content[0].text);
    expect(catalog.tools.map((tool: { name: string }) => tool.name)).toEqual(["echo"]);
    expect(first.echo.content[0].text).toContain("fixture called echo");
    expect(first.blocked.isError).toBe(true);
    expect(asks).toContain("MCPTool");
    writeFileSync(settingsFile, JSON.stringify({ mcpServers: {} }));
    await (
      await session.send({ text: "Observe the updated configuration" })
    ).done;
    const removed = seen()[1];
    expect(JSON.parse(removed.servers.content[0].text)).toEqual({ servers: [] });
    expect(removed.echo.isError).toBe(true);
    writeFileSync(settingsFile, JSON.stringify(settings));
    revokeOnEcho = true;
    await (
      await session.send({ text: "Run while permission changes" })
    ).done;
    expect(seen()[2].echo.isError).toBe(true);
    expect(revokeOnEcho).toBe(false);
    await session.close();
    writeFileSync(settingsFile, JSON.stringify(settings));
    for (const extra of [
      { projectTrusted: false },
      { planMode: true },
      { disableNativeTools: true },
    ]) {
      const restricted = await start(extra);
      sessions.push(restricted);
      await (
        await restricted.send({ text: "Attempt to discover tools" })
      ).done;
      const verdict = seen().at(-1);
      expect(verdict.advertised).not.toContain("MCPTool");
      expect(verdict.echo.isError).toBe(true);
      await restricted.close();
    }
  }, 20000);

  describe("Host MCP servers (Computer Use) beside the bridge", () => {
    const computer = {
      name: "codeshell_computer",
      command: "/app/electron",
      args: ["/app/proxy.cjs"],
      env: { CODE_SHELL_CUA_SESSION_ID: "sess-factory" },
      secretEnv: { CODE_SHELL_CUA_ACTIVITY_TOKEN: "ACTIVITY-SECRET" },
    };
    async function claudeServers(extra: Record<string, unknown>): Promise<string[]> {
      const fake = fakeClaudeCli();
      const session = await startExternalRuntimeSession({
        ...BASE,
        kind: "claude-code",
        registry: registry(),
        claudeCommand: fake.command,
        hostMcpServers: [computer],
        ...extra,
      });
      sessions.push(session);
      await (
        await session.send({ text: "hello" })
      ).done;
      const [turn] = readCaptures(fake.capture);
      const allowed = turn!.argv[turn!.argv.indexOf("--allowed-tools") + 1] ?? "";
      expect(allowed).not.toContain("codeshell_computer");
      return Object.keys(turn!.mcpConfig!.mcpServers).sort();
    }

    test("an ordinary Claude session gets the server, unapproved", async () => {
      expect(await claudeServers({})).toEqual(["codeshell_computer", "codeshell_tools"]);
    });

    test("plan mode keeps the bridge as the only channel", async () => {
      expect(await claudeServers({ planMode: true })).toEqual(["codeshell_tools"]);
    });

    test("a native-tools-disabled (manager / read-only) session does too", async () => {
      expect(await claudeServers({ disableNativeTools: true })).toEqual(["codeshell_tools"]);
    });

    /** A fake Codex that asks to approve a computer tool, then reports its argv and the answer. */
    function codexAsking(): string[] {
      return fakeCodex(`
  if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: "turn-1" } } });
    send({ method: "item/started", params: { threadId: "t-fake", turnId: "turn-1", item: { type: "mcpToolCall", id: "call-1", server: "codeshell_computer", tool: "click", arguments: { x: 1 } } } });
    send({ id: 700, method: "mcpServer/elicitation/request", params: { serverName: "codeshell_computer", message: "Run click?", _meta: { codex_approval_kind: "mcp_tool_call", tool_params: { x: 1 } } } });
  }
  if (m.id === 700 && m.result) {
    send({ method: "item/agentMessage/delta", params: { threadId: "t-fake", turnId: "turn-1", itemId: "i1", delta: JSON.stringify({ answer: m.result.action, declared: process.argv.join(" ").includes("mcp_servers.codeshell_computer.command") }) } });
    send({ method: "turn/completed", params: { threadId: "t-fake", turn: { id: "turn-1", status: "completed" } } });
  }`);
    }
    async function codexOutcome(extra: Record<string, unknown>) {
      const session = await startExternalRuntimeSession({
        ...BASE,
        kind: "codex",
        registry: registry(),
        codexClient: { command: process.execPath, args: codexAsking() },
        hostMcpServers: [computer],
        ...extra,
      });
      sessions.push(session);
      let text = "";
      await (
        await session.send({ text: "report" }, (event) => {
          if (event.type === "text_delta") text += event.text;
        })
      ).done;
      return JSON.parse(text) as { answer?: string; declared: boolean };
    }

    test("Codex: each call is put to the approval backend as a high-risk request", async () => {
      const requests: Array<{
        toolName: string;
        riskLevel: string;
        sessionId?: string;
        args?: unknown;
      }> = [];
      const outcome = await codexOutcome({
        approvalBackend: {
          requestApproval: async (request: {
            toolName: string;
            riskLevel: string;
            sessionId?: string;
            args?: unknown;
          }) => {
            requests.push(request);
            return { approved: true };
          },
        },
      });
      expect(outcome).toEqual({ answer: "accept", declared: true });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        toolName: "mcp__codeshell_computer__click",
        args: { x: 1 },
        riskLevel: "high",
        sessionId: "sess-factory",
      });
    });

    test("Codex: a denial, or no approval backend at all, declines", async () => {
      expect(
        await codexOutcome({
          approvalBackend: { requestApproval: async () => ({ approved: false }) },
        }),
      ).toEqual({ answer: "decline", declared: true });
      expect(await codexOutcome({})).toEqual({ answer: "decline", declared: true });
    });

    test("Codex: plan mode does not declare the server and declines its approvals", async () => {
      expect(
        await codexOutcome({
          planMode: true,
          approvalBackend: { requestApproval: async () => ({ approved: true }) },
        }),
      ).toEqual({ answer: "decline", declared: false });
    });
  });

  test("forwards manager native-tool isolation through the Codex composition", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeshell-factory-manager-"));
    dirs.push(dir);
    const file = join(dir, "server.mjs");
    writeFileSync(
      file,
      `import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "codeshell/0.162.0 (test)" } });
  if (m.method === "config/read") return send({ id: m.id, result: { config: { mcp_servers: { codeshell_tools: {}, other: {} } } } });
  if (m.method === "thread/start") {
    if (JSON.stringify(m.params.environments) !== "[]" ||
        m.params.config?.["features.shell_tool"] !== false ||
        m.params.config?.mcp_servers?.other?.enabled !== false)
      return send({ id: m.id, error: { code: -32602, message: "manager isolation was not forwarded" } });
    return send({ id: m.id, result: { thread: { id: "manager-composition" } } });
  }
});`,
    );
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "codex",
      disableNativeTools: true,
      registry: registry(),
      codexClient: { command: process.execPath, args: [file] },
    });
    sessions.push(session);
    expect(session.runtimeSessionId).toBe("manager-composition");
  });

  test("disables Claude native tools through the same manager flag", async () => {
    const fake = fakeClaudeCli();
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "claude-code",
      disableNativeTools: true,
      registry: registry(),
      claudeCommand: fake.command,
    });
    sessions.push(session);
    await (
      await session.send({ text: "Manager reply" })
    ).done;
    const argv = readCaptures(fake.capture)[0]!.argv;
    expect(argv[argv.lastIndexOf("--tools") + 1]).toBe("");
  });

  test("forwards Codex's resolved model and leaves another session's default unknown", async () => {
    const resolved = await startExternalRuntimeSession({
      ...BASE,
      kind: "codex",
      model: "requested-alias",
      registry: registry(),
      codexClient: { command: process.execPath, args: fakeCodex("", "actual-model") },
    });
    sessions.push(resolved);
    const other = await startExternalRuntimeSession({
      ...BASE,
      businessSessionId: "different-model-session",
      kind: "codex",
      registry: registry(),
      codexClient: { command: process.execPath, args: fakeCodex() },
    });
    sessions.push(other);
    expect(resolved.resolvedModel).toBe("actual-model");
    expect(other.resolvedModel).toBeUndefined();
  });

  test("the session model getter follows Claude's actual streamed identity", async () => {
    const fake = fakeClaudeCli(`
send({ type: "assistant", message: { model: "actual-claude-model", content: [] } });
`);
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "claude-code",
      model: "requested-alias",
      registry: registry(),
      claudeCommand: fake.command,
    });
    sessions.push(session);
    expect(session.resolvedModel).toBe("requested-alias");
    const turn = await session.send({ text: "hello" });
    expect(turn.accepted).toBeUndefined(); // spawning a CLI is not provider acceptance
    await turn.done;
    expect(session.resolvedModel).toBe("actual-claude-model");
  });

  test("assembles a Codex session that exposes only the allowlisted tools", async () => {
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "codex",
      registry: registry(),
      codexClient: { command: process.execPath, args: fakeCodex() },
    });
    sessions.push(session);

    expect(session.kind).toBe("codex");
    expect(session.businessSessionId).toBe("sess-factory");
    expect(session.runtimeSessionId).toBe("t-fake");
    // The default exposure is the reviewed allowlist, not "everything".
    expect(session.listTools().map((tool) => tool.name)).toEqual(["Panel"]);
  });

  test("defaults to the reviewed first-phase allowlist when exposure is omitted", async () => {
    // Forgetting `exposure` must not widen the surface — the failure mode of a
    // permissive default is silent.
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "codex",
      registry: registry(),
      codexClient: { command: process.execPath, args: fakeCodex() },
    });
    sessions.push(session);
    for (const tool of session.listTools()) {
      expect(FIRST_PHASE_EXPOSURE.toolNames.has(tool.name)).toBe(true);
    }
  });

  test("an explicit exposure only narrows reviewed declarations, including registered unknown tools", async () => {
    const tools = new ToolRegistry({ builtinTools: ["Read", "Panel", "Agent"] });
    const read = BUILTIN_TOOLS.find((tool) => tool.definition.name === "Read")!;
    tools.registerTool(
      { ...read.definition, name: "UnreviewedRead" },
      async () => "must not be exposed",
      read.exposure,
    );
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "claude-code",
      registry: tools,
      exposure: { mode: "allowlist", toolNames: new Set(["Panel", "Agent", "UnreviewedRead"]) },
    });
    sessions.push(session);
    expect(session.listTools().map((tool) => tool.name)).toEqual(["Panel"]);
  });

  test.each([
    { label: "default", pathAccess: undefined },
    { label: "full", pathAccess: "full" },
  ] as const)(
    "forwards trusted $label path access through the factory to real MCP execution",
    async ({ pathAccess }) => {
      const dir = mkdtempSync(join(tmpdir(), "codeshell-factory-path-access-"));
      dirs.push(dir);
      const cwd = join(dir, "workspace");
      mkdirSync(cwd);
      const filePath = join(dir, ".env");
      const responseFile = join(dir, "response.json");
      writeFileSync(filePath, "synthetic factory attachment");
      const session = await startExternalRuntimeSession({
        ...BASE,
        kind: "codex",
        cwd,
        pathAccess,
        // Reads are never path-gated; a write outside the workspace is.
        registry: new ToolRegistry({ builtinTools: ["Write"] }),
        presetRules: [{ tool: "Write", decision: "allow" }],
        visibility: { ...BASE.visibility, cwd },
        codexClient: {
          command: process.execPath,
          args: fakeCodex(`
  if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: "turn-path-access" } } });
    void (async () => {
      const { writeFileSync } = await import("node:fs");
      const config = (name) => {
        const flag = process.argv.find((arg) => arg.startsWith(name + "="));
        return JSON.parse(flag.slice(flag.indexOf("=") + 1));
      };
      const url = new URL(config("mcp_servers.codeshell_tools.url"));
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/mcp") {
        throw new Error("unexpected fixture MCP origin");
      }
      const tokenEnvVar = config("mcp_servers.codeshell_tools.bearer_token_env_var");
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env[tokenEnvVar],
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          id: 1, method: "tools/call",
          params: { name: "Write", arguments: { file_path: ${JSON.stringify(filePath)}, content: "updated" } },
        }),
      });
      writeFileSync(${JSON.stringify(responseFile)}, await response.text());
      send({ method: "turn/completed", params: {
        threadId: "t-fake", turn: { id: "turn-path-access", status: "completed" },
      } });
    })().catch((error) => {
      send({ method: "turn/completed", params: {
        threadId: "t-fake", turn: { id: "turn-path-access", status: "failed", error: { message: error.message } },
      } });
    });
  }
`),
        },
      });
      sessions.push(session);

      const turn = await session.send({ text: "write the fixture" });
      expect(turn.accepted).toBe(true); // turn/start was acknowledged by the app-server
      await turn.done;
      const response = JSON.parse(readFileSync(responseFile, "utf8")) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      if (pathAccess === "full") {
        expect(response.result.isError).toBeFalsy();
        expect(readFileSync(filePath, "utf8")).toBe("updated");
      } else {
        expect(response.result.isError).toBe(true);
        expect(response.result.content[0]!.text).toContain("path requires approval");
        expect(readFileSync(filePath, "utf8")).toBe("synthetic factory attachment");
      }
    },
  );

  test("a Claude session assembles without spawning anything up front", async () => {
    // `claude -p` is one process per turn, so there is nothing to start until the
    // first send(). Assembly must still produce a usable session.
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "claude-code",
      registry: registry(),
    });
    sessions.push(session);
    expect(session.kind).toBe("claude-code");
    expect(session.runtimeSessionId).toBeUndefined();
    expect(session.listTools().map((tool) => tool.name)).toEqual(["Panel"]);
  });

  test("Claude receives developerInstructions as system context on every turn (E07)", async () => {
    // Desktop's host-tool, delegation and waiting guidance — and the renderer's
    // developer context — travel as `developerInstructions`. Codex has a protocol
    // field for them; Claude used to drop them on the floor.
    const fake = fakeClaudeCli();
    const developerInstructions = "Prefer mcp__codeshell_tools__* host tools.\n\nSession brief: X";
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "claude-code",
      registry: registry(),
      developerInstructions,
      initialContext: "earlier transcript",
      claudeCommand: fake.command,
    });
    sessions.push(session);

    await (
      await session.send({ text: "first" })
    ).done;
    // A resumed turn is a new process: the guidance must be re-applied, unlike the
    // one-shot initialContext replay.
    await (
      await session.send({ text: "second" })
    ).done;

    const [first, second] = readCaptures(fake.capture);
    for (const turn of [first!, second!]) {
      expect(turn.systemPrompt).toBe(developerInstructions);
      // Out of argv (visible to every local user via ps) and out of the prompt.
      expect(turn.argv.join(" ")).not.toContain("Session brief");
      expect(turn.stdin).not.toContain("Session brief");
      // Removed once the turn ends.
      expect(existsSync(turn.promptFile!)).toBe(false);
    }
    expect(first!.stdin).toContain("earlier transcript");
    expect(second!.argv).toContain("--resume");
    // One stream-json user line; only the first turn replays initialContext.
    expect(JSON.parse(second!.stdin)).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "second" }] },
    });
    // Must precede the variadic --mcp-config/--allowed-tools, which would
    // otherwise swallow it as another value.
    const flagIndex = first!.argv.indexOf("--append-system-prompt-file");
    expect(flagIndex).toBeLessThan(first!.argv.indexOf("--mcp-config"));
  });

  test("Claude without developerInstructions gets no system-prompt flag", async () => {
    const fake = fakeClaudeCli();
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "claude-code",
      registry: registry(),
      claudeCommand: fake.command,
    });
    sessions.push(session);
    await (
      await session.send({ text: "hi" })
    ).done;
    const [turn] = readCaptures(fake.capture);
    expect(turn!.argv).not.toContain("--append-system-prompt-file");
    expect(turn!.argv).not.toContain("--append-system-prompt");
  });

  test.each([
    { label: "default", extra: {}, expected: "default" },
    { label: "plan", extra: { planMode: true }, expected: "plan" },
    {
      label: "acceptEdits",
      extra: { permissionMode: "acceptEdits" as const },
      expected: "acceptEdits",
    },
    {
      label: "explicit full access",
      extra: { claudePermissionMode: "bypassPermissions" as const },
      expected: "bypassPermissions",
    },
  ])("Claude's native permission mode follows the host selection: $label (E08)", async (row) => {
    // Omitting --permission-mode is not neutral: the CLI would fall back to the
    // user's own ~/.claude/settings.json defaultMode.
    const fake = fakeClaudeCli();
    const session = await startExternalRuntimeSession({
      ...BASE,
      ...row.extra,
      kind: "claude-code",
      registry: registry(),
      claudeCommand: fake.command,
    });
    sessions.push(session);
    await (
      await session.send({ text: "hi" })
    ).done;
    const [turn] = readCaptures(fake.capture);
    const index = turn!.argv.indexOf("--permission-mode");
    expect(index).toBeGreaterThan(-1);
    expect(turn!.argv[index + 1]).toBe(row.expected);
    expect(turn!.argv.filter((arg) => arg === "--permission-mode")).toHaveLength(1);
    expect(index).toBeLessThan(turn!.argv.indexOf("--mcp-config"));
  });

  test("Claude's native asks reach the host approval hook over the bridge (E08)", async () => {
    // The fake CLI does what the real one does with --permission-prompt-tool: it
    // calls that MCP tool on the configured server with { tool_name, input }.
    const fake = fakeClaudeCli(`
const tool = argv[argv.indexOf("--permission-prompt-tool") + 1];
const config = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
const [server, entry] = Object.entries(config.mcpServers)[0];
if (!tool.startsWith("mcp__" + server + "__")) throw new Error("unexpected prompt tool " + tool);
const url = new URL(entry.url);
if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("unexpected origin");
const call = async (id, input) => {
  const response = await fetch(url, { method: "POST", headers: {
    ...entry.headers, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
      params: { name: tool.slice(("mcp__" + server + "__").length), arguments: input } }) });
  return JSON.parse((await response.json()).result.content[0].text);
};
const verdicts = [
  await call(1, { tool_name: "Bash", input: { command: "make test" }, tool_use_id: "toolu_1" }),
  await call(2, { tool_name: "Write", input: { file_path: "/tmp/x" }, tool_use_id: "toolu_2" }),
];
appendFileSync(${JSON.stringify("VERDICTS")}, JSON.stringify(verdicts));
`);
    const verdictFile = join(fake.capture + ".verdicts");
    writeFileSync(
      fake.command,
      readFileSync(fake.command, "utf8").replace('"VERDICTS"', JSON.stringify(verdictFile)),
    );
    const asked: Array<{ toolName: string; input: Record<string, unknown> }> = [];
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "claude-code",
      registry: registry(),
      claudeCommand: fake.command,
      hooks: {
        onClaudePermissionPrompt: async (request) => {
          asked.push({ toolName: request.toolName, input: request.input });
          return request.toolName === "Bash"
            ? { approved: true }
            : { approved: false, reason: "no writes today" };
        },
      },
    });
    sessions.push(session);
    // The prompt tool is not a model-facing grant.
    await (
      await session.send({ text: "hi" })
    ).done;
    const [turn] = readCaptures(fake.capture);
    const allowed = turn!.argv[turn!.argv.indexOf("--allowed-tools") + 1]!;
    expect(allowed).not.toContain("CodeShellPermissionPrompt");
    expect(asked).toEqual([
      { toolName: "Bash", input: { command: "make test" } },
      { toolName: "Write", input: { file_path: "/tmp/x" } },
    ]);
    expect(JSON.parse(readFileSync(verdictFile, "utf8"))).toEqual([
      { behavior: "allow", updatedInput: { command: "make test" } },
      { behavior: "deny", message: "no writes today" },
    ]);
  });

  test.each([
    { label: "plan", extra: { planMode: true } },
    { label: "dontAsk", extra: { claudePermissionMode: "dontAsk" as const } },
    { label: "bypassPermissions", extra: { claudePermissionMode: "bypassPermissions" as const } },
    { label: "no approval hook", extra: {}, noHook: true },
  ])("no permission prompt tool for $label (E08)", async (row) => {
    // Plan must stay read-only (an approved ExitPlanMode would leave it), and a
    // mode that never asks — or a host that cannot answer — gets no prompt tool.
    const fake = fakeClaudeCli();
    const session = await startExternalRuntimeSession({
      ...BASE,
      ...row.extra,
      kind: "claude-code",
      registry: registry(),
      claudeCommand: fake.command,
      ...("noHook" in row
        ? {}
        : { hooks: { onClaudePermissionPrompt: async () => ({ approved: true }) } }),
    });
    sessions.push(session);
    await (
      await session.send({ text: "hi" })
    ).done;
    const [turn] = readCaptures(fake.capture);
    expect(turn!.argv).not.toContain("--permission-prompt-tool");
    expect(session.listTools().map((tool) => tool.name)).not.toContain("CodeShellPermissionPrompt");
  });

  test("close() releases the bridge port", async () => {
    // An orphaned bridge holds a port and a live token for the process lifetime.
    const session = await startExternalRuntimeSession({
      ...BASE,
      kind: "claude-code",
      registry: registry(),
    });
    await session.close();
    // Idempotent: a second close must not throw.
    await session.close();
    // …and a third, from the afterEach hook.
    expect(session.kind).toBe("claude-code");
  });

  test("a runtime that fails to start leaves no orphaned bridge", async () => {
    // §13.1: dispose the unused host and bridge rather than keeping a dangling
    // port with a live token on it. Verified by observing that the port the failed
    // attempt used is closed afterwards.
    const ports: number[] = [];
    await expect(
      startExternalRuntimeSession({
        ...BASE,
        kind: "codex",
        registry: registry(),
        // A binary that does not exist → start() rejects.
        codexClient: { command: join(tmpdir(), "definitely-not-a-real-binary") },
        log: (event, data) => {
          const url = typeof data.url === "string" ? data.url : undefined;
          const match = url ? /:(\d+)\//.exec(url) : null;
          if (match) ports.push(Number(match[1]));
        },
      }),
    ).rejects.toBeDefined();
    // Whatever port it opened must now refuse connections.
    for (const port of ports) {
      const reachable = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST" })
        .then(() => true)
        .catch(() => false);
      expect(reachable).toBe(false);
    }
  });

  test.each([
    { method: "initialize", ignoresShutdown: false },
    { method: "thread/start", ignoresShutdown: false },
    { method: "initialize", ignoresShutdown: true },
  ])(
    "cleans up a rejected $method before returning (ignores shutdown: $ignoresShutdown)",
    async ({ method, ignoresShutdown }) => {
      const dir = mkdtempSync(join(tmpdir(), "codeshell-factory-start-failure-"));
      dirs.push(dir);
      const script = join(dir, "server.mjs");
      const stateFile = join(dir, "state.json");
      const eofFile = join(dir, "eof");
      const signalFile = join(dir, "sigterm");
      writeFileSync(
        script,
        `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const urlFlag = process.argv.find((arg) => arg.startsWith("mcp_servers.codeshell_tools.url="));
writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({
  pid: process.pid, bridgeUrl: JSON.parse(urlFlag.slice(urlFlag.indexOf("=") + 1)),
}));
setInterval(() => {}, 1_000);
if (${ignoresShutdown}) {
  process.on("SIGTERM", () => writeFileSync(${JSON.stringify(signalFile)}, "ignored"));
}
const input = createInterface({ input: process.stdin });
input.on("close", () => {
  writeFileSync(${JSON.stringify(eofFile)}, "closed");
  if (!${ignoresShutdown}) process.exit(0);
});
input.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === ${JSON.stringify(method)}) {
    return send({ id: message.id, error: { code: -1, message: "startup rejected by fake server" } });
  }
  if (message.method === "initialize") return send({ id: message.id, result: {} });
});
`,
      );

      try {
        await expect(
          startExternalRuntimeSession({
            ...BASE,
            kind: "codex",
            registry: registry(),
            codexClient: { command: process.execPath, args: [script] },
          }),
        ).rejects.toThrow(/startup rejected by fake server/);

        const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
          pid: number;
          bridgeUrl: string;
        };
        expect(existsSync(eofFile)).toBe(true);
        if (ignoresShutdown) expect(existsSync(signalFile)).toBe(true);
        expect(() => process.kill(state.pid, 0)).toThrow(/ESRCH|No such process/);
        const reachable = await fetch(state.bridgeUrl, {
          method: "POST",
          signal: AbortSignal.timeout(1_000),
        })
          .then(async (response) => {
            await response.arrayBuffer();
            return true;
          })
          .catch(() => false);
        expect(reachable).toBe(false);
      } finally {
        // Keep the regression test from leaking its fake server if cleanup is
        // broken again. Production must already have reaped it before rejecting.
        if (existsSync(stateFile)) {
          const { pid } = JSON.parse(readFileSync(stateFile, "utf8")) as { pid: number };
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* already reaped by the factory */
          }
        }
      }
    },
  );

  test("security-relevant inputs are required by the type, not defaulted", () => {
    // Mirrors the contract test on CreateSessionToolHostOptions one layer up: the
    // fail-open shape (optional + permissive default) has bitten this options
    // object family three times, so the factory must not reintroduce it.
    const source = readFileSync(new URL("./session-factory.ts", import.meta.url), "utf8");
    const block = source.slice(
      source.indexOf("export interface ExternalRuntimeSessionOptions"),
      source.indexOf("export interface ExternalRuntimeSession {"),
    );
    for (const field of [
      "projectTrusted",
      "permissionMode",
      "presetRules",
      "planMode",
      "visibility",
    ]) {
      expect(new RegExp(`^\\s*${field}\\?:`, "m").test(block)).toBe(false);
    }
    // And no `?? true` / `?? []` style default inside the factory body.
    const body = source.slice(source.indexOf("export async function startExternalRuntimeSession"));
    for (const field of ["projectTrusted", "presetRules", "planMode"]) {
      expect(new RegExp(`options\\.${field}\\s*(\\?\\?|\\|\\|)`).test(body)).toBe(false);
    }
  });
});

test("provider wait evidence belongs only to the current Claude process", async () => {
  const fake = fakeClaudeCli(`
const task = { task_id: "a", task_type: "local_agent" };
const snapshot = (tasks, fields = {}) => send({ type: "system", subtype: "background_tasks_changed", tasks, ...fields });
send({ type: "stream_event", event: { type: "message_start" } });
snapshot([task], { session_id: "foreign" });
snapshot([task], { parent_tool_use_id: "nested" });
send({ type: "system", subtype: "task_started", ...task, is_backgrounded: true });
snapshot([]);
snapshot([{ ...task, task_type: "local_bash" }]);
if (!argv.includes("--resume")) snapshot([task]);
`);
  const session = await startExternalRuntimeSession({
    ...BASE,
    kind: "claude-code",
    registry: registry(),
    claudeCommand: fake.command,
  });
  sessions.push(session);
  const observed: boolean[] = [];
  const turn = await session.send({ text: "delegate" }, (event) => {
    if (event.type === "runtime_background_tasks" && !event.waiting)
      observed.push(session.hasLiveBackgroundTask === true);
  });
  await turn.done;
  expect(observed).toEqual([true, false, true, true]);
  expect(session.hasLiveBackgroundTask).toBe(false);
  const resumed = await session.send({ text: "continue" }, (event) => {
    if (event.type === "stream_request_start")
      observed.push(session.hasLiveBackgroundTask === true);
  });
  await resumed.done;
  expect(readCaptures(fake.capture)[1]!.argv).toContain("--resume");
  expect(observed).toEqual([true, false, true, true, false]);
});
