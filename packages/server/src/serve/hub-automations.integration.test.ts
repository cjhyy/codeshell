import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { nativeNodeWorkerFixture } from "../../test-utils/native-node-worker.js";
import {
  SessionManager,
  installReviewedLocalPanelApp,
  previewLocalPanelApp,
} from "@cjhyy/code-shell-core";
import { startHeadlessServer, type HeadlessServer } from "./headless-server.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw Error(`Timed out: ${JSON.stringify(value)}`);
    await Bun.sleep(10);
  }
}

async function callAutomation(
  method: string,
  request: () => Promise<Response>,
  pollingRead = false,
) {
  const response = await request();
  const body = (await response.json()) as any;
  // The live Worker atomically replaces state.json. The Host's inode check
  // intentionally rejects a changing authorization snapshot; only this bounded
  // list poll treats that exact response as not ready. Never retry a mutation.
  if (
    pollingRead &&
    method === "list" &&
    response.status === 400 &&
    body?.code === "OPERATION_FAILED" &&
    body?.error === "会话存储正在变化，请重试。"
  )
    return undefined;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

test("automation list polling only waits for the exact changing-storage read rejection", async () => {
  const pending = { code: "OPERATION_FAILED", error: "会话存储正在变化，请重试。" };
  let reads = 0;
  const ready = { automations: [{ lastExecution: { status: "completed" } }] };
  const result = await until(
    () =>
      callAutomation(
        "list",
        async () => {
          reads++;
          return Response.json(reads === 1 ? pending : ready, { status: reads === 1 ? 400 : 200 });
        },
        true,
      ),
    (value) => value?.automations[0].lastExecution.status === "completed",
  );
  expect(result).toEqual(ready);
  expect(reads).toBe(2);
  for (const [method, status, body, pollingRead] of [
    ["list", 400, pending, false],
    ["list", 400, { ...pending, error: "different failure" }, true],
    ["list", 400, { ...pending, code: "PERMISSION_DENIED" }, true],
    ["list", 401, pending, true],
    ["list", 403, pending, true],
    ["runNow", 400, pending, true],
    ["createUnique", 400, pending, true],
    ["updateIfRevision", 400, pending, true],
    ["deleteIfRevision", 400, pending, true],
  ] as const) {
    let calls = 0;
    await expect(
      callAutomation(
        method,
        async () => {
          calls++;
          return Response.json(body, { status });
        },
        pollingRead,
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

test("Hub HTTP automation owns a real shared Worker Session across logout, competing runs and restart", async () => {
  const { workerEntryPath, codingCapabilityModule } = nativeNodeWorkerFixture();
  const root = mkdtempSync(join(tmpdir(), "hub-automation-real-"));
  const priorHome = process.env.HOME;
  const cwd = join(root, "project"),
    source = join(root, "panel"),
    dataDir = join(root, "data");
  process.env.HOME = join(root, "home");
  const gate = deferred(),
    entered = deferred();
  const proof = join(cwd, "automation-proof.txt");
  const errors: unknown[] = [];
  let first = true,
    discoveries = 0,
    writes = 0;
  let server: HeadlessServer | undefined;
  const sockets: WebSocket[] = [];
  const model = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (first && body.tools?.length) {
        first = false;
        entered.resolve();
        await gate.promise;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const frame = (delta: unknown, finish_reason: string | null = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "hub-fixture", object: "chat.completion.chunk", created: 1, model: "gpt-4o-mini", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      if (
        body.tools?.length &&
        !body.messages.some((message: any) => message.tool_call_id === "write-result")
      ) {
        const writeActive = body.tools.some((tool: any) => tool.function.name === "Write");
        const discovery = body.messages.find(
          (message: any) => message.role === "tool" && message.tool_call_id === "load-write",
        );
        const writeReady = writeActive || discovery !== undefined;
        if (discovery) {
          expect(discovery.content).toContain("inputSchema");
          expect(discovery.content).toContain("Write");
          expect(body.tools.some((tool: any) => tool.function.name === "CallTool")).toBe(true);
        }
        if (writeReady) writes++;
        else discoveries++;
        const writeArgs = { file_path: proof, content: "cloud automation completed\n" };
        frame({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: writeReady ? "write-result" : "load-write",
              type: "function",
              function: {
                name: writeActive ? "Write" : writeReady ? "CallTool" : "ToolSearch",
                arguments: JSON.stringify(
                  writeActive
                    ? writeArgs
                    : writeReady
                      ? { name: "Write", args: writeArgs }
                      : { query: "select:Write" },
                ),
              },
            },
          ],
        });
        frame({}, "tool_calls");
      } else {
        frame({ role: "assistant", content: "Automation result saved." });
        frame({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    })().catch((error) => {
      errors.push(error);
      res.destroy();
    });
  });
  try {
    mkdirSync(join(cwd, ".code-shell"), { recursive: true });
    // An isolated test directory can be under a checkout's ignored out/
    // directory. Give this fixture its own project and binding storage.
    const git = Bun.which("git");
    if (!git) throw new Error("Git is required for the isolated Hub project fixture");
    execFileSync(git, ["-C", cwd, "init", "-q", "--template="], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    mkdirSync(join(source, ".codeshell-panel"), { recursive: true });
    mkdirSync(join(source, "app"));
    writeFileSync(
      join(source, "app/index.html"),
      "<!doctype html><html><head></head><body>automation</body></html>",
    );
    writeFileSync(
      join(source, ".codeshell-panel/panel.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "automation-fixture",
        title: { default: "Automation" },
        version: "1.0.0",
        entry: "app/index.html",
        icon: "panel",
        placement: "right-dock",
        singleton: true,
        permissions: ["context.workspace", "context.session", "automations.manage"],
      }),
    );
    const input = { kind: "dir" as const, path: source };
    const preview = await previewLocalPanelApp(input);
    await installReviewedLocalPanelApp(input, preview.reviewToken, new Date().toISOString());
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const port = (model.address() as { port: number }).port;
    writeFileSync(
      join(cwd, ".code-shell/settings.local.json"),
      JSON.stringify({
        credentials: [
          {
            id: "fixture-key",
            catalogId: "openai",
            apiKey: "fixture",
            baseUrl: `http://127.0.0.1:${port}/v1`,
          },
        ],
        modelConnections: [
          {
            id: "automation-fixture",
            catalogId: "openai",
            tag: "text",
            model: "gpt-4o-mini",
            credentialId: "fixture-key",
          },
        ],
        defaults: { text: "automation-fixture" },
        permissions: { defaultMode: "default", rules: [{ tool: "Write", decision: "ask" }] },
        autoUpdates: false,
      }),
    );
    const options = {
      cwd,
      dataDir,
      workerEntryPath,
      execPath: "node",
      authMode: "hub" as const,
      port: 0,
      workerCapabilityModules: codingCapabilityModule,
    };
    const sessionManager = new SessionManager(join(dataDir, "worker/sessions"));
    const sessionId = sessionManager.create(cwd, "gpt-4o-mini", "openai").state.sessionId;
    server = await startHeadlessServer(options);
    let cookie = "";
    const api = (path: string, method = "GET", body?: unknown) =>
      fetch(server!.url + path, {
        method,
        headers: { cookie, origin: server!.url, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const setup = await api("/api/v1/auth/setup", "POST", {
      token: server.bootstrapToken,
      username: "tester",
      password: "automation-password-123",
    });
    expect(setup.status).toBe(200);
    cookie = setup.headers.get("set-cookie")!.split(";", 1)[0]!;
    const catalog = (await (await api("/api/v1/panels")).json()) as any;
    const binding = await api("/api/v1/panels/automation-fixture/binding", "PATCH", {
      bound: true,
      expectedRevision: catalog.panels[0].revision,
    });
    expect(binding.status).toBe(200);
    const latest = (await binding.json()) as any;
    const prepare = async () => {
      const response = await api("/api/v1/panels/runtime/prepare", "POST", {
        appId: "automation-fixture",
        revision: latest.panels[0].revision,
        sessionId,
      });
      const body = (await response.json()) as any;
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.context.availableMethods).toContain("automations.createUnique");
      expect(body.context.availableMethods).toContain("automations.updateIfRevision");
      expect(body.context.availableMethods).toContain("automations.deleteIfRevision");
      return `/api/v1/panels/runtime/${body.instanceId}/call`;
    };
    let endpoint = await prepare();
    const call = (method: string, params?: unknown) =>
      callAutomation(method, () =>
        api(endpoint, "POST", { method: `automations.${method}`, params }),
      );
    const definition = {
      name: "Cloud check",
      prompt: "Write the proof file.",
      schedule: "1d",
      key: "daily-check",
    };
    const created = await call("createUnique", definition);
    const job = created.result ?? created;
    expect(typeof job.id, JSON.stringify(created)).toBe("string");
    const replayed = await call("createUnique", definition);
    expect((replayed.result ?? replayed).id).toBe(job.id);
    const edited = await call("updateIfRevision", {
      id: job.id,
      expectedRevision: job.revision,
      prompt: "Write the proof file once.",
    });
    expect(edited.ok).toBe(true);
    expect(await call("deleteIfRevision", { id: job.id, expectedRevision: job.revision })).toEqual({
      ok: false,
      conflict: true,
    });
    expect(
      await call("updateIfRevision", {
        id: job.id,
        expectedRevision: job.revision,
        prompt: "stale",
      }),
    ).toEqual({ ok: false, conflict: true });
    // A record that a crash left damaged is still a conversation to continue.
    appendFileSync(join(dataDir, "worker/sessions", sessionId, "transcript.jsonl"), '{"id":"cut\n');
    await call("runNow", { id: job.id });
    let admissionTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        entered.promise,
        new Promise((_, reject) => {
          admissionTimer = setTimeout(() => reject(Error("model not reached")), 15000);
        }),
      ]);
    } finally {
      clearTimeout(admissionTimer);
    }
    const messages: any[] = [];
    const connect = async () => {
      const socket = new WebSocket(server!.url.replace("http", "ws") + "/ws", {
        headers: { cookie, origin: server!.url },
      });
      sockets.push(socket);
      socket.on("message", (raw) => {
        messages.push(JSON.parse(String(raw)));
      });
      await once(socket, "open");
      return socket;
    };
    const socket = await connect();
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "competing-run",
        method: "agent/run",
        params: { sessionId, task: "Do not interleave this turn." },
      }),
    );
    const busy = await until(
      async () => messages.find((value) => value.id === "competing-run"),
      Boolean,
    );
    expect(busy.error.code).toBe(-32009);
    expect((await api(`/api/v1/sessions/${sessionId}`, "PATCH", { archived: true })).status).toBe(
      409,
    );
    const snapshot = JSON.parse(
      readFileSync(join(dataDir, "panel-automations/records/cron.json"), "utf8"),
    );
    expect(snapshot.jobs[0].lastExecution.status).toBe("running");
    expect(snapshot.jobs[0].lastExecution.id).toBe(snapshot.jobs[0].lastRunId);
    expect((await api("/api/v1/auth/logout", "POST", {})).status).toBe(200);
    const login = await api("/api/v1/auth/login", "POST", {
      username: "tester",
      password: "automation-password-123",
    });
    expect(login.status).toBe(200);
    cookie = login.headers.get("set-cookie")!.split(";", 1)[0]!;
    endpoint = await prepare();
    const operator = await connect();
    gate.resolve();
    // This Panel may manage tasks but not write files, so a person decides.
    const asked = await until(
      async () =>
        (await Bun.file(proof).exists())
          ? { written: "without asking" }
          : messages.find((value) => value.method === "agent/approvalRequest")?.params,
      Boolean,
    );
    expect(asked).toMatchObject({ sessionId, request: { toolName: "Write" } });
    operator.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "operator",
        method: "agent/approve",
        params: { sessionId, requestId: asked.requestId, decision: { approved: true } },
      }),
    );
    const completed = await until(
      async () => {
        const value = await callAutomation(
          "list",
          () => api(endpoint, "POST", { method: "automations.list" }),
          true,
        );
        return value === undefined ? undefined : (value.result ?? value).automations[0];
      },
      (value) => value?.lastExecution?.status === "completed",
    );
    expect(readFileSync(proof, "utf8")).toBe("cloud automation completed\n");
    expect(completed.id).toBe(job.id);
    expect(completed.runCount).toBe(1);
    expect(writes).toBe(1);
    expect(discoveries).toBe(1);
    expect(errors).toEqual([]);
    for (const socket of sockets.splice(0)) socket.terminate();
    await server.close();
    server = await startHeadlessServer(options);
    const relogin = await api("/api/v1/auth/login", "POST", {
      username: "tester",
      password: "automation-password-123",
    });
    cookie = relogin.headers.get("set-cookie")!.split(";", 1)[0]!;
    endpoint = await prepare();
    const restoredResponse = await call("list");
    const restored = restoredResponse.result ?? restoredResponse;
    expect(restored.automations[0].lastExecution).toEqual(completed.lastExecution);
    expect(restored.automations[0].runCount).toBe(1);
    expect(server.bridge.hasChild()).toBe(false);
  } finally {
    gate.resolve();
    for (const socket of sockets) socket.terminate();
    await server?.close();
    model.closeAllConnections();
    await new Promise<void>((done) => model.close(() => done()));
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);
