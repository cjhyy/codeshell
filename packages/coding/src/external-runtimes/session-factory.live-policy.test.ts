import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import { builtinExternalRuntimes } from "./registry/registry.js";
import {
  startExternalRuntimeSession,
  type ExternalRuntimeKind,
  type ExternalRuntimeSession,
  type ExternalRuntimeSessionOptions,
} from "./session-factory.js";

const directories: string[] = [];
const sessions: ExternalRuntimeSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** Both fake CLIs use their real factory-supplied MCP configuration and transport. */
function runtimeFixture(
  kind: ExternalRuntimeKind,
  directory: string,
  responseFile: string,
  scenarioFile?: string,
) {
  const requests = [
    { method: "tools/list", params: {} },
    { method: "tools/call", params: { name: "browser_observe", arguments: { mode: "vision" } } },
    {
      method: "tools/call",
      params: { name: "ToolSearch", arguments: { query: "select:browser_observe,Agent" } },
    },
    { method: "tools/call", params: { name: "Agent", arguments: {} } },
    {
      method: "tools/call",
      params: {
        name: "Panel",
        arguments: {
          action: "invoke",
          panel_id: "panel-app:unreviewed-fixture",
          tool_name: "unreviewed_action",
        },
      },
    },
  ];
  const imageRequests = [
    ...requests.slice(0, 2),
    {
      method: "tools/call",
      params: { name: "browser_observe", arguments: { mode: "image", refs: ["img1"] } },
    },
  ];
  const probe = `
async function probe(urlValue, authorization) {
  const url = new URL(urlValue);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/mcp") {
    throw new Error("Unexpected fixture MCP origin");
  }
  const responses = [];
  for (const [index, request] of ${JSON.stringify(scenarioFile ? imageRequests : requests)}.entries()) {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...request }),
    });
    responses.push(await response.json());
  }
  writeFileSync(${JSON.stringify(responseFile)}, JSON.stringify(responses));
}
`;
  const program = join(directory, `${kind}-fixture.mjs`);
  if (kind === "codex") {
    writeFileSync(
      program,
      `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
${probe}
const config = name => {
  const value = process.argv.find(arg => arg.startsWith(name + "="));
  return JSON.parse(value.slice(value.indexOf("=") + 1));
};
let turn = 0;
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") return send({ id: request.id, result: { capabilities: { toolResultImages: true } } });
  if (request.method === "thread/start") return send({ id: request.id, result: { thread: { id: "policy-thread" } } });
  if (request.method !== "turn/start") return;
  const id = "policy-turn-" + ++turn;
  send({ id: request.id, result: { turn: { id } } });
  const finish = error => send({ method: "turn/completed", params: {
    threadId: "policy-thread", turn: { id, status: error ? "failed" : "completed",
      ...(error ? { error: { message: String(error) } } : {}) }
  } });
  void probe(config("mcp_servers.codeshell_tools.url"),
    "Bearer " + process.env[config("mcp_servers.codeshell_tools.bearer_token_env_var")])
    .then(() => finish(), finish);
});
`,
    );
    return { codexClient: { command: process.execPath, args: [program] } };
  }
  writeFileSync(
    program,
    `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
${probe}
const input = readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const config = JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
const entry = config.mcpServers.codeshell_tools;
const scenarioFile = ${JSON.stringify(scenarioFile)};
const scenario = scenarioFile ? JSON.parse(readFileSync(scenarioFile, "utf8")) : {
  frames: [{ capabilities: input.includes("Omit capability declaration") ? { releaseIdle: true } : { toolResultImages: true } }]
};
for (const frame of scenario.frames) {
  send({ type: "system", subtype: "init", session_id: "policy-session", ...frame });
}
if (!scenario.skipProbe) await probe(entry.url, entry.headers.Authorization);
send({ type: "result", subtype: "success", is_error: false });
`,
  );
  chmodSync(program, 0o755);
  return { claudeCommand: program };
}

type ProbeResponse = {
  result: {
    tools?: Array<{ name: string }>;
    isError?: boolean;
    content?: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
  };
};

test.each(["codex", "claude-code"] as const)(
  "%s observes live Host Profile tool policy through the factory and MCP bridge",
  async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), `codeshell-${kind}-live-policy-`));
    directories.push(directory);
    const responseFile = join(directory, "responses.json");
    let profile: ReturnType<NonNullable<ExternalRuntimeSessionOptions["getProfileOverrides"]>> = {
      builtin: { browser_observe: "on", Agent: "on" },
    };
    let screenshots = 0;
    const session = await startExternalRuntimeSession({
      kind,
      cwd: directory,
      businessSessionId: `live-policy-${kind}`,
      registry: new ToolRegistry({
        builtinTools: ["browser_observe", "ToolSearch", "Agent", "Panel"],
      }),
      permissionMode: "default",
      settingsScope: "full",
      presetRules: ["browser_observe", "ToolSearch", "Agent", "Panel"].map((tool) => ({
        tool,
        decision: "allow",
      })),
      projectTrusted: true,
      planMode: false,
      visibility: { cwd: directory, hasGoal: false, host: "desktop", isSubAgent: false },
      getProfileOverrides: () => profile,
      contextOverrides: {
        browser: {
          screenshot: async () => {
            screenshots++;
            return {
              ok: true,
              base64: Buffer.from("fixture pixels").toString("base64"),
              mediaType: "image/png",
            };
          },
        } as never,
      },
      ...runtimeFixture(kind, directory, responseFile),
    });
    sessions.push(session);

    // Reuse one Host/bridge throughout. A policy captured only during factory
    // startup would leave the disabled phase callable and discoverable.
    for (const enabled of [true, false, true]) {
      profile = { builtin: { browser_observe: enabled ? "on" : "off", Agent: "on" } };
      const before = screenshots;
      expect(session.listTools().some((tool) => tool.name === "browser_observe")).toBe(enabled);
      rmSync(responseFile, { force: true });
      await (
        await session.send({ text: "Probe the current Host policy." })
      ).done;
      const [listed, observed, searched, excluded, forbiddenAction] = JSON.parse(
        readFileSync(responseFile, "utf8"),
      ) as ProbeResponse[];

      expect(listed!.result.tools!.some((tool) => tool.name === "browser_observe")).toBe(enabled);
      expect(observed!.result.isError).toBe(!enabled);
      expect(screenshots - before).toBe(enabled ? 1 : 0);
      expect(searched!.result.isError).toBeFalsy();
      const searchText = searched!.result.content!.map((part) => part.text ?? "").join("\n");
      expect(searchText.includes("schemaRef: select:browser_observe")).toBe(enabled);
      // A Profile cannot widen the reviewed runtime exposure or Panel actions.
      expect(listed!.result.tools!.some((tool) => tool.name === "Agent")).toBe(false);
      expect(searchText).not.toContain("schemaRef: select:Agent");
      expect(excluded!.result.isError).toBe(true);
      expect(excluded!.result.content![0]!.text).toContain("not exposed");
      expect(forbiddenAction!.result.isError).toBe(true);
      expect(forbiddenAction!.result.content![0]!.text).toContain("outside the scope exposed");
    }
  },
);

test("successive Claude processes renegotiate actual MCP pixels within the narrowed Host grant", async () => {
  const directory = mkdtempSync(join(tmpdir(), "codeshell-claude-process-capabilities-"));
  directories.push(directory);
  const responseFile = join(directory, "responses.json");
  let authorized = true;
  const session = await startExternalRuntimeSession({
    kind: "claude-code",
    cwd: directory,
    businessSessionId: "per-process-hello",
    registry: new ToolRegistry({ builtinTools: ["browser_observe"] }),
    permissionMode: "default",
    settingsScope: "full",
    presetRules: [{ tool: "browser_observe", decision: "allow" }],
    projectTrusted: true,
    planMode: false,
    visibility: { cwd: directory, hasGoal: false, host: "desktop", isSubAgent: false },
    getRuntimeAuthorization: () => ({ toolResultImages: authorized }),
    contextOverrides: {
      browser: {
        screenshot: async () => ({
          ok: true,
          base64: Buffer.from("fixture pixels").toString("base64"),
          mediaType: "image/png",
        }),
      } as never,
    },
    ...runtimeFixture("claude-code", directory, responseFile),
  });
  sessions.push(session);
  for (const [text, allow, expected] of [
    ["Declare image capability", true, true],
    ["Omit capability declaration", true, false],
    ["Redeclare image capability", true, true],
    ["Host narrows images", false, false],
    ["The narrowed session remains text-only", true, false],
  ] as const) {
    authorized = allow;
    await (
      await session.send({ text })
    ).done;
    const [, observed] = JSON.parse(readFileSync(responseFile, "utf8")) as ProbeResponse[];
    expect(observed!.result.content!.some((part) => part.type === "image")).toBe(expected);
    expect(session.capabilities?.toolResultImages).toBe(expected);
  }
});

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const accept = { capabilities: { toolResultImages: true } };
const decline = { capabilities: { toolResultImages: false } };

async function claudeImages(options: {
  model?: string;
  modelSupportsVision?: boolean;
  local?: boolean;
  authorized?: boolean;
  tools?: boolean;
  revokeDuringScreenshot?: boolean;
}) {
  const cwd = mkdtempSync(join(tmpdir(), "codeshell-claude-images-"));
  directories.push(cwd);
  const responseFile = join(cwd, "responses.json");
  const scenarioFile = join(cwd, "scenario.json");
  const fixture = runtimeFixture("claude-code", cwd, responseFile, scenarioFile);
  let authorized = options.authorized ?? true;
  let screenshots = 0;
  let fetches = 0;
  const image = { ok: true, base64: png, mediaType: "image/png" };
  const session = await startExternalRuntimeSession({
    kind: "claude-code",
    cwd,
    model: options.model,
    modelSupportsVision: options.modelSupportsVision,
    businessSessionId: "claude-images",
    registry: new ToolRegistry({ builtinTools: ["browser_observe"] }),
    permissionMode: "default",
    settingsScope: "full",
    presetRules: [{ tool: "browser_observe", decision: "allow" }],
    projectTrusted: true,
    planMode: false,
    visibility: { cwd, hasGoal: false, host: "desktop", isSubAgent: false },
    getRuntimeAuthorization: () => ({ toolResultImages: authorized }),
    getRuntimeToolAuthorization: () => options.tools ?? true,
    contextOverrides: {
      browser: {
        screenshot: async () => {
          screenshots++;
          if (options.revokeDuringScreenshot) authorized = false;
          return image;
        },
        fetchImages: async () => {
          fetches++;
          return [{ ...image, ref: "img1" }];
        },
      } as never,
    },
    ...(options.local
      ? {
          admission: {
            descriptor: {
              ...builtinExternalRuntimes.get("claude-code")!,
              id: "local-claude",
              permissions: "reviewed-bridge" as const,
              nativeTools: "disabled" as const,
            },
            revision: "fixture",
            command: fixture.claudeCommand!,
            environment: {},
            assertCurrent() {},
          },
        }
      : fixture),
  });
  sessions.push(session);
  expect(session.capabilities?.toolResultImages).toBe(false);
  return async (frames: object[], expected: boolean | "skip" | "mismatch") => {
    screenshots = fetches = 0;
    rmSync(responseFile, { force: true });
    writeFileSync(
      scenarioFile,
      JSON.stringify({ frames, skipProbe: typeof expected !== "boolean" }),
    );
    await (
      await session.send({ text: "Check image delivery" })
    ).done;
    if (expected === "mismatch") {
      expect(session.continuation).toBe("pending_provider_confirmation");
      expect(session.capabilities?.toolResultImages).toBe(false);
      return;
    }
    // Deliberately leave a refusal unread until after process replacement.
    if (expected === "skip") {
      expect(session.runtimeSessionId).toBe("policy-session");
      return;
    }
    const [, observed, fetched] = JSON.parse(readFileSync(responseFile, "utf8")) as ProbeResponse[];
    expect(screenshots).toBe(expected || options.revokeDuringScreenshot ? 1 : 0);
    expect(fetches).toBe(expected ? 1 : 0);
    for (const response of [observed!, fetched!]) {
      expect(response.result.isError).toBe(false);
      expect(response.result.content!.filter((part) => part.type === "image")).toEqual(
        expected ? [{ type: "image", mimeType: "image/png", data: png }] : [],
      );
    }
    expect(session.capabilities?.toolResultImages).toBe(expected);
  };
}

test("built-in Claude verifies image delivery anew on every root init", async () => {
  const probe = await claudeImages({ model: "sonnet" });
  await probe([{ capabilities: { toolResultImages: "false" } }], false);
  await probe([{ model: "resolved-alias" }], true);
  await probe([{ ...accept, session_id: "wrong-root" }], "mismatch");
  await probe([], false);
  await probe([{ ...accept, parent_tool_use_id: "child" }], false);
  await probe([{ capabilities: { releaseIdle: true } }], true);
  await probe([accept, decline, {}, accept], false);
  await probe([accept], false);
});

test("Claude remembers a refusal even when no tool ran before process exit", async () => {
  const probe = await claudeImages({ model: "opus" });
  await probe([decline], "skip");
  await probe([accept], false);
});

test("Claude default needs current evidence, never a previous model or a similar name", async () => {
  const probe = await claudeImages({});
  await probe([{ model: "haiku", capabilities: {} }], true);
  await probe([{}], false);
  await probe([{ model: "custom-haiku" }], false);
  await probe([{}, { type: "assistant", message: { model: "haiku", content: [] } }], false);
  await probe([accept], true);
});

test("a local Claude descriptor still needs explicit image negotiation", async () => {
  const probe = await claudeImages({ model: "sonnet", local: true, modelSupportsVision: true });
  await probe([{ model: "sonnet" }], false);
  await probe([accept], true);
});

test.each([
  { modelSupportsVision: false },
  { authorized: false },
  { tools: false },
  { revokeDuringScreenshot: true },
])("Claude image delivery respects %j", async (policy) => {
  const probe = await claudeImages({ model: "opus", ...policy });
  await probe([{}], false);
  if (!("revokeDuringScreenshot" in policy)) await probe([accept], false);
});
