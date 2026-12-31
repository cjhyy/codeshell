/**
 * Process lifecycle of the Claude Code runtime, driven by a FAKE `claude`
 * executable so CI needs no binary or login. Never run the real CLI here.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import { splitAttachmentReferences } from "@cjhyy/code-shell-core/internal";
import {
  CLAUDE_SESSION_STATE_ENV,
  ClaudeCodeRuntime,
  type ClaudeRuntimeOptions,
} from "./runtime.js";

const dirs: string[] = [];
const pids: number[] = [];
const runtimes: ClaudeCodeRuntime[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  // The fixtures ignore SIGTERM on purpose. Whatever production did, never leak
  // one past its test.
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already reaped */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Write an executable fake `claude`. `body` may use `MARKER` (a file path in the
 * fixture directory). The pid is recorded only AFTER the body ran, so signal
 * handlers are installed before the test can send a signal.
 */
function fakeClaude(body: string): {
  command: string;
  pidFile: string;
  marker: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-claude-runtime-"));
  dirs.push(dir);
  const pidFile = join(dir, "pid");
  const marker = join(dir, "marker");
  const command = join(dir, "claude.mjs");
  writeFileSync(
    command,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
const MARKER = ${JSON.stringify(marker)};
${body}
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
`,
  );
  chmodSync(command, 0o755);
  return { command, pidFile, marker };
}

const FAKE_BRIDGE = {
  url: "http://127.0.0.1:9/mcp",
  token: "fake-token",
  tokenEnvVar: "CODESHELL_FAKE_BRIDGE_TOKEN",
  close: async () => {},
};

function runtime(command: string, extra: Partial<ClaudeRuntimeOptions> = {}): ClaudeCodeRuntime {
  const created = new ClaudeCodeRuntime({
    cwd: process.cwd(),
    businessSessionId: "sess-claude-runtime",
    bridge: FAKE_BRIDGE,
    exposedToolNames: [],
    command,
    ...extra,
  });
  runtimes.push(created);
  return created;
}

async function waitForPid(pidFile: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8")) {
    if (Date.now() > deadline) throw new Error("fake claude never started");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const pid = Number(readFileSync(pidFile, "utf8"));
  pids.push(pid);
  return pid;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Ignores SIGTERM and never produces a result: the shape of a wedged CLI.
const IGNORES_SIGTERM = `
process.on("SIGTERM", () => writeFileSync(MARKER, "ignored"));
setInterval(() => {}, 1_000);
`;

describe("ClaudeCodeRuntime lifecycle (E03)", () => {
  test("init and assistant identity resolve aliases before the terminal event is published", async () => {
    const fake = fakeClaude(`
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
send({ type: "system", subtype: "init", session_id: "model-session", model: "init-model" });
send({ type: "assistant", message: { model: "actual-assistant-model", content: [] } });
send({ type: "result", subtype: "success", is_error: false });
`);
    const claude = runtime(fake.command, { model: "requested-alias" });
    const observed: Array<string | undefined> = [];
    expect(claude.resolvedModel).toBe("requested-alias");
    const turn = await claude.send({ text: "hello" }, (event) => {
      if (event.type === "session_started" || event.type === "turn_complete") {
        observed.push(claude.resolvedModel);
      }
    });
    await turn.done;
    expect(claude.resolvedModel).toBe("actual-assistant-model");
    expect(observed).toContain("init-model");
    expect(observed.at(-1)).toBe("actual-assistant-model");
  });

  test("streamed root identity is retained across turns while sub-agent and synthetic models are ignored", async () => {
    const fake = fakeClaude(`
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
send({ type: "system", subtype: "init", session_id: "model-session" });
if (!process.argv.includes("--resume")) {
  send({ type: "stream_event", event: { type: "message_start", message: { model: "root-model" } } });
}
send({ type: "assistant", parent_tool_use_id: "child-call", message: { model: "child-model", content: [] } });
send({ type: "assistant", message: { model: "<synthetic>", content: [] } });
send({ type: "result", subtype: "success", is_error: false });
`);
    const claude = runtime(fake.command);
    expect(claude.resolvedModel).toBeUndefined();
    await (
      await claude.send({ text: "one" })
    ).done;
    expect(claude.resolvedModel).toBe("root-model");
    await (
      await claude.send({ text: "two" })
    ).done;
    expect(claude.resolvedModel).toBe("root-model");
    const replacement = runtime(fake.command, { model: "replacement-model" });
    expect(replacement.resolvedModel).toBe("replacement-model");
  });

  test("missing or malformed identity preserves the configured fallback", async () => {
    const fake = fakeClaude(`
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
send({ type: "system", subtype: "init", session_id: "model-session", model: " " });
send({ type: "assistant", message: { model: 123, content: [] } });
send({ type: "result", subtype: "success", is_error: false });
`);
    const claude = runtime(fake.command, { model: "configured-model" });
    await (
      await claude.send({ text: "hello" })
    ).done;
    expect(claude.resolvedModel).toBe("configured-model");
  });

  test.each(["close", "interrupt"] as const)(
    "%s() escalates to SIGKILL when the CLI ignores SIGTERM, and settles the turn",
    async (method) => {
      const fake = fakeClaude(IGNORES_SIGTERM);
      const events: StreamEvent[] = [];
      const claude = runtime(fake.command, { interruptGraceMs: 200 });
      const turn = await claude.send({ text: "hello" }, (event) => events.push(event));
      const pid = await waitForPid(fake.pidFile);
      expect(alive(pid)).toBe(true);

      const started = Date.now();
      await claude[method]();
      // close()/interrupt() return only once the process is really gone.
      expect(alive(pid)).toBe(false);
      expect(readFileSync(fake.marker, "utf8")).toBe("ignored");
      expect(Date.now() - started).toBeLessThan(5_000);

      // The pending turn reached a terminal outcome instead of hanging.
      await turn.done;
      const terminal = events.filter((event) => event.type === "turn_complete");
      expect(terminal).toEqual([{ type: "turn_complete", reason: "aborted_streaming" }]);
      // A stop the user asked for is not reported as a model failure.
      expect(events.some((event) => event.type === "error")).toBe(false);
    },
  );

  test("a CLI that honours SIGTERM is not SIGKILLed", async () => {
    const fake = fakeClaude(`
process.on("SIGTERM", () => { writeFileSync(MARKER, "exit"); process.exit(0); });
setInterval(() => {}, 1_000);
`);
    const events: StreamEvent[] = [];
    const claude = runtime(fake.command, { interruptGraceMs: 10_000 });
    const turn = await claude.send({ text: "hello" }, (event) => events.push(event));
    const pid = await waitForPid(fake.pidFile);
    const started = Date.now();
    await claude.interrupt();
    expect(alive(pid)).toBe(false);
    expect(readFileSync(fake.marker, "utf8")).toBe("exit");
    // Well inside the grace period: no needless wait for the SIGKILL timer.
    expect(Date.now() - started).toBeLessThan(5_000);
    await turn.done;
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: "aborted_streaming" },
    ]);
  });

  test("a crash that was not requested still records an unknown outcome", async () => {
    const fake = fakeClaude(`setTimeout(() => process.exit(3), 10);`);
    const events: StreamEvent[] = [];
    const claude = runtime(fake.command);
    const turn = await claude.send({ text: "hello" }, (event) => events.push(event));
    await turn.done;
    expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "replay_incomplete" });
    expect(events.some((event) => event.type === "error")).toBe(true);
  });

  test("the runtime can run another turn after an interrupt", async () => {
    const fake = fakeClaude(`
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
if (process.argv.includes("--resume")) {
  send({ type: "result", subtype: "success", is_error: false, session_id: "claude-session-1" });
  process.exit(0);
}
send({ type: "system", subtype: "init", session_id: "claude-session-1" });
setInterval(() => {}, 1_000);
`);
    const claude = runtime(fake.command, { interruptGraceMs: 200 });
    const first = await claude.send({ text: "one" });
    await waitForPid(fake.pidFile);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await claude.interrupt();
    await first.done;
    const events: StreamEvent[] = [];
    const second = await claude.send({ text: "two" }, (event) => events.push(event));
    await second.done;
    expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
  });

  test.each([true, false])(
    "a child result cannot substitute for the root result (%s)",
    async (failRoot) => {
      const fake = fakeClaude(`
const send = (event) => console.log(JSON.stringify(event));
send({ type: "system", subtype: "init", session_id: "root" });
send({ type: "result", subtype: "success", parent_tool_use_id: "work", session_id: "child" });
if (${failRoot}) {
  const failure = { type: "result", subtype: "error_during_execution", is_error: true, session_id: "root", result: "fixture error" };
  send(failure);
  send({ type: "assistant", parent_tool_use_id: "work", session_id: "child", message: {} });
  send(failure);
}
`);
      const events: StreamEvent[] = [];
      await (
        await runtime(fake.command).send({ text: "fixture" }, (event) => events.push(event))
      ).done;
      expect(events.filter(({ type }) => type === "turn_complete")).toEqual([
        { type: "turn_complete", reason: failRoot ? "model_error" : "replay_incomplete" },
      ]);
      expect(events.filter(({ type }) => type === "error")).toHaveLength(1);
    },
  );
});

// Records argv and the whole stdin, then finishes the turn once stdin ends.
const RECORDS_INPUT = `
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  writeFileSync(MARKER, JSON.stringify({ args: process.argv.slice(2), input }));
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false }) + "\\n");
});
`;

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

describe("ClaudeCodeRuntime: what the CLI inherits", () => {
  // A desktop build started from a Claude Code terminal carries that session's
  // markers. Inherited, they make the CLI refuse to start nested, or label its
  // session with the parent's entrypoint instead of its own sdk-* one, so the
  // workbench and Focus would read CodeShell's own runs as the owner's.
  const INHERITED: Record<string, string> = {
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CLAUDE_CODE_SIMPLE: "1",
    CODESHELL_CODEX_MCP_TOKEN: "parent-bridge-token",
    CODE_SHELL_HOST_MCP_SERVERS: "parent-host-config",
    CODESHELL_MODEL_TRACE_FD: "3",
  };

  test("a surrounding session's markers and CodeShell's own plumbing never reach the CLI", async () => {
    const saved = Object.keys(INHERITED).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, INHERITED);
    try {
      const names = [...Object.keys(INHERITED), CLAUDE_SESSION_STATE_ENV];
      const fake = fakeClaude(`
const names = ${JSON.stringify(names)};
writeFileSync(MARKER + ".env", JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]))));
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
send({ type: "system", subtype: "init", session_id: "env-session" });
send({ type: "result", subtype: "success", is_error: false });
`);
      // Production hands the bridge token over under this very name.
      const claude = runtime(fake.command, {
        bridge: { ...FAKE_BRIDGE, tokenEnvVar: "CODESHELL_CODEX_MCP_TOKEN" },
      });
      const turn = await claude.send({ text: "go" }, () => {});
      await turn.done;
      expect(JSON.parse(readFileSync(fake.marker + ".env", "utf8"))).toEqual({
        CLAUDECODE: null,
        CLAUDE_CODE_ENTRYPOINT: null,
        CLAUDE_CODE_SIMPLE: null,
        CODESHELL_CODEX_MCP_TOKEN: FAKE_BRIDGE.token,
        CODE_SHELL_HOST_MCP_SERVERS: null,
        CODESHELL_MODEL_TRACE_FD: null,
        [CLAUDE_SESSION_STATE_ENV]: "1",
      });
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("ClaudeCodeRuntime user message (stream-json input)", () => {
  async function recordedTurn(
    input: Parameters<ClaudeCodeRuntime["send"]>[0],
    extra: Partial<ClaudeRuntimeOptions> = {},
  ): Promise<{ args: string[]; message: any; lines: string[] }> {
    const fake = fakeClaude(RECORDS_INPUT);
    const claude = runtime(fake.command, extra);
    await (
      await claude.send(input)
    ).done;
    const recorded = JSON.parse(readFileSync(fake.marker, "utf8")) as {
      args: string[];
      input: string;
    };
    expect(recorded.input.endsWith("\n")).toBe(true);
    const lines = recorded.input.split("\n").filter(Boolean);
    return { args: recorded.args, message: JSON.parse(lines[0]!), lines };
  }

  function attachmentDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "codeshell-claude-attachments-"));
    dirs.push(dir);
    return dir;
  }

  test("a text-only turn is one stream-json user line with a single text block", async () => {
    const { args, message, lines } = await recordedTurn({ text: "hello there" });
    expect(args.slice(0, 5)).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ]);
    expect(lines).toHaveLength(1);
    expect(message).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "hello there" }] },
    });
  });

  test("first-turn context replay wraps the prompt text", async () => {
    const { message } = await recordedTurn(
      { text: "now" },
      { initialContext: "earlier transcript" },
    );
    expect(message.message.content).toEqual([
      {
        type: "text",
        text: "earlier transcript\n\n<current_user_request>\nnow\n</current_user_request>",
      },
    ]);
  });

  test("an image attachment becomes a native base64 image block and keeps its path reference", async () => {
    const dir = attachmentDir();
    // Named .jpg on purpose: the media type comes from the bytes.
    const image = join(dir, "shot.jpg");
    writeFileSync(image, PNG_BYTES);
    const { message } = await recordedTurn({
      text: "what is this?",
      attachments: [{ path: image, kind: "image", mime: "image/jpeg" }],
    });
    expect(message.message.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: PNG_BYTES.toString("base64") },
      },
      {
        type: "text",
        text: [
          "what is this?",
          "",
          "<codeshell_attachments>",
          "The user explicitly attached these local paths. Inspect them when relevant:",
          `- image: ${image}`,
          "</codeshell_attachments>",
        ].join("\n"),
      },
    ]);
  });

  test("non-image attachments stay path references next to inline images", async () => {
    const dir = attachmentDir();
    const image = join(dir, "a.png");
    writeFileSync(image, PNG_BYTES);
    const { message } = await recordedTurn({
      text: "compare",
      attachments: [
        { path: image, kind: "image", mime: "image/png" },
        { path: "/repo/notes.md", kind: "file" },
        { path: "/repo/src", kind: "directory" },
      ],
    });
    const content = message.message.content as Array<{ type: string; text?: string }>;
    expect(content.map((block) => block.type)).toEqual(["image", "text"]);
    expect(content[1]!.text).toBe(
      [
        "compare",
        "",
        "<codeshell_attachments>",
        "The user explicitly attached these local paths. Inspect them when relevant:",
        `- image: ${image}`,
        "- file: /repo/notes.md",
        "- directory: /repo/src",
        "</codeshell_attachments>",
      ].join("\n"),
    );
    // Chat bubbles split this block back out with core's parser; keep the two in step.
    expect(splitAttachmentReferences(content[1]!.text!)).toEqual({
      text: "compare",
      references: [
        { kind: "image", path: image },
        { kind: "file", path: "/repo/notes.md" },
        { kind: "directory", path: "/repo/src" },
      ],
    });
  });

  test("a required image without readable pixels fails before starting the CLI", async () => {
    const fake = fakeClaude(RECORDS_INPUT);
    const claude = runtime(fake.command);
    const path = join(attachmentDir(), "absent.png");
    await expect(
      claude.send({
        text: "fixture",
        attachments: [{ path, kind: "image", imageContentOnly: true }],
      }),
    ).rejects.toThrow("unreadable");
    expect(existsSync(fake.marker)).toBe(false);
  });

  test("oversized, unsupported or missing images fall back to path references", async () => {
    const dir = attachmentDir();
    const huge = join(dir, "huge.png");
    // PNG signature, but past the per-image limit.
    writeFileSync(huge, Buffer.concat([PNG_BYTES, Buffer.alloc(4 * 1024 * 1024)]));
    const svg = join(dir, "logo.svg");
    writeFileSync(svg, "<svg xmlns='http://www.w3.org/2000/svg'/>");
    const missing = join(dir, "gone.png");
    const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
    const { message } = await recordedTurn(
      {
        text: "look",
        attachments: [
          { path: huge, kind: "image" },
          { path: svg, mime: "image/svg+xml" },
          { path: missing, kind: "image" },
        ],
      },
      { log: (event, data) => logs.push({ event, data }) },
    );
    const content = message.message.content as Array<{ type: string; text?: string }>;
    expect(content.map((block) => block.type)).toEqual(["text"]);
    expect(content[0]!.text).toContain(`- image: ${huge}`);
    expect(content[0]!.text).toContain(`- file: ${svg}`);
    expect(content[0]!.text).toContain(`- image: ${missing}`);
    expect(logs.find((entry) => entry.event === "claude.image_attachments")?.data).toEqual({
      inline: 0,
      fallbacks: ["too_large", "unsupported_type", "unreadable"],
    });
  });
});

// `claude -p --resume` first runs a queued task-notification (a background
// shell that died with the previous process) to its own `result`, and only
// then the message from stdin. It also stays alive after a `result` while a
// background shell is still running.
describe("ClaudeCodeRuntime: a result is terminal only when the process ends", () => {
  const SEND = `const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const delta = (text) => send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
`;

  test.each(["assistant", "result"])(
    "first turn accepts complete %s without a stream",
    async (type) => {
      const fake = fakeClaude(`${SEND}
send({type:"system",subtype:"init",session_id:"new"});
if("${type}"==="assistant") send({type:"assistant",message:{id:"msg1",role:"assistant",content:[{type:"text",text:"complete"}]}});
send({type:"result",subtype:"success",is_error:false,result:"${type}"==="result"?"complete":""});`);
      const events: StreamEvent[] = [];
      const turn = await runtime(fake.command).send({ text: "go" }, (event) => events.push(event));
      await turn.done;
      expect(
        events
          .filter((e) => e.type === "text_delta")
          .map((e) => e.text)
          .join(""),
      ).toBe("complete");
    },
  );
  test("idle process exits while an inherited pipe remains open", async () => {
    const fake = fakeClaude(`${SEND}
import {spawn} from "node:child_process";
const helper=spawn(process.execPath,["-e","setTimeout(()=>{},3200)"],{stdio:["ignore","inherit","inherit"]});
helper.unref();
send({type:"system",subtype:"init",session_id:"new"});
delta("answer");
send({type:"result",subtype:"success",is_error:false});
send({type:"system",subtype:"session_state_changed",state:"idle"});
`);
    const events: StreamEvent[] = [];
    const turn = await runtime(fake.command).send({ text: "go" }, (event) => events.push(event));
    const start = Date.now();
    await turn.done;
    expect(events.filter((e) => e.type === "turn_complete")).toHaveLength(1);
    expect(Date.now() - start).toBeLessThan(2200);
  });

  test("the CLI is asked for its session state, and idle ends the turn before the process exits", async () => {
    const fake = fakeClaude(`${SEND}
import { existsSync } from "node:fs";
send({ type: "system", subtype: "session_state_changed", state: "running" });
send({ type: "system", subtype: "init", session_id: "state", env: process.env.${CLAUDE_SESSION_STATE_ENV} });
delta("answer");
send({ type: "result", subtype: "success", is_error: false });
send({ type: "system", subtype: "session_state_changed", state: "idle" });
// A stray terminal after idle must not close the turn twice.
send({ type: "result", subtype: "success", is_error: false });
writeFileSync(MARKER + ".env", String(process.env.${CLAUDE_SESSION_STATE_ENV}));
const timer = setInterval(() => {
  if (existsSync(MARKER)) { clearInterval(timer); process.exit(0); }
}, 10);
`);
    const events: StreamEvent[] = [];
    const turn = await runtime(fake.command).send({ text: "go" }, (event) => events.push(event));
    const pid = await waitForPid(fake.pidFile);
    const deadline = Date.now() + 5_000;
    while (!events.some((event) => event.type === "turn_complete")) {
      if (Date.now() > deadline) throw new Error("idle never ended the turn");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(alive(pid)).toBe(true);
    expect(readFileSync(fake.marker + ".env", "utf8")).toBe("1");
    writeFileSync(fake.marker, "exit");
    await turn.done;
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
    expect(events).toContainEqual({ type: "text_delta", text: "answer" });
  });

  test("the reply to the submitted message survives an earlier result for a queued notification", async () => {
    const fake = fakeClaude(`${SEND}
send({ type: "system", subtype: "init", session_id: "resumed" });
send({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 0, output_tokens: 0 } });
send({ type: "stream_event", event: { type: "message_start", message: {} } });
delta("real answer");
send({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 7, output_tokens: 3 } });
`);
    const events: StreamEvent[] = [];
    const turn = await runtime(fake.command).send({ text: "do the thing" }, (event) =>
      events.push(event),
    );
    await turn.done;
    const types = events.map((event) => event.type);
    expect(types.filter((type) => type === "turn_complete")).toHaveLength(1);
    expect(types.at(-1)).toBe("turn_complete");
    expect(events).toContainEqual({ type: "text_delta", text: "real answer" });
    // Only the last result's usage is reported: the empty first one is not a turn.
    const usage = events.filter((event) => event.type === "usage_update");
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ singleTurnPromptTokens: 7, completionTokens: 3 });
  });

  test("the turn stays open while the process lingers after a result, and later output is delivered", async () => {
    const fake = fakeClaude(`${SEND}
import { existsSync } from "node:fs";
send({ type: "system", subtype: "init", session_id: "lingering" });
delta("first");
send({ type: "result", subtype: "success", is_error: false });
const timer = setInterval(() => {
  if (!existsSync(MARKER)) return;
  clearInterval(timer);
  send({ type: "stream_event", event: { type: "message_start", message: {} } });
  delta("after background work");
  send({ type: "result", subtype: "success", is_error: false });
}, 10);
`);
    const events: StreamEvent[] = [];
    const turn = await runtime(fake.command).send({ text: "start" }, (event) => events.push(event));
    await waitForPid(fake.pidFile);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(events.some((event) => event.type === "turn_complete")).toBe(false);
    writeFileSync(fake.marker, "background finished");
    await turn.done;
    expect(events).toContainEqual({ type: "text_delta", text: "after background work" });
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
  });

  test("releaseIdle ends a process that only lingers after its result, as a completed turn", async () => {
    const fake = fakeClaude(`${SEND}
send({ type: "system", subtype: "init", session_id: "idle" });
delta("reply");
send({ type:"system",subtype:"background_tasks_changed",tasks:[{task_id:"shell",task_type:"local_bash"}] });
send({ type: "result", subtype: "success", is_error: false });
setInterval(() => {}, 1_000);
`);
    const events: StreamEvent[] = [];
    const claude = runtime(fake.command);
    const turn = await claude.send({ text: "start" }, (event) => events.push(event));
    const pid = await waitForPid(fake.pidFile);
    const deadline = Date.now() + 5_000;
    while (!(await claude.releaseIdle())) {
      if (Date.now() > deadline) throw new Error("never became idle");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await turn.done;
    expect(alive(pid)).toBe(false);
    expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
  });

  test("releaseIdle leaves a working turn alone; a sticky request ends it once it goes idle", async () => {
    const fake = fakeClaude(`${SEND}
import { existsSync } from "node:fs";
send({ type: "system", subtype: "init", session_id: "busy" });
const timer = setInterval(() => {
  if (!existsSync(MARKER)) return;
  clearInterval(timer);
  delta("done working");
  send({ type:"system",subtype:"background_tasks_changed",tasks:[{task_id:"shell",task_type:"local_bash"}] });
send({ type: "result", subtype: "success", is_error: false });
}, 10);
setInterval(() => {}, 1_000);
`);
    const events: StreamEvent[] = [];
    const claude = runtime(fake.command);
    const turn = await claude.send({ text: "start" }, (event) => events.push(event));
    const pid = await waitForPid(fake.pidFile);
    expect(await claude.releaseIdle()).toBe(false);
    expect(alive(pid)).toBe(true);
    expect(await claude.releaseIdle(true)).toBe(false);
    writeFileSync(fake.marker, "finish");
    await turn.done;
    expect(events).toContainEqual({ type: "text_delta", text: "done working" });
    expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
    expect(alive(pid)).toBe(false);
  });

  test("a result with no work before it never makes the process idle: the submitted message is still queued", async () => {
    // The resumed CLI answers a queued notification first, without a model
    // call, and only then starts on the message. A queued follow-up must not
    // end the process in between.
    const fake = fakeClaude(`${SEND}
send({ type: "system", subtype: "init", session_id: "stale-first" });
send({ type:"system",subtype:"background_tasks_changed",tasks:[{task_id:"shell",task_type:"local_bash"}] });
send({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 0, output_tokens: 0 } });
setTimeout(() => {
  send({ type: "stream_event", event: { type: "message_start", message: {} } });
  delta("the real reply");
  send({ type:"system",subtype:"background_tasks_changed",tasks:[{task_id:"shell",task_type:"local_bash"}] });
  send({ type: "result", subtype: "success", is_error: false });
}, 250);
setInterval(() => {}, 1_000);
`);
    const events: StreamEvent[] = [];
    const claude = runtime(fake.command);
    const turn = await claude.send({ text: "the submitted message" }, (event) =>
      events.push(event),
    );
    const pid = await waitForPid(fake.pidFile);
    expect(await claude.releaseIdle(true)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 120));
    // The notification reported no model usage; the submitted input still owns this child.
    expect(alive(pid)).toBe(true);
    expect(await claude.releaseIdle()).toBe(false);
    await turn.done;
    expect(events).toContainEqual({ type: "text_delta", text: "the real reply" });
    expect(events.filter((event) => event.type === "turn_complete")).toHaveLength(1);
    expect(alive(pid)).toBe(false);
  });

  test("interrupting a held agent result cancels the turn and clears wait evidence", async () => {
    const fake = fakeClaude(`${SEND}
send({type:"system",subtype:"init",session_id:"agent-owner"});
send({type:"system",subtype:"background_tasks_changed",tasks:[{task_id:"child",task_type:"local_agent"}]});
send({type:"result",subtype:"success",is_error:false});
setInterval(() => {}, 1000);
`);
    const claude = runtime(fake.command);
    const held = Promise.withResolvers<void>();
    const terminals: string[] = [];
    const turn = await claude.send({ text: "delegate" }, (event) => {
      if (event.type === "runtime_background_tasks" && event.waiting) held.resolve();
      if (event.type === "turn_complete") terminals.push(event.reason);
    });
    await held.promise;
    await claude.interrupt();
    await turn.done;
    expect(terminals).toEqual(["aborted_streaming"]);
    expect(claude.hasLiveBackgroundTask).toBe(false);
  });

  test("an agent keeps its process through the final response after its task leaves the list", async () => {
    const fake = fakeClaude(`${SEND}
import {existsSync} from "node:fs";
send({type:"system",subtype:"init",session_id:"agent-owner"});
delta("agent started");
send({type:"system",subtype:"background_tasks_changed",session_id:"agent-owner",tasks:[{task_id:"bg-agent",task_type:"local_agent"},{task_id:"shell",task_type:"local_bash"}]});
send({type:"result",subtype:"success",is_error:false});
const timer=setInterval(()=>{
  if (!existsSync(MARKER)) return;
  clearInterval(timer);
  send({type:"system",subtype:"background_tasks_changed",session_id:"agent-owner",tasks:[{task_id:"shell",task_type:"local_bash"}]});
  setTimeout(()=>{
    delta("original agent result");
    send({type:"result",subtype:"success",is_error:false});
    send({type:"system",subtype:"session_state_changed",session_id:"agent-owner",state:"idle"});
    process.exit(0);
  },80);
},10);
`);
    const events: StreamEvent[] = [];
    const claude = runtime(fake.command);
    const turn = await claude.send({ text: "delegate" }, (event) => events.push(event));
    const pid = await waitForPid(fake.pidFile);
    const deadline = Date.now() + 5000;
    while (!events.some((event) => event.type === "runtime_background_tasks" && event.waiting)) {
      if (Date.now() > deadline) throw Error("Missing Claude background wait");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await claude.releaseIdle(true)).toBe(false);
    expect(alive(pid)).toBe(true);
    writeFileSync(fake.marker, "continue");
    await turn.done;
    expect(events).toContainEqual({ type: "text_delta", text: "original agent result" });
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
  });

  test("only the owning session reports action waits and its terminal closes observations", async () => {
    const fake = fakeClaude(`${SEND}
send({ type: "system", subtype: "init", session_id: "owner" });
const state = (id, state, parent) => send({ type:"system", subtype:"session_state_changed", session_id:id, state, parent_tool_use_id:parent });
send({ type: "system", subtype: "init", session_id: "nested", parent_tool_use_id:"nested-tool" });
state("foreign", "requires_action");
state("owner", "requires_action", "nested-tool");
state("owner", "requires_action");
state("owner", "requires_action");
state("owner", "running");
delta("reply");
send({ type: "result", subtype: "success", is_error: false });
state("owner", "idle");
state("owner", "requires_action");
process.exit(0);
`);
    const events: StreamEvent[] = [];
    const turn = await runtime(fake.command).send({ text: "start" }, (event) => events.push(event));
    await turn.done;
    expect(events.filter((event) => event.type === "runtime_thread_status")).toEqual([
      { type: "runtime_thread_status", provider: "claude-code", status: "waiting_input" },
      { type: "runtime_thread_status", provider: "claude-code", status: "active" },
    ]);
    expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
  });

  test("a result without a reported shell never releases the process on silence", async () => {
    const fake = fakeClaude(`${SEND}
send({ type: "system", subtype: "init", session_id: "grace" });
delta("first reply");
send({ type: "result", subtype: "success", is_error: false });
setTimeout(() => {
  send({ type: "stream_event", event: { type: "message_start", message: {} } });
  delta("second reply");
  send({ type: "result", subtype: "success", is_error: false });
  process.exit(0);
}, 200);
`);
    const events: StreamEvent[] = [];
    const claude = runtime(fake.command);
    const turn = await claude.send({ text: "start" }, (event) => events.push(event));
    await waitForPid(fake.pidFile);
    expect(await claude.releaseIdle(true)).toBe(false);
    await turn.done;
    expect(events).toContainEqual({ type: "text_delta", text: "second reply" });
  });
});

test("a proved resume streams an open text block before its assistant envelope", async () => {
  const fake = fakeClaude(`
import { existsSync } from "node:fs";
const send = (record) => console.log(JSON.stringify({ session_id: "root", ...record }));
const frame = (type, fields) => send({ type: "stream_event", event: { type, ...fields } });
send({ type: "system", subtype: "init" });
frame("message_start", { message: { id: "msg-live" } });
frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Order " } });
const timer = setInterval(() => {
  if (!existsSync(MARKER)) return;
  clearInterval(timer);
  send({ type: "assistant", message: { id: "msg-live", content: [{ type: "text", text: "Order total is 47." }] } });
  frame("content_block_stop", { index: 0 });
  frame("message_stop");
  send({ type: "result", subtype: "success" });
}, 10);
`);
  const events: StreamEvent[] = [];
  const claude = runtime(fake.command, { resumeRuntimeSessionId: "root" });
  const turn = await claude.send({ text: "resume" }, (event) => {
    events.push(event);
    if (event.type === "text_delta" && event.text === "Order ") writeFileSync(fake.marker, "seen");
  });
  await turn.done;
  const block = { channel: "externalRuntime", itemId: "msg-live", blockIndex: 0 };
  expect(events.filter((event) => event.type === "text_delta")).toEqual([
    { type: "text_delta", text: "Order ", itemSource: block },
    { type: "text_delta", text: "total is 47.", itemSource: block },
  ]);
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
});
