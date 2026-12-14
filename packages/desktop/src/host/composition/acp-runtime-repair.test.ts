import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  acquireOutputHistoryRecovery,
  outputHistoryRecoveryRevision,
} from "../../main/session-output-history-lease.js";
import { startExternalRendererSession } from "../../main/external-runtime-renderer-start.js";
import { createExternalRuntimeCommands } from "./external-runtime-commands.js";
import { ExternalRuntimeDirectory } from "./external-runtime-directory.js";
import type { ExternalRuntimeServiceDeps } from "../../main/external-runtime-service.js";
import { ExternalRuntimeService } from "../../main/external-runtime-service.js";
import {
  readExternalRuntimeBinding,
  writeExternalRuntimeBinding,
} from "../../main/external-runtime-binding.js";

type Server = { type: string; url: string; headers: { name: string; value: string }[] };
type Counts = { opens: number; closed: number; new: number; load: number; prompt: number };
const dispose: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of dispose.splice(0).reverse()) await close();
});

function fixture({
  http = true,
  host = true,
  id = "provider-session",
  writer,
}: {
  http?: boolean;
  host?: boolean;
  id?: unknown;
  writer?: typeof writeExternalRuntimeBinding;
} = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-acp-repair-")));
  dispose.push(async () => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, "external-runtimes");
  const counts: Counts = { opens: 0, closed: 0, new: 0, load: 0, prompt: 0 };
  const servers: Server[][] = [];
  const resumed: unknown[] = [];
  let disconnect = () => {};
  let hostTools = host;
  mkdirSync(path);
  writeFileSync(join(cwd, "fixture"), "#!/bin/sh\nexit 94\n", { mode: 0o700 });
  const directory = new ExternalRuntimeDirectory(
    cwd,
    { PATH: cwd },
    {
      open(invocation) {
        counts.opens++;
        const newSessionId = typeof id === "function" ? id(counts.opens, invocation.args[0]) : id;
        const readable = new PassThrough();
        const writable = new PassThrough();
        disconnect = () => readable.end();
        writable.on("data", (bytes: Buffer) => {
          const message = JSON.parse(String(bytes));
          let result: Record<string, unknown> = {};
          switch (message.method) {
            case "initialize":
              result = {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, mcpCapabilities: { http } },
              };
              break;
            case "session/new":
              counts.new++;
              servers.push(message.params.mcpServers);
              result = { sessionId: newSessionId };
              break;
            case "session/load":
              counts.load++;
              resumed.push(message.params.sessionId);
              servers.push(message.params.mcpServers);
              break;
            case "session/prompt":
              counts.prompt++;
              result = { stopReason: "end_turn" };
              break;
          }
          readable.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
        });
        return {
          readable,
          writable,
          async close() {
            counts.closed++;
            readable.destroy();
            writable.end();
          },
        };
      },
    },
  );

  function approve(runtimeId: string) {
    const source = runtimeId + ".json";
    writeFileSync(
      join(path, source),
      JSON.stringify({
        id: runtimeId,
        displayName: runtimeId,
        protocol: "acp",
        options: ["resume"],
        launch: { command: "fixture", args: [runtimeId] },
      }),
    );
    const candidate = directory
      .inspect()
      .find((row) => "review" in row && row.review.source === source);
    if (!candidate || !("review" in candidate)) throw Error("Missing ACP review fixture");
    directory.approve(candidate.review);
  }

  function makeService(
    prepareRuntimeLaunch?: ExternalRuntimeServiceDeps["prepareRuntimeLaunch"],
    overrides?: Partial<ExternalRuntimeServiceDeps>,
  ) {
    const service = new ExternalRuntimeService({
      featureFlags: () => ({ external_agent_runtime: true, external_host_tools: hostTools }),
      readMainAuthority: () => ({ projectTrusted: true }),
      runtimeDirectory: directory,
      admitRuntime: directory.admit.bind(directory),
      writeBinding: writer,
      prepareRuntimeLaunch,
      registerSession() {},
      releaseSession() {},
      emit() {},
      ...overrides,
    });
    dispose.push(() => service.stopAll());
    return { service, commands: createExternalRuntimeCommands(service).methods };
  }

  approve("repair");
  const sessionId = crypto.randomUUID();
  const request = {
    cwd,
    kind: "acp" as const,
    sessionId,
    runtimeId: "repair",
    modelKey: "external-runtime/acp/repair/",
  };
  return {
    cwd,
    request,
    counts,
    servers,
    resumed,
    directory,
    approve,
    makeService,
    disconnect: () => disconnect(),
    narrow: (enabled: boolean) => {
      hostTools = enabled;
    },
  };
}

async function bridgeRequest(server: Server, method: string, params: object = {}) {
  const url = new URL(server.url);
  if (
    server.type !== "http" ||
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/mcp" ||
    url.search ||
    url.hash
  )
    throw Error("Unexpected MCP fixture URL");
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  return { status: response.status, payload: text ? JSON.parse(text) : undefined };
}

test.each([
  [false, true],
  [false, false],
  [true, false],
  [true, true],
])("R1 HTTP=%s and Host=%s agree across wire, factory and Desktop startup", async (http, host) => {
  const f = fixture({ http, host });
  const { service, commands } = f.makeService();
  const session = await service.ensure(f.request);
  const started = await commands.ensure(f.request);
  const names = session.listTools().map(({ name }) => name);
  const offered = http && host;
  console.log(
    "R1",
    JSON.stringify({
      http,
      host,
      servers: f.servers[0].length,
      factory: names.length,
      started: started.tools.length,
    }),
  );
  expect(f.servers[0]).toHaveLength(offered ? 1 : 0);
  expect(names.includes("Read")).toBe(offered);
  expect(started.tools).toEqual(names);
  expect(started.acpCapabilities).toMatchObject({
    reviewedTools: offered ? "offered" : "unsupported",
    structuredQuestions: "unsupported",
  });
  expect(names.includes("AskUserQuestion")).toBe(false);
  if (!offered) expect(names).toEqual([]);
  else {
    const { payload } = await bridgeRequest(f.servers[0][0], "tools/list");
    expect(payload.result.tools.map(({ name }: { name: string }) => name)).toEqual(names);
  }
  await commands.stop(f.request.sessionId);
  expect(session.listTools()).toEqual([]);
});

test("R1 narrowed Host authority removes offered tools from both lists and calls", async () => {
  const f = fixture();
  const { service } = f.makeService();
  const session = await service.ensure(f.request);
  const server = f.servers[0][0];
  expect(session.listTools().some(({ name }) => name === "Read")).toBe(true);
  f.narrow(false);
  const { payload } = await bridgeRequest(server, "tools/list");
  expect(session.listTools()).toEqual([]);
  expect(payload.result.tools).toEqual([]);
  expect(session.acpCapabilities?.reviewedTools).toBe("unsupported");
  const denied = await bridgeRequest(server, "tools/call", {
    name: "Read",
    arguments: { file_path: join(f.cwd, "fixture") },
  });
  expect(denied.payload.result.isError).toBe(true);
});

test.each(["close", "disconnect", "revoke"] as const)(
  "R1 cached session reports no tools after %s",
  async (action) => {
    const f = fixture();
    const { service, commands } = f.makeService();
    const session = await service.ensure(f.request);
    const server = f.servers[0][0];
    if (action === "close") await session.close();
    else if (action === "disconnect") {
      f.disconnect();
      for (let tries = 0; tries < 100 && !f.counts.closed; tries++) await Bun.sleep(5);
      expect(f.counts.closed).toBe(1);
    } else f.directory.revoke("repair.json");
    expect(session.listTools()).toEqual([]);
    expect(session.acpCapabilities).toBeUndefined();
    await commands.stop(f.request.sessionId);
    await expect(bridgeRequest(server, "tools/list")).rejects.toThrow();
  },
);

test.each([
  ["4097 characters", "x".repeat(4097)],
  ["NUL", "x\0y"],
  ["empty", ""],
  ["blank", " \t"],
] as const)("R2 rejects %s before publishing a session or sending input", async (label, id) => {
  const f = fixture({ id });
  const { service, commands } = f.makeService();
  const result = await commands.ensure(f.request).catch((error: unknown) => error);
  console.log(
    "R2 invalid",
    label,
    JSON.stringify({ ...f.counts, started: !(result instanceof Error) }),
  );
  expect(result).toMatchObject({ code: "EXTERNAL_RUNTIME_ACP_SESSION_ID_INVALID" });
  expect(service.view(f.request.sessionId)?.live).not.toBe(true);
  expect(readExternalRuntimeBinding(f.request.sessionId)).toBeUndefined();
  expect(SessionManager.readSessionState(f.request.sessionId)).toMatchObject({ status: "paused" });
  expect(f.counts).toEqual({ opens: 1, closed: 1, new: 1, load: 0, prompt: 0 });
  await expect(commands.ensureContinuation(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  expect(f.counts.opens).toBe(1);
});

test("R2 preserves a 4096-unit ID and avoids replay after ordinary and strict cold continuation", async () => {
  const id = " " + "x".repeat(4094) + "\t";
  const f = fixture({ id });
  const first = f.makeService();
  const second = f.makeService();
  const third = f.makeService();
  expect((await first.commands.ensure(f.request)).runtimeSessionId).toBe(id);
  expect(readExternalRuntimeBinding(f.request.sessionId)?.runtimeSessionId).toBe(id);
  const input = { text: "once", clientMessageId: "op" };
  const receipt = await first.commands.send(f.request.sessionId, input);
  expect(receipt.ok).toBe(true);
  await first.commands.stop(f.request.sessionId);
  expect(await second.commands.lookupSubmission(f.request, input)).toEqual(receipt);
  expect((await second.commands.ensure(f.request)).runtimeSessionId).toBe(id);
  expect(await second.commands.send(f.request.sessionId, input)).toEqual(receipt);
  await second.commands.stop(f.request.sessionId);
  expect((await third.commands.ensureContinuation(f.request)).runtimeSessionId).toBe(id);
  expect(f.resumed).toEqual([id, id]);
  console.log("R2 valid", JSON.stringify({ length: id.length, ...f.counts }));
  expect(f.counts).toEqual({ opens: 3, closed: 2, new: 1, load: 2, prompt: 1 });
});

test("R2 a real binding write failure closes the new runtime and fences a cold retry", async () => {
  const f = fixture({
    writer(sessionId, binding) {
      const target = join(sessionsRoot(), sessionId, "external-runtime.json");
      mkdirSync(target);
      writeExternalRuntimeBinding(sessionId, binding);
    },
  });
  const first = f.makeService();
  const result = await first.commands.ensure(f.request).catch((error: unknown) => error);
  console.log(
    "R2 write error",
    JSON.stringify({ ...f.counts, started: !(result instanceof Error) }),
  );
  expect(result).toMatchObject({ code: "EXTERNAL_RUNTIME_ACP_BINDING_WRITE_FAILED" });
  const input = { text: "once", clientMessageId: "failed-op" };
  await expect(first.commands.send(f.request.sessionId, input)).rejects.toThrow();
  expect(first.service.view(f.request.sessionId)?.live).not.toBe(true);
  expect(SessionManager.readSessionState(f.request.sessionId)?.runId).toBeUndefined();
  // The failure must still be known after removing the filesystem obstacle and replacing the service.
  rmSync(join(sessionsRoot(), f.request.sessionId, "external-runtime.json"), { recursive: true });
  const second = f.makeService();
  expect(await second.commands.lookupSubmission(f.request, input)).toBeUndefined();
  await expect(second.commands.ensure(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  await expect(second.commands.ensureContinuation(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  expect(f.counts).toEqual({ opens: 1, closed: 1, new: 1, load: 0, prompt: 0 });
});

test("R2 missing established binding blocks ordinary reopen, but preserves receipt and permits explicit new target", async () => {
  const f = fixture();
  const first = f.makeService();
  const second = f.makeService();
  await first.commands.ensure(f.request);
  const input = { text: "once", clientMessageId: "lost-binding-op" };
  const receipt = await first.commands.send(f.request.sessionId, input);
  await first.commands.stop(f.request.sessionId);
  unlinkSync(join(sessionsRoot(), f.request.sessionId, "external-runtime.json"));
  expect(await second.commands.lookupSubmission(f.request, input)).toEqual(receipt);
  await expect(second.commands.ensure(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  await expect(second.commands.ensureContinuation(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  expect(f.counts).toEqual({ opens: 1, closed: 1, new: 1, load: 0, prompt: 1 });
  f.approve("reselected");
  await second.commands.ensure({
    ...f.request,
    runtimeId: "reselected",
    modelKey: "external-runtime/acp/reselected/",
  });
  await second.commands.ensure({ ...f.request, sessionId: crypto.randomUUID() });
  expect(f.counts.new).toBe(3);
  expect(f.counts.prompt).toBe(1);
});

test("R2 legacy ACP with a recorded run and missing binding refuses ordinary reopen", async () => {
  const f = fixture();
  const model = f.request.modelKey;
  const sessions = new SessionManager();
  sessions.create(f.cwd, model, "acp", f.request.sessionId);
  sessions.updateSessionState(f.request.sessionId, { runId: "legacy-run", status: "completed" });
  const { commands } = f.makeService();
  await expect(commands.ensure(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  expect(f.counts.new).toBe(0);
});

test("R2 a saved model choice without an established ACP session permits new setup", async () => {
  const f = fixture();
  new SessionManager().create(f.cwd, f.request.modelKey, "acp", f.request.sessionId);
  const { commands } = f.makeService();
  expect((await commands.ensure(f.request)).runtimeSessionId).toBe("provider-session");
  expect(f.counts).toEqual({ opens: 1, closed: 0, new: 1, load: 0, prompt: 0 });
});

test("R2 loss of a live binding closes the connection before accepting new input", async () => {
  const f = fixture();
  const { service, commands } = f.makeService();
  await commands.ensure(f.request);
  unlinkSync(join(sessionsRoot(), f.request.sessionId, "external-runtime.json"));
  const input = { text: "must not send", clientMessageId: "live-binding-loss" };
  await expect(commands.send(f.request.sessionId, input)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  expect(await commands.lookupSubmission(f.request, input)).toBeUndefined();
  expect(service.view(f.request.sessionId)?.live).not.toBe(true);
  expect(f.counts).toEqual({ opens: 1, closed: 1, new: 1, load: 0, prompt: 0 });
});

test("R2 never loads a different valid ID substituted into an established sidecar", async () => {
  const f = fixture();
  const first = f.makeService();
  await first.commands.ensure(f.request);
  await first.commands.stop(f.request.sessionId);
  const binding = readExternalRuntimeBinding(f.request.sessionId)!;
  writeExternalRuntimeBinding(f.request.sessionId, { ...binding, runtimeSessionId: "substituted" });
  const second = f.makeService();
  await expect(second.commands.ensure(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  await expect(second.commands.ensureContinuation(f.request)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE",
  });
  expect(f.counts).toEqual({ opens: 1, closed: 1, new: 1, load: 0, prompt: 0 });
});

const unavailable = { code: "EXTERNAL_RUNTIME_CONTINUATION_UNAVAILABLE" };
const firstOp = { text: "first fixture input", clientMessageId: "first-input" };

function acpRequest(
  request: ReturnType<typeof fixture>["request"],
  runtimeId: string,
  sessionId = request.sessionId,
) {
  return { ...request, sessionId, runtimeId, modelKey: `external-runtime/acp/${runtimeId}/` };
}

function workbench(
  f: ReturnType<typeof fixture>,
  commands: ReturnType<typeof f.makeService>["commands"],
  modelKey: string,
) {
  return startExternalRendererSession(
    commands,
    { sessionId: f.request.sessionId, cwd: f.cwd, modelKey },
    77,
    () => {},
    async () => ({}),
    async () => ({ cwd: f.cwd, mainRoot: f.cwd, assertStartAuthority: () => {} }),
  );
}

function installClaudeFixture(f: ReturnType<typeof fixture>, local: boolean) {
  const executable = join(f.cwd, local ? "local-fixture" : "claude");
  writeFileSync(
    executable,
    `#!${process.execPath}\n` +
      'import {readFileSync} from "node:fs";readFileSync(0,"utf8");' +
      'console.log(JSON.stringify({type:"system",subtype:"init",session_id:"controlled-claude",capabilities:{releaseIdle:false}}));' +
      'console.log(JSON.stringify({type:"result",subtype:"success",is_error:false}));\n',
    { mode: 0o700 },
  );
  if (local) {
    writeFileSync(
      join(f.cwd, "external-runtimes", "local-claude.json"),
      JSON.stringify({
        id: "local-claude",
        protocol: "claude-stream-json",
        displayName: "Local fixture",
        launch: { command: "local-fixture" },
      }),
    );
    const row = f.directory
      .inspect()
      .find((row) => "review" in row && row.review.id === "local-claude");
    if (!row || !("review" in row)) throw Error("Missing Claude review fixture");
    f.directory.approve(row.review);
  }
  return {
    launch: async () => ({ command: executable, env: { PATH: f.cwd } }),
    modelKey: local ? "external-runtime/claude-stream-json/local-claude/" : "claude-code/sonnet",
  };
}

for (const local of [false, true]) {
  test(`confirmed ${local ? "local" : "built-in"} Claude switch permits ACP selection again`, async () => {
    const f = fixture({ id: (opens: number) => `acp-${opens}` });
    const { modelKey, launch } = installClaudeFixture(f, local);
    const a = f.makeService().commands;
    const first = await workbench(f, a, f.request.modelKey);
    const receipt = await a.send(f.request.sessionId, firstOp, 77);
    expect(receipt.ok).toBe(true);
    await a.stop(f.request.sessionId, 77);

    const b = f.makeService(launch).commands;
    const selected = await workbench(f, b, modelKey);
    expect(selected.tools).toContain("Read");
    expect(
      (await b.send(f.request.sessionId, { ...firstOp, clientMessageId: "claude-step" }, 77)).ok,
    ).toBe(true);
    await b.stop(f.request.sessionId, 77);
    expect(readExternalRuntimeBinding(f.request.sessionId)?.runtimeSessionId).toBe(
      "controlled-claude",
    );

    const c = f.makeService().commands;
    const resumed = await workbench(f, c, f.request.modelKey);
    expect(first.runtimeSessionId).toBe("acp-1");
    expect(resumed.runtimeSessionId).toBe("acp-2");
    expect(await c.lookupSubmission(f.request, firstOp)).toEqual(receipt);
    expect(
      readOutputJournal(sessionsRoot(), f.request.sessionId).frames.filter(
        ({ event }) => event.type === "turn_complete",
      ),
    ).toHaveLength(2);
    expect(f.resumed).toEqual([]);
    await c.stop(f.request.sessionId, 77);
    expect(f.counts).toEqual({ opens: 2, closed: 2, new: 2, load: 0, prompt: 1 });
  });
}

for (const legacy of [false, true]) {
  for (const different of [false, true]) {
    test(`rejects a ${legacy ? "legacy" : "current"} sidecar from another business session (different target: ${different})`, async () => {
      const f = fixture({ id: (opens: number, name: string) => `${name}-${opens}` });
      f.approve("second-runtime");
      const x = f.makeService().commands;
      await x.ensure(f.request);
      const receipt = await x.send(f.request.sessionId, firstOp);
      await x.stop(f.request.sessionId);
      const other = acpRequest(
        f.request,
        different ? "second-runtime" : f.request.runtimeId,
        crypto.randomUUID(),
      );
      const foreign = await x.ensure(other);
      await x.stop(other.sessionId);
      const path = (id: string) => join(sessionsRoot(), id, "external-runtime.json");
      const copied = JSON.parse(readFileSync(path(other.sessionId), "utf8"));
      if (legacy) {
        delete copied.ownerSessionId;
        const statePath = join(sessionsRoot(), f.request.sessionId, "state.json");
        const state = JSON.parse(readFileSync(statePath, "utf8"));
        state.externalAcpBinding = {
          runtimeId: f.request.runtimeId,
          cwd: f.cwd,
          sessionIdDigest: createHash("sha256").update(JSON.stringify("repair-1")).digest("hex"),
        };
        writeFileSync(statePath, JSON.stringify(state));
        rmSync(join(sessionsRoot(), f.request.sessionId, "external-runtime-confirmation.json"), {
          force: true,
        });
      }
      writeFileSync(path(f.request.sessionId), JSON.stringify(copied));
      const cold = f.makeService().commands;
      const target = acpRequest(f.request, other.runtimeId);
      await expect(cold.ensureContinuation(target)).rejects.toMatchObject(unavailable);
      expect(await cold.lookupSubmission(f.request, firstOp)).toEqual(receipt);
      expect(f.counts).toEqual({ opens: 2, closed: 2, new: 2, load: 0, prompt: 1 });

      if (different) {
        const selected = await cold.ensure(target);
        expect(selected.runtimeSessionId).toBe("second-runtime-3");
        expect(selected.runtimeSessionId).not.toBe(foreign.runtimeSessionId);
      } else {
        await expect(cold.ensure(target)).rejects.toMatchObject(unavailable);
      }
      expect(f.resumed).toEqual([]);
      expect(f.counts.prompt).toBe(1);
    });
  }
}

test("an unconfirmed Claude selection leaves the original ACP binding and receipt usable", async () => {
  const f = fixture();
  const claude = installClaudeFixture(f, false);
  const a = f.makeService().commands;
  const first = await workbench(f, a, f.request.modelKey);
  const receipt = await a.send(f.request.sessionId, firstOp, 77);
  await a.stop(f.request.sessionId, 77);
  const previous = readExternalRuntimeBinding(f.request.sessionId);

  const b = f.makeService(claude.launch).commands;
  const pending = await workbench(f, b, claude.modelKey);
  expect(pending.runtimeSessionId).toBeNull();
  await b.stop(f.request.sessionId, 77);
  expect(readExternalRuntimeBinding(f.request.sessionId)).toEqual(previous);

  const c = f.makeService().commands;
  expect(await c.lookupSubmission(f.request, firstOp)).toEqual(receipt);
  expect((await c.ensureContinuation(f.request)).runtimeSessionId).toBe(first.runtimeSessionId);
  expect(f.resumed).toEqual([first.runtimeSessionId]);
  expect(f.counts.prompt).toBe(1);
});

test("a failed ACP write after a switch leaves the original binding and protects the failed target", async () => {
  let failed = false;
  const f = fixture({
    id: (opens: number, name: string) => `${name}-${opens}`,
    writer(sessionId, binding) {
      writeExternalRuntimeBinding(sessionId, binding);
      if (binding.runtimeId === "switch-write-failure") {
        failed = true;
        throw Error("controlled failure after sidecar rename");
      }
    },
  });
  f.approve("switch-write-failure");
  const a = f.makeService().commands;
  const first = await a.ensure(f.request);
  const receipt = await a.send(f.request.sessionId, firstOp);
  await a.stop(f.request.sessionId);

  const target = acpRequest(f.request, "switch-write-failure");
  const b = f.makeService().commands;
  await expect(b.ensure(target)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_ACP_BINDING_WRITE_FAILED",
  });
  expect(failed).toBe(true);
  expect(readExternalRuntimeBinding(f.request.sessionId)?.runtimeSessionId).toBe(
    first.runtimeSessionId,
  );
  await expect(
    b.send(f.request.sessionId, { ...firstOp, clientMessageId: "not-started" }),
  ).rejects.toThrow();

  const c = f.makeService().commands;
  await expect(c.ensure(target)).rejects.toMatchObject(unavailable);
  await expect(c.ensureContinuation(target)).rejects.toMatchObject(unavailable);
  expect(await c.lookupSubmission(f.request, firstOp)).toEqual(receipt);
  expect((await c.ensureContinuation(f.request)).runtimeSessionId).toBe(first.runtimeSessionId);
  await expect(c.ensure(target)).rejects.toMatchObject(unavailable);
  expect(f.resumed).toEqual([first.runtimeSessionId]);
  expect(f.counts).toEqual({ opens: 3, closed: 2, new: 2, load: 1, prompt: 1 });
});

test("a Claude completion after the history fence changes cannot replace the ACP binding", async () => {
  const f = fixture();
  const claude = installClaudeFixture(f, false);
  const a = f.makeService().commands;
  const first = await workbench(f, a, f.request.modelKey);
  const receipt = await a.send(f.request.sessionId, firstOp, 77);
  await a.stop(f.request.sessionId, 77);
  const previous = readExternalRuntimeBinding(f.request.sessionId);
  const b = f.makeService(claude.launch, {
    async openProviderTurn() {
      return async () => acquireOutputHistoryRecovery(f.request.sessionId)();
    },
  }).commands;
  await workbench(f, b, claude.modelKey);
  await b.send(f.request.sessionId, { ...firstOp, clientMessageId: "fenced-claude" }, 77);
  await b.stop(f.request.sessionId, 77);
  expect(outputHistoryRecoveryRevision(f.request.sessionId)).toBe(1);
  expect(readExternalRuntimeBinding(f.request.sessionId)).toEqual(previous);

  const c = f.makeService().commands;
  expect(await c.lookupSubmission(f.request, firstOp)).toEqual(receipt);
  expect((await c.ensureContinuation(f.request)).runtimeSessionId).toBe(first.runtimeSessionId);
  expect(f.resumed).toEqual([first.runtimeSessionId]);
  expect(f.counts.prompt).toBe(1);
});

test("a confirmed Codex session permits ACP reselect and leaves both operation receipts readable", async () => {
  const f = fixture({ id: (opens: number) => `acp-${opens}` });
  const executable = join(f.cwd, "codex");
  writeFileSync(
    executable,
    `#!${process.execPath}
import { createInterface } from "node:readline";
const send = msg => console.log(JSON.stringify(msg));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  switch (method) {
    case "initialize": send({ id, result: { userAgent: "fixture" } }); break;
    case "thread/start": send({ id, result: { thread: { id: "controlled-codex" } } }); break;
    case "turn/start":
      send({ id, result: { turn: { id: "fixture-turn" } } });
      send({ method: "turn/completed", params: { threadId: "controlled-codex", turn: { id: "fixture-turn", status: "completed" } } });
      break;
    default: if (id !== undefined) send({ id, result: {} });
  }
}
`,
    { mode: 0o700 },
  );
  const a = f.makeService().commands;
  expect((await workbench(f, a, f.request.modelKey)).runtimeSessionId).toBe("acp-1");
  const receiptA = await a.send(f.request.sessionId, firstOp, 77);
  expect(receiptA.ok).toBe(true);
  await a.stop(f.request.sessionId, 77);

  const codex = {
    sessionId: f.request.sessionId,
    cwd: f.cwd,
    kind: "codex" as const,
    modelKey: "codex/fixture",
    model: "fixture",
  };
  const b = f.makeService(async () => ({ command: executable, env: { PATH: f.cwd } })).commands;
  expect((await workbench(f, b, codex.modelKey)).runtimeSessionId).toBe("controlled-codex");
  const codexOp = { ...firstOp, clientMessageId: "codex-step" };
  const receiptB = await b.send(f.request.sessionId, codexOp, 77);
  expect(receiptB.ok).toBe(true);
  await b.stop(f.request.sessionId, 77);

  const c = f.makeService().commands;
  expect(await c.lookupSubmission(f.request, firstOp)).toEqual(receiptA);
  expect(await c.lookupSubmission(codex, codexOp)).toEqual(receiptB);
  expect((await workbench(f, c, f.request.modelKey)).runtimeSessionId).toBe("acp-2");
  expect(f.resumed).toEqual([]);
  expect(f.counts.prompt).toBe(1);
});

test("unconfirmed reselection does not erase the evidence of a legacy ACP run with a missing binding", async () => {
  const f = fixture();
  const sessions = new SessionManager();
  sessions.create(f.cwd, f.request.modelKey, "acp", f.request.sessionId);
  sessions.updateSessionState(f.request.sessionId, { runId: "legacy", status: "completed" });
  const claude = installClaudeFixture(f, false);
  const selected = f.makeService(claude.launch).commands;
  expect((await workbench(f, selected, claude.modelKey)).runtimeSessionId).toBeNull();
  await selected.stop(f.request.sessionId, 77);
  const cold = f.makeService().commands;
  await expect(cold.ensure(f.request)).rejects.toMatchObject(unavailable);
  await expect(cold.ensureContinuation(f.request)).rejects.toMatchObject(unavailable);
  expect(f.counts.opens).toBe(0);
});
