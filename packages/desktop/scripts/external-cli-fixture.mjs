/*
 * Scripted stand-ins for the `claude` and `codex` CLIs, for Electron acceptance
 * runs that must never start a real agent or reach a model.
 *
 * The fake `claude` speaks the `-p --output-format stream-json` contract. Each
 * invocation takes the next step from a queue file; a step may call Host tools
 * over the session's MCP bridge exactly like the real CLI would, then replies.
 * With an empty queue it answers in plain text and runs no tool.
 *
 * A step's `computer` calls go to the `codeshell_computer` stdio server from
 * the same config, the way the CLI treats a Host MCP tool it was not granted:
 * with a permission-prompt tool it asks first and obeys the answer, under
 * `bypassPermissions` it calls directly, otherwise it denies. `afterSignal`
 * calls are made when the host's SIGTERM arrives (a call already under way
 * when the user presses Stop); `holdMs` keeps the turn open meanwhile.
 *
 * A computer call may take its `element_token` from an earlier result of the
 * same phase (`tokenFrom: { call, role, label }`, matched on the structured
 * `elements`). Unless exactly one element matches, the call is not made.
 *
 * A Host browser call may likewise take its `ref` from an earlier
 * `browser_observe` of the same step (`refFrom: { call, name }`): refs carry a
 * per-snapshot prefix, so a script cannot know them in advance.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

// Shared by both stand-ins. `tokenFrom.label` may be a list of accepted labels
// (localized buttons); `subrole` narrows further. Omitted fields match anything.
const resolveTokenSource = `
const resolveToken = (call, results) => {
  const want = call.tokenFrom;
  const labels = want.label === undefined ? undefined : [].concat(want.label);
  const elements = results[want.call]?.structuredContent?.elements ?? [];
  const matches = elements.filter(
    (element) =>
      (want.role === undefined || element.role === want.role) &&
      (want.subrole === undefined || element.subrole === want.subrole) &&
      (labels === undefined || labels.includes(element.label)),
  );
  if (matches.length !== 1) return { unresolved: matches.length };
  return {
    call: { ...call, arguments: { ...call.arguments, element_token: matches[0].element_token } },
    target: { role: matches[0].role, label: matches[0].label },
  };
};
`;

const observedRefSource = `
const observedRef = (record, want) => {
      let text = "";
      try {
        const response = record.tools[want.call]?.body ?? "";
        const payload = response.startsWith("event:") ? response.split(String.fromCharCode(10)).find(line=>line.startsWith("data: "))?.slice(6) : response;
        text = JSON.parse(payload).result.content[0].text;
      } catch {}
      const refs = text
        .split("\\n")
        .map((line) => /^\\[ref=([^\\]]+)\\] \\S+ "([^"]*)"/.exec(line))
        .filter((match) => match && match[2] === want.name)
        .map((match) => match[1]);
      return refs.length === 1 ? refs[0] : undefined;
    };
`;

const claudeSource = ({ queueFile, logFile, computerLogFile }) => `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
${resolveTokenSource}
${observedRefSource}
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.0.0 (Claude Code acceptance fixture)");
  process.exit(0);
}
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", async () => {
  // Titles and summaries use a tool-less \`claude -p\`; they are not session turns.
  if (!option("--mcp-config")) {
    send({ type: "result", subtype: "success", is_error: false, result: "fixture summary" });
    return;
  }
  let queue = [];
  try {
    queue = JSON.parse(readFileSync(${JSON.stringify(queueFile)}, "utf8"));
  } catch {}
  const step = queue.shift() ?? {};
  writeFileSync(${JSON.stringify(queueFile)}, JSON.stringify(queue));
  const record = { pid: process.pid, ppid: process.ppid, cwd: process.cwd(), resumed: args.includes("--resume"), step, tools: [] };
  try {
    let instructions = "";
    try {
      instructions = readFileSync(option("--append-system-prompt-file"), "utf8");
    } catch {}
    if (step.expectPersona) {
      record.personaMatched = instructions.includes("<mimi_persona>") &&
        instructions.includes("Character: " + step.expectPersona.name) &&
        instructions.includes(step.expectPersona.voice) && !input.includes(step.expectPersona.voice);
    }
    const goal = /goalId: ([0-9a-f-]{36}); revision: (\\d+)/.exec(input + "\\n" + instructions);
    record.goal = goal ? { goalId: goal[1], revision: Number(goal[2]) } : null;
    record.prompt = input.slice(0, 400);
    if (step.expectedInput)
      record.expectedInputOccurrences = input.split(step.expectedInput).length - 1;
    record.instructionBytes = Buffer.byteLength(instructions);
    record.hostGuidance = instructions.includes("mcp__codeshell_tools__");
    record.resumeId = option("--resume") ?? null;
    const servers = JSON.parse(readFileSync(option("--mcp-config"), "utf8")).mcpServers;
    const bridge = servers.codeshell_tools;
    const computer = servers.codeshell_computer;
    record.mcpServers = Object.keys(servers);
    record.permissionMode = option("--permission-mode") ?? null;
    record.computerSession = computer?.env?.CODE_SHELL_CUA_SESSION_ID ?? null;
    let bridgeCalls = 0;
    const bridgeRequest = async (method, params) => {
      const response = await fetch(bridge.url, {
        method: "POST",
        headers: { ...bridge.headers, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++bridgeCalls, method, params }),
      });
      return { status: response.status, body: await response.text() };
    };
    const callBridge = async (name, args) => {
      const { status, body } = await bridgeRequest("tools/call", { name, arguments: args });
      return { name, status, body: body.slice(0, 4000) };
    };
    if (step.inspectTools) {
      const listed = await bridgeRequest("tools/list", {});
      record.advertisedTools = JSON.parse(listed.body).result.tools.map(tool => tool.name);
    }
    // The ref browser_observe printed for the one element with this name.
    // The session's computer-use server, spoken to as the CLI's MCP client would.
    let computerServer;
    const connectComputer = async () => {
      const child = spawn(computer.command, computer.args, {
        env: { ...process.env, ...computer.env },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const pending = new Map();
      let nextId = 0;
      createInterface({ input: child.stdout }).on("line", (line) => {
        try {
          const message = JSON.parse(line);
          pending.get(message.id)?.(message);
          pending.delete(message.id);
        } catch {}
      });
      const request = (method, params) =>
        new Promise((resolve) => {
          const id = ++nextId;
          pending.set(id, resolve);
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
        });
      await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "acceptance-fixture", version: "0" } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
      return { request, close: () => child.stdin.end() };
    };
    const promptTool = option("--permission-prompt-tool");
    const results = { turn: [], "after-signal": [] };
    const runComputer = async (call, phase) => {
      if (call.delayMs) await new Promise((done) => setTimeout(done, call.delayMs));
      const entry = { pid: process.pid, phase, name: call.name, asked: false, allowed: false, result: null };
      const done = () => {
        results[phase].push(entry.result);
        appendFileSync(${JSON.stringify(computerLogFile)}, JSON.stringify(entry) + "\\n");
        return entry;
      };
      if (call.tokenFrom) {
        const resolved = resolveToken(call, results[phase]);
        if (resolved.unresolved !== undefined) {
          entry.unresolved = resolved.unresolved;
          return done();
        }
        call = resolved.call;
        entry.target = resolved.target;
      }
      if (record.permissionMode === "bypassPermissions") entry.allowed = true;
      else if (promptTool) {
        entry.asked = true;
        const answer = await callBridge(promptTool.split("__").pop(), {
          tool_name: "mcp__codeshell_computer__" + call.name,
          input: call.arguments ?? {},
          tool_use_id: "acceptance-" + phase + "-" + call.name,
        });
        entry.answer = answer.body;
        try {
          entry.allowed = JSON.parse(JSON.parse(answer.body).result.content[0].text).behavior === "allow";
        } catch {}
      }
      if (entry.allowed)
        entry.result = (await computerServer.request("tools/call", { name: call.name, arguments: call.arguments ?? {} })).result ?? null;
      return done();
    };
    send({ type: "system", subtype: "init", session_id: "acceptance-fixture-session", model: "fixture" });
    if (step.waitFor) await fetch(step.waitFor, { signal: AbortSignal.timeout(15000) });
    if (step.delayMs) await new Promise((done) => setTimeout(done, step.delayMs));
    for (const tool of step.tools ?? []) {
      const toolArgs = { ...tool.arguments, ...(tool.goal && record.goal ? record.goal : {}) };
      if (tool.refFrom) {
        const ref = observedRef(record, tool.refFrom);
        if (ref === undefined) {
          record.tools.push({ name: tool.name, status: 0, body: "fixture: no single element named " + tool.refFrom.name });
          continue;
        }
        toolArgs.ref = ref;
      }
      record.tools.push(await callBridge(tool.name, toolArgs));
    }
    if (step.computer && computer) {
      computerServer = await connectComputer();
      const listed = (await computerServer.request("tools/list", {})).result.tools;
      record.computerTools = listed.map((tool) => tool.name);
      record.computerToolNotes = listed.filter((tool) => tool.description.includes("computer_input_refused")).length;
      if (step.afterSignal)
        process.on("SIGTERM", async () => {
          for (const call of step.afterSignal) await runComputer(call, "after-signal");
          record.signalled = true;
          appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(record) + "\\n");
          process.exit(0);
        });
      record.computer = [];
      for (const call of step.computer) record.computer.push(await runComputer(call, "turn"));
      if (step.holdMs) await new Promise((done) => setTimeout(done, step.holdMs));
      computerServer.close();
    }
    if (step.backgroundGate) {
      const system = (subtype, fields) => send({ type: "system", subtype, session_id: "acceptance-fixture-session", ...fields });
      const waitFile = async (path, label) => {
        const deadline = Date.now() + 30000;
        while (!existsSync(path)) {
          if (Date.now() > deadline) throw new Error("Background fixture " + label + " timed out");
          await new Promise(done => setTimeout(done, 20));
        }
      };
      // Optionally hold the only task snapshot until the client confirms a live subscription.
      if (step.subscribedGate) await waitFile(step.backgroundGate + ".subscribed", "subscription");
      system("background_tasks_changed", { tasks: [{ task_id: "original-agent", task_type: "local_agent" }] });
      send({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 5, output_tokens: 2 } });
      writeFileSync(step.backgroundGate + ".pid", String(process.pid));
      await waitFile(step.backgroundGate, "release");
      system("background_tasks_changed", { tasks: [] });
    }
    const text = step.text ?? "fixture reply";
    send({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } } });
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    send({ type: "result", subtype: "success", is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 1 } });
    if (step.backgroundGate)
      send({ type: "system", subtype: "session_state_changed", session_id: "acceptance-fixture-session", state: "idle" });
  } catch (error) {
    record.error = String(error?.stack ?? error);
    send({ type: "result", subtype: "error_during_execution", is_error: true, result: record.error });
  }
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(record) + "\\n");
});
`;

// A one-turn "codex app-server" (NDJSON, no jsonrpc field). Its turn asks the
// host to approve one command and stays open until that is answered or the
// worker is stopped. Everything else fails fast, so PATH lookups and model
// discovery never reach an installed Codex.
//
// With a step queued (\`scriptCodex\`) the turn is a scripted session turn
// instead. Its \`computer\` calls go to the \`codeshell_computer\` server declared
// by the \`-c mcp_servers.*\` overrides, the way codex 0.162 runs an MCP tool: an
// \`mcpToolCall\` item, then (unless the approval policy is \`never\`) an approval
// elicitation that names the server and carries \`tool_params\` but no tool name.
// \`afterSignal\` calls are made when \`turn/interrupt\` arrives.
const codexSource = ({ logFile, queueFile, computerLogFile, modelsByCommand }) => `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename } from "node:path";
${resolveTokenSource}
${observedRefSource}
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.0.0 (acceptance fixture)");
  process.exit(0);
}
if (args[0] !== "app-server") process.exit(1);
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const log = (record) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, ppid:process.ppid, ...record }) + "\\n");
const command = basename(process.argv[1]);
const modelRows = ${JSON.stringify(modelsByCommand ?? {})}[command];
const threadId = "acceptance-worker-thread";
const turn = { id: "acceptance-worker-turn" };

// The \`-c key=value\` overrides: TOML strings, arrays and inline tables of strings.
const overrides = {};
args.forEach((arg, index) => {
  if (args[index - 1] === "-c") overrides[arg.slice(0, arg.indexOf("="))] = arg.slice(arg.indexOf("=") + 1);
});
const SERVER = "codeshell_computer";
const key = (name) => overrides["mcp_servers." + SERVER + "." + name];
const secretNames = JSON.parse(key("env_vars") ?? "[]");
const computer = key("command") && {
  command: JSON.parse(key("command")),
  args: JSON.parse(key("args") ?? "[]"),
  env: Object.fromEntries([
    ...[...(key("env") ?? "").matchAll(/([A-Z_][A-Z0-9_]*)=("(?:[^"\\\\]|\\\\.)*")/g)].map((entry) => [entry[1], JSON.parse(entry[2])]),
    ...secretNames.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]),
  ]),
};
log({
  event: "spawn",
  servers: [...new Set(Object.keys(overrides).filter((name) => name.startsWith("mcp_servers.")).map((name) => name.split(".")[1]))],
  computerSession: computer ? (computer.env.CODE_SHELL_CUA_SESSION_ID ?? null) : null,
  secretNames,
  secretsInEnv: secretNames.every((name) => !!process.env[name]),
  secretsInArgv: secretNames.some((name) => process.env[name] && args.some((arg) => arg.includes(process.env[name]))),
});

const answers = new Map();
let requests = 1000;
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = ++requests;
    answers.set(id, resolve);
    send({ id, method, params });
  });
let computerServer;
const connectComputer = async () => {
  const child = spawn(computer.command, computer.args, {
    env: { ...process.env, ...computer.env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  process.on("exit", () => child.kill());
  const pending = new Map();
  let nextId = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } catch {}
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
  await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "acceptance-fixture", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
  return { request };
};
let thread = {};
let turns = 0;
let items = 0;
let interruptActive;
const scriptedTurn = async (step, message) => {
  const scripted = { id: "acceptance-turn-" + ++turns };
  const record = { event: "scripted-turn", prompt: JSON.stringify(message.params?.input ?? "").slice(0, 400), ...thread, computer: [] };
  let interrupted = false;
  const interrupt = new Promise((resolve) => {
    interruptActive = () => {
      interrupted = true;
      resolve();
    };
  });
  send({ id: message.id, result: { turn: scripted } });
  send({ method: "turn/started", params: { threadId, turn: scripted } });
  const results = { turn: [], "after-signal": [] };
  const run = async (call, phase) => {
    let target;
    if (call.tokenFrom) {
      const resolved = resolveToken(call, results[phase]);
      if (resolved.unresolved !== undefined) {
        const entry = { pid: process.pid, runtime: "codex", phase, name: call.name, asked: false, allowed: false, result: null, unresolved: resolved.unresolved };
        results[phase].push(null);
        appendFileSync(${JSON.stringify(computerLogFile)}, JSON.stringify(entry) + "\\n");
        return record.computer.push(entry);
      }
      ({ call, target } = resolved);
    }
    const input = call.arguments ?? {};
    const item = { type: "mcpToolCall", id: "acceptance-call-" + ++items, server: SERVER, tool: call.name, arguments: input, status: "inProgress" };
    send({ method: "item/started", params: { threadId, turnId: scripted.id, item } });
    const entry = { pid: process.pid, runtime: "codex", phase, name: call.name, asked: false, allowed: thread.approvalPolicy === "never", result: null, ...(target ? { target } : {}) };
    if (!entry.allowed) {
      entry.asked = true;
      const answer = await ask("mcpServer/elicitation/request", {
        threadId,
        turnId: scripted.id,
        serverName: SERVER,
        mode: "form",
        message: "Allow the " + SERVER + " MCP server to run this tool?",
        requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", tool_params: input },
      });
      entry.answer = answer.result?.action ?? null;
      entry.allowed = entry.answer === "accept";
    }
    if (entry.allowed) entry.result = (await computerServer.request("tools/call", { name: call.name, arguments: input })).result ?? null;
    results[phase].push(entry.result);
    send({ method: "item/completed", params: { threadId, turnId: scripted.id, item: { ...item, status: entry.allowed ? "completed" : "failed" } } });
    appendFileSync(${JSON.stringify(computerLogFile)}, JSON.stringify(entry) + "\\n");
    record.computer.push(entry);
  };
  if (step.tools) {
    if (step.waitFor) await fetch(step.waitFor, { signal: AbortSignal.timeout(15000) });
    if (step.delayMs) await new Promise(done => setTimeout(done, step.delayMs));
    const url = JSON.parse(overrides["mcp_servers.codeshell_tools.url"]);
    const tokenEnv = JSON.parse(overrides["mcp_servers.codeshell_tools.bearer_token_env_var"]);
    record.tools = [];
    for (const tool of step.tools) {
      const args = {...tool.arguments};
      if (tool.shellFrom !== undefined) {
        args.shell_id = /shell_id: (bg_[a-z0-9]+)/.exec(record.tools[tool.shellFrom].body)?.[1];
        if (!args.shell_id) throw new Error("Missing background shell receipt");
      }
      if (tool.refFrom) {
        const ref = observedRef(record, tool.refFrom);
        if (!ref) throw new Error("Fixture observation did not contain the requested element");
        args.ref = ref;
      }
      const callTool = () => fetch(url, {
        method:"POST",
        headers:{authorization:"Bearer " + process.env[tokenEnv], "content-type":"application/json", accept:"application/json, text/event-stream"},
        body:JSON.stringify({jsonrpc:"2.0", id:record.tools.length+1, method:"tools/call", params:{name:tool.name, arguments:args}}),
      });
      let response = await callTool();
      let body = await response.text();
      for (let i = 0; tool.shellFrom !== undefined && i < 50 && /status=(starting|running)/.test(body); i++) {
        await new Promise(done => setTimeout(done, 100));
        response = await callTool();
        body = await response.text();
      }
      record.tools.push({name:tool.name,status:response.status,body:body.slice(0,4000)});
    }
  }
  if (step.questions) {
    const item = {type:"agentMessage", id:"async-" + turns, delivery:"async", text: "question text fallback", questions:step.questions};
    send({method:"item/completed", params:{threadId, turnId:scripted.id, item}});
    send({method:"item/completed", params:{threadId, turnId:scripted.id, item}});
  }
  if (step.computer && computer) {
    computerServer ??= await connectComputer();
    record.computerTools = (await computerServer.request("tools/list", {})).result.tools.map((tool) => tool.name);
    for (const call of step.computer) {
      if (call.delayMs) await new Promise((done) => setTimeout(done, call.delayMs));
      await run(call, "turn");
    }
    if (step.holdMs) await Promise.race([interrupt, new Promise((done) => setTimeout(done, step.holdMs))]);
    if (interrupted) for (const call of step.afterSignal ?? []) await run(call, "after-signal");
  }
  interruptActive = undefined;
  if (!interrupted)
    send({ method: "item/agentMessage/delta", params: { threadId, turnId: scripted.id, itemId: "acceptance-message-" + turns, delta: step.text ?? "fixture reply" } });
  record.interrupted = interrupted;
  log(record);
  send({ method: "turn/completed", params: { threadId, turn: { ...scripted, status: interrupted ? "interrupted" : "completed", error: null } } });
};

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id !== undefined && !message.method && answers.has(message.id)) {
    answers.get(message.id)(message);
    return answers.delete(message.id);
  }
  if (message.method === "initialize") return send({ id: message.id, result: { userAgent: "fixture/0.162.0" } });
  if (message.method === "config/read") {
    const mcp_servers = overrides["mcp_servers.codeshell_tools.url"] ? { codeshell_tools: {} } : {};
    return send({ id: message.id, result: { config: { mcp_servers } } });
  }
  if (message.method === "model/list" && modelRows) {
    log({ event: "model/list", command });
    return send({ id: message.id, result: { data: modelRows, nextCursor: null } });
  }
  if (message.method === "thread/start" || message.method === "thread/resume") {
    if (modelRows) log({ event: message.method, command, threadId: message.params?.threadId });
    thread = { approvalPolicy: message.params?.approvalPolicy ?? null, sandbox: message.params?.sandbox ?? null };
    return send({ id: message.id, result: { thread: { id: threadId }, sandbox: thread.sandbox } });
  }
  if (message.method === "turn/interrupt" && interruptActive) {
    send({ id: message.id, result: {} });
    return interruptActive();
  }
  if (message.method === "turn/start") {
    let queue = [];
    try {
      queue = JSON.parse(readFileSync(${JSON.stringify(queueFile)}, "utf8"));
    } catch {}
    const step = queue.shift();
    if (step) {
      writeFileSync(${JSON.stringify(queueFile)}, JSON.stringify(queue));
      return void scriptedTurn(step, message);
    }
    log({ event: "turn", cwd: process.cwd() });
    send({ id: message.id, result: { turn } });
    send({ method: "turn/started", params: { threadId, turn } });
    return send({
      id: 900,
      method: "item/commandExecution/requestApproval",
      params: { threadId, turnId: turn.id, startedAtMs: 1, itemId: "c1", command: "git commit -m acceptance", cwd: process.cwd(), reason: "writes .git" },
    });
  }
  if (message.method === "turn/interrupt") {
    log({ event: "interrupt" });
    send({ id: message.id, result: {} });
    return send({ method: "turn/completed", params: { threadId, turn: { ...turn, status: "interrupted", error: null } } });
  }
  if (message.id === 900 && !message.method) {
    log({ event: "approval", answer: message.result ?? message.error });
    return send({ method: "turn/completed", params: { threadId, turn: { ...turn, status: "completed", error: null } } });
  }
  if (message.id !== undefined && message.method)
    send({ id: message.id, error: { code: -32601, message: "unsupported by the acceptance fixture" } });
});
process.on("SIGTERM", () => {
  log({ event: "terminated" });
  process.exit(0);
});
// The computer-use child must not keep an abandoned app-server alive.
process.stdin.on("end", () => process.exit(0));
`;

/** Install both stand-ins in `directory`; put it first on the app's PATH. */
export async function installExternalCliFixture(directory, modelsByCommand) {
  const bin = join(directory, "bin");
  const queueFile = join(directory, "claude-queue.json");
  const logFile = join(directory, "claude-invocations.jsonl");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await writeFile(queueFile, "[]");
  const codexLogFile = join(directory, "codex-events.jsonl");
  const computerLogFile = join(directory, "claude-computer-calls.jsonl");
  const lines = async (file) =>
    (await readFile(file, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  await writeFile(logFile, "");
  await writeFile(codexLogFile, "");
  await writeFile(computerLogFile, "");
  const codexQueueFile = join(directory, "codex-queue.json");
  await writeFile(codexQueueFile, "[]");
  const identity = { node: process.execPath };
  for (const [name, source] of [
    ["claude", claudeSource({ queueFile, logFile, computerLogFile })],
    ["codex", codexSource({ logFile: codexLogFile, queueFile: codexQueueFile, computerLogFile, modelsByCommand })],
  ]) {
    identity[name] = createHash("sha256").update(source).digest("hex");
    await writeFile(join(bin, name), source);
    await chmod(join(bin, name), 0o755);
  }
  // The Linux/macOS Desktop login probe would otherwise add host executable paths.
  const shell = join(directory, "fixture-login-shell");
  if (process.platform !== "win32") await symlink(process.execPath, join(bin, "node"));
  // Allow the exact failure case for the background exit acceptance scenario.
  const shellScript = '#!/bin/sh\nif [ "$1" = "-c" ] && [ "$2" = "exit 1" ]; then exit 1; fi\nprintf "PATH=%s\\n" "$PATH"\n';
  identity["fixture-login-shell"] = createHash("sha256").update(shellScript).digest("hex");
  await writeFile(shell, shellScript, { mode: 0o700 });
  const environment = { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), SHELL: shell };
  return {
    bin,
    identity: JSON.stringify(identity),
    environment,
    /** Replace the pending steps; each later `claude` turn consumes one. */
    script: (steps) => writeFile(queueFile, JSON.stringify(steps)),
    invocations: () => lines(logFile),
    /** Each computer-use call the stand-in made, written as it finished. */
    computerCalls: () => lines(computerLogFile),
    /** Queue scripted Codex session turns; without one a turn is the worker's. */
    scriptCodex: (steps) => writeFile(codexQueueFile, JSON.stringify(steps)),
    /** What the Codex stand-in saw: spawn, turn, approval answer, interrupt, terminated. */
    codexEvents: () => lines(codexLogFile),
  };
}
