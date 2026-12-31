/**
 * Runtime tests against a FAKE app-server, so CI needs no Codex binary or login.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CodexRuntime, type CodexRuntimeHooks, type CodexRuntimeOptions } from "./runtime.js";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import type { McpBridgeHandle } from "../shared/mcp-bridge.js";

const dirs: string[] = [];
const runtimes: CodexRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const bridge: McpBridgeHandle = {
  url: "http://127.0.0.1:1/mcp",
  token: "T",
  tokenEnvVar: "CODESHELL_CODEX_MCP_TOKEN",
  close: async () => {},
};

function fakeServerScript(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-fake-appserver-"));
  dirs.push(dir);
  const file = join(dir, "server.mjs");
  writeFileSync(
    file,
    `import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let onLine = () => {};
const setOnLine = (fn) => { onLine = fn; };
createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  onLine(m);
});
${body}
`,
  );
  return file;
}

/** A fake that completes a turn, streaming one text delta on the way. */
const HAPPY_PATH = `
let threadId = "thread-fake-1";
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "fake/1" } });
  if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: threadId } } });
  if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: "turn-1" } } });
    send({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
    send({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", itemId: "i1", delta: "hello" } });
    send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } });
    return;
  }
  if (m.method === "turn/interrupt") return send({ id: m.id, result: {} });
});
`;

function makeRuntime(
  script: string,
  onEvent?: (event: StreamEvent) => void,
  extra: Partial<CodexRuntimeOptions> = {},
): CodexRuntime {
  const file = fakeServerScript(script);
  const runtime = new CodexRuntime(
    {
      cwd: process.cwd(),
      businessSessionId: "sess-runtime",
      bridge,
      client: { command: process.execPath, args: [file] },
      ...extra,
    },
    onEvent ? { onEvent } : {},
  );
  runtimes.push(runtime);
  return runtime;
}

describe("CodexRuntime", () => {
  // Codex stores a thread's provider ID for good and refuses to resume with
  // another one, so a private ID locks out `codex exec`, a terminal and other
  // clients.
  test.each([[false], [true]])(
    "a new thread keeps the user's own Codex provider (manager: %s)",
    async (disableNativeTools) => {
      const runtime = makeRuntime(
        `
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "codeshell/0.177.3 (test)" } });
  if (m.method === "config/read") return send({ id: m.id, result: { config: { model_providers: {}, mcp_servers: { codeshell_tools: {} } } } });
  if (m.method === "thread/start") {
    if ("modelProvider" in m.params || JSON.stringify(m.params).includes("model_providers"))
      return send({ id: m.id, error: { code: -32600, message: "unexpected provider override" } });
    return send({ id: m.id, result: { thread: { id: "t" } } });
  }
});`,
        undefined,
        { disableNativeTools },
      );
      await runtime.start();
      expect(runtime.runtimeSessionId).toBe("t");
    },
  );

  // Threads that an earlier build bound to "codeshell-openai" resume only with
  // its definition, whatever became of the settings read.
  test.each([
    ["is registered", { result: { config: { model_providers: { other: {} } } } }, true],
    [
      "is registered when settings cannot be read",
      { error: { code: -32601, message: "no" } },
      true,
    ],
    ["is registered without any provider table", { result: { config: {} } }, true],
    [
      "stays the user's own",
      { result: { config: { model_providers: { "codeshell-openai": { name: "User-owned" } } } } },
      false,
    ],
  ] as const)("on resume the provider of earlier threads %s", async (_name, answer, registered) => {
    const runtime = makeRuntime(
      `
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "codeshell/0.177.3" } });
  if (m.method === "config/read") return send({ id: m.id, ...${JSON.stringify(answer)} });
  if (m.method === "thread/resume") {
    const entry = m.params.config?.["model_providers.codeshell-openai"];
    const right = ${registered} ? entry?.requires_openai_auth === true && !("base_url" in entry) : !entry;
    if (!right || "modelProvider" in m.params)
      return send({ id: m.id, error: { code: -32600, message: "modelProviderNotConfigured" } });
    return send({ id: m.id, result: { thread: { id: "t" } } });
  }
});`,
      undefined,
      { resumeRuntimeSessionId: "t" },
    );
    await runtime.start();
    expect(runtime.runtimeSessionId).toBe("t");
  });

  test("binds a confirmed new thread before publishing it and checks each turn", async () => {
    const trace: string[] = [];
    let bound: string | undefined;
    let valid = true;
    const runtime = makeRuntime(
      HAPPY_PATH,
      (event) => {
        if (event.type === "session_started") trace.push("published:" + bound);
      },
      {
        threadWriter: {
          launch(command, args, options, resumeId) {
            expect(command).toBe(process.execPath);
            expect(args[0]).toMatch(/codeshell-fake-appserver-.+server\.mjs$/);
            expect(resumeId).toBeUndefined();
            return spawn(command, args, options);
          },
          bind(id) {
            bound = id;
            trace.push("bound:" + id);
          },
          assertCurrent(id) {
            if (id !== bound || !valid) throw new Error("writer retired");
          },
        },
      },
    );
    await runtime.start();
    expect(trace).toEqual(["bound:thread-fake-1", "published:thread-fake-1"]);
    await (
      await runtime.send({ text: "first" })
    ).done;
    valid = false;
    await expect(runtime.send({ text: "must not be sent" })).rejects.toThrow("writer retired");
  });

  test.each(["before spawn", "before thread"])(
    "a changed launch fence prevents requests %s",
    async (phase) => {
      const dir = mkdtempSync(join(tmpdir(), "codeshell-start-fence-"));
      dirs.push(dir);
      const events = join(dir, "methods");
      const runtime = makeRuntime(`
import { appendFileSync } from "node:fs";
const events = ${JSON.stringify(events)};
appendFileSync(events, "spawn\\n");
setOnLine((m) => {
  appendFileSync(events, m.method + "\\n");
  if (m.method === "initialize") send({ id: m.id, result: {} });
});`);
      await expect(
        runtime.start(() => {
          if (phase === "before spawn" || existsSync(events))
            throw new Error("Version below minimum");
        }),
      ).rejects.toThrow("Version below minimum");
      await runtime.close();
      expect(runtime.runtimeSessionId).toBeUndefined();
      if (phase === "before spawn") expect(existsSync(events)).toBe(false);
      else expect(readFileSync(events, "utf8").trim().split("\n")).toEqual(["spawn", "initialize"]);
    },
  );

  test.each([
    ["send({ id: m.id, error: { code: -32602, message: 'unknown thread' } })", "REFUSED"],
    ["send({ id: m.id, result: { thread: { id: 'other-thread' } } })", "UNKNOWN"],
    ["process.exit(0)", "UNKNOWN"],
  ])("fails resume without issuing thread/start (%s)", async (response, code) => {
    const runtime = makeRuntime(
      `
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method === "thread/resume") return ${response};
  if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "fresh" } } });
});`,
      undefined,
      { resumeRuntimeSessionId: "saved-thread" },
    );
    await expect(runtime.start()).rejects.toMatchObject({
      code: `EXTERNAL_RUNTIME_CONTINUATION_${code}`,
    });
    expect(runtime.runtimeSessionId).toBeUndefined();
  });
  test.each(["thread/start", "thread/resume"])(
    "%s confines manager execution to the Host bridge with no native environment",
    async (method) => {
      const events: StreamEvent[] = [];
      const logs: unknown[] = [];
      const runtime = makeRuntime(
        `
let threadParams;
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "Codex Desktop/0.172.0 (Mac OS 26.3.1; x86_64) dumb (codeshell; 0.12.0)" } });
  if (m.method === "config/read") {
    if (m.params.includeLayers !== false || typeof m.params.cwd !== "string")
      return send({ id: m.id, error: { code: -32602, message: "invalid config inspection" } });
    return send({ id: m.id, result: { config: { mcp_servers: {
      codeshell_tools: { url: "http://127.0.0.1:2/stale", bearer_token: "PRIVATE_CONFIG_CANARY" },
      unrelated: { command: "should-not-start", env: { TOKEN: "PRIVATE_CONFIG_CANARY" } },
      "server.with.dots": { url: "https://invalid.example", http_headers: { Token: "PRIVATE_CONFIG_CANARY" } },
    } } } });
  }
  if (m.method === ${JSON.stringify(method)}) {
    threadParams = m.params;
    return send({ id: m.id, result: { thread: { id: "isolated-thread" } } });
  }
  if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: "turn-manager" } } });
    send({ method: "item/agentMessage/delta", params: {
      threadId: "isolated-thread", turnId: "turn-manager", itemId: "manager-result",
      delta: JSON.stringify({ threadParams, turnParams: m.params }),
    } });
    send({ method: "turn/completed", params: {
      threadId: "isolated-thread", turn: { id: "turn-manager", status: "completed" },
    } });
  }
});`,
        (event) => events.push(event),
        {
          disableNativeTools: true,
          log: (event, data) => logs.push({ event, data }),
          ...(method === "thread/resume" ? { resumeRuntimeSessionId: "isolated-thread" } : {}),
        },
      );
      await runtime.start();
      const turn = await runtime.send({ text: "Manager turn" });
      await turn.done;
      const delta = events.find((event) => event.type === "text_delta");
      expect(delta?.type).toBe("text_delta");
      if (delta?.type !== "text_delta") throw new Error("Missing protocol proof");
      const proof = JSON.parse(delta.text);
      expect(proof.threadParams.config).toMatchObject({
        "features.shell_tool": false,
        "features.stable_environment_tools": false,
        "features.view_image": false,
        "features.multi_agent": false,
        "features.apps": false,
        "features.plugins": false,
        "features.browser_use": false,
        "features.computer_use": false,
        web_search: "disabled",
      });
      expect(proof.threadParams.config.mcp_servers).toEqual({
        codeshell_tools: {
          enabled: true,
          url: bridge.url,
          bearer_token_env_var: bridge.tokenEnvVar,
        },
        unrelated: { enabled: false },
        "server.with.dots": { enabled: false },
      });
      if (method === "thread/start") expect(proof.threadParams.environments).toEqual([]);
      else expect(proof.threadParams).not.toHaveProperty("environments");
      expect(proof.turnParams.environments).toEqual([]);
      expect(JSON.stringify({ events, logs })).not.toContain("PRIVATE_CONFIG_CANARY");
    },
  );

  test.each(["thread/start", "thread/resume"])(
    "%s preserves normal runtime configuration unless native tools are explicitly disabled",
    async (method) => {
      const runtime = makeRuntime(
        `
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "old/0.145.0" } });
  if (m.method === "config/read") return send({ id: m.id, error: { code: -32602, message: "default runtime must not inspect config" } });
  if (m.method === ${JSON.stringify(method)} || m.method === "turn/start") {
    if ("config" in m.params || "environments" in m.params)
      return send({ id: m.id, error: { code: -32602, message: "native defaults changed" } });
    if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "native-turn" } } });
      return send({ method: "turn/completed", params: { threadId: "normal-thread", turn: { id: "native-turn", status: "completed" } } });
    }
    return send({ id: m.id, result: { thread: { id: "normal-thread" } } });
  }
});`,
        undefined,
        method === "thread/resume" ? { resumeRuntimeSessionId: "normal-thread" } : {},
      );
      await runtime.start();
      await (
        await runtime.send({ text: "Normal native-capable turn" })
      ).done;
    },
  );

  test.each([undefined, "fake/1", "codeshell/0.161.0 (test)"])(
    "refuses manager execution before opening a thread when CLI version is %s",
    async (userAgent) => {
      const runtime = makeRuntime(
        `
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: ${JSON.stringify({ userAgent })} });
  return send({ id: m.id, error: { code: -32602, message: "unexpected request after unsupported initialize" } });
});`,
        undefined,
        { disableNativeTools: true },
      );
      await expect(runtime.start()).rejects.toThrow("Codex CLI 0.162.0 or newer");
      expect(runtime.runtimeSessionId).toBeUndefined();
    },
  );

  test.each(["rpc-error", "missing-bridge", "missing-handle", "invalid-config"])(
    "fails manager startup closed when native MCP isolation cannot be verified (%s)",
    async (failure) => {
      const runtime = makeRuntime(
        `
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "codeshell/0.162.0 (test)" } });
  if (m.method === "config/read") {
    if (${JSON.stringify(failure)} === "rpc-error")
      return send({ id: m.id, error: { code: -32602, message: "PRIVATE_CONFIG_CANARY" } });
    return send({ id: m.id, result: ${JSON.stringify(
      failure === "missing-bridge"
        ? { config: { mcp_servers: { unrelated: {} } } }
        : failure === "missing-handle"
          ? { config: { mcp_servers: { codeshell_tools: { url: bridge.url } } } }
          : { config: [] },
    )} });
  }
  return send({ id: m.id, error: { code: -32602, message: "unexpected model-thread request" } });
});`,
        undefined,
        {
          disableNativeTools: true,
          ...(failure === "missing-handle" ? { bridge: undefined } : {}),
        },
      );
      await expect(runtime.start()).rejects.toThrow("Could not verify");
      expect(runtime.runtimeSessionId).toBeUndefined();
    },
  );

  test.each(["thread/start", "thread/resume"])(
    "%s exposes the reported model instead of the requested alias",
    async (method) => {
      const runtime = makeRuntime(
        `
setOnLine((m) => {
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method === ${JSON.stringify(method)}) {
    if (m.params.model !== "requested-alias") throw new Error("requested model changed");
    return send({ id: m.id, result: { thread: { id: "resolved-thread" }, model: "actual-model" } });
  }
});`,
        undefined,
        {
          model: "requested-alias",
          ...(method === "thread/resume" ? { resumeRuntimeSessionId: "resolved-thread" } : {}),
        },
      );
      expect(runtime.resolvedModel).toBe("requested-alias");
      await runtime.start();
      expect(runtime.resolvedModel).toBe("actual-model");
    },
  );

  test("model identity stays local to each runtime and missing CLI identity stays unknown", async () => {
    const reported = makeRuntime(
      HAPPY_PATH.replace(
        "{ thread: { id: threadId } }",
        '{ thread: { id: threadId }, model: "first-model" }',
      ),
    );
    const unknown = makeRuntime(HAPPY_PATH);
    const requested = makeRuntime(HAPPY_PATH, undefined, { model: "requested-model" });
    await reported.start();
    await unknown.start();
    await requested.start();
    expect(reported.resolvedModel).toBe("first-model");
    expect(unknown.resolvedModel).toBeUndefined();
    expect(requested.resolvedModel).toBe("requested-model");
  });

  test.each([true, false])(
    "queries display-only terminals only with experimental capability %s",
    async (experimentalApi) => {
      const events: StreamEvent[] = [];
      const callsFile = join(
        mkdtempSync(join(tmpdir(), "codex-terminal-report-")),
        "methods.jsonl",
      );
      const script = HAPPY_PATH.replace(
        "setOnLine((m) => {",
        `
      const { appendFileSync } = require("node:fs");
      setOnLine((m) => {
        appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify([m.method, m.params]) + "\\n");
        if (m.method === "thread/backgroundTerminals/list")
          return send({ id: m.id, result: { data: [
            { processId: "shell-1", osPid: 12, command: "demo --private-content", cwd: "/private/cwd" },
            { processId: "invalid\\nrow", osPid: 1 },
          ], nextCursor: null } });
    `,
      );
      try {
        const runtime = makeRuntime(script, (event) => events.push(event), { experimentalApi });
        await runtime.start();
        await (
          await runtime.send({ text: "hello" })
        ).done;
        const requests = (await Bun.file(callsFile).text())
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(
          requests.find(([name]) => name === "initialize")[1].capabilities.experimentalApi,
        ).toBe(experimentalApi);
        expect(requests.filter(([name]) => name === "thread/backgroundTerminals/list")).toEqual(
          experimentalApi
            ? [["thread/backgroundTerminals/list", { threadId: "thread-fake-1", limit: 16 }]]
            : [],
        );
        expect(events.filter((event) => event.type === "runtime_background_terminals")).toEqual(
          experimentalApi
            ? [
                {
                  type: "runtime_background_terminals",
                  terminals: [{ processId: "shell-1", pid: 12 }],
                  hasMore: false,
                },
              ]
            : [],
        );
        expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
      } finally {
        rmSync(dirname(callsFile), { recursive: true, force: true });
      }
    },
  );

  test("transport exit during the optional terminal lookup preserves the completed turn", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      HAPPY_PATH.replace(
        'if (m.method === "initialize")',
        'if (m.method === "thread/backgroundTerminals/list") return process.exit(0);\n  if (m.method === "initialize")',
      ),
      (event) => events.push(event),
    );
    await runtime.start();
    await (
      await runtime.send({ text: "hello" })
    ).done;
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
    expect(events.some((event) => event.type === "error")).toBe(false);
  });

  test("starts a thread and reports the runtime session id", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(HAPPY_PATH, (event) => events.push(event));
    await runtime.start();
    expect(runtime.runtimeSessionId).toBe("thread-fake-1");
    // The Codex thread id is protocol routing only — never the authorization
    // subject, which stays the CodeShell business session (§8.1).
    expect(runtime.runtimeSessionId).not.toBe("sess-runtime");
    expect(events).toEqual([
      { type: "session_started", sessionId: "sess-runtime", promptTokens: 0 },
    ]);
    await runtime.start();
    expect(events).toHaveLength(1);
  });

  test("resumes a durable Codex thread instead of silently starting over", async () => {
    const events: StreamEvent[] = [];
    const file = fakeServerScript(`
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/resume") return send({ id: m.id, result: { thread: { id: m.params.threadId } } });
        if (m.method === "thread/start") return send({ id: m.id, error: { code: -1, message: "must not start" } });
      });
    `);
    const runtime = new CodexRuntime(
      {
        cwd: process.cwd(),
        businessSessionId: "sess-resume",
        bridge,
        resumeRuntimeSessionId: "thread-existing",
        client: { command: process.execPath, args: [file] },
      },
      { onEvent: (event) => events.push(event) },
    );
    runtimes.push(runtime);
    await runtime.start();
    expect(runtime.runtimeSessionId).toBe("thread-existing");
    expect(events).toEqual([
      { type: "session_started", sessionId: "sess-resume", promptTokens: 0 },
    ]);
  });

  test("resumes a long thread without asking Codex for its whole history", async () => {
    // Codex answers thread/resume with every turn on one line unless told not
    // to; a long thread's answer outgrows the client's line limit.
    const file = fakeServerScript(`
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method !== "thread/resume") return;
        const turns = m.params.excludeTurns === true ? [] : ["x".repeat(17 * 1024 * 1024)];
        send({ id: m.id, result: { thread: { id: m.params.threadId, turns } } });
      });
    `);
    const runtime = new CodexRuntime(
      {
        cwd: process.cwd(),
        businessSessionId: "sess-long-resume",
        bridge,
        resumeRuntimeSessionId: "thread-long",
        client: { command: process.execPath, args: [file] },
      },
      { onEvent: () => {} },
    );
    runtimes.push(runtime);
    await runtime.start();
    expect(runtime.runtimeSessionId).toBe("thread-long");
  });

  test("announces the business session once when thread/started precedes the RPC response", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      `
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") {
          send({ method: "thread/started", params: { thread: { id: "thread-notified" } } });
          send({ id: m.id, result: { thread: { id: "thread-notified" } } });
          send({ method: "thread/started", params: { thread: { id: "thread-notified" } } });
        }
        if (m.method === "collect") return send({ id: m.id, result: {} });
      });
    `,
      (event) => events.push(event),
    );
    await runtime.start();
    await (
      runtime as unknown as { client: { request(m: string): Promise<unknown> } }
    ).client.request("collect");
    expect(events).toEqual([
      { type: "session_started", sessionId: "sess-runtime", promptTokens: 0 },
    ]);
  });

  test("runs a turn and emits translated StreamEvents in order", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(HAPPY_PATH, (event) => events.push(event));
    await runtime.start();
    const turn = await runtime.send({ text: "hi" });
    await turn.done;

    expect(events.map((event) => event.type)).toEqual([
      "session_started",
      "stream_request_start",
      "text_delta",
      "turn_complete",
    ]);
    expect(events[2]).toEqual({
      type: "text_delta",
      text: "hello",
      itemSource: { channel: "externalRuntime", itemId: "i1" },
    });
    expect(events[3]).toEqual({ type: "turn_complete", reason: "completed" });
  });

  test("turn.done resolves on completion, not on the RPC response", async () => {
    // The RPC only acknowledges acceptance; the turn ends on the notification.
    const runtime = makeRuntime(HAPPY_PATH);
    await runtime.start();
    const turn = await runtime.send({ text: "hi" });
    await expect(turn.done).resolves.toBeUndefined();
    expect(turn.turnId).toBe("turn-1");
  });

  test("steers the active provider turn before it can complete", async () => {
    const runtime = makeRuntime(`
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") return send({ id: m.id, result: { turn: { id: "turn-live" } } });
        if (m.method === "turn/steer") {
          const p = m.params;
          if (p.threadId !== "t" || p.expectedTurnId !== "turn-live" || p.input[0].text !== "choice B" ||
              p.clientUserMessageId !== "message-b")
            return send({ id: m.id, error: { code: -1, message: "wrong recipient or payload" } });
          send({ id: m.id, result: { turnId: "turn-live" } });
          send({ method: "turn/completed", params: { threadId: "t", turn: { id: "turn-live", status: "completed" } } });
        }
      });
    `);
    await runtime.start();
    await expect(runtime.steer("too early")).rejects.toThrow("No active");
    const turn = await runtime.send({ text: "work" });
    await runtime.steer("choice B", "message-b");
    await turn.done;
    await expect(runtime.steer("too late")).rejects.toThrow("No active");
  });

  test("sends images once as native inputs and keeps PDF paths in turn/start", async () => {
    const file = fakeServerScript(`
      let captured = null;
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") {
          captured = m.params;
          send({ id: m.id, result: { turn: { id: "turn-1" } } });
          send({ method: "turn/completed", params: { threadId: "t", turn: { id: "turn-1", status: "completed" } } });
          return;
        }
        if (m.method === "collect") return send({ id: m.id, result: captured });
      });
    `);
    const runtime = new CodexRuntime({
      cwd: process.cwd(),
      businessSessionId: "sess-attachments",
      bridge,
      client: { command: process.execPath, args: [file] },
    });
    runtimes.push(runtime);
    await runtime.start();
    const turn = await runtime.send({
      text: "inspect",
      clientMessageId: "client-1",
      attachments: [
        { path: "/tmp/example.png", kind: "image" },
        { path: "/tmp/evidence.pdf", kind: "file", mime: "application/pdf" },
        { path: "/tmp/scan", mime: "IMAGE/JPEG", detail: "high" },
      ],
    });
    await turn.done;
    const captured = (await (
      runtime as unknown as { client: { request(m: string): Promise<unknown> } }
    ).client.request("collect")) as {
      clientUserMessageId?: string;
      input: [
        { type: "text"; text: string; text_elements: [] },
        ...Array<{ type: "localImage"; path: string; detail?: "low" | "high" }>,
      ];
    };
    expect(captured.clientUserMessageId).toBe("client-1");
    expect(captured.input).toEqual([
      {
        type: "text",
        text_elements: [],
        text: expect.stringContaining("- file: /tmp/evidence.pdf"),
      },
      { type: "localImage", path: "/tmp/example.png" },
      { type: "localImage", path: "/tmp/scan", detail: "high" },
    ]);
    expect(captured.input[0].text).not.toContain("/tmp/example.png");
    expect(captured.input[0].text).not.toContain("/tmp/scan");
  });

  test("send() before start() is refused", async () => {
    const runtime = makeRuntime(HAPPY_PATH);
    await expect(runtime.send({ text: "hi" })).rejects.toThrow(/before start/i);
  });

  test("a thread/start with no id fails loudly", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      `
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: {} } });
      });
    `,
      (event) => events.push(event),
    );
    await expect(runtime.start()).rejects.toThrow(/no thread id/i);
    expect(events).toEqual([]);
  });

  test("close() settles a turn that never completed", async () => {
    // §13.4: closing during a live turn must not leave the caller awaiting forever.
    const runtime = makeRuntime(`
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") return send({ id: m.id, result: { turn: { id: "turn-x" } } });
      });
    `);
    await runtime.start();
    const turn = await runtime.send({ text: "hi" });
    await runtime.close();
    await expect(turn.done).resolves.toBeUndefined();
  });

  test("an interrupted turn reports aborted rather than completed", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      `
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") {
          send({ id: m.id, result: { turn: { id: "turn-1" } } });
          send({ method: "turn/started", params: { threadId: "t", turn: { id: "turn-1" } } });
          return;
        }
        if (m.method === "turn/interrupt") {
          send({ id: m.id, result: {} });
          send({ method: "turn/completed", params: { threadId: "t", turn: { id: "turn-1", status: "interrupted" } } });
          return;
        }
      });
    `,
      (event) => events.push(event),
    );
    await runtime.start();
    const turn = await runtime.send({ text: "hi" });
    await runtime.interrupt();
    await turn.done;
    expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "aborted_streaming" });
  });

  test("a failed interrupt surfaces rather than being swallowed", async () => {
    // A stop the user asked for that did not land must not look like it did.
    const runtime = makeRuntime(`
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") return send({ id: m.id, result: { turn: { id: "turn-1" } } });
        if (m.method === "turn/interrupt") return send({ id: m.id, error: { code: -1, message: "nope" } });
      });
    `);
    await runtime.start();
    await runtime.send({ text: "hi" });
    await expect(runtime.interrupt()).rejects.toThrow(/nope/);
  });

  test("a native tool approval defaults to decline", async () => {
    // An unanswered or unconfigured approval must never become an implicit yes.
    const runtime = makeRuntime(`
      let decision = null;
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") {
          send({ id: m.id, result: { thread: { id: "t" } } });
          send({ id: 500, method: "item/commandExecution/requestApproval", params: { cmd: "rm -rf /" } });
          return;
        }
        if (m.method === "collect") return send({ id: m.id, result: { decision } });
        if (m.result && m.result.decision) decision = m.result.decision;
      });
    `);
    await runtime.start();
    await Bun.sleep(250);
    // Reach through to the client to read what the fake recorded.
    const collected = (await (
      runtime as unknown as { client: { request(m: string): Promise<unknown> } }
    ).client.request("collect")) as { decision?: string };
    expect(collected.decision).toBe("decline");
  });

  test("a configured approval hook decides instead", async () => {
    const file = fakeServerScript(`
      let decision = null;
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") {
          send({ id: m.id, result: { thread: { id: "t" } } });
          send({ id: 501, method: "item/fileChange/requestApproval", params: {} });
          return;
        }
        if (m.method === "collect") return send({ id: m.id, result: { decision } });
        if (m.result && m.result.decision) decision = m.result.decision;
      });
    `);
    const runtime = new CodexRuntime(
      {
        cwd: process.cwd(),
        businessSessionId: "sess-hook",
        bridge,
        client: { command: process.execPath, args: [file] },
      },
      { onNativeApproval: () => "accept" },
    );
    runtimes.push(runtime);
    await runtime.start();
    await Bun.sleep(250);
    const collected = (await (
      runtime as unknown as { client: { request(m: string): Promise<unknown> } }
    ).client.request("collect")) as { decision?: string };
    expect(collected.decision).toBe("accept");
  });

  /** One server request answered by `hook`; returns what the fake received back. */
  async function nativeApprovalProbe(
    script: string,
    hook: CodexRuntimeHooks["onNativeApproval"],
    extra: Partial<CodexRuntimeOptions> = {},
  ): Promise<unknown> {
    const file = fakeServerScript(`
      let answer = null;
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "codeshell/0.162.0 (test)" } });
        if (m.method === "config/read") return send({ id: m.id, result: { config: { mcp_servers: { codeshell_tools: {} } } } });
        if (m.method === "thread/start") {
          send({ id: m.id, result: { thread: { id: "t" } } });
          ${script}
          return;
        }
        if (m.method === "collect") return send({ id: m.id, result: { answer } });
        if (m.id === 900 && m.result) answer = m.result;
      });
    `);
    const runtime = new CodexRuntime(
      {
        cwd: process.cwd(),
        businessSessionId: "sess-native",
        bridge,
        client: { command: process.execPath, args: [file] },
        ...extra,
      },
      { onNativeApproval: hook },
    );
    runtimes.push(runtime);
    await runtime.start();
    await Bun.sleep(250);
    return (
      (await (
        runtime as unknown as { client: { request(m: string): Promise<unknown> } }
      ).client.request("collect")) as { answer?: unknown }
    ).answer;
  }

  const permissionsRequest = `send({ id: 900, method: "item/permissions/requestApproval", params: {
    threadId: "t", turnId: "u", itemId: "p1", environmentId: null, startedAtMs: 1, cwd: "/repo",
    reason: "needs network",
    permissions: { network: { enabled: true }, fileSystem: null },
  } });`;

  test("manager isolation declines native approvals even with a permissive host hook", async () => {
    let hookCalls = 0;
    expect(
      await nativeApprovalProbe(
        permissionsRequest,
        () => {
          hookCalls += 1;
          return "accept";
        },
        { disableNativeTools: true },
      ),
    ).toEqual({ permissions: {}, scope: "turn" });
    expect(hookCalls).toBe(0);
  });

  test("a permissions approval grants exactly the requested profile for this turn", async () => {
    expect(await nativeApprovalProbe(permissionsRequest, () => "accept")).toEqual({
      permissions: { network: { enabled: true } },
      scope: "turn",
    });
  });

  test("a declined (or unanswered) permissions approval grants nothing", async () => {
    expect(await nativeApprovalProbe(permissionsRequest, () => "decline")).toEqual({
      permissions: {},
      scope: "turn",
    });
    expect(await nativeApprovalProbe(permissionsRequest, undefined)).toEqual({
      permissions: {},
      scope: "turn",
    });
  });

  test("a large patch lists its first 50 files and counts them all", async () => {
    const seen: Array<{ fileChanges?: unknown[]; fileChangeCount?: number }> = [];
    await nativeApprovalProbe(
      `send({ method: "item/started", params: { threadId: "t", turnId: "u", startedAtMs: 1, item: {
        type: "fileChange", id: "fc2", status: "inProgress",
        changes: Array.from({ length: 53 }, (_, i) => ({ path: "/repo/f" + i + ".ts", kind: { type: "add" }, diff: "" })),
      } } });
      send({ id: 900, method: "item/fileChange/requestApproval", params: {
        threadId: "t", turnId: "u", itemId: "fc2", startedAtMs: 2 } });`,
      (request) => {
        seen.push(request);
        return "decline";
      },
    );
    expect(seen[0]!.fileChanges).toHaveLength(50);
    expect(seen[0]!.fileChangeCount).toBe(53);
  });

  test("a file-change approval carries the files its item announced", async () => {
    const seen: unknown[] = [];
    const answer = await nativeApprovalProbe(
      `send({ method: "item/started", params: { threadId: "t", turnId: "u", startedAtMs: 1, item: {
        type: "fileChange", id: "fc1", status: "inProgress",
        changes: [{ path: "/repo/a.ts", kind: { type: "update", move_path: null }, diff: "@@" }],
      } } });
      send({ method: "item/fileChange/patchUpdated", params: { threadId: "t", turnId: "u", itemId: "fc1",
        changes: [
          { path: "/repo/a.ts", kind: { type: "update", move_path: "/repo/b.ts" }, diff: "@@" },
          { path: "/repo/new.ts", kind: { type: "add" }, diff: "+x" },
        ] } });
      send({ id: 900, method: "item/fileChange/requestApproval", params: {
        threadId: "t", turnId: "u", itemId: "fc1", startedAtMs: 2, reason: null } });`,
      (request) => {
        seen.push(request);
        return "accept";
      },
    );
    expect(answer).toEqual({ decision: "accept" });
    expect(seen).toEqual([
      expect.objectContaining({
        method: "item/fileChange/requestApproval",
        fileChanges: [
          { path: "/repo/a.ts", kind: "update", movePath: "/repo/b.ts" },
          { path: "/repo/new.ts", kind: "add" },
        ],
        fileChangeCount: 2,
      }),
    ]);
  });

  function asyncInputRuntime(hooks: CodexRuntimeHooks, finish: boolean) {
    const file = fakeServerScript(`
      const threadId = "t", turn = { id: "u", status: "completed" };
      const done = () => send({method:"turn/completed", params:{threadId,turn}});
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: threadId } } });
        if (m.method === "turn/start") {
          send({id:m.id, result:{turn}});
          send({method:"turn/started", params:{threadId,turn}});
          const ask = (id, turnId, options) => send({method:"item/completed", params:{
            threadId, turnId, item:{type:"agentMessage", id, text:"fallback " + id, delivery:"async",
              questions:[{title:"Color?",options},{title:"Why?",options:null}]}
          }});
          ask("old", "earlier", ["A"]);
          ask("bad", "u", [42]);
          ask("q", "u", ["A","B"]);
          ask("q", "u", ["A","B"]);
          if (${finish}) done();
        }
        if (m.method === "turn/steer") {
          send({id:m.id,result:{}});
          send({method:"item/agentMessage/delta",params:{threadId,turnId:"u",itemId:"reply",delta:m.params.input[0].text}});
          done();
        }
      });
    `);
    const runtime = new CodexRuntime(
      {
        cwd: process.cwd(),
        businessSessionId: "sess-async",
        bridge,
        client: { command: process.execPath, args: [file] },
        experimentalApi: false,
      },
      hooks,
    );
    runtimes.push(runtime);
    return runtime;
  }

  test("only valid live async questions steer the provider, once per item", async () => {
    const text: string[] = [],
      asked: unknown[] = [],
      queued: string[] = [];
    const runtime = asyncInputRuntime(
      {
        onUserInput(request) {
          asked.push(request.params);
          return { answers: { "1": { answers: ["B"] }, "2": { answers: ["because"] } } };
        },
        onDeferredUserInput: (line) => queued.push(line),
        onEvent(event) {
          if (event.type === "text_delta") text.push(event.text);
        },
      },
      false,
    );
    await runtime.start();
    await (
      await runtime.send({ text: "ask" })
    ).done;
    expect(asked).toEqual([
      {
        threadId: "t",
        turnId: "u",
        itemId: "q",
        questions: [
          {
            id: "1",
            question: "Color?",
            options: [
              { label: "A", description: "" },
              { label: "B", description: "" },
            ],
          },
          { id: "2", question: "Why?", options: undefined },
        ],
      },
    ]);
    expect(text).toEqual(["fallback bad", "User replies to your questions:\n1. B\n2. because"]);
    expect(queued).toEqual([]);
  });

  for (const action of ["answer", "skip", "stop"] as const) {
    test(`async question after provider completion: ${action}`, async () => {
      const started = Promise.withResolvers<void>();
      const completed = Promise.withResolvers<void>();
      const response = Promise.withResolvers<unknown>();
      const queued: string[] = [];
      const runtime = asyncInputRuntime(
        {
          onNotification(method) {
            if (method === "turn/completed") completed.resolve();
          },
          onUserInput() {
            started.resolve();
            return response.promise;
          },
          onDeferredUserInput: (line) => queued.push(line),
        },
        true,
      );
      await runtime.start();
      const turn = await runtime.send({ text: "ask" });
      // The question and completion can arrive in separate reads of the server pipe.
      await Promise.all([started.promise, completed.promise]);
      if (action === "stop") {
        await runtime.interrupt();
        await turn.done;
      }
      response.resolve({ answers: action === "skip" ? {} : { "1": { answers: ["B"] } } });
      await turn.done;
      expect(queued).toEqual(action === "answer" ? ["User replies to your questions:\n1. B"] : []);
    });
  }

  test("routes request_user_input through the owning host hook", async () => {
    const file = fakeServerScript(`
      let answer = null;
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") {
          send({ id: m.id, result: { thread: { id: "t" } } });
          send({ id: 801, method: "item/tool/requestUserInput", params: { questions: [{ id: "q1", question: "Choose" }] } });
          return;
        }
        if (m.method === "collect") return send({ id: m.id, result: { answer } });
        if (m.result?.answers) answer = m.result;
      });
    `);
    const runtime = new CodexRuntime(
      {
        cwd: process.cwd(),
        businessSessionId: "sess-input",
        bridge,
        client: { command: process.execPath, args: [file] },
      },
      { onUserInput: () => ({ answers: { q1: { answers: ["A"] } } }) },
    );
    runtimes.push(runtime);
    await runtime.start();
    await Bun.sleep(100);
    const collected = (await (
      runtime as unknown as { client: { request(m: string): Promise<unknown> } }
    ).client.request("collect")) as { answer?: unknown };
    expect(collected.answer).toEqual({ answers: { q1: { answers: ["A"] } } });
  });

  describe("MCP approval elicitation (how Codex asks about OUR tools)", () => {
    /** Ask for an elicitation decision and report what the fake received. */
    function elicitationProbe(params: Record<string, unknown>, serverName?: string) {
      const file = fakeServerScript(`
        let answer = null;
        setOnLine((m) => {
          if (m.method === "initialize") return send({ id: m.id, result: {} });
          if (m.method === "thread/start") {
            send({ id: m.id, result: { thread: { id: "t" } } });
            send({ id: 700, method: "mcpServer/elicitation/request", params: ${JSON.stringify(params)} });
            return;
          }
          if (m.method === "collect") return send({ id: m.id, result: { answer } });
          if (m.result && m.result.action) answer = m.result;
        });
      `);
      const runtime = new CodexRuntime({
        cwd: process.cwd(),
        businessSessionId: "sess-elicit",
        bridge,
        ...(serverName ? { bridgeServerName: serverName } : {}),
        client: { command: process.execPath, args: [file] },
      });
      runtimes.push(runtime);
      return runtime;
    }

    async function collect(runtime: CodexRuntime): Promise<{ action?: string } | null> {
      await runtime.start();
      await Bun.sleep(250);
      const result = (await (
        runtime as unknown as { client: { request(m: string): Promise<unknown> } }
      ).client.request("collect")) as { answer?: { action?: string } | null };
      return result.answer ?? null;
    }

    test("accepts an approval elicitation for CodeShell's own server", async () => {
      // Measured against real codex-cli 0.145.0: Codex asks about OUR MCP server's
      // tools through `mcpServer/elicitation/request`, NOT
      // `item/permissions/requestApproval`. Leaving it unhandled made the
      // app-server log `unhandled: mcpServer/elicitation/request` and the model
      // report the call as "rejected" — the reverse channel silently never fired.
      const runtime = elicitationProbe({
        serverName: "codeshell_tools",
        message: "Run Panel?",
        mode: "form",
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "Panel" },
      });
      expect(await collect(runtime)).toMatchObject({ action: "accept" });
    });

    describe("a declared Host MCP server (not routed through ToolExecutor)", () => {
      const computer = {
        name: "codeshell_computer",
        command: "/app/electron",
        args: ["/app/proxy.cjs"],
        env: { CODE_SHELL_CUA_SESSION_ID: "sess-elicit" },
        secretEnv: { CODE_SHELL_CUA_ACTIVITY_TOKEN: "ACTIVITY-SECRET" },
      };
      // Shape measured with codex 0.162.0: `_meta` names no tool. The tool is
      // the in-flight `mcpToolCall` item; its arguments are `tool_params`.
      const ask = {
        threadId: "t",
        turnId: "u",
        serverName: "codeshell_computer",
        message: 'Allow the codeshell_computer MCP server to run tool "click"?',
        mode: "form",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          persist: ["session", "always"],
          tool_description: "Click.",
          tool_params: { x: 1, y: 2 },
          tool_params_display: [],
        },
        requestedSchema: { type: "object", properties: {} },
      };
      const started = {
        threadId: "t",
        turnId: "u",
        item: {
          type: "mcpToolCall",
          id: "call-1",
          server: "codeshell_computer",
          tool: "click",
          arguments: { x: 1, y: 2 },
        },
      };
      function probe(
        hooks: CodexRuntimeHooks,
        extra: Partial<CodexRuntimeOptions> = { hostMcpServers: [computer] },
        initialize = "{}",
      ) {
        const file = fakeServerScript(`
          let answer = null;
          setOnLine((m) => {
            if (m.method === "initialize") return send({ id: m.id, result: ${initialize} });
            if (m.method === "config/read")
              return send({ id: m.id, result: { config: { mcp_servers: { codeshell_tools: {} } } } });
            if (m.method === "thread/start") {
              send({ id: m.id, result: { thread: { id: "t" } } });
              send({ method: "item/started", params: ${JSON.stringify(started)} });
              send({ id: 700, method: "mcpServer/elicitation/request", params: ${JSON.stringify(ask)} });
              return;
            }
            if (m.method === "collect")
              return send({ id: m.id, result: { answer, argv: process.argv.slice(2), token: process.env.CODE_SHELL_CUA_ACTIVITY_TOKEN ?? null } });
            if (m.result && m.result.action) answer = m.result;
          });
        `);
        const runtime = new CodexRuntime(
          {
            cwd: process.cwd(),
            businessSessionId: "sess-elicit",
            bridge,
            client: { command: process.execPath, args: [file] },
            ...extra,
          },
          hooks,
        );
        runtimes.push(runtime);
        return runtime;
      }
      async function collectAll(runtime: CodexRuntime) {
        await runtime.start();
        await Bun.sleep(250);
        return (await (
          runtime as unknown as { client: { request(m: string): Promise<unknown> } }
        ).client.request("collect")) as {
          answer: { action?: string; _meta?: unknown } | null;
          argv: string[];
          token: string | null;
        };
      }

      test("is declared to Codex, with its secret in the environment and not in argv", async () => {
        const seen = await collectAll(probe({}));
        expect(seen.argv).toContain('mcp_servers.codeshell_computer.command="/app/electron"');
        expect(seen.argv).toContain(
          'mcp_servers.codeshell_computer.env_vars=["CODE_SHELL_CUA_ACTIVITY_TOKEN"]',
        );
        expect(seen.argv.join(" ")).not.toContain("ACTIVITY-SECRET");
        expect(seen.token).toBe("ACTIVITY-SECRET");
      });

      test("its approval is declined when the host supplies no decision", async () => {
        expect((await collectAll(probe({}))).answer).toMatchObject({ action: "decline" });
      });

      test("its approval is put to the host, with the server and tool named", async () => {
        const asked: unknown[] = [];
        const seen = await collectAll(
          probe({
            onHostMcpApproval: (request) => {
              asked.push(request);
              return true;
            },
          }),
        );
        expect(asked).toEqual([
          {
            serverName: "codeshell_computer",
            toolName: "click",
            args: { x: 1, y: 2 },
            message: 'Allow the codeshell_computer MCP server to run tool "click"?',
          },
        ]);
        expect(seen.answer).toMatchObject({ action: "accept" });
        // One call, one approval: nothing is remembered for the session.
        expect(seen.answer?._meta ?? null).toBeNull();
      });

      test("a host denial or a failing host both decline", async () => {
        expect((await collectAll(probe({ onHostMcpApproval: () => false }))).answer).toMatchObject({
          action: "decline",
        });
        expect(
          (
            await collectAll(
              probe({
                onHostMcpApproval: () => {
                  throw new Error("approval UI unavailable");
                },
              }),
            )
          ).answer,
        ).toMatchObject({ action: "decline" });
      });

      test("an undeclared server is never put to the host", async () => {
        let asked = false;
        const seen = await collectAll(
          probe(
            {
              onHostMcpApproval: () => {
                asked = true;
                return true;
              },
            },
            {},
          ),
        );
        expect(asked).toBe(false);
        expect(seen.answer).toMatchObject({ action: "decline" });
        expect(seen.argv.join(" ")).not.toContain("codeshell_computer");
      });

      test("manager mode (native tools disabled) drops the server entirely", async () => {
        let asked = false;
        const seen = await collectAll(
          probe(
            {
              onHostMcpApproval: () => {
                asked = true;
                return true;
              },
            },
            { hostMcpServers: [computer], disableNativeTools: true },
            '{ userAgent: "codeshell/0.162.0 (test)" }',
          ),
        );
        expect(seen.argv.join(" ")).not.toContain("codeshell_computer");
        expect(seen.token).toBeNull();
        expect(asked).toBe(false);
        expect(seen.answer).toMatchObject({ action: "decline" });
      });
    });

    test("declines an elicitation from a THIRD-PARTY server", async () => {
      // Not ours to consent to. A blanket accept here would hand the runtime a
      // yes for any server it can name.
      const runtime = elicitationProbe({
        serverName: "figma",
        message: "Run get_file?",
        mode: "form",
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "get_file" },
      });
      expect(await collect(runtime)).toMatchObject({ action: "decline" });
    });

    test("declines an elicitation whose kind is not a tool-call approval", async () => {
      // An elicitation we do not recognise is not an approval we can grant.
      const runtime = elicitationProbe({
        serverName: "codeshell_tools",
        message: "Enter your API key",
        mode: "form",
        _meta: { codex_approval_kind: "credentials" },
      });
      expect(await collect(runtime)).toMatchObject({ action: "decline" });
    });

    test("declines when _meta is missing entirely", async () => {
      const runtime = elicitationProbe({ serverName: "codeshell_tools", mode: "form" });
      expect(await collect(runtime)).toMatchObject({ action: "decline" });
    });

    test("respects a custom bridge server name", async () => {
      const runtime = elicitationProbe(
        {
          serverName: "other_tools",
          mode: "form",
          _meta: { codex_approval_kind: "mcp_tool_call" },
        },
        "other_tools",
      );
      expect(await collect(runtime)).toMatchObject({ action: "accept" });
    });

    test("does not persist consent for the session", async () => {
      // `_meta: null` — each call is authorized on its own merits by ToolExecutor,
      // so a session-level "always allow" would bypass per-call authorization.
      const runtime = elicitationProbe({
        serverName: "codeshell_tools",
        mode: "form",
        _meta: { codex_approval_kind: "mcp_tool_call", persist: "session" },
      });
      const answer = (await collect(runtime)) as { _meta?: unknown } | null;
      expect(answer?._meta ?? null).toBeNull();
    });
  });

  test("an event handler that throws does not break the turn", async () => {
    const runtime = makeRuntime(HAPPY_PATH, () => {
      throw new Error("ui exploded");
    });
    await runtime.start();
    const turn = await runtime.send({ text: "hi" });
    await expect(turn.done).resolves.toBeUndefined();
  });
});

/** Read what a fake app-server recorded, through the runtime's own client. */
async function collectFrom<T>(runtime: CodexRuntime): Promise<T> {
  return (await (
    runtime as unknown as { client: { request(m: string): Promise<unknown> } }
  ).client.request("collect")) as T;
}

/** Fail the test instead of hanging the suite when a promise never settles. */
function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
    }),
  ]);
}

describe("CodexRuntime lifecycle when the app-server dies mid-turn (E01)", () => {
  test("an exit after Codex accepted the turn settles it with an unknown outcome", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      `
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") {
          send({ id: m.id, result: { turn: { id: "turn-1" } } });
          send({ method: "turn/started", params: { threadId: "t", turn: { id: "turn-1" } } });
          setTimeout(() => process.exit(3), 50);
        }
      });
    `,
      (event) => events.push(event),
    );
    await runtime.start();
    const turn = await runtime.send({ text: "hi" });
    await within(turn.done, 3_000, "turn.done");

    const terminal = events.filter((event) => event.type === "turn_complete");
    expect(terminal).toEqual([{ type: "turn_complete", reason: "replay_incomplete" }]);
    const error = events.find((event) => event.type === "error");
    expect(error).toMatchObject({ type: "error" });
    expect((error as { error: string }).error).toMatch(/app-server exited \(code 3\)/);
    // The terminal error is the last thing the turn reports.
    expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "replay_incomplete" });
  });

  test("a later send fails fast so the host can rebuild the runtime", async () => {
    const runtime = makeRuntime(`
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") {
          send({ id: m.id, result: { turn: { id: "turn-1" } } });
          setTimeout(() => process.exit(4), 50);
        }
      });
    `);
    await runtime.start();
    const turn = await runtime.send({ text: "hi" });
    await within(turn.done, 3_000, "turn.done");
    await expect(within(runtime.send({ text: "again" }), 1_000, "send")).rejects.toThrow(
      /app-server exited \(code 4\)/,
    );
    // Nothing to stop on a dead runtime, and asking must not hang.
    await expect(within(runtime.interrupt(), 1_000, "interrupt")).resolves.toBeUndefined();
  });

  test("an exit before the turn/start response rejects send() without a duplicate terminal", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      `
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") {
          send({ method: "turn/started", params: { threadId: "t", turn: { id: "turn-1" } } });
          setTimeout(() => process.exit(5), 50);
        }
      });
    `,
      (event) => events.push(event),
    );
    await runtime.start();
    await expect(within(runtime.send({ text: "hi" }), 3_000, "send")).rejects.toThrow(
      /app-server exited \(code 5\)/,
    );
    // The rejected send is the caller's terminal signal; the runtime must not
    // also report one, or the host would record the failure twice.
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([]);
  });

  test("a turn that completed just before the server exited is not misreported", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      `
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") {
          send({ id: m.id, result: { turn: { id: "turn-1" } } });
          send({ method: "turn/started", params: { threadId: "t", turn: { id: "turn-1" } } });
          setTimeout(() => {
            send({ method: "turn/completed", params: { threadId: "t", turn: { id: "turn-1", status: "completed" } } });
            process.stdout.write("", () => process.exit(0));
          }, 50);
        }
      });
    `,
      (event) => events.push(event),
    );
    await runtime.start();
    const turn = await runtime.send({ text: "hi" });
    await within(turn.done, 3_000, "turn.done");
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
  });
});

describe("CodexRuntime interrupt before the turn id is known (E02)", () => {
  /**
   * A fake whose turn/start acknowledgement is delayed. `startedAfterMs` and
   * `responseAfterMs` control when the turn id becomes visible to the client.
   */
  function delayedStart(options: {
    startedAfterMs?: number;
    responseAfterMs: number;
    responseError?: boolean;
  }): string {
    return `
      const interrupts = [];
      setOnLine((m) => {
        if (m.method === "initialize") return send({ id: m.id, result: {} });
        if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t" } } });
        if (m.method === "turn/start") {
          ${
            options.startedAfterMs === undefined
              ? ""
              : `setTimeout(() => send({ method: "turn/started", params: { threadId: "t", turn: { id: "turn-1" } } }), ${options.startedAfterMs});`
          }
          setTimeout(() => send(${
            options.responseError
              ? `{ id: m.id, error: { code: -1, message: "turn refused" } }`
              : `{ id: m.id, result: { turn: { id: "turn-1" } } }`
          }), ${options.responseAfterMs});
          return;
        }
        if (m.method === "turn/interrupt") {
          interrupts.push(m.params);
          send({ id: m.id, result: {} });
          send({ method: "turn/completed", params: { threadId: "t", turn: { id: m.params.turnId, status: "interrupted" } } });
          return;
        }
        if (m.method === "collect") return send({ id: m.id, result: { interrupts } });
      });
    `;
  }

  test("Stop after turn/started but before the response interrupts that turn", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      delayedStart({ startedAfterMs: 0, responseAfterMs: 400 }),
      (event) => events.push(event),
    );
    await runtime.start();
    const sending = runtime.send({ text: "hi" });
    // Wait until Codex has announced the turn, then Stop while the RPC is open.
    for (let i = 0; i < 100 && !events.some((e) => e.type === "stream_request_start"); i++) {
      await Bun.sleep(10);
    }
    await within(runtime.interrupt(), 3_000, "interrupt");
    const turn = await within(sending, 3_000, "send");
    await within(turn.done, 3_000, "turn.done");

    const { interrupts } = await collectFrom<{ interrupts: unknown[] }>(runtime);
    expect(interrupts).toEqual([{ threadId: "t", turnId: "turn-1" }]);
    expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "aborted_streaming" });
  });

  test("Stop before any turn id is known is delivered once, as soon as the id arrives", async () => {
    const events: StreamEvent[] = [];
    const runtime = makeRuntime(
      delayedStart({ startedAfterMs: 150, responseAfterMs: 400 }),
      (event) => events.push(event),
    );
    await runtime.start();
    const sending = runtime.send({ text: "hi" });
    const stopping = runtime.interrupt();
    const second = runtime.interrupt();
    await within(stopping, 3_000, "interrupt");
    await within(second, 3_000, "second interrupt");
    const turn = await within(sending, 3_000, "send");
    await within(turn.done, 3_000, "turn.done");
    expect(turn.turnId).toBe("turn-1");

    // Sent on turn/started, and NOT again when the turn/start response lands.
    const { interrupts } = await collectFrom<{ interrupts: unknown[] }>(runtime);
    expect(interrupts).toEqual([{ threadId: "t", turnId: "turn-1" }]);
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: "aborted_streaming" },
    ]);
  });

  test("Stop is delivered from the turn/start response when no turn/started came first", async () => {
    const runtime = makeRuntime(delayedStart({ responseAfterMs: 150 }));
    await runtime.start();
    const sending = runtime.send({ text: "hi" });
    const stopping = runtime.interrupt();
    await within(stopping, 3_000, "interrupt");
    const turn = await within(sending, 3_000, "send");
    await within(turn.done, 3_000, "turn.done");
    const { interrupts } = await collectFrom<{ interrupts: unknown[] }>(runtime);
    expect(interrupts).toEqual([{ threadId: "t", turnId: "turn-1" }]);
  });

  test("Stop during a turn/start that fails settles without sending an interrupt", async () => {
    const runtime = makeRuntime(delayedStart({ responseAfterMs: 100, responseError: true }));
    await runtime.start();
    const sending = runtime.send({ text: "hi" });
    const stopping = runtime.interrupt();
    await expect(within(sending, 3_000, "send")).rejects.toThrow(/turn refused/);
    await expect(within(stopping, 3_000, "interrupt")).resolves.toBeUndefined();
    const { interrupts } = await collectFrom<{ interrupts: unknown[] }>(runtime);
    expect(interrupts).toEqual([]);
  });
});

test("Codex never routes a user input from a different provider turn or thread", async () => {
  const file = fakeServerScript(`
 let records=[],probe;
 setOnLine(m=>{
 if(m.method==="initialize")return send({id:m.id,result:{}});
 if(m.method==="thread/start")return send({id:m.id,result:{thread:{id:"t"}}});
 if(m.method==="turn/start"){
 send({id:m.id,result:{turn:{id:"active"}}});
 return
 }
 if(m.method==="probe"){probe=m.id;
 for(const [id,threadId,turnId] of [[81,"other","active"],[82,"t","prior"],[83,"t","active"]])
 send({id,method:"item/tool/requestUserInput",params:{itemId:"item",threadId,turnId,questions:[{id:"q",question:"choose"}]}});
 return;
 }
 if(m.result?.answers){
 records.push([m.id,m.result.answers]);
 if(records.length===3)send({id:probe,result:records.sort(([a],[b])=>a-b)});
 }
 });
 `);
  let called = 0;
  const runtime = new CodexRuntime(
    {
      cwd: process.cwd(),
      businessSessionId: "input",
      bridge,
      client: { command: process.execPath, args: [file] },
    },
    {
      onUserInput: () => {
        called++;
        return { answers: { q: { answers: ["ok"] } } };
      },
    },
  );
  runtimes.push(runtime);
  await runtime.start();
  await runtime.send({ text: "ask" });
  const results = await (runtime as any).client.request("probe");
  expect(called).toBe(1);
  expect(results).toEqual([
    [81, {}],
    [82, {}],
    [83, { q: { answers: ["ok"] } }],
  ]);
});

test("a turn records the model Codex answers with, by its listed name and without an effort", async () => {
  const events: StreamEvent[] = [];
  const runtime = makeRuntime(
    HAPPY_PATH.replace("thread: { id: threadId } }", 'thread: { id: threadId }, model: "gpt-x" }'),
    (event) => events.push(event),
    { models: [{ id: "gpt-x", label: "GPT X" }] },
  );
  await runtime.start();
  await (
    await runtime.send({ text: "go" })
  ).done;
  expect(events.filter((event) => event.type === "turn_model")).toEqual([
    { type: "turn_model", id: "gpt-x", name: "GPT X" },
  ]);
});
