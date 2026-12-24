#!/usr/bin/env node
/* A minimal `codex app-server`. Every turn asks to run one command, replies once
 * that is allowed, and otherwise stays open until it is interrupted or killed. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.162.0");
  process.exit(0);
}
if (process.argv[2] !== "app-server") process.exit(1);

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const log = (value) =>
  appendFileSync(process.env.FIXTURE_LOG, `${JSON.stringify({ pid: process.pid, ...value })}\n`);
const threadId = "fixture-thread";
const mcpServers = process.argv.some((arg) => arg.startsWith("mcp_servers.codeshell_tools."))
  ? { codeshell_tools: {} }
  : {};
const approvals = new Map();
let turns = 0;
let open;

const finish = (turn, status) => {
  if (open === turn) open = undefined;
  send({
    method: "turn/completed",
    params: { threadId, turn: { id: turn, status, error: null } },
  });
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (value) => send({ id, result: value });
  if (!method) {
    const turn = approvals.get(id);
    log({ event: "approval", decision: result?.decision });
    if (open !== turn) return;
    send({
      method: "item/agentMessage/delta",
      params: { threadId, turnId: turn, itemId: `message-${turn}`, delta: `${turn} done` },
    });
    return finish(turn, "completed");
  }
  if (method === "initialize") return reply({ userAgent: "fixture/0.162.0" });
  if (method === "config/read") return reply({ config: { mcp_servers: mcpServers } });
  if (method === "thread/start" || method === "thread/resume") {
    log({ event: method, threadId: params.threadId });
    return reply({ thread: { id: threadId }, sandbox: params.sandbox ?? null });
  }
  if (method === "turn/start") {
    const turn = `turn-${process.pid}-${++turns}`;
    open = turn;
    log({ event: "turn", input: JSON.stringify(params.input) });
    reply({ turn: { id: turn } });
    send({ method: "turn/started", params: { threadId, turn: { id: turn } } });
    approvals.set(900 + turns, turn);
    return send({
      id: 900 + turns,
      method: "item/commandExecution/requestApproval",
      params: { threadId, turnId: turn, itemId: `command-${turn}`, command: "git status" },
    });
  }
  if (method === "turn/interrupt") {
    log({ event: "interrupt" });
    reply({});
    return open && finish(open, "interrupted");
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: "unsupported by fixture" } });
});
process.stdin.on("end", () => process.exit(0));
