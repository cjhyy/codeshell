/**
 * Computer Use end to end, except for the driver: the real input gate, grants,
 * host supervisor and proxy process, in front of a program that only writes a
 * log. That program is built like the pinned driver. A daemon does the work; an
 * `mcp` child carries one connection, takes one request at a time and drops
 * notifications. When the child goes, the daemon refuses the steps of its batch
 * that have not begun, but finishes an action that has. When the daemon goes,
 * the child answers the request it has with an error, and goes as well.
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ProtectedAppId } from "../../shared/protected-apps.js";
import { ApplicationGrants } from "./app-grants.js";
import { createComputerUseControl, createDesktopInputControl } from "./computer-use-control.js";
import { CuaDriverHost } from "./cua-driver-host.js";

export interface DriverDouble {
  /** How long one step of a batch, one click and one typed character take. */
  stepMs?: number;
  clickMs?: number;
  charMs?: number;
  /** Tools whose first call is never answered, or answered with 17 MB. */
  silent?: string[];
  huge?: string[];
  /** The window in front, for the calls that wait while the user works in it. */
  front?: { pid: number; window_id: number };
  /** Bundle identifier by process id; any other process is an ordinary application. */
  apps?: Record<string, string>;
  /** Protected applications the user has opened in the settings. */
  allowed?: ProtectedAppId[];
}

const DRIVER = `#!/usr/bin/env node
const fs = require("node:fs"), net = require("node:net");
const config = JSON.parse(fs.readFileSync(__dirname + "/driver.json", "utf8"));
const log = (entry) => fs.appendFileSync(__dirname + "/driver.log", JSON.stringify(entry) + "\\n");
const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = (input, each) => require("node:readline").createInterface({ input }).on("line", (line) => each(JSON.parse(line)));
const socketPath = process.argv[process.argv.indexOf("--socket") + 1];

if (process.argv[2] === "mcp") {
  const session_id = "mcp-" + process.pid + "-1";
  const control = net.connect(socketPath);
  control.on("error", () => {}).on("close", () => setTimeout(() => process.exit(1), 100));
  control.write(JSON.stringify({ method: "session_begin", session_id }) + "\\n");
  let turn = new Promise((resolve) => lines(control, resolve));
  const answer = ({ id, method, params }) => new Promise((done) => {
    let told = false;
    const tell = (outcome) => {
      if (!told) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...outcome }) + "\\n", done);
      told = true;
    };
    const send = (result) => tell({ result });
    if (method === "initialize")
      return send({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "double", version: "0" } });
    if (method !== "tools/call")
      return send({ tools: ["click", "run_steps"].map((name) => ({ name, inputSchema: { type: "object" } })) });
    const call = net.connect(socketPath);
    call.on("error", () => {}).on("close", () => tell({ error: { code: -32603, message: "daemon transport error" } }));
    lines(call, ({ result }) => send(result));
    call.write(JSON.stringify({ method: "call", session_id, name: params.name, args: params.arguments }) + "\\n");
  });
  lines(process.stdin, (request) => {
    if (request.id !== undefined) turn = turn.then(() => answer(request));
  }).on("close", () => turn.then(() => process.exit(0)));
} else {
  log({ daemon: process.pid });
  const sessions = new Map();
  // Also when another daemon had that call.
  const once = (fault, name) => {
    const entry = { [fault]: name };
    if (!config[fault]?.includes(name)) return false;
    if (fs.readFileSync(__dirname + "/driver.log", "utf8").includes(JSON.stringify(entry))) return false;
    log(entry);
    return true;
  };
  const run = async (session, name, args) => {
    if (args.pid && name === "list_windows") log({ sought: args.pid });
    if (name === "list_windows")
      return { structuredContent: { windows: config.front ? [{ ...config.front, bounds: { x: 0, y: 0, width: 100, height: 100 }, z_index: 1 }] : [] } };
    if (once("silent", name)) return new Promise(() => {});
    if (name === "run_steps") {
      for (const [index] of args.steps.entries()) {
        if (session.closed) return { isError: true };
        log({ step: index + 1 });
        await sleep(config.stepMs);
      }
    } else if (name === "type_text") {
      for (const char of args.text) {
        log({ typed: char });
        await sleep(config.charMs);
      }
    } else {
      log({ [name]: args.x ?? args.urls ?? true });
      await sleep(config.clickMs);
    }
    if (once("huge", name)) return { content: [{ type: "text", text: "x".repeat(17 * 1024 * 1024) }] };
    // An application that has no window yet.
    return name === "launch_app" ? { structuredContent: { pid: 7, bundle_id: args.bundle_id, windows: [] } } : {};
  };
  net.createServer((socket) => {
    socket.on("error", () => {});
    lines(socket, async ({ method, session_id, name, args }) => {
      const reply = (result) => socket.write(JSON.stringify({ ok: true, result }) + "\\n");
      if (method === "session_begin") {
        const session = { running: 0, closed: false };
        sessions.set(session_id, session);
        log({ connection: session_id });
        socket.on("close", () => (session.closed = true));
        return reply({});
      }
      if (method === "sessions_list") {
        const listed = [...sessions.values()].filter((session) => session.running || !session.closed);
        return reply({ sessions: listed.map(({ closed }) => ({ state: closed ? "ending" : "active" })) });
      }
      const session = sessions.get(session_id) ?? { running: 0 };
      session.running++;
      const result = await run(session, name, args).finally(() => session.running--);
      reply({ content: [{ type: "text", text: name + " done" }], ...result });
    });
  }).listen(socketPath);
}
`;

const ENTRY = `import { runCuaActivityProxy } from ${JSON.stringify(join(import.meta.dir, "cua-activity-proxy.ts"))};
process.exitCode = await runCuaActivityProxy(process.argv.slice(2), JSON.parse(process.env.LIMITS));
`;

export interface McpMessage {
  id?: number;
  method?: string;
  params?: { progressToken?: number; message?: string };
  error?: { code: number; message: string };
  result?: {
    isError?: boolean;
    content?: Array<{ text: string }>;
    structuredContent?: { reason?: string };
  };
}

export async function until<T>(read: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
    await Bun.sleep(5);
  }
}

/** `limits` shortens the proxy's own time limits. */
export async function computerUseRig(double: DriverDouble = {}, limits: object = {}) {
  const folder = mkdtempSync(join(tmpdir(), "cs-cua-rig-"));
  const driverPath = join(folder, "driver");
  const entryPath = join(folder, "proxy.ts");
  writeFileSync(driverPath, DRIVER);
  chmodSync(driverPath, 0o755);
  writeFileSync(join(folder, "driver.json"), JSON.stringify(double));
  writeFileSync(join(folder, "driver.log"), "");
  writeFileSync(entryPath, ENTRY);
  const allowed = new Set(double.allowed);
  const grants = new ApplicationGrants(
    async ({ value }) => ({
      bundle: double.apps?.[value] ?? `com.example.app${value}`,
      path: `/Applications/${value}.app`,
      requirement: "x",
    }),
    { allowed: (app) => allowed.has(app), confirm: async () => "denied" },
  );
  for (const session of ["a", "b"]) grants.begin(session);
  /** What the user was told about their stop. */
  const told: string[] = [];
  const input = createDesktopInputControl({
    log() {},
    notifyStopped: (state) => void told.push(state),
  });
  const control = await createComputerUseControl(
    {
      grants,
      appPath: folder,
      executablePath: process.execPath,
      log() {},
      replaceDriver: () => host.restart(),
    },
    input,
  );
  const host = new CuaDriverHost({
    driverPath,
    helperPath: driverPath,
    mcpProxy: { ...control.mcpProxy, entryPath },
  });
  await host.start();

  /** One worker's connection: the declaration its MCP client gets, run as declared. */
  const connect = async () => {
    const { command, args, env } = host.mcpDeclaration();
    const child = spawn(command, args, {
      env: { ...process.env, ...env, LIMITS: JSON.stringify(limits) },
      stdio: ["pipe", "pipe", "ignore"],
    });
    children.push(child);
    const messages: McpMessage[] = [];
    createInterface({ input: child.stdout }).on("line", (line) => messages.push(JSON.parse(line)));
    const send = (message: object) =>
      void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    let sent = 0;
    const answer = (id: number) =>
      until(() => messages.find((message) => message.id === id), `an answer to call ${id}`);
    /** Sends one call and returns its id; the caller is the Session `session`. */
    const start = (name: string, input: object = {}, session = "a") => {
      const id = ++sent;
      const _meta = { "codeshell/sessionIds": [session], progressToken: id };
      send({ id, method: "tools/call", params: { name, arguments: input, _meta } });
      return id;
    };
    send({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await answer(0);
    send({ method: "notifications/initialized" });
    return {
      child,
      messages,
      start,
      answer,
      call: (name: string, input?: object, session?: string) => answer(start(name, input, session)),
      cancel: (requestId: number) =>
        send({ method: "notifications/cancelled", params: { requestId } }),
    };
  };
  const children: Array<ReturnType<typeof spawn>> = [];
  /** What the driver did, in order: `{ step }`, `{ typed }`, `{ click }`, `{ launch_app }`, `{ sought }`
   * for the windows of one application, `{ connection }` and `{ daemon }`. */
  const log = (): Array<Record<string, unknown>> =>
    readFileSync(join(folder, "driver.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return {
    grants,
    control,
    host,
    allowed,
    told,
    limits: JSON.stringify(limits),
    connect,
    did: (what: string) => log().flatMap((entry) => (what in entry ? [entry[what]] : [])),
    async close() {
      for (const child of children) child.kill();
      await host.stop();
      await control.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
