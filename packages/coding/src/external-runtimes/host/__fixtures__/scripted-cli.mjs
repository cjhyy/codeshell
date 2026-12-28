/* A scripted `codex app-server` or `claude -p`, named by its first argument. It logs what it
 * receives to FIXTURE_DIR/log; other files in that directory steer it. A request containing
 * "[hold]" stays open until it is interrupted or killed. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [cli, ...args] = process.argv.slice(2);
const directory = process.env.FIXTURE_DIR;
const steer = (name) => existsSync(join(directory, name));
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const log = (event, value) =>
  appendFileSync(
    join(directory, "log"),
    `${JSON.stringify({ cli, pid: process.pid, event, ...value })}\n`,
  );
/** Only the request itself decides the answer, never the history handed over with it. */
const holds = (text) => text.split("<current_user_request>").at(-1).includes("[hold]");
if (steer("stubborn")) {
  // Neither the end of its input nor SIGTERM ends this one.
  process.on("SIGTERM", () => log("terminated"));
  setInterval(() => {}, 1_000);
}

if (cli === "claude") {
  const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : undefined;
  const session_id = resume ?? `claude-${process.pid}`;
  const { message } = JSON.parse(readFileSync(0, "utf8"));
  const text = message.content.map((block) => block.text ?? "").join("");
  log("turn", { resume, text });
  while (steer("hold-init")) await new Promise((resolve) => setTimeout(resolve, 10));
  send({ type: "system", subtype: "init", session_id, model: "fixture" });
  const reply = `claude answer ${process.pid}`;
  send({
    type: "assistant",
    session_id,
    message: { role: "assistant", content: [{ type: "text", text: reply }] },
  });
  if (holds(text)) {
    log("holding");
    setInterval(() => {}, 1_000);
  } else {
    const usage = { input_tokens: 1, output_tokens: 1 };
    send({ type: "result", subtype: "success", session_id, result: reply, usage });
    send({ type: "system", subtype: "session_state_changed", session_id, state: "idle" });
  }
} else {
  const day = join(process.env.CODEX_HOME, "sessions", "2026", "01", "02");
  const rollout = (id) => join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  const store = (id) => {
    mkdirSync(day, { recursive: true });
    writeFileSync(rollout(id), "");
  };
  const mcp = args.some((arg) => arg.startsWith("mcp_servers.codeshell_tools."));
  let threadId;
  let turns = 0;
  let open;
  const finish = (status) => {
    const turn = { id: open, status, error: null };
    open = undefined;
    send({ method: "turn/completed", params: { threadId, turn } });
  };
  log("start");
  createInterface({ input: process.stdin })
    .on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const reply = (result) => send({ id, result });
      const refuse = (code, message) => send({ id, error: { code, message } });
      if (method === "initialize") return reply({ userAgent: "fixture/0.162.0" });
      if (method === "config/read")
        return reply({ config: { mcp_servers: mcp ? { codeshell_tools: {} } : {} } });
      if (method === "thread/start") {
        threadId = `00000000-0000-4000-8000-${String(process.pid).padStart(12, "0")}`;
        if (steer("store-at-start")) store(threadId);
        log(method, { threadId });
        return reply({ thread: { id: threadId }, sandbox: params.sandbox ?? null });
      }
      if (method === "thread/fork") {
        log(method, { threadId: params.threadId });
        if (!params.excludeTurns || !existsSync(rollout(params.threadId))) return refuse(-32600, "bad fork");
        threadId = "00000000-0000-4000-8000-" + String(process.pid).padStart(12, "0");
        store(threadId);
        const forkedFromId = steer("wrong-parent") ? "other" : params.threadId;
        return reply({ thread: { id: threadId, forkedFromId } });
      }
      if (method === "thread/resume") {
        log(method, { threadId: params.threadId });
        if (steer("occupied") || steer("other-occupied")) {
          const thread = steer("other-occupied") ? "another" : params.threadId;
          return refuse(-32600, "thread-store conflict: thread " + thread + " already has an active writer");
        }
        if (steer("refuse-resume")) return refuse(-32600, "fixture refuses this thread");
        if (!existsSync(rollout(params.threadId)))
          return refuse(-32600, `no rollout found for thread id ${params.threadId}`);
        threadId = params.threadId;
        return reply({ thread: { id: threadId }, sandbox: params.sandbox ?? null });
      }
      if (method === "turn/start") {
        const text = params.input.map((item) => item.text ?? "").join("");
        log("turn", { threadId, text });
        if (steer("refuse-turn")) {
          // News about the thread, which says nothing about this message.
          const tokenUsage = { last: { inputTokens: 1 } };
          send({ method: "thread/tokenUsage/updated", params: { threadId, tokenUsage } });
          return refuse(-32603, "fixture refuses this turn");
        }
        store(threadId);
        open = `turn-${process.pid}-${++turns}`;
        reply({ turn: { id: open } });
        send({ method: "turn/started", params: { threadId, turn: { id: open } } });
        const item = {
          threadId,
          turnId: open,
          itemId: `item-${open}`,
          delta: `codex answer ${open}`,
        };
        send({ method: "item/agentMessage/delta", params: item });
        if (holds(text)) return log("holding");
        return finish("completed");
      }
      if (method === "turn/interrupt") {
        log(method);
        reply({});
        return open && finish("interrupted");
      }
      if (id !== undefined && method) refuse(-32601, "unsupported by fixture");
    })
    .on("close", () => steer("stubborn") || process.exit(0));
}
