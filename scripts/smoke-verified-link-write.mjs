import { runOperationReplay } from "./run-operation-replay.mjs";
import assert from "node:assert/strict";
import { linkProviderModuleUrl } from "./fixtures/link-provider-module.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { confinedWorkerEnvironment } from "./runtime-cost-smoke-isolation.mjs";
import { seedRetentionMetadata } from "./fixtures/operation-retention-data.mjs";

if (process.argv[2] === "--worker") {
  // The parent checks the pre-bootstrap guard receipt before authorizing import.
  process.stdin.setEncoding("utf8");
  assert.equal(String((await once(process.stdin, "data"))[0]).trim(), "start");
  const root = process.env.AGENT_CWD;
  const origin = process.env.CODESHELL_COST_SMOKE_ORIGIN;
  if (process.argv.includes("--retention")) {
    const { default: http } = await import("node:http");
    const { default: https } = await import("node:https");
    for (const probe of [
      () => fetch("https://provider.invalid/"),
      () => http.get("http://127.0.0.1:1/"),
      () => https.get("https://provider.invalid/"),
    ])
      assert.throws(probe, /refused a non-fixture request/);
  }
  const core = await import("@cjhyy/code-shell-core");
  const { installDefaultLinkProviders } = await import(linkProviderModuleUrl);
  installDefaultLinkProviders();
  const credential = {
    id: "fixture-link",
    type: "oauth",
    label: "Synthetic account",
    hasSecret: true,
    oauthStatus: { state: "valid", hasRefreshToken: true, canRefresh: true },
    meta: {
      linkProvider: "github",
      linkAccountId: "fixture-account",
      linkExecutionRuntime: "server",
      linkExecutionBackend: "remote",
      linkRemoteState: "connected",
      linkRemoteGrantId: "fixture-grant",
      linkResourceGroups: [
        {
          id: "repositories",
          items: ["fixture/success", "fixture/unknown", "fixture/mismatch"].map((id) => ({
            id,
            label: id,
          })),
        },
      ],
      linkLastVerifiedAt: "2026-10-09T00:00:00Z",
      linkCapabilityIds: ["github.list_issues", "github.create_issue", "github.get_issue"],
    },
  };
  core.setDefaultCredentialAccess({
    listMasked: () => [credential],
    resolveMeta: () => credential,
    envExposures: () => ({}),
    resolveValue: async () => {
      throw new Error("Fixture must not resolve a raw token");
    },
    executeRemoteLinkAction: async (input) => {
      const response = await fetch(`${origin}/link`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      assert.equal(response.status, 200);
      return response.json();
    },
  });
  const frozenPrefixes = new Map();
  const selections = new Map();
  let mismatchReplies = 0;
  class FixtureProvider extends core.LLMClientBase {
    initClient() {}
    async createMessage(request) {
      const usage = { promptTokens: 10, completionTokens: 1, totalTokens: 11 };
      this.recordUsage(usage, request);
      const latestIntent = request.messages.findLastIndex(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.startsWith("fixture "),
      );
      const results = request.messages
        .slice(latestIntent + 1)
        .flatMap((message) =>
          message.role === "user" && Array.isArray(message.content)
            ? message.content.filter((block) => block.type === "tool_result")
            : [],
        );
      const writes = results.filter((block) => /^fixture-create(?:-\d+)?$/.test(block.tool_use_id));
      const mismatch = request.messages[latestIntent]?.content === "fixture mismatch";
      if (mismatch) mismatchReplies = writes.length;
      const tools = new Set((request.tools ?? []).map((tool) => tool.name));
      assert.ok(
        tools.has("ToolSearch") && tools.has("CallTool"),
        "discovery and invocation are available",
      );
      assert.equal(tools.has("LinkAction"), false, "discovery never grows the top-level tools");
      const scope = request.promptCache?.scopeId;
      assert.ok(scope, "each fixture request has a durable session cache scope");
      const prefix = JSON.stringify({ tools: request.tools, systemPrompt: request.systemPrompt });
      if (frozenPrefixes.has(scope))
        assert.equal(
          prefix,
          frozenPrefixes.get(scope),
          "frozen tools and system prompt survive discovery and restart",
        );
      else frozenPrefixes.set(scope, prefix);
      // Discovery is appended to history and may belong to an earlier run.
      // Write results above remain scoped to the current user intent.
      const selectionReceipt = request.messages
        .flatMap((message) =>
          message.role === "user" && Array.isArray(message.content)
            ? message.content.filter((block) => block.type === "tool_result")
            : [],
        )
        .findLast((block) => block.tool_use_id === "fixture-select-link");
      if (!selectionReceipt) {
        assert.equal(writes.length, 0);
        selections.set(scope, (selections.get(scope) ?? 0) + 1);
        return {
          text: "Select the synthetic Link action",
          stopReason: "tool_use",
          usage,
          toolCalls: [
            {
              id: "fixture-select-link",
              toolName: "ToolSearch",
              args: { query: "select:LinkAction" },
            },
          ],
        };
      }
      assert.equal(selectionReceipt.is_error, undefined, "selection succeeded");
      assert.match(JSON.stringify(selectionReceipt), /schemaRef: select:LinkAction/);
      const definition = String(selectionReceipt.content)
        .split("\n")
        .find((line) => line.startsWith('{"name":"LinkAction"'));
      assert.ok(definition, "discovery returns the complete LinkAction schema");
      const schema = JSON.parse(definition);
      assert.equal(schema.name, "LinkAction");
      assert.ok(schema.inputSchema.properties.provider);
      assert.ok(schema.inputSchema.properties.action);
      assert.ok(schema.inputSchema.properties.params);
      assert.match(String(selectionReceipt.content), /Use CallTool/);
      const unknown = JSON.stringify(request.messages).includes("fixture unknown");
      return writes.length >= (mismatch ? 4 : 1)
        ? { text: "Model claims success", toolCalls: [], stopReason: "stop", usage }
        : {
            text: "Creating the synthetic fixture",
            stopReason: "tool_use",
            usage,
            toolCalls: [
              {
                id: mismatch ? `fixture-create-${writes.length + 1}` : "fixture-create",
                toolName: "CallTool",
                args: {
                  name: "LinkAction",
                  args: {
                    provider: "github",
                    action: "create_issue",
                    connectionId: credential.id,
                    params: {
                      owner: "fixture",
                      repo: mismatch ? "mismatch" : unknown ? "unknown" : "success",
                      title: "Synthetic issue",
                      body: "Synthetic body",
                    },
                  },
                },
              },
            ],
          };
    }
  }
  core.registerProvider("verified-write-fixture", FixtureProvider);
  const createEngine = (maxTurns = 4) => {
    // Explicitly confined SDK consumer; no user settings, modules, memory or title.
    const engine = new core.Engine({
      llm: { provider: "verified-write-fixture", model: "synthetic", apiKey: "synthetic" },
      cwd: root,
      sessionStorageDir: join(root, "sessions"),
      settingsScope: "isolated",
      enabledBuiltinTools: ["LinkAction"],
      // One additional model step selects LinkAction before the original write/final flow.
      maxTurns,
      headless: true,
      isSubAgent: true,
      permissionMode: "bypassPermissions",
      askUser: async () => "允许执行",
      behaviorProfiles: [
        {
          id: "verification-fixture",
          disableSessionTitle: true,
          disableHooks: true,
          disableInstructions: true,
          disableMemoryContext: true,
          disableCapabilityContext: true,
          disableSourcesContext: true,
          disableMcp: true,
        },
      ],
    });
    engine.getHookRegistry().clear();
    return engine;
  };
  const engine = createEngine();
  try {
    const verified = await engine.run("fixture success", {
      sessionId: "verified-session",
      clientMessageId: "verified-input",
      behaviorMode: "verification-fixture",
    });
    assert.equal(verified.reason, "completed");
    let retainedReceipt;
    if (process.argv.includes("--retention")) {
      const seeded = seedRetentionMetadata(join(root, "sessions"));
      retainedReceipt = seeded.original;
    }
    const events = [];
    const uncertain = await engine.run("fixture unknown", {
      sessionId: "unknown-session",
      clientMessageId: "unknown-input",
      behaviorMode: "verification-fixture",
      onStream: (event) => events.push(event),
    });
    assert.equal(uncertain.reason, "unverified_write");
    assert.ok(uncertain.text.includes("尚未通过独立回读验证"));
    assert.ok(
      events.some((event) => event.type === "turn_complete" && event.reason === "unverified_write"),
    );
    const state = JSON.parse(
      readFileSync(join(root, "sessions/unknown-session/state.json"), "utf8"),
    );
    assert.equal(state.status, "unverified_write");
    assert.equal(state.toolSelection.version, 2);
    assert.ok(state.toolSelection.discovered.includes("LinkAction"));
    assert.ok(!state.toolSelection.names.includes("LinkAction"));
    const transcript = readFileSync(
      join(root, "sessions/unknown-session/transcript.jsonl"),
      "utf8",
    );
    assert.ok(transcript.includes("尚未通过独立回读验证"));
    const transcriptEvents = transcript
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(
      transcriptEvents.some(
        (event) =>
          event.type === "tool_use" &&
          event.data.toolName === "LinkAction" &&
          event.data.wireToolName === "CallTool",
      ),
      "authority and operation tracking use the real tool name",
    );
    assert.ok(
      transcriptEvents.some(
        (event) =>
          event.type === "message" &&
          event.data.role === "assistant" &&
          JSON.stringify(event.data).includes('"name":"CallTool"'),
      ),
      "durable model history preserves the original wrapper",
    );
    if (retainedReceipt) {
      const ledger = JSON.parse(
        readFileSync(join(root, "sessions/.operations/ledger.json"), "utf8"),
      );
      assert.equal(ledger.schema, 2);
      assert.equal(ledger.records[retainedReceipt.id], undefined);
      assert.ok(Object.values(ledger.records).some((receipt) => receipt.state === "unknown"));
      const prefix = retainedReceipt.id.slice(0, 2);
      const bucket = JSON.parse(
        readFileSync(
          join(
            root,
            "sessions/.operations/archives",
            `${prefix}-${ledger.archives.buckets[prefix].digest}.json`,
          ),
          "utf8",
        ),
      );
      assert.deepEqual(
        bucket.records.find((receipt) => receipt.id === retainedReceipt.id),
        retainedReceipt,
      );
    }
  } finally {
    await engine.dispose();
  }
  const restarted = createEngine();
  try {
    const resumed = await restarted.run("fixture unknown; continue", {
      sessionId: "unknown-session",
      clientMessageId: "unknown-continue",
      behaviorMode: "verification-fixture",
    });
    assert.equal(resumed.reason, "unverified_write");
  } finally {
    await restarted.dispose();
  }
  if (process.argv.includes("--long-replay")) {
    const phases = Array.from({ length: 3 }, (_, phase) =>
      Array.from({ length: 8 }, (_, step) => ({
        name: `resume phase ${phase + 1}, step ${step + 1}`,
        input: `fixture unknown; resume phase ${phase + 1} step ${step + 1}`,
        options: {
          sessionId: "unknown-session",
          clientMessageId: `unknown-replay-${phase}-${step}`,
          behaviorMode: "verification-fixture",
        },
        expectReason: "unverified_write",
      })),
    );
    const report = await runOperationReplay({
      phases,
      createEngine,
      onResult(name, result) {
        assert.match(
          result.text,
          /尚未通过独立回读验证/,
          name + " reports the verified write state",
        );
      },
    });
    process.stdout.write(JSON.stringify({ type: "operation-replay", ...report }) + "\n");
  }
  const repeating = createEngine(7);
  try {
    const mismatch = await repeating.run("fixture mismatch", {
      sessionId: "mismatch-session",
      clientMessageId: "mismatch-input",
      behaviorMode: "verification-fixture",
    });
    assert.equal(mismatch.reason, "unverified_write");
    assert.equal(mismatchReplies, 4);
  } finally {
    await repeating.dispose();
    core.setDefaultCredentialAccess(null);
  }
  assert.equal(selections.size, 3);
  assert.ok(
    [...selections.values()].every((count) => count === 1),
    "restart reuses discovered schemas without selecting again",
  );
  process.stdout.write("compiled SDK Engine verified-write lifecycle passed\n");
  process.stdin.destroy();
} else {
  const root = mkdtempSync(join(tmpdir(), "codeshell-verified-sdk-"));
  const calls = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body);
    assert.equal(request.url, "/link");
    calls.push(input);
    if (input.action === "create_issue" && input.params.repo === "unknown") {
      request.socket.destroy();
      return;
    }
    const repository = `https://api.github.com/repos/${input.params.owner}/${input.params.repo}`;
    const data =
      input.action === "list_issues"
        ? { issues: [] }
        : {
            id: 1007,
            number: 7,
            title: "Synthetic issue",
            body: "Synthetic body",
            state: "open",
            repository_url: repository,
            url: `${repository}/issues/7`,
          };
    if (input.action === "get_issue" && input.params.repo === "mismatch")
      data.title = "Different observed title";
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const home = join(root, "private-home"),
    receipts = join(root, "guard-receipts.jsonl");
  mkdirSync(join(home, ".code-shell"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".code-shell/settings.json"), "{}", { mode: 0o600 });
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      "--worker",
      ...process.argv.slice(2).filter((flag) => ["--retention", "--long-replay"].includes(flag)),
    ],
    {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...confinedWorkerEnvironment(
          process.env,
          home,
          origin,
          new URL("./runtime-cost-smoke-isolation.mjs", import.meta.url).href,
        ),
        CODESHELL_COST_SMOKE_GUARD_LOG: receipts,
        CODE_SHELL_DATA_ROOT: join(root, "data"),
        AGENT_CWD: root,
        CODE_SHELL_CAPABILITY_MODULES: `${linkProviderModuleUrl}#createLinkProviderModule`,
        CODE_SHELL_DEV: "0",
        CODESHELL_SELF_UPDATE_CHECK: "0",
      },
    },
  );
  let output = "";
  child.stdout.on("data", (data) => {
    output += String(data);
  });
  child.stderr.on("data", (data) => {
    output += String(data);
  });
  const timeout = setTimeout(
    () => child.kill("SIGKILL"),
    process.argv.includes("--long-replay") ? 90_000 : 30_000,
  );
  try {
    for (let i = 0; i < 100 && !existsSync(receipts); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(existsSync(receipts), "Missing pre-bootstrap guard receipt");
    const receipt = JSON.parse(readFileSync(receipts, "utf8").trim());
    assert.equal(receipt.pid, child.pid);
    assert.equal(receipt.ppid, process.pid);
    assert.equal(receipt.origin, origin);
    assert.equal(receipt.homeId, createHash("sha256").update(home).digest("hex"));
    const exited = once(child, "exit");
    child.stdin.write("start\n");
    const [code] = await exited;
    assert.equal(code, 0, output.slice(-4000));
    assert.deepEqual(
      calls.filter((call) => call.params.repo === "success").map((call) => call.action),
      ["list_issues", "create_issue", "get_issue"],
    );
    assert.deepEqual(
      calls.filter((call) => call.params.repo === "unknown").map((call) => call.action),
      ["list_issues", "create_issue"],
    );
    assert.deepEqual(
      calls.filter((call) => call.params.repo === "mismatch").map((call) => call.action),
      ["list_issues", "create_issue", "get_issue", "get_issue"],
    );
    if (process.argv.includes("--long-replay")) {
      const line = output
        .split("\n")
        .find((entry) => entry.startsWith('{"type":"operation-replay",'));
      assert.ok(line, "The guarded worker produced a replay report");
      const report = JSON.parse(line);
      assert.deepEqual(report, {
        type: "operation-replay",
        phases: 3,
        turns: 24,
        reasons: { unverified_write: 24 },
      });
      assert.equal(
        calls.filter((call) => call.action === "create_issue" && call.params.repo === "unknown")
          .length,
        1,
      );
      process.stdout.write(
        JSON.stringify({ ...report, uncertainWritesSent: 1, uncertainWritesReplayed: 0 }) + "\n",
      );
    }
    assert.ok(output.includes("compiled SDK Engine verified-write lifecycle passed"));
    process.stdout.write(
      "Verified Link write smoke passed: actual Node SDK Engine, bounded independent readbacks, durable correction, restart without duplicate send; guarded worker confirmed.\n",
    );
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    rmSync(root, { recursive: true, force: true });
  }
}
