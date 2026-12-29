import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, chmodSync, writeFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationGrants } from "./app-grants.js";
import { createCuaActivityServer } from "./cua-activity-server.js";
import { InputGate } from "./input-gate.js";
import { ComputerActivityBus } from "./computer-activity-bus.js";
import { observeComputerUseRunControl, observeComputerUseRunEvent } from "./service.js";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import {
  annotateToolList,
  CuaActivityChannel,
  parseCuaActivityProxyArgs,
  pinSessionLineage,
  toolCall,
} from "./cua-activity-proxy.js";
import { pinnedSessionId, type InputGateState } from "./input-gate-policy.js";
import { cuaWireParts } from "./wire-parts.js";

const OPEN: InputGateState = { version: 1, userActive: false, cancelledSessions: [] };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function activityServer(
  ack: boolean | ((event: any, socket: Socket) => void) = true,
  gate: InputGateState | null = OPEN,
  gateDelayMs = 0,
  onNotice?: (notice: any, socket: Socket) => void,
) {
  const folder = mkdtempSync(join(tmpdir(), "cua-act-"));
  const path = join(folder, "a.sock");
  const events: any[] = [];
  const notices: any[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server: Server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const event = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (event.type === "hello") {
          if (gate)
            setTimeout(() => {
              if (!socket.destroyed) socket.write(`${JSON.stringify({ type: "gate", gate })}\n`);
            }, gateDelayMs);
          continue;
        }
        if (event.type === "notice") {
          notices.push(event.notice);
          onNotice?.(event.notice, socket);
          continue;
        }
        events.push(event);
        if (typeof ack === "function") ack(event, socket);
        else if (ack)
          socket.write(`${JSON.stringify({ id: event.id, phase: event.phase, ok: true })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return { folder, path, events, notices, sockets, connections: () => connections };
}

const ECHO_DRIVER = `#!/usr/bin/env node\nconst readline=require('node:readline');\nif(process.env.CODE_SHELL_CUA_ACTIVITY_TOKEN)process.exit(9);\nreadline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[{type:'text',text:JSON.stringify({args:process.argv.slice(2),request:r})}]}})+'\\n')});\n`;

describe("CUA activity proxy", () => {
  test("uses one authenticated connection and correlates start/end acknowledgements", async () => {
    const server = await activityServer();
    const channel = new CuaActivityChannel(server.path, "test-token");
    cleanups.push(() => channel.close());
    expect(
      await channel.send({ id: "unique:1", action: "observe", phase: "start", capture: true }),
    ).toBe(true);
    expect(
      await channel.send({ id: "unique:1", action: "observe", phase: "end", capture: true }),
    ).toBe(true);
    expect(server.connections()).toBe(1);
    expect(server.events.map((event) => event.token)).toEqual(["test-token", "test-token"]);
  });

  test("a missing ACK is bounded and keeps the connection that carries the input gate", async () => {
    const server = await activityServer(false);
    const channel = new CuaActivityChannel(server.path, "test-token", 30);
    cleanups.push(() => channel.close());
    const start = Date.now();
    expect(
      await channel.send({ id: "unique:1", action: "observe", phase: "start", capture: true }),
    ).toBe(false);
    expect(Date.now() - start).toBeLessThan(250);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(server.sockets.size).toBe(1);
    expect(channel.gate()).toEqual(OPEN);
  });

  test("gate state follows host pushes and is lost with the connection", async () => {
    const server = await activityServer();
    const channel = new CuaActivityChannel(server.path, "test-token");
    cleanups.push(() => channel.close());
    expect(await channel.waitForGate(500)).toEqual(OPEN);
    const held = { ...OPEN, version: 2, holdAll: "user-stop" as const };
    for (const socket of server.sockets)
      socket.write(`${JSON.stringify({ type: "gate", gate: held })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(channel.gate()).toEqual(held);
    // An older push never overrides a newer state on the same connection.
    for (const socket of server.sockets)
      socket.write(`${JSON.stringify({ type: "gate", gate: OPEN })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(channel.gate()).toEqual(held);
    for (const socket of server.sockets) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(channel.gate()).toBeUndefined();
  });

  test("unavailable and unconfigured activity channels fail open", async () => {
    const server = await activityServer();
    const channel = new CuaActivityChannel(join(server.folder, "missing.sock"), "token");
    cleanups.push(() => channel.close());
    expect(await channel.send({ id: "a", action: "click", phase: "start", capture: false })).toBe(
      false,
    );
    expect(
      await new CuaActivityChannel(undefined, undefined).send({
        id: "b",
        action: "click",
        phase: "start",
        capture: false,
      }),
    ).toBe(false);
  });

  test("wire framing preserves split UTF-8 and oversized payload bytes with bounded inspection", async () => {
    const source = new PassThrough();
    const payload = Buffer.from('{"label":"宠物"}\r\n' + "x".repeat(100) + "\n{}\n");
    const collected = (async () => {
      const parts = [];
      for await (const part of cuaWireParts(source, 30)) parts.push(part);
      return parts;
    })();
    for (let i = 0; i < payload.length; i += 2) {
      source.write(payload.subarray(i, i + 2));
      await Promise.resolve();
    }
    source.end();
    const parts = await collected;
    expect(Buffer.concat(parts.map((part) => part.bytes))).toEqual(payload);
    expect(parts.some((part) => part.overflow)).toBe(true);
    expect(parts.at(-1)?.inspect).toBe(true);
  });

  test("peels the Session lineage off a tool call without touching other metadata", () => {
    const call = toolCall({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "click",
        arguments: { x: 1 },
        _meta: { progressToken: "p", "codeshell/sessionIds": ["child", "root", "bad id!"] },
      },
    });
    expect(call?.sessionIds).toEqual(["child", "root"]);
    expect(call?.stripped).toEqual({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "click", arguments: { x: 1 }, _meta: { progressToken: "p" } },
    });
    expect(
      toolCall({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "click", _meta: { "codeshell/sessionIds": ["a"] } },
      })?.stripped,
    ).toEqual({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "click" } });
    expect(
      toolCall({ jsonrpc: "2.0", method: "tools/call", params: { name: "x" } }),
    ).toBeUndefined();
  });

  test("tool descriptions carry the input strategy exactly once", () => {
    const listed = {
      jsonrpc: "2.0",
      id: 2,
      result: {
        tools: [
          { name: "type_text", description: "Type text." },
          { name: "list_apps", description: "List apps." },
          {
            name: "set_value",
            description:
              "Set a field. For free-form text in web inputs use `type_text_chars`: WebKit ignores AXValue writes.",
          },
        ],
      },
    };
    const annotated = annotateToolList(listed) as any;
    expect(annotated.result.tools[0].description).toContain("never loop over characters");
    expect(annotated.result.tools[0].description).toContain("one background type_text call");
    expect(annotated.result.tools[1].description).toContain("computer_input_refused");
    expect(annotated.result.tools[2].description).toContain("Set a field.");
    expect(annotated.result.tools[2].description).not.toContain("type_text_chars");
    expect(annotateToolList(annotated)).toBeUndefined();
  });

  test("a whole-desktop target is not offered, because every action is refused without a window", () => {
    const target = {
      type: "object",
      description: "A window or the primary desktop.",
      properties: {
        kind: { type: "string", enum: ["window", "desktop"] },
        display_id: { type: "string" },
        pid: { type: "integer" },
      },
      required: ["kind"],
    };
    const properties = { x: { type: "number" }, scope: { enum: ["window", "desktop"] }, target };
    const listed = {
      jsonrpc: "2.0",
      id: 4,
      result: {
        tools: [
          {
            name: "move_cursor",
            description: "Move.",
            inputSchema: { type: "object", properties },
          },
          { name: "get_desktop_state", description: "Look.", inputSchema: { type: "object" } },
        ],
      },
    };
    const annotated = annotateToolList(listed) as any;
    const [move, look] = annotated.result.tools;
    expect(JSON.stringify(move.inputSchema)).not.toContain("desktop");
    expect(move.inputSchema.properties.target.properties).toEqual({
      kind: { type: "string", enum: ["window"] },
      pid: { type: "integer" },
    });
    expect(move.inputSchema.properties.x).toEqual({ type: "number" });
    // The driver takes no bare pid and window_id here; the note must not ask for them.
    expect(move.description).toContain('target {kind:"window", pid, window_id}');
    expect(move.description).toContain("receives no pointer movement");
    expect(look.inputSchema).toEqual({ type: "object" });
    expect(look.description).toContain("for looking only");
    expect(annotateToolList(annotated)).toBeUndefined();
  });

  test("the driver's browser route never reaches the model's tool list", () => {
    const listed = {
      jsonrpc: "2.0",
      id: 3,
      result: {
        tools: [
          { name: "browser_navigate", description: "Navigate." },
          { name: "click", description: "Click." },
          { name: "page", description: "Legacy browser." },
          { name: "get_browser_state", description: "Browser state." },
          { name: "run_script", description: "Script." },
          { name: "set_agent_cursor_motion", description: "Cursor." },
          { name: "start_recording", description: "Record." },
          { name: "kill_app", description: "Kill." },
          { name: "run_steps", description: "Batch." },
        ],
      },
    };
    const annotated = annotateToolList(listed) as any;
    expect(annotated.result.tools.map((tool: any) => tool.name)).toEqual(["click", "run_steps"]);
    expect(annotateToolList(annotated)).toBeUndefined();
  });

  test("rejects extra invocation arguments", () => {
    expect(parseCuaActivityProxyArgs(["--driver", "/driver", "--socket", "/private.sock"])).toEqual(
      { driver: "/driver", socket: "/private.sock" },
    );
    expect(() =>
      parseCuaActivityProxyArgs(["--driver", "/driver", "--socket", "/private.sock", "--direct"]),
    ).toThrow();
  });

  test("forwards each real request once, preserves responses and never gives the driver activity credentials", async () => {
    const server = await activityServer();
    const driver = join(server.folder, "fake-driver");
    writeFileSync(
      driver,
      `#!/usr/bin/env node\nconst readline=require('node:readline');\nif(process.env.CODE_SHELL_CUA_ACTIVITY_TOKEN)process.exit(9);\nreadline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[{type:'text',text:JSON.stringify({args:process.argv.slice(2),request:r})}]}})+'\\n')});\n`,
    );
    chmodSync(driver, 0o755);
    const entry = join(import.meta.dir, "cua-activity-proxy.ts");
    const child = spawn(
      process.execPath,
      [entry, "--driver", driver, "--socket", "/fake-driver.sock"],
      {
        env: {
          ...process.env,
          CODE_SHELL_CUA_ACTIVITY_SOCKET: server.path,
          CODE_SHELL_CUA_ACTIVITY_TOKEN: "test-token",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    cleanups.push(() => child.kill());
    const outputs: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on("data", (chunk) => outputs.push(chunk));
    child.stderr.on("data", (chunk) => errors.push(chunk));
    const exited = new Promise((resolve) => child.once("close", resolve));
    const input = {
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: { name: "type_text", arguments: { text: "private user text", delay_ms: 20 } },
    };
    child.stdin.end(`${JSON.stringify(input)}\n`);
    expect(await exited).toBe(0);
    expect(Buffer.concat(errors).toString()).toBe("");
    const lines = Buffer.concat(outputs).toString().trim().split("\n");
    expect(lines).toHaveLength(1);
    const returned = JSON.parse(JSON.parse(lines[0]!).result.content[0].text);
    expect(returned.request).toEqual(input);
    expect(returned.args).toEqual(["mcp", "--embedded", "--socket", "/fake-driver.sock"]);
    expect(server.events.map((event) => event.phase)).toEqual(["start", "end"]);
    expect(JSON.stringify(server.events)).not.toContain("private user text");
  }, 10_000);

  async function runProxy(
    server: Awaited<ReturnType<typeof activityServer>> | { path: string; folder: string },
    lines: unknown[],
    driverScript = ECHO_DRIVER,
    extraEnv: Record<string, string> = {},
    driverSocket = "/x.sock",
  ) {
    const driver = join(server.folder, `fake-driver-${Math.random().toString(16).slice(2)}`);
    writeFileSync(driver, driverScript);
    chmodSync(driver, 0o755);
    const child = spawn(
      process.execPath,
      [
        join(import.meta.dir, "cua-activity-proxy.ts"),
        "--driver",
        driver,
        "--socket",
        driverSocket,
      ],
      {
        env: {
          ...process.env,
          CODE_SHELL_CUA_ACTIVITY_SOCKET: server.path,
          CODE_SHELL_CUA_ACTIVITY_TOKEN: "test-token",
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    cleanups.push(() => child.kill());
    const outputs: Buffer[] = [];
    child.stdout.on("data", (chunk) => outputs.push(chunk));
    const exited = new Promise((resolve) => child.once("close", resolve));
    child.stdin.end(lines.map((value) => `${JSON.stringify(value)}\n`).join(""));
    expect(await exited).toBe(0);
    return Buffer.concat(outputs)
      .toString()
      .trim()
      .split("\n")
      .map((value) => JSON.parse(value));
  }

  const call = (id: number, name: string, args: Record<string, unknown> = {}, meta?: unknown) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
  const echoed = (response: any) => JSON.parse(response.result.content[0].text).request;

  test("typing is sent one character at a time unless the caller chose a pace", async () => {
    const server = await activityServer();
    const long = "a".repeat(4_001);
    const responses = await runProxy(server, [
      call(1, "type_text", { pid: 7, text: "fox" }),
      call(2, "type_text", { pid: 7, text: "fox", delay_ms: 60 }),
      call(3, "type_text", { pid: 7, text: "fox", delay_ms: 0 }),
      call(4, "type_text", { pid: 7, text: long }),
      call(5, "run_steps", {
        pid: 7,
        steps: [
          { click: { element_token: "s00000001:1" } },
          { type_text: { text: "fox" }, wait_for: { text: "ok" } },
          { tool: "type_text", args: { text: "fox" } },
          { tool: "type_text", text: "fox" },
        ],
      }),
      call(6, "press_key", { pid: 7, key: "a" }),
    ]);
    const args = responses.map((response) => echoed(response).params.arguments);
    expect(args.slice(0, 4).map((value) => value.delay_ms)).toEqual([5, 60, 5, undefined]);
    expect(args[4].steps).toEqual([
      { click: { element_token: "s00000001:1" } },
      { type_text: { text: "fox", delay_ms: 5 }, wait_for: { text: "ok" } },
      { tool: "type_text", args: { text: "fox", delay_ms: 5 } },
      { tool: "type_text", text: "fox", delay_ms: 5 },
    ]);
    expect(args[5]).toEqual({ pid: 7, key: "a" });
  }, 10_000);

  test("a batch gets a pause only while the character performs it and the driver takes one", async () => {
    const steps = [
      { click: { element_token: "s00000001:1" } },
      { click: { element_token: "s00000001:2" } },
    ];
    const sent = async (gate: InputGateState, properties: object = { delay_ms: {} }) => {
      const server = await activityServer(true, gate);
      const tools = JSON.stringify([{ name: "run_steps", inputSchema: { properties } }]);
      // The first input waits for the gate, which says whether anyone is on stage.
      const responses = await runProxy(
        server,
        [
          { jsonrpc: "2.0", id: 0, method: "tools/list" },
          call(1, "press_key", { pid: 7, key: "a" }),
          call(2, "run_steps", { pid: 7, window_id: 8, steps }),
        ],
        `#!/usr/bin/env node\nrequire('node:readline').createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;const result=r.method==='tools/list'?{tools:${tools}}:{content:[{type:'text',text:JSON.stringify({request:r})}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n')});\n`,
      );
      return {
        delay: echoed(responses.find(({ id }) => id === 2)).params.arguments.delay_ms,
        start: server.events.find((event) => event.batch),
      };
    };
    const [watched, unseen, renamed] = await Promise.all([
      sent({ ...OPEN, companion: true }),
      sent(OPEN),
      sent({ ...OPEN, companion: true }, { step_pause: {} }),
    ]);
    expect(watched.delay).toBe(300);
    expect(watched.start).toMatchObject({ stepDelayMs: 300, steps: [{ index: 0 }, { index: 1 }] });
    for (const { delay, start } of [unseen, renamed]) {
      expect(delay).toBeUndefined();
      expect(start.stepDelayMs).toBeUndefined();
    }
  }, 10_000);

  test("cursor moves stay with the character and never fail a batch", async () => {
    const server = await activityServer();
    const click = { click: { element_token: "s00000001:1" } };
    const move = { move_cursor: { x: 5, y: 6 } };
    const responses = await runProxy(server, [
      call(1, "run_steps", { pid: 7, window_id: 8, steps: [click, move, click, move] }),
      call(2, "move_cursor", { pid: 7, window_id: 8, x: 5, y: 6 }),
      call(3, "run_steps", { pid: 7, window_id: 8, steps: [move, move] }),
    ]);
    expect(echoed(responses[0]).params.arguments.steps).toEqual([
      click,
      { get_window_state: {} },
      click,
    ]);
    expect(responses[0].result.content[1].text).toMatch(/steps 2, 4 .*received no pointer/);
    for (const [index, id] of [
      [1, 2],
      [2, 3],
    ] as const) {
      // Answered here, without error and without an echo from the driver.
      expect(responses[index]).toMatchObject({ id });
      expect(responses[index].result.isError).toBeUndefined();
      expect(responses[index].result.content[0].text).toMatch(/received no pointer/);
    }
    const phases = server.events.map((event) => [event.id.split(":")[1], event.phase]);
    expect(phases).toEqual([
      ["1", "start"],
      ["1", "end"],
      ["2", "start"],
      ["2", "end"],
      ["3", "start"],
      ["3", "end"],
    ]);
    // The show still has every step, with the numbers the caller gave them.
    expect(server.events[0].steps.map(({ index, action }: any) => [index, action])).toEqual([
      [0, "click"],
      [1, "working"],
      [2, "click"],
      [3, "working"],
    ]);
  }, 10_000);

  test("a cursor move is input: a stop refuses it like any other", async () => {
    const server = await activityServer(true, { ...OPEN, holdAll: "user-stop" });
    const [refused] = await runProxy(server, [call(1, "move_cursor", { pid: 7, x: 5, y: 6 })]);
    expect(refused.result).toMatchObject({
      isError: true,
      structuredContent: { reason: "user-stop" },
    });
    expect(server.events).toEqual([]);
  }, 10_000);

  test("native worker lineage is checked by the main process and ends on turn completion", async () => {
    const folder = mkdtempSync(join(tmpdir(), "cs-native-grant-"));
    const gate = new InputGate();
    const bus = new ComputerActivityBus();
    const grants = new ApplicationGrants(
      async () => ({
        bundle: "com.example.fixture",
        path: "/Applications/Fixture.app",
        requirement: "fixture",
      }),
      { allowed: () => false, confirm: async () => "denied" },
    );
    const server = await createCuaActivityServer({ grants, gate, onOperation: () => {} });
    const context = { gate, bus, grants };
    const makeCall = (session: string) =>
      runProxy(
        { folder, path: server.socketPath },
        [call(1, "click", { pid: 73 }, { "codeshell/sessionIds": ["child", session] })],
        ECHO_DRIVER,
        { CODE_SHELL_CUA_ACTIVITY_TOKEN: server.token },
      );
    try {
      observeComputerUseRunControl(
        { method: "agent/run", params: { sessionId: "native" } },
        context,
      );
      expect(echoed((await makeCall("native"))[0]).params.name).toBe("click");
      expect((await makeCall("foreign"))[0].result.structuredContent.reason).toBe("turn-ended");
      observeComputerUseRunEvent("native", { type: "turn_complete", reason: "completed" }, context);
      expect((await makeCall("native"))[0].result.structuredContent.reason).toBe("turn-ended");
    } finally {
      await server.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 10_000);

  /** A real grant server in front of a driver that answers like the pinned one. */
  async function granted(
    lines: unknown[],
    options: { bundle?: string; identify?: () => never; state?: string; clipboard?: unknown } = {},
  ) {
    const folder = mkdtempSync(join(tmpdir(), "cs-granted-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const targets: any[] = [];
    const grants = new ApplicationGrants(
      async (target) => {
        targets.push(target);
        options.identify?.();
        return {
          bundle: options.bundle ?? "com.google.Chrome",
          path: "/Applications/Fixture.app",
          requirement: "fixture",
        };
      },
      { allowed: () => false, confirm: async () => "denied" },
    );
    grants.begin("live");
    const server = await createCuaActivityServer({
      grants,
      gate: new InputGate(),
      onOperation: () => {},
    });
    const state =
      options.state ??
      `{pid:77,window_id:5,app_name:'Google Chrome',snapshot_id:'s0000000a',tree_markdown:'- [3] button'}`;
    const driver = `#!/usr/bin/env node\nrequire('node:readline').createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;const name=r.params&&r.params.name;const result=name==='get_window_state'?{content:[{type:'text',text:'tree'}],structuredContent:${state}}:name==='clipboard_read'?${JSON.stringify(options.clipboard ?? { content: [] })}:{content:[{type:'text',text:JSON.stringify({request:r})}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n')});\n`;
    try {
      const responses = await runProxy({ folder, path: server.socketPath }, lines, driver, {
        CODE_SHELL_CUA_ACTIVITY_TOKEN: server.token,
        CODE_SHELL_CUA_REQUIRE_APP_GRANTS: "1",
      });
      return { responses, targets };
    } finally {
      await server.close();
    }
  }
  const live = { "codeshell/sessionIds": ["live"] };
  const readChrome = call(1, "get_window_state", { pid: 77, window_id: 5 }, live);
  const reasonOf = (response: any) => response.result.structuredContent?.reason;

  test("an action that names only an element token acts in the app that token was read from", async () => {
    const token = "s0000000a:3";
    const { responses, targets } = await granted([
      readChrome,
      call(2, "click", { element_token: token }, live),
      call(3, "set_value", { element_token: token, value: "x" }, live),
      call(
        4,
        "run_steps",
        { steps: [{ click: { element_token: token } }, { type_text: { text: "x" } }] },
        live,
      ),
      call(5, "click", { element_token: token, pid: 88 }, live),
    ]);
    // The driver receives the same process the authorization was about.
    expect(echoed(responses[1]).params).toEqual({
      name: "click",
      arguments: { element_token: token, pid: 77, window_id: 5 },
    });
    expect(echoed(responses[2]).params.arguments).toMatchObject({ pid: 77, value: "x" });
    expect(echoed(responses[3]).params.arguments).toMatchObject({ pid: 77, window_id: 5 });
    // A pid the model did name is never rewritten: the driver refuses a mismatch.
    expect(echoed(responses[4]).params.arguments).toEqual({ element_token: token, pid: 88 });
    expect(targets.map((target) => target.value)).toEqual(["77", "77", "77", "77", "88"]);
  }, 10_000);

  test("an unknown token is refused with what to send instead", async () => {
    const { responses, targets } = await granted([
      readChrome,
      call(2, "click", { element_token: "s000000ff:3" }, live),
      call(3, "press_key", { key: "Return" }, live),
    ]);
    for (const response of responses.slice(1)) {
      expect(reasonOf(response)).toBe("target-unresolved");
      expect(response.result.content[0].text).toContain("pid");
    }
    expect(targets).toHaveLength(1);
  }, 10_000);

  test("each refusal names its own cause, for a token as for a pid", async () => {
    const click = call(1, "click", { pid: 77 }, live);
    const failing = await granted([click], {
      identify: () => {
        throw new Error("no identity");
      },
    });
    expect(reasonOf(failing.responses[0])).toBe("app-unidentified");
    const other = await granted([
      call(1, "click", { pid: 77 }, { "codeshell/sessionIds": ["ended"] }),
      call(2, "clipboard_write", { text: "x" }, { "codeshell/sessionIds": ["ended"] }),
    ]);
    expect(other.responses.map(reasonOf)).toEqual(["turn-ended", "turn-ended"]);
  }, 15_000);

  test("clipboard and desktop calls work in a live turn; including a password manager's copy", async () => {
    const plain = { supported: true, types: ["public.utf8-plain-text"], text: "order 42" };
    const open = await granted(
      [
        call(1, "clipboard_read", { include_text: true }, live),
        call(2, "clipboard_write", { text: "x" }, live),
        call(3, "get_desktop_state", {}, live),
      ],
      { clipboard: { content: [{ type: "text", text: "order 42" }], structuredContent: plain } },
    );
    expect(JSON.stringify(open.responses[0])).toContain("order 42");
    expect(echoed(open.responses[1]).params.arguments).toEqual({ text: "x" });
    expect(echoed(open.responses[2]).params.name).toBe("get_desktop_state");
    expect(open.targets).toEqual([]);
    const types = [...plain.types, "org.nspasteboard.ConcealedType"];
    const copied = await granted([call(1, "clipboard_read", { include_text: true }, live)], {
      clipboard: {
        content: [{ type: "text", text: "hunter2" }],
        structuredContent: { ...plain, types, text: "hunter2" },
      },
    });
    expect(copied.responses[0].result.structuredContent).toEqual({
      ...plain,
      types,
      text: "hunter2",
    });
  }, 20_000);

  test("app notes reach the model once per Session root and app; actions name the app", async () => {
    const server = await activityServer(true, OPEN);
    const appDriver = `#!/usr/bin/env node\nconst readline=require('node:readline');\nif(process.env.CODE_SHELL_CUA_APP_PROFILES)process.exit(9);\nreadline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;const state=r.params&&r.params.name==='get_window_state';process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[{type:'text',text:'tree'}],structuredContent:state?{pid:77,window_id:5,app_name:'Slack',window_bounds:{x:0,y:400,width:900,height:600},elements:[]}:{}}})+'\\n')});\n`;
    const root = (id: string) => ({ "codeshell/sessionIds": ["leaf", id] });
    const responses = await runProxy(
      server,
      [
        call(
          1,
          "get_window_state",
          { pid: 77, window_id: 5, include_screenshot: false },
          root("r1"),
        ),
        call(
          2,
          "get_window_state",
          { pid: 77, window_id: 5, include_screenshot: false },
          root("r1"),
        ),
        call(
          3,
          "get_window_state",
          { pid: 77, window_id: 5, include_screenshot: false },
          root("r2"),
        ),
        call(4, "click", { pid: 77, window_id: 5, x: 10, y: 10 }, root("r1")),
      ],
      appDriver,
      {
        CODE_SHELL_CUA_APP_PROFILES: join(import.meta.dir, "../../../resources/computer-use/apps"),
      },
    );
    const notes = (index: number) =>
      responses[index].result.content.filter((part: any) =>
        /CodeShell app notes for Slack/.test(part.text),
      ).length;
    expect([notes(0), notes(1), notes(2)]).toEqual([1, 0, 1]);
    expect(responses[0].result.content[0]).toEqual({ type: "text", text: "tree" });
    const click = server.events.find(
      (event) => event.action === "click" && event.phase === "start",
    );
    expect(click).toMatchObject({ pid: 77, appId: "slack" });
  }, 10_000);

  test("Chrome ownership failure changes only that window's next inventory, without replaying input", async () => {
    const server = await activityServer(true, OPEN);
    const driver = `#!/usr/bin/env node
let dispatched = 0;
require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
 const r=JSON.parse(line), a=r.params.arguments;
 const target={pid:a.pid, window_id:a.window_id};
 const read=r.params.name==="get_window_state";
 const snapshot_id="s0000000"+r.id;
 const state=read?{...target,app_name:"Google Chrome",snapshot_id,elements:[
   {role:"AXRadioButton",subrole:"AXTabButton",element_index:1,element_token:snapshot_id+":1",title:"Example"}
 ]}:r.params.name==="bring_to_front"?{...target,code:"bring_to_front_exact_window_unverified",activated:false}:
 {ok:false,code:"tool_invocation_failed",failed_step:0,executed:1,steps:[
   {ok:false,phase:"action",index:0,tool:"click",code:"element_outside_target_window",target:{window:target}}
 ]};
 if(!read) dispatched++;
 console.log(JSON.stringify({jsonrpc:"2.0", id:r.id,result:{isError:!read,dispatched,structuredContent:state,content:[{type:"text",text:"original"}]}}));
});
`;
    const read = (id: number, win: number) =>
      call(id, "get_window_state", { pid: 77, window_id: win, browser_tab_search: "Example" });
    const results = await runProxy(
      server,
      [
        read(1, 5),
        call(2, "run_steps", {
          pid: 77,
          delivery_mode: "background",
          steps: [{ tool: "click", args: { element_token: "s00000001:1" } }],
        }),
        read(3, 5),
        read(4, 6),
        call(5, "bring_to_front", { pid: 77, window_id: 6 }),
        read(6, 6),
      ],
      driver,
      {
        CODE_SHELL_CUA_APP_PROFILES: join(import.meta.dir, "../../../resources/computer-use/apps"),
      },
    );
    expect(results).toHaveLength(6);
    const [before, failure, refused, other, focus, covered] = results.map((r) => r.result);
    expect(before.structuredContent.tabs[0].element_token).toBe("s00000001:1");
    expect(failure.structuredContent.steps[0].target.window.window_id).toBe(5);
    expect(failure.isError).toBe(true);
    expect(failure.structuredContent.recovery_hint).toContain("Cmd+L");
    expect(refused.structuredContent.selection_hint).toContain("invoke_menu");
    expect(refused.structuredContent.tabs[0]).not.toHaveProperty("element_token");
    expect(other.structuredContent.tabs[0].element_token).toBe("s00000004:1");
    expect(focus.structuredContent.recovery_hint).toContain("Do not retry");
    expect(covered.structuredContent.tabs[0]).not.toHaveProperty("element_token");
    expect(covered.dispatched).toBe(2);
  }, 10000);

  test("a scoped Chrome title search returns only native matching tabs, independently of app notes", async () => {
    const server = await activityServer(true, OPEN);
    const row = { role: "AXRadioButton", subrole: "AXTabButton" };
    const state = {
      pid: 77,
      window_id: 5,
      app_name: "Google Chrome",
      snapshot_id: "s00000005",
      elements: [
        {
          ...row,
          element_index: 1,
          element_token: "s00000005:1",
          title: "NASA science",
          selected: true,
        },
        { ...row, element_index: 2, element_token: "s00000005:2", title: "Personal page" },
        {
          ...row,
          element_index: 3,
          element_token: "s00000005:3",
          title: "NASA page widget",
          in_web_content: true,
        },
        { ...row, element_index: 4, element_token: "s00000001:4", title: "NASA stale" },
      ],
    };
    const driver = `#!/usr/bin/env node
require("node:readline").createInterface({input:process.stdin}).on("line", l=>{
 const r=JSON.parse(l), a=r.params.arguments;
 const valid=a.pid===77 && a.window_id===5 && a.session==="research" && a.tree_format==="elements" && a.include_screenshot===false && a.query==="AXRadioButton" && !("since" in a) && !("browser_tab_search" in a);
 console.log(JSON.stringify({jsonrpc:"2.0", id:r.id,result:{isError:!valid,structuredContent:${JSON.stringify(state)},content:[{type:"text",text:"Unfiltered page contents"}]}}));
});
`;
    const args = {
      pid: 77,
      window_id: 5,
      session: "research",
      since: "latest",
      include_screenshot: true,
    };
    const [first, second, malformed] = await runProxy(
      server,
      [
        call(1, "get_window_state", { ...args, browser_tab_search: "nAsA" }),
        call(2, "get_window_state", { ...args, browser_tab_search: "absent" }),
        call(3, "get_window_state", { pid: 77, browser_tab_search: "" }),
      ],
      driver,
      {
        CODE_SHELL_CUA_APP_PROFILES: join(import.meta.dir, "../../../resources/computer-use/apps"),
      },
    );
    expect(first.result.structuredContent).toMatchObject({
      observed_tabs: 2,
      matching_tabs: 1,
      tabs: [{ title: "NASA science", selected: true, element_token: "s00000005:1" }],
    });
    expect(JSON.stringify(first)).not.toMatch(
      /Unfiltered page contents|Personal page|NASA page widget|NASA stale/,
    );
    expect(JSON.parse(second.result.content[0].text)).toMatchObject({
      observed_tabs: 2,
      matching_tabs: 0,
      tabs: [],
    });
    expect(malformed.error.code).toBe(-32602);
    expect(
      annotateToolList({
        result: {
          tools: [
            {
              name: "get_window_state",
              inputSchema: { type: "object", properties: { pid: { type: "integer" } } },
            },
          ],
        },
      }),
    ).toMatchObject({
      result: {
        tools: [
          {
            inputSchema: {
              properties: { pid: { type: "integer" }, browser_tab_search: { type: "string" } },
            },
          },
          { name: "perform" },
        ],
      },
    });
  });

  test("an oversized native tab inventory cannot escape the title filter", async () => {
    const server = await activityServer(true, OPEN);
    const driver = `#!/usr/bin/env node
process.on("SIGTERM", () => process.exit(0));
require("node:readline").createInterface({input:process.stdin}).on("line", l=>{
 const r=JSON.parse(l);
 console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,result:{content:[{type:"text",text:"x".repeat(17*1024*1024)}]}}));
});
`;
    const [response] = await runProxy(
      server,
      [
        call(1, "get_window_state", {
          pid: 77,
          window_id: 5,
          browser_tab_search: "search",
        }),
      ],
      driver,
    );
    expect(response.result.structuredContent.reason).toBe("unreadable-answer");
    expect(JSON.stringify(response)).not.toContain("xxx");
  });

  // First window-state read: an empty web area; every later one: a full page.
  // Each answer also reports the arguments and id the driver received.
  const SPARSE_THEN_FULL = (failSecond = false) =>
    `#!/usr/bin/env node\nconst readline=require('node:readline');let reads=0;\nreadline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;const name=r.params&&r.params.name;if(name!=='get_window_state'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[]}})+'\\n');return;}reads++;if(reads===2&&${failSecond}){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{isError:true,content:[{type:'text',text:'boom'}]}})+'\\n');return;}const kids=reads===1?0:5;const elements=[{element_index:0,role:'AXWindow'},{element_index:1,parent_index:0,role:'AXWebArea'}].concat(Array.from({length:kids},(_,i)=>({element_index:2+i,parent_index:1,role:'AXButton'})));process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[{type:'text',text:JSON.stringify({id:r.id,args:r.params.arguments,read:reads})}],structuredContent:{elements}}})+'\\n')});\n`;
  const seen = (response: any) => JSON.parse(response.result.content[0].text);

  test("an empty web area is read once more and the full page answers the caller", async () => {
    const server = await activityServer(true, OPEN);
    const responses = await runProxy(
      server,
      [
        call(1, "get_window_state", { pid: 1, window_id: 2, include_screenshot: false }),
        call(2, "get_window_state", { pid: 1, window_id: 2, timeout_ms: 800 }),
      ],
      SPARSE_THEN_FULL(),
    );
    expect(responses).toHaveLength(2);
    expect(responses[0].id).toBe(1);
    // The full page was read (with frames for presentation), but the model asked
    // for no elements, so it gets none.
    expect(responses[0].result.structuredContent.elements).toBeUndefined();
    // The caller sees the private re-read's answer, which got the default budget.
    expect(seen(responses[0])).toMatchObject({
      read: 2,
      args: { timeout_ms: 3000, tree_format: "both" },
    });
    expect(seen(responses[0]).id).toMatch(/^codeshell-reread-/);
    // An explicit budget is the caller's; the page is no longer sparse.
    expect(seen(responses[1])).toMatchObject({ id: 2, read: 3, args: { timeout_ms: 800 } });
  }, 10_000);

  test("an explicitly shallow view does not trigger a second accessibility walk", async () => {
    const server = await activityServer();
    const [answer] = await runProxy(
      server,
      [
        call(1, "get_window_state", {
          pid: 1,
          window_id: 2,
          max_depth: 2,
          tree_format: "elements",
        }),
      ],
      SPARSE_THEN_FULL(),
    );
    expect(seen(answer)).toMatchObject({ id: 1, read: 1, args: { max_depth: 2 } });
  });

  test("a failed re-read leaves the first answer in place", async () => {
    const server = await activityServer(true, OPEN);
    const responses = await runProxy(
      server,
      [call(1, "get_window_state", { pid: 1, window_id: 2, include_screenshot: false })],
      SPARSE_THEN_FULL(true),
    );
    expect(responses).toHaveLength(1);
    expect(responses[0].id).toBe(1);
    expect(responses[0].result.isError).toBeUndefined();
    expect(seen(responses[0])).toMatchObject({ id: 1, read: 1 });
  }, 10_000);

  test("the first background input waits for the host and yields to the active window", async () => {
    const host = await activityServer(true, { ...OPEN, userActive: true }, 150);
    const path = join(host.folder, "driver.sock");
    const asked: unknown[] = [];
    const side = createServer((socket) => {
      socket.once("data", (request) => {
        asked.push(JSON.parse(String(request)).args);
        const window = {
          pid: 77,
          window_id: 5,
          bounds: { x: 0, y: 0, width: 100, height: 100 },
          z_index: 1,
        };
        socket.end(
          JSON.stringify({ ok: true, result: { structuredContent: { windows: [window] } } }) + "\n",
        );
      });
    });
    await new Promise<void>((resolve) => side.listen(path, resolve));
    cleanups.push(() => side.close());
    // The host stops this session while the proxy is waiting. No click may reach the driver.
    const timer = setInterval(() => {
      if (!host.notices.some((notice) => notice.kind === "held")) return;
      for (const socket of host.sockets)
        socket.write(
          JSON.stringify({ type: "gate", gate: { ...OPEN, version: 2, holdAll: "user-stop" } }) +
            "\n",
        );
      clearInterval(timer);
    }, 5);
    cleanups.push(() => clearInterval(timer));
    const [response] = await runProxy(
      host,
      [call(1, "click", { pid: 77, window_id: 5 })],
      ECHO_DRIVER,
      {},
      path,
    );
    expect(response.result.structuredContent?.reason).toBe("user-stop");
    expect(host.notices.map((notice) => notice.kind)).toContain("held");
    // All windows take a fresh driver a second to list, too long to wait for.
    expect(asked[0]).toEqual({ on_screen_only: true });
  }, 5000);

  test("the model learns once that the user cannot see the window, and not after showing it", async () => {
    const host = await activityServer(true, OPEN);
    const path = join(host.folder, "driver.sock");
    const at = { layer: 0, is_on_screen: true, on_current_space: true };
    const windows = [
      { ...at, pid: 77, window_id: 5, bounds: { x: 0, y: 0, width: 100, height: 100 }, z_index: 1 },
      { ...at, pid: 78, window_id: 6, bounds: { x: 0, y: 0, width: 100, height: 100 }, z_index: 2 },
      { ...at, pid: 1, window_id: 1, bounds: { x: 0, y: 0, width: 200, height: 200 }, z_index: 9 },
    ];
    const side = createServer((socket) => {
      socket.once("data", () =>
        socket.end(JSON.stringify({ ok: true, result: { structuredContent: { windows } } }) + "\n"),
      );
    });
    await new Promise<void>((resolve) => side.listen(path, resolve));
    cleanups.push(() => side.close());
    const responses = await runProxy(
      host,
      [
        call(1, "get_window_state", { pid: 77, window_id: 5, max_depth: 2 }),
        call(2, "click", { pid: 77, window_id: 5 }),
        call(3, "bring_to_front", { pid: 78, window_id: 6 }),
        call(4, "click", { pid: 78, window_id: 6 }),
        call(5, "click", { pid: 1, window_id: 1 }),
      ],
      ECHO_DRIVER,
      {},
      path,
    );
    expect(responses.map((response) => JSON.stringify(response).includes("cannot see"))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
  }, 10_000);

  async function editor(host: Awaited<ReturnType<typeof activityServer>>, stopOnLaunch = false) {
    const path = join(host.folder, "driver.sock");
    const asked: any[] = [];
    const row = {
      pid: 7,
      window_id: 5,
      title: "Open",
      layer: 0,
      z_index: 1,
      is_on_screen: true,
      on_current_space: true,
      bounds: { x: 10, y: 20, width: 300, height: 200 },
    };
    const side = createServer((socket) => {
      socket.once("data", (data) => {
        if (String(data) === "launch-received") {
          const gate = { ...OPEN, version: 2, holdAll: "user-stop" };
          for (const peer of host.sockets)
            peer.write(JSON.stringify({ type: "gate", gate }) + "\n");
          socket.end();
          return;
        }
        const { name, args } = JSON.parse(String(data));
        asked.push({ name, ...args });
        const structuredContent =
          name === "bring_to_front" ? { activated: true } : { windows: [row] };
        socket.end(JSON.stringify({ ok: true, result: { structuredContent } }) + "\n");
      });
    });
    await new Promise<void>((resolve) => side.listen(path, resolve));
    cleanups.push(() => side.close());
    // No application has this id, so the real `open` finds nothing to open.
    // Only stop after the driver actually received the request. The activity
    // start can arrive before the proxy's final input check. The driver then
    // answers once the stop has reached it too.
    const launched = `#!/usr/bin/env node
const readline = require("node:readline");
let reply;
readline.createInterface({ input: process.stdin }).on("line", line => {
  const r = JSON.parse(line);
  if (r.method === "notifications/cancelled") return reply();
  if (r.id === undefined) return;
  reply = () => process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id: r.id, result: {
      content: [{ type: "text", text: "in background" }],
      structuredContent: {
        request: r.params.arguments, bundle_id: "invalid.codeshell.test.none",
        name: "Editor", pid: 7, windows: [],
      },
    },
  }) + "\\n");
  if (${stopOnLaunch}) require("node:net").connect(${JSON.stringify(path)}).end("launch-received");
  else reply();
});
`;
    return { path, asked, launched };
  }

  test("a launched application answers with its window in front, and the character goes there", async () => {
    const host = await activityServer(true, OPEN);
    const { path, asked, launched } = await editor(host);
    const [answer] = await runProxy(
      host,
      [call(1, "launch_app", { bundle_id: "invalid.codeshell.test.none", background: false })],
      launched,
      {},
      path,
    );
    expect(answer.result.structuredContent).toMatchObject({
      request: { bundle_id: "invalid.codeshell.test.none" },
      windows: [{ window_id: 5 }],
      in_front: true,
    });
    expect(answer.result.structuredContent.request).not.toHaveProperty("background");
    expect(asked).toContainEqual({ name: "bring_to_front", pid: 7, window_id: 5 });
    expect(host.events).toContainEqual(
      expect.objectContaining({
        phase: "start",
        action: "working",
        pid: 7,
        windowId: 5,
        window: { x: 10, y: 20, width: 300, height: 200 },
      }),
    );
  }, 10_000);

  test("starting an application does not wait until the user leaves the mouse alone", async () => {
    const host = await activityServer(true, { ...OPEN, userActive: true });
    const { path, asked, launched } = await editor(host);
    const [answer] = await runProxy(
      host,
      [call(1, "launch_app", { bundle_id: "invalid.codeshell.test.none", background: true })],
      launched,
      {},
      path,
    );
    expect(answer.result.structuredContent.windows).toMatchObject([{ window_id: 5 }]);
    expect(host.notices.filter(({ kind }) => kind === "held")).toEqual([]);
    expect(asked.map(({ name }) => name)).not.toContain("bring_to_front");
  }, 10_000);

  test("a stop during a launch opens nothing more", async () => {
    const host = await activityServer();
    const { path, asked, launched } = await editor(host, true);
    const [answer] = await runProxy(
      host,
      [call(1, "launch_app", { bundle_id: "invalid.codeshell.test.none" })],
      launched,
      {},
      path,
    );
    expect(answer.result.content[0].text).toBe("in background");
    expect(answer.result.structuredContent.windows).toEqual([]);
    // It was not opened again: nobody looked for its window either.
    expect(asked.some(({ name }) => name === "list_windows" || name === "bring_to_front")).toBe(
      false,
    );
  }, 10_000);

  test("a show reaches the character and not the driver", async () => {
    const show = call(1, "perform", { acts: ["dance"] });
    const shown = await activityServer(true, { ...OPEN, companion: true });
    const [answer] = await runProxy(shown, [show]);
    expect(answer.result.content[0].text).toContain("has begun: dance");
    expect(shown.notices).toEqual([{ kind: "show", acts: ["dance"] }]);
    const away = await activityServer(true, OPEN);
    const [refused] = await runProxy(away, [show]);
    expect(refused.result.content[0].text).toContain("not on screen");
    expect(away.notices).toEqual([]);
  }, 10_000);

  test("a held gate refuses input locally while observation still reaches the driver", async () => {
    const server = await activityServer(true, { ...OPEN, holdAll: "user-stop" });
    const responses = await runProxy(server, [
      call(1, "type_text", { text: "secret" }),
      call(2, "get_window_state", { pid: 1, window_id: 2 }),
    ]);
    expect(responses[0]).toMatchObject({
      id: 1,
      result: { isError: true, structuredContent: { reason: "user-stop", lane: "background" } },
    });
    expect(echoed(responses[1]).params.name).toBe("get_window_state");
    expect(JSON.stringify(responses)).not.toContain("secret");
    // The refused input never reached the observer; only the read did.
    expect(server.events.every((event) => event.action === "observe")).toBe(true);
    // The character is told why, without the input's content.
    expect(server.notices).toEqual([{ kind: "refused", reason: "user-stop" }]);
  }, 10_000);

  test("foreground input waits for the user to pause; background input proceeds", async () => {
    const host = await activityServer(true, { ...OPEN, userActive: true });
    // The user pauses once the proxy has said it is waiting.
    const timer = setInterval(() => {
      if (!host.notices.some((notice) => notice.kind === "held")) return;
      for (const socket of host.sockets)
        socket.write(JSON.stringify({ type: "gate", gate: { ...OPEN, version: 2 } }) + "\n");
      clearInterval(timer);
    }, 5);
    cleanups.push(() => clearInterval(timer));
    const responses = await runProxy(host, [
      call(1, "set_value", { value: "整段 文本\n  缩进" }),
      call(2, "click", { delivery_mode: "foreground" }),
    ]);
    expect(echoed(responses[0]).params.arguments.value).toBe("整段 文本\n  缩进");
    expect(echoed(responses[1]).params.name).toBe("click");
    expect(host.notices.map((notice) => notice.kind)).toEqual(["held", "released"]);
  }, 10_000);

  test("an open Mimi chat still refuses foreground input at once", async () => {
    const server = await activityServer(true, {
      ...OPEN,
      userActive: true,
      holdForeground: "chat-open",
    });
    const responses = await runProxy(server, [call(1, "click", { delivery_mode: "foreground" })]);
    expect(responses[0].result.structuredContent).toMatchObject({
      reason: "chat-open",
      lane: "foreground",
    });
    expect(server.notices.map((notice) => notice.kind)).toEqual(["refused"]);
  }, 10_000);

  test("a cancelled Session is refused anywhere in its lineage, and the lineage never reaches the driver", async () => {
    const server = await activityServer(true, { ...OPEN, cancelledSessions: ["root"] });
    const responses = await runProxy(server, [
      call(1, "click", {}, { "codeshell/sessionIds": ["child", "root"] }),
      call(2, "click", {}, { "codeshell/sessionIds": ["other"], progressToken: 7 }),
    ]);
    expect(responses[0].result.structuredContent.reason).toBe("session-cancelled");
    const forwarded = echoed(responses[1]);
    expect(forwarded.params._meta).toEqual({ progressToken: 7 });
    expect(server.events.find((event) => event.phase === "start")?.sessionId).toBe("other");
  }, 10_000);

  test("a pinned proxy (external runtime) attributes every call to its one Session", async () => {
    // An external CLI sends no lineage. Its proxy process is spawned for one
    // Session, so Stop and activity apply to it as they do to a native Session.
    const pin = { CODE_SHELL_CUA_SESSION_ID: "ext-1" };
    const stopped = await activityServer(true, { ...OPEN, cancelledSessions: ["ext-1"] });
    const refused = await runProxy(
      stopped,
      [call(1, "click"), call(2, "list_apps")],
      ECHO_DRIVER,
      pin,
    );
    expect(refused[0].result.structuredContent.reason).toBe("session-cancelled");
    expect(echoed(refused[1]).params.name).toBe("list_apps");

    // A lineage the caller made up cannot move the call to another Session.
    const spoofed = await runProxy(
      stopped,
      [call(3, "click", {}, { "codeshell/sessionIds": ["someone-else"] })],
      ECHO_DRIVER,
      pin,
    );
    expect(spoofed[0].result.structuredContent.reason).toBe("session-cancelled");

    const open = await activityServer(true, OPEN);
    const allowed = await runProxy(
      open,
      [call(4, "click", { pid: 1 }, { progressToken: 7 })],
      `#!/usr/bin/env node\nconst readline=require('node:readline');\nif(process.env.CODE_SHELL_CUA_SESSION_ID)process.exit(9);\nreadline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[{type:'text',text:JSON.stringify({request:r})}]}})+'\\n')});\n`,
      pin,
    );
    // The pin is this proxy's own: neither the key nor the env reaches the driver.
    expect(echoed(allowed[0]).params._meta).toEqual({ progressToken: 7 });
    expect(open.events.find((event) => event.phase === "start")?.sessionId).toBe("ext-1");
  }, 15_000);

  test("pinning rewrites only tool calls, and a malformed pin refuses to start", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect(pinSessionLineage(list, "ext-1")).toBe(list);
    const request = call(2, "click");
    expect(pinSessionLineage(request, undefined)).toBe(request);
    expect(toolCall(pinSessionLineage(request, "ext-1"))?.sessionIds).toEqual(["ext-1"]);
    expect(pinnedSessionId(undefined)).toBeUndefined();
    expect(pinnedSessionId("")).toBeUndefined();
    expect(pinnedSessionId("s-1.a:b_c")).toBe("s-1.a:b_c");
    expect(() => pinnedSessionId("bad id\n")).toThrow();

    const server = await activityServer();
    const driver = join(server.folder, "never-started");
    writeFileSync(driver, ECHO_DRIVER);
    chmodSync(driver, 0o755);
    const child = spawn(
      process.execPath,
      [join(import.meta.dir, "cua-activity-proxy.ts"), "--driver", driver, "--socket", "/x.sock"],
      {
        env: {
          ...process.env,
          CODE_SHELL_CUA_ACTIVITY_SOCKET: server.path,
          CODE_SHELL_CUA_ACTIVITY_TOKEN: "test-token",
          CODE_SHELL_CUA_SESSION_ID: "not a session id",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    cleanups.push(() => child.kill());
    const outputs: Buffer[] = [];
    child.stdout.on("data", (chunk) => outputs.push(chunk));
    const exited = new Promise((resolve) => child.once("close", resolve));
    child.stdin.end(`${JSON.stringify(call(1, "click"))}\n`);
    expect(await exited).toBe(1);
    expect(Buffer.concat(outputs).toString()).toBe("");
  }, 10_000);

  test("without a reachable host, input fails closed and reads still work", async () => {
    const folder = mkdtempSync(join(tmpdir(), "cua-none-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const at = Date.now();
    const responses = await runProxy({ folder, path: join(folder, "missing.sock") }, [
      call(1, "type_text", { text: "x" }),
      call(2, "list_apps"),
    ]);
    expect(responses[0].result.structuredContent.reason).toBe("host-unavailable");
    expect(echoed(responses[1]).params.name).toBe("list_apps");
    expect(Date.now() - at).toBeLessThan(5_000);
  }, 10_000);

  test.each([false, true])(
    "a grounded click observes the target cue before delivery (stopped=%s)",
    async (stopped) => {
      let paintedAt = 0;
      const server = await activityServer((event, socket) => {
        const acknowledge = () =>
          socket.write(JSON.stringify({ id: event.id, phase: event.phase, ok: true }) + "\n");
        if (event.action !== "click" || event.phase !== "start") {
          acknowledge();
          return;
        }
        setTimeout(() => {
          if (socket.destroyed) return;
          paintedAt = Date.now();
          if (stopped)
            socket.write(
              JSON.stringify({
                type: "gate",
                gate: { ...OPEN, version: 2, holdAll: "user-stop" },
              }) + "\n",
            );
          acknowledge();
        }, 45);
      });
      const geometry = {
        pid: 10,
        window_id: 20,
        window_bounds: { x: 0, y: 0, width: 600, height: 400 },
        elements: [
          { element_token: "s12345678:1", role: "AXButton", frame: { x: 80, y: 60, w: 40, h: 20 } },
        ],
      };
      const driver = `#!/usr/bin/env node\nrequire("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      const structuredContent = request.params.name === "get_window_state" ? ${JSON.stringify(geometry)} : { dispatchedAt: Date.now() };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [], structuredContent } }) + "\\n");
    });\n`;
      const [, click] = await runProxy(
        server,
        [
          call(1, "get_window_state", { pid: 10, window_id: 20, include_screenshot: false }),
          call(2, "click", { pid: 10, window_id: 20, element_token: "s12345678:1" }),
        ],
        driver,
      );
      expect(paintedAt).toBeGreaterThan(0);
      expect(
        server.events.filter((event) => event.action === "click").map((event) => event.phase),
      ).toEqual(["start", "end"]);
      if (stopped) {
        expect(click.result.structuredContent.reason).toBe("user-stop");
        expect(server.events.at(-1)?.failed).toBe(true);
      } else {
        expect(click.result.structuredContent.dispatchedAt).toBeGreaterThanOrEqual(paintedAt);
      }
    },
    10_000,
  );

  test.each(["moved", "resized", "covered and stopped"] as const)(
    "a target %s after its snapshot uses the fresh window read",
    async (change) => {
      const host = await activityServer(true, OPEN);
      const path = join(host.folder, "driver.sock");
      const target = { pid: 10, window_id: 20 };
      const stopped = change === "covered and stopped";
      const bounds = { x: -400, y: 50, width: change === "resized" ? 400 : 300, height: 200 };
      const side = createServer((socket) => {
        socket.once("data", () => {
          if (stopped) {
            const hold = { type: "gate", gate: { ...OPEN, version: 2, holdAll: "user-stop" } };
            for (const peer of host.sockets) peer.write(JSON.stringify(hold) + "\n");
          }
          setTimeout(
            () => {
              const windows = [{ ...target, bounds, z_index: 1 }];
              if (stopped) windows.push({ pid: 11, window_id: 21, bounds, z_index: 2 });
              socket.end(
                JSON.stringify({ ok: true, result: { structuredContent: { windows } } }) + "\n",
              );
            },
            stopped ? 30 : 0,
          );
        });
      });
      await new Promise<void>((resolve) => side.listen(path, resolve));
      cleanups.push(() => side.close());
      const geometry = {
        ...target,
        window_bounds: { x: 0, y: 0, width: 300, height: 200 },
        elements: [
          { element_token: "s12345678:1", role: "AXButton", frame: { x: 10, y: 10, w: 40, h: 20 } },
        ],
      };
      const driver = `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  const read = request.params.name === "get_window_state";
  if (!read && ${stopped}) process.exit(8);
  const structuredContent = read ? ${JSON.stringify(geometry)} : request.params.arguments;
  console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [], structuredContent } }));
});`;
      const args = { ...target, element_token: "s12345678:1" };
      const [, click] = await runProxy(
        host,
        [call(1, "get_window_state", target), call(2, "click", args)],
        driver,
        {},
        path,
      );
      const start = host.events.find(
        (event) => event.action === "click" && event.phase === "start",
      );
      if (stopped) {
        expect(click.result.structuredContent.reason).toBe("user-stop");
        expect(start).toBeUndefined();
      } else {
        expect(click.result.structuredContent).toEqual(args);
        expect(start.window).toEqual(bounds);
        expect(start.target).toEqual(change === "moved" ? { x: -370, y: 70 } : undefined);
        expect(start.avoidRect).toEqual(
          change === "moved" ? { x: -390, y: 60, width: 40, height: 20 } : undefined,
        );
      }
    },
  );

  test.each([
    ["was covered from the start", true, 1],
    ["was in sight before the user switched away", false, 0],
  ] as const)(
    "asks for the front only when the window %s",
    async (_name, coveredAtFirst, notes) => {
      const host = await activityServer(true, OPEN);
      const path = join(host.folder, "driver.sock");
      const target = { pid: 10, window_id: 20 };
      const bounds = { x: 20, y: 30, width: 300, height: 200 };
      let covered: boolean = coveredAtFirst;
      const side = createServer((socket) => {
        socket.on("error", () => {});
        socket.once("data", (data) => {
          // The driver reports the user's switch before it answers the click.
          if (data.toString().includes("switch-away")) {
            covered = true;
            return socket.end("ok");
          }
          const windows = [{ ...target, bounds, z_index: 1 }];
          if (covered) windows.push({ pid: 30, window_id: 40, bounds, z_index: 2 });
          socket.end(
            JSON.stringify({ ok: true, result: { structuredContent: { windows } } }) + "\n",
          );
        });
      });
      await new Promise<void>((resolve) => side.listen(path, resolve));
      cleanups.push(() => side.close());
      const driver = `#!/usr/bin/env node
const net = require("node:net");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  const reply = () => console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "done" }] } }));
  if (request.params.name !== "click") return reply();
  net.connect(${JSON.stringify(path)}).on("close", () => setTimeout(reply, 400)).on("data", () => {}).end("switch-away");
});`;
      const answers = await runProxy(
        host,
        [call(1, "get_window_state", target), call(2, "click", { ...target, x: 5, y: 5 })],
        driver,
        {},
        path,
      );
      expect(host.notices.some((notice) => notice.visibility === "hidden")).toBe(true);
      expect(JSON.stringify(answers).split("call bring_to_front once").length - 1).toBe(notes);
    },
  );

  test("a window can be covered while an input is waiting for its painted cue", async () => {
    const target = { pid: 10, window_id: 20 };
    const bounds = { x: 20, y: 30, width: 300, height: 200 };
    let pending: string | undefined;
    const host = await activityServer(
      (event, socket) => {
        if (event.action === "type" && event.phase === "start") pending = event.id;
        else socket.write(JSON.stringify({ id: event.id, phase: event.phase, ok: true }) + "\n");
      },
      OPEN,
      0,
      (notice, socket) => {
        if (notice.visibility !== "hidden" || !pending) return;
        socket.write(
          JSON.stringify({ type: "gate", gate: { ...OPEN, version: 2, holdAll: "user-stop" } }) +
            "\n",
        );
        socket.write(JSON.stringify({ id: pending, phase: "start", ok: true }) + "\n");
      },
    );
    const path = join(host.folder, "driver.sock");
    const side = createServer((socket) =>
      socket.once("data", () => {
        const windows = [{ ...target, bounds, z_index: 1 }];
        if (pending) windows.push({ pid: 30, window_id: 40, bounds, z_index: 2 });
        socket.end(JSON.stringify({ ok: true, result: { structuredContent: { windows } } }) + "\n");
      }),
    );
    await new Promise<void>((resolve) => side.listen(path, resolve));
    cleanups.push(() => side.close());
    const element_token = "s12345678:1";
    const geometry = {
      ...target,
      window_bounds: bounds,
      elements: [{ element_token, role: "AXTextField", frame: { x: 50, y: 50, w: 90, h: 20 } }],
    };
    const driver = `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  const structuredContent = request.params.name === "get_window_state" ? ${JSON.stringify(geometry)} : { dispatched: true };
  console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [], structuredContent } }));
});`;
    const [, edit] = await runProxy(
      host,
      [
        call(1, "get_window_state", target),
        call(2, "set_value", { ...target, element_token, value: "test" }),
      ],
      driver,
      {},
      path,
    );
    expect(host.notices.some((notice) => notice.visibility === "hidden")).toBe(true);
    expect(edit.result.structuredContent).toMatchObject({ reason: "user-stop" });
    expect(host.events.at(-1)).toMatchObject({ id: pending, phase: "end", failed: true });
  });

  test.each(["set_value", "type_text"] as const)(
    "an observed field receives the complete stock %s request once",
    async (tool) => {
      const server = await activityServer((event, socket) =>
        socket.write(JSON.stringify({ id: event.id, phase: event.phase, ok: true }) + "\n"),
      );
      const field = {
        pid: 10,
        window_id: 20,
        element_token: "s12345678:1",
      };
      const geometry = {
        ...field,
        elements: [
          {
            role: "AXTextField",
            element_token: field.element_token,
            frame: { x: 80, y: 60, w: 80, h: 20 },
          },
        ],
      };
      const driver = `#!/usr/bin/env node\nconst edits = [];
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  const { name, arguments: args } = request.params;
  if (name === ${JSON.stringify(tool)}) edits.push(args);
  const structuredContent = name === "get_window_state" ? ${JSON.stringify(geometry)} : { edits };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
    result: { content: [], structuredContent } }) + "\\n");
});\n`;
      const value = "A好👩🏽‍💻 é";
      const args =
        tool === "set_value" ? { ...field, value } : { ...field, text: value, delay_ms: 30 };
      const [, edit] = await runProxy(
        server,
        [
          call(1, "get_window_state", { pid: field.pid, window_id: field.window_id }),
          call(2, tool, args),
        ],
        driver,
      );
      expect(edit.result.structuredContent.edits).toEqual([args]);
      const start = server.events.find((event) => event.action === "type");
      expect(start?.targetSource).toBe("element");
      expect(JSON.stringify(server.events)).not.toContain(value);
      expect(
        server.events.filter((event) => event.action === "type").map((event) => event.phase),
      ).toEqual(["start", "end"]);
    },
  );

  test("input without a known target is forwarded without waiting for presentation acknowledgements", async () => {
    // A host that never acknowledges anything must not slow unlocated input.
    const server = await activityServer(false);
    const driver = join(server.folder, "timed-driver");
    writeFileSync(
      driver,
      `#!/usr/bin/env node\nconst readline=require('node:readline');\nreadline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[{type:'text',text:String(Date.now())}]}})+'\\n')});\n`,
    );
    chmodSync(driver, 0o755);
    const child = spawn(
      process.execPath,
      [join(import.meta.dir, "cua-activity-proxy.ts"), "--driver", driver, "--socket", "/x.sock"],
      {
        env: {
          ...process.env,
          CODE_SHELL_CUA_ACTIVITY_SOCKET: server.path,
          CODE_SHELL_CUA_ACTIVITY_TOKEN: "test-token",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    cleanups.push(() => child.kill());
    let buffer = "";
    const received: Array<{ id: number; sent: number; at: number }> = [];
    const sent = new Map<number, number>();
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const value = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        received.push({ id: value.id, sent: sent.get(value.id)!, at: Date.now() });
      }
    });
    // Warm up: the first input waits once for the host's gate push.
    sent.set(0, Date.now());
    child.stdin.write(`${JSON.stringify(call(0, "click"))}\n`);
    while (received.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    for (let id = 1; id <= 20; id++) {
      sent.set(id, Date.now());
      child.stdin.write(
        `${JSON.stringify(call(id, id % 2 ? "click" : "type_text", { text: "x" }))}\n`,
      );
      while (received.length < id + 1) await new Promise((resolve) => setTimeout(resolve, 1));
    }
    child.stdin.end();
    const latencies = received
      .slice(1)
      .map((item) => item.at - item.sent)
      .sort((a, b) => a - b);
    // Includes two process hops and the 1ms polling of this test. Without the
    // change each action waited for the 180ms ACK deadline.
    expect(latencies[Math.floor(latencies.length * 0.95)]!).toBeLessThan(60);
  }, 20_000);
});
