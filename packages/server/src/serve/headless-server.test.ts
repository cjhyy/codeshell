// packages/server/src/serve/headless-server.test.ts
//
// Integration tests for the headless serve entry: HTTP passcode gate + static
// UI hosting + the WS ↔ stdio-worker JSON-RPC pipe. A tiny echo worker script
// (same pattern as worker-bridge-core.test.ts) stands in for the real
// agent-server-stdio, so the pipe is exercised end to end without an LLM.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { startHeadlessServer, type HeadlessServer } from "./headless-server.js";
import {
  CONTEXT_CANARY,
  PUBLIC_PROMPT,
  PUBLIC_ANSWER,
  contextPrivacySession,
} from "../../../../tests/helpers/context-privacy.js";
import { chatFromOutputJournal } from "../../../web/app/chat.js";
import type { SessionDetailData } from "../../../web/app/protocol.js";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";

const WORKER_SCRIPT = `
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (process.env.CODE_SHELL_NOTIFY_SESSION_INDEX === "1") {
      for (const extra of [{}, { id: "unexpected" }, { jsonrpc: "invalid" }]) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "host/teamSessionCreated", params: { proofId: "private-proof" }, ...extra }) + "\\n");
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "host/sessionIndexChanged", params: { ids: ["private-session"] } }) + "\\n");
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/received", params: { method: msg.method } }) + "\\n");
    if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { echo: msg.params ?? null, dataRoot: process.env.CODE_SHELL_DATA_ROOT } }) + "\\n");
    }
  }
});
`;

const PASSCODE = "serve-test-passcode";

let dir: string;
let entryPath: string;
let silentEntryPath: string;
let staticDir: string;
const servers: HeadlessServer[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cs-headless-serve-"));
  entryPath = join(dir, "echo-worker.cjs");
  writeFileSync(entryPath, WORKER_SCRIPT);
  silentEntryPath = join(dir, "silent-worker.cjs");
  writeFileSync(silentEntryPath, "process.stdin.resume();\n");
  staticDir = join(dir, "webapp");
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>cs web</title>ROOT_OK");
  writeFileSync(join(staticDir, "app.js"), "// app js");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function boot(
  options: {
    seedSession?: boolean;
    privateContext?: boolean;
    largeHistory?: boolean;
    workerEntryPath?: string;
    pendingWorkerResponseTtlMs?: number;
    pendingWorkerResponseReaperMs?: number;
  } = {},
): Promise<HeadlessServer> {
  const runtimeDir = mkdtempSync(join(dir, "runtime-"));
  const sessionRootDir = join(runtimeDir, "sessions");
  if (options.seedSession) {
    const sessionDir = join(sessionRootDir, "session-in-workspace");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "state.json"),
      JSON.stringify({
        sessionId: "session-in-workspace",
        kind: "work",
        cwd: dir,
        startedAt: 123,
        model: "test-model",
        status: "completed",
        turnCount: 1,
        runId: "run",
      }),
    );
    writeFileSync(
      join(sessionDir, "transcript.jsonl"),
      `${JSON.stringify({
        id: "m1",
        type: "message",
        timestamp: 123,
        turnNumber: 0,
        data: { role: "user", content: "Readable session title" },
      })}\n`,
    );
    if (options.largeHistory) {
      const legacy = [
        {
          id: "meta",
          type: "session_meta",
          timestamp: 123,
          data: { sessionId: "session-in-workspace" },
        },
        ...Array.from({ length: 3 }, (_, i) => ({
          id: `old-${i}`,
          type: "message",
          timestamp: 123,
          data: { role: "assistant", content: "中".repeat(220000) },
        })),
      ];
      writeFileSync(
        join(sessionDir, "transcript.jsonl"),
        legacy.map((event) => JSON.stringify(event) + "\n").join(""),
      );
      new SessionOutputJournal(sessionRootDir, "session-in-workspace", "run", "old-2").append({
        type: "text_delta",
        text: "new reply",
      });
    }
    const otherSessionDir = join(sessionRootDir, "session-outside-workspace");
    mkdirSync(otherSessionDir, { recursive: true });
    writeFileSync(
      join(otherSessionDir, "state.json"),
      JSON.stringify({
        sessionId: "session-outside-workspace",
        kind: "work",
        cwd: join(dir, "other-workspace"),
        startedAt: 456,
        model: "test-model",
        status: "completed",
        turnCount: 1,
      }),
    );
  }
  if (options.privateContext) {
    const { manager, bundle, checkpoint } = contextPrivacySession(
      sessionRootDir,
      dir,
      "private-context",
    );
    manager.startSessionRun(bundle.state, "privacy-run");
    new SessionOutputJournal(
      sessionRootDir,
      "private-context",
      "privacy-run",
      checkpoint.id,
    ).append({
      type: "text_delta",
      text: "Public journal answer",
    });
  }
  const server = await startHeadlessServer({
    host: "127.0.0.1",
    port: 0,
    cwd: dir,
    dataDir: join(runtimeDir, "serve-data"),
    workerEntryPath: options.workerEntryPath ?? entryPath,
    sessionRootDir,
    execPath: process.execPath,
    staticRootDir: staticDir,
    passcode: PASSCODE,
    ...(options.pendingWorkerResponseTtlMs
      ? { pendingWorkerResponseTtlMs: options.pendingWorkerResponseTtlMs }
      : {}),
    ...(options.pendingWorkerResponseReaperMs
      ? { pendingWorkerResponseReaperMs: options.pendingWorkerResponseReaperMs }
      : {}),
  });
  servers.push(server);
  return server;
}

async function authenticate(server: HeadlessServer): Promise<string> {
  const response = await fetch(`${server.url}/?passcode=${PASSCODE}`, {
    headers: { accept: "text/html" },
    redirect: "manual",
  });
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/");
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
  expect(cookie).toContain("cs_access=");
  return cookie;
}

function wsUrl(server: HeadlessServer): string {
  return `${server.url.replace(/^http/, "ws")}/ws`;
}

async function openWs(
  server: HeadlessServer,
  headers?: Record<string, string>,
): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl(server), { headers });
  // Swallow late error emissions (a rejected upgrade fires 'unexpected-response'
  // AND 'error' when the socket dies) so they never become unhandled.
  ws.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (e) => reject(e instanceof Error ? e : new Error(String(e))));
    ws.once("unexpected-response", (_req, res) =>
      reject(new Error(`upgrade rejected: ${res.statusCode}`)),
    );
  });
  return ws;
}

function nextMessage(
  ws: WebSocket,
  predicate?: (msg: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for ws message")), 5_000);
    const onMsg = (data: unknown): void => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (predicate && !predicate(msg)) return;
      clearTimeout(timer);
      ws.off("message", onMsg);
      resolve(msg);
    };
    ws.on("message", onMsg);
  });
}

describe("headless serve — HTTP gate + static", () => {
  test.each(["GET", "POST"])(
    "unauthenticated %s gets the passcode challenge before static method checks",
    async (method) => {
      const server = await boot();
      const res = await fetch(`${server.url}/`, { method, headers: { accept: "text/html" } });
      expect(res.status).toBe(401);
      expect(await res.text()).toContain("访问口令");
    },
  );

  test("a saved passcode is only replaced by one that was asked for", async () => {
    const runtimeDir = mkdtempSync(join(dir, "passcode-"));
    const start = async (passcode?: string) => {
      const server = await startHeadlessServer({
        host: "127.0.0.1",
        port: 0,
        cwd: dir,
        dataDir: runtimeDir,
        workerEntryPath: silentEntryPath,
        execPath: process.execPath,
        staticRootDir: staticDir,
        passcode,
      });
      servers.push(server);
      return server;
    };
    const record = join(runtimeDir, "access.json");
    await (await start(PASSCODE)).close();
    const saved = readFileSync(record, "utf8");

    // Past the size limit it is refused before it is read, whoever runs this.
    for (const unusable of [saved.padEnd(4 * 1024 + 1), saved.slice(0, 40)]) {
      writeFileSync(record, unusable);
      await expect(start()).rejects.toThrow("access.json");
      expect(readFileSync(record, "utf8")).toBe(unusable);
    }

    writeFileSync(record, saved);
    const recovered = await start();
    expect(recovered.generatedPasscode).toBeUndefined();
    await authenticate(recovered);

    writeFileSync(record, saved.slice(0, 40));
    await authenticate(await start(PASSCODE));
  });

  test("correct passcode unlocks the static app and sets a remember cookie", async () => {
    const server = await boot();
    const cookie = await authenticate(server);
    const res = await fetch(`${server.url}/`, { headers: { cookie, accept: "text/html" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("frame-src 'self' blob: data:");
    expect(await res.text()).toContain("ROOT_OK");
  });

  for (const method of ["POST", "PUT", "DELETE"]) {
    test.each([
      ["/app.js", "*/*"],
      ["/", "text/html"],
      ["/sessions/abc", "text/html"],
    ])(`authenticated ${method} %s returns 405 without static content`, async (path, accept) => {
      const server = await boot();
      const cookie = await authenticate(server);
      const res = await fetch(`${server.url}${path}`, { method, headers: { cookie, accept } });
      expect(res.status).toBe(405);
      expect(await res.json()).toEqual({ error: "method not allowed" });
    });
  }

  test("HEAD returns asset metadata without a body and missing assets do not fall back", async () => {
    const server = await boot();
    const cookie = await authenticate(server);
    const head = await fetch(`${server.url}/app.js`, { method: "HEAD", headers: { cookie } });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength("// app js")));
    expect(await head.text()).toBe("");
    const missing = await fetch(`${server.url}/missing.js`, { headers: { cookie } });
    expect(missing.status).toBe(404);
  });

  test("authenticated static revalidation preserves no-cache and cannot bypass the access gate", async () => {
    const server = await boot();
    const cookie = await authenticate(server);
    const asset = await fetch(`${server.url}/app.js`, { headers: { cookie } });
    const etag = asset.headers.get("etag")!;
    expect(etag).toStartWith('W/"');
    expect(await asset.text()).toBe("// app js");
    for (const method of ["GET", "HEAD"]) {
      const cached = await fetch(`${server.url}/app.js`, {
        method,
        headers: { cookie, "if-none-match": etag },
      });
      expect(cached.status).toBe(304);
      expect(cached.headers.get("etag")).toBe(etag);
      expect(cached.headers.get("cache-control")).toBe("no-cache");
      // Bun's HTTP adapter inserts content-length: 0 for an empty 304. The
      // native Node fixture verifies deployment framing without this header.
      expect(await cached.text()).toBe("");
    }
    const unauthenticated = await fetch(`${server.url}/app.js`, {
      headers: { "if-none-match": etag },
    });
    expect(unauthenticated.status).toBe(401);
    const missing = await fetch(`${server.url}/missing.js`, {
      headers: { cookie, "if-none-match": "*" },
    });
    expect(missing.status).toBe(404);
  });

  test("remember cookie works for subsequent asset requests; traversal is blocked", async () => {
    const server = await boot();
    const cookie = await authenticate(server);
    const asset = await fetch(`${server.url}/app.js`, { headers: { cookie } });
    expect(asset.status).toBe(200);
    const evil = await fetch(`${server.url}/..%2f..%2fetc%2fpasswd`, { headers: { cookie } });
    expect([400, 404]).toContain(evil.status);
  });

  test("a symlink inside the static root cannot serve a file outside it", async () => {
    if (process.platform === "win32") return; // symlink creation needs elevation
    const outside = mkdtempSync(join(tmpdir(), "headless-outside-"));
    const link = join(staticDir, "leak.js");
    try {
      writeFileSync(join(outside, "secret.txt"), "TOP_SECRET_VALUE");
      symlinkSync(join(outside, "secret.txt"), link);
      const server = await boot();
      const cookie = await authenticate(server);
      // Requested as an asset (not a navigation) so the SPA fallback stays out
      // of it and the status reflects the containment decision alone.
      const leak = await fetch(`${server.url}/leak.js`, {
        headers: { cookie, accept: "*/*" },
      });
      expect(leak.status).toBe(404);
      expect(await leak.text()).not.toContain("TOP_SECRET_VALUE");
    } finally {
      rmSync(link, { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("the root and SPA fallback reject an index symlink outside the static root", async () => {
    if (process.platform === "win32") return; // symlink creation needs elevation
    const outside = join(dir, "private-index.html");
    const index = join(staticDir, "index.html");
    writeFileSync(outside, "PRIVATE_INDEX_VALUE");
    rmSync(index);
    symlinkSync(outside, index);
    try {
      const server = await boot();
      const cookie = await authenticate(server);
      for (const path of ["/", "/sessions/missing"]) {
        const response = await fetch(`${server.url}${path}`, {
          headers: { cookie, accept: "text/html" },
        });
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain("PRIVATE_INDEX_VALUE");
      }
    } finally {
      rmSync(index, { force: true });
      writeFileSync(index, "<!doctype html><title>cs web</title>ROOT_OK");
      rmSync(outside, { force: true });
    }
  });

  test("unknown paths fall back to index.html (SPA routing) once authenticated", async () => {
    const server = await boot();
    const cookie = await authenticate(server);
    const spa = await fetch(`${server.url}/sessions/abc`, {
      headers: { cookie, accept: "text/html" },
    });
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("ROOT_OK");
  });
});

describe("headless serve — WS pipe", () => {
  test("upgrade without credentials is rejected", async () => {
    const server = await boot();
    // bun's ws client surfaces the refused upgrade as an opaque ErrorEvent, so
    // assert the rejection itself; the accepted-upgrade path is covered by the
    // three authenticated tests below.
    await expect(openWs(server)).rejects.toThrow();
  });

  test("request frames round-trip through the worker; responses come back", async () => {
    const server = await boot();
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    const observed: string[] = [];
    ws.on("message", (line) => observed.push(JSON.parse(line.toString()).method));
    ws.send(
      JSON.stringify({ jsonrpc: "2.0", id: "r1", method: "agent/run", params: { task: "hi" } }),
    );
    const reply = await nextMessage(ws, (m) => m.id === "r1");
    expect(observed).toContain("test/received");
    expect(observed).not.toContain("host/sessionIndexChanged");
    expect(observed).not.toContain("host/teamSessionCreated");
    expect(reply.result).toEqual({
      echo: { task: "hi", cwd: dir, permissionMode: "acceptEdits", planMode: false },
      dataRoot: expect.stringContaining("runtime-"),
    });
    ws.close();
  });

  test("browser runs cannot override host-selected sandbox or background policy", async () => {
    const server = await boot();
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    try {
      for (const [id, policy] of [
        ["sandbox", { sandboxMode: "off" }],
        ["policy", { hostApprovalPolicy: true }],
        ["background", { allowBackgroundShells: true }],
      ] as const) {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "agent/run",
            params: { task: "hi", ...policy },
          }),
        );
        const reply = await nextMessage(ws, (message) => message.id === id);
        expect(reply.error).toMatchObject({
          code: -32602,
          message: "Execution policy is selected by the host",
        });
      }
      expect(server.bridge.hasChild()).toBe(false);
    } finally {
      ws.close();
    }
  });

  test("session queries are persisted, workspace-scoped, and include a readable preview", async () => {
    const server = await boot({ seedSession: true });
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "s1",
        method: "agent/query",
        params: { type: "sessions" },
      }),
    );
    const listReply = await nextMessage(ws, (m) => m.id === "s1");
    expect(listReply.result).toEqual({
      type: "sessions",
      data: [
        {
          sessionId: "session-in-workspace",
          cwd: dir,
          startedAt: 123,
          lastActiveAt: expect.any(Number),
          model: "test-model",
          status: "completed",
          turnCount: 1,
          preview: "Readable session title",
        },
      ],
    });

    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "s2",
        method: "agent/query",
        params: { type: "session_detail", sessionId: "session-in-workspace" },
      }),
    );
    const detailReply = await nextMessage(ws, (m) => m.id === "s2");
    expect((detailReply.result as { type: string }).type).toBe("session_detail");
    ws.close();
  });

  test("Hub output recovery returns the large frozen legacy base with its journal", async () => {
    const server = await boot({ seedSession: true, largeHistory: true });
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    try {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "large-base",
          method: "agent/query",
          params: {
            type: "session_detail",
            sessionId: "session-in-workspace",
            outputRecovery: true,
          },
        }),
      );
      const reply = await nextMessage(ws, (m) => m.id === "large-base");
      expect(reply.result).toMatchObject({
        type: "session_detail",
        data: {
          legacyBaseComplete: true,
          outputJournal: { status: "ok", legacyBaseThroughEventId: "old-2" },
        },
      });
      expect(JSON.stringify(reply.result)).toContain("中".repeat(220000));
    } finally {
      ws.close();
    }
  });

  test("worker notifications broadcast to every connected tab", async () => {
    const server = await boot();
    const a = await openWs(server, { "x-access-passcode": PASSCODE });
    const b = await openWs(server, { "x-access-passcode": PASSCODE });
    // First allowed frame from either tab spawns the worker; its notification
    // is mirrored by the echo worker as test/received to ALL tabs.
    a.send(
      JSON.stringify({ jsonrpc: "2.0", id: "notify", method: "agent/run", params: { task: "hi" } }),
    );
    const [gotA, gotB] = await Promise.all([
      nextMessage(a, (m) => m.method === "test/received"),
      nextMessage(b, (m) => m.method === "test/received"),
    ]);
    expect((gotA.params as { method: string }).method).toBe("agent/run");
    expect((gotB.params as { method: string }).method).toBe("agent/run");
    a.close();
    b.close();
  });

  test("malformed frames are dropped without killing the pipe", async () => {
    const server = await boot();
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    ws.send("not json at all");
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "r2",
        method: "agent/query",
        params: { type: "sessions" },
      }),
    );
    const reply = await nextMessage(ws, (m) => m.id === "r2");
    expect(reply.result).toEqual({ type: "sessions", data: [] });
    ws.close();
  });

  test("full worker protocol methods cannot escape the Web serve policy", async () => {
    const server = await boot({ seedSession: true });
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });

    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "set-workspace",
        method: "agent/setWorkspace",
        params: {
          sessionId: "session-in-workspace",
          workspace: { root: join(dir, "outside"), kind: "main" },
        },
      }),
    );
    const methodReply = await nextMessage(ws, (m) => m.id === "set-workspace");
    expect((methodReply.error as { code: number }).code).toBe(-32601);

    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "outside-run",
        method: "agent/run",
        params: { sessionId: "session-outside-workspace", task: "escape" },
      }),
    );
    const sessionReply = await nextMessage(ws, (m) => m.id === "outside-run");
    expect((sessionReply.error as { code: number }).code).toBe(-32001);
    expect(server.bridge.hasLiveWorker()).toBe(false);
    ws.close();
  });

  test("worker responses are correlated to their originating tab", async () => {
    const server = await boot();
    const a = await openWs(server, { "x-access-passcode": PASSCODE });
    const b = await openWs(server, { "x-access-passcode": PASSCODE });

    a.send(
      JSON.stringify({ jsonrpc: "2.0", id: "web-1", method: "agent/run", params: { task: "A" } }),
    );
    b.send(
      JSON.stringify({ jsonrpc: "2.0", id: "web-1", method: "agent/run", params: { task: "B" } }),
    );
    const [replyA, replyB] = await Promise.all([
      nextMessage(a, (m) => m.id === "web-1"),
      nextMessage(b, (m) => m.id === "web-1"),
    ]);
    expect((replyA.result as { echo: { task: string } }).echo.task).toBe("A");
    expect((replyB.result as { echo: { task: string } }).echo.task).toBe("B");
    a.close();
    b.close();
  });

  test("an oversized frame closes only its tab and leaves the server available", async () => {
    const server = await boot();
    const oversized = await openWs(server, { "x-access-passcode": PASSCODE });
    oversized.send(randomBytes(1024 * 1024 + 1));
    for (let attempt = 0; attempt < 100 && server.tabCount() > 0; attempt += 1) {
      await Bun.sleep(5);
    }
    expect(server.tabCount()).toBe(0);
    oversized.terminate();

    const healthy = await openWs(server, { "x-access-passcode": PASSCODE });
    healthy.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "after-oversized",
        method: "agent/query",
        params: { type: "sessions" },
      }),
    );
    expect(await nextMessage(healthy, (message) => message.id === "after-oversized")).toMatchObject(
      {
        result: { type: "sessions", data: [] },
      },
    );
    healthy.close();
  });

  test("caps pending worker requests per tab", async () => {
    const server = await boot({ workerEntryPath: silentEntryPath });
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    const rejected = nextMessage(ws, (message) => message.id === "request-64");
    for (let index = 0; index <= 64; index += 1) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: `request-${index}`,
          method: "agent/run",
          params: { task: `task-${index}` },
        }),
      );
    }

    expect(await rejected).toMatchObject({
      id: "request-64",
      error: { code: -32000, message: expect.stringContaining("too many pending") },
    });
    expect(server.pendingResponseCount()).toBe(64);
    ws.close();
  });

  test("times out pending worker responses and reports the original request id", async () => {
    const server = await boot({
      workerEntryPath: silentEntryPath,
      pendingWorkerResponseTtlMs: 20,
      pendingWorkerResponseReaperMs: 5,
    });
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    const timedOut = nextMessage(ws, (message) => message.id === "slow-request");
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "slow-request",
        method: "agent/run",
        params: { task: "never replies" },
      }),
    );

    expect(await timedOut).toMatchObject({
      id: "slow-request",
      error: { code: -32000, message: expect.stringContaining("timed out") },
    });
    expect(server.pendingResponseCount()).toBe(0);
    ws.close();
  });

  test("an abruptly terminated tab releases all of its pending response routes", async () => {
    const server = await boot({ workerEntryPath: silentEntryPath });
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "pending-on-error",
        method: "agent/run",
        params: { task: "never replies" },
      }),
    );
    for (let attempt = 0; attempt < 50 && server.pendingResponseCount() === 0; attempt += 1) {
      await Bun.sleep(2);
    }
    expect(server.pendingResponseCount()).toBe(1);

    ws.terminate();
    for (let attempt = 0; attempt < 50 && server.pendingResponseCount() > 0; attempt += 1) {
      await Bun.sleep(2);
    }
    expect(server.pendingResponseCount()).toBe(0);
  });
});

test.each([false, true])(
  "headless session_detail strips nested context (output recovery=%s)",
  async (outputRecovery) => {
    const server = await boot({ privateContext: true });
    const ws = await openWs(server, { "x-access-passcode": PASSCODE });
    try {
      const reply = nextMessage(ws, (message) => message.id === "private-context");
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "private-context",
          method: "agent/query",
          params: { type: "session_detail", sessionId: "private-context", outputRecovery },
        }),
      );
      const result = await reply;
      expect(result.error).toBeUndefined();
      const wire = JSON.stringify(result);
      expect(wire).not.toContain(CONTEXT_CANARY);
      expect(wire).not.toContain("promptSubmitHookMessages");
      expect(wire).not.toContain("context_checkpoint");
      expect(wire).toContain(PUBLIC_PROMPT);
      expect(wire).toContain(PUBLIC_ANSWER);
      if (outputRecovery) {
        const detail = (result.result as { data: SessionDetailData }).data;
        expect(detail.legacyBaseComplete).toBe(true);
        expect(detail.outputCoverage?.incarnation).toBe(detail.outputJournal?.coverageIdentity);
        expect(detail.outputCoverage?.journalIdentity).toBeString();
        expect(detail.liveStream).toBeUndefined();
        const coverageReply = nextMessage(ws, (message) => message.id === "private-coverage");
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "private-coverage",
            method: "agent/query",
            params: { type: "output_coverage", sessionId: "private-context" },
          }),
        );
        const coverageResult = await coverageReply;
        expect(coverageResult.error).toBeUndefined();
        expect(coverageResult.result.data).toMatchObject({
          incarnation: detail.outputCoverage!.incarnation,
          journalIdentity: detail.outputCoverage!.journalIdentity,
          unpaired: false,
        });
        const restored = await chatFromOutputJournal(detail, async () => {
          throw new Error("Complete fixture journal must not need another page");
        }, []);
        expect(JSON.stringify(restored)).not.toContain(CONTEXT_CANARY);
        expect(JSON.stringify(restored)).toContain(PUBLIC_PROMPT);
        expect(JSON.stringify(restored)).toContain("Public journal answer");
      }
    } finally {
      ws.close();
    }
  },
);
