/**
 * Standalone public boundary. No imports from the reader, transform, selector or runtime.
 * bun --no-env-file --no-install scripts/fixtures/session-v2/validate.ts <pool.json>
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { FoldEvent } from "../../../packages/core/src/session/item-fold/events.js";

export const scenes = [
  "native",
  "codex",
  "claude-code",
  "acp",
  "input",
  "stream",
  "agent",
  "agent-background",
  "agent-cross-turn",
  "question",
  "async-call",
  "async-asked",
  "async-next-turn",
  "compact",
  "retry",
  "parallel",
  "turn-diff",
  "withheld",
  "large-result",
  "interrupted",
  "drive",
  "drive-background",
  "drive-foreground",
  "drive-worktree",
  "drive-cancel-call",
  "cc-receipt",
  "cc-cancelled",
  "shell-launch",
  "shell-receipt",
  "cc-after-turn",
  "shell-after-turn",
  "cc-origin-later",
  "shell-origin-later",
] as const;
const gaps = [
  "trimmed",
  "filtered",
  "open-turn",
  "open-tool",
  "open-agent",
  "no-work-link",
  "origin-missing",
  "no-request",
  "no-item-source",
  "block-alias",
  "text-unverified",
  "frame-run-conflict",
  "missing-start",
] as const;
export type Scene = (typeof scenes)[number];
export type Gap = (typeof gaps)[number];
export type Runtime = "native" | "codex" | "claude-code" | "acp";
export interface Sample {
  source: "recorded";
  runtime: Runtime;
  scenes: Scene[];
  gaps: Gap[];
  events: FoldEvent[];
}

type Test = (value: unknown) => boolean;
const one =
  (...values: readonly unknown[]): Test =>
  (value) =>
    values.includes(value);
const opt =
  (test: Test): Test =>
  (value) =>
    value === undefined || test(value);
const array =
  (test: Test, max: number, min = 0): Test =>
  (value) =>
    Array.isArray(value) &&
    value.length >= min &&
    value.length <= max &&
    Object.keys(value).length === value.length &&
    value.every(test);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}
function shape(fields: Record<string, Test>): Test {
  return (value) =>
    record(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key) && value[key] !== undefined) &&
    Object.entries(fields).every(([key, test]) =>
      test(Object.hasOwn(value, key) ? value[key] : undefined),
    );
}

const id: Test = (value) => typeof value === "string" && /^id[1-9][0-9]{0,3}$/.test(value);
const client: Test = (value) =>
  id(value) || (typeof value === "string" && value.startsWith("ask-user-") && id(value.slice(9)));
const zero: Test = (value) => Object.is(value, 0);
const yes = one(true);
const text: Test = (value) => typeof value === "string" && /^x{1,128}$/.test(value);
const file: Test = (value) =>
  typeof value === "string" && /^sample\/id[1-9][0-9]{0,3}\.ts$/.test(value);
const name = one(
  "OtherTool",
  "Bash",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Grep",
  "Glob",
  "WebSearch",
  "WebFetch",
  "Task",
  "Agent",
  "TodoWrite",
  "AskUserQuestion",
  "AskUserQuestionAsync",
  "DriveAgent",
  "DriveAgentJobs",
  "WaitBackground",
  "commandExecution",
  "fileChange",
  "webSearch",
  "mcpToolCall",
  "plan",
  "collabAgentToolCall",
);
const args = shape({
  command: opt(one("echo sample")),
  question: opt(one("Example?")),
  cli: opt(one("codex", "claude")),
  isolation: opt(one("none", "current", "worktree")),
  background: opt(one(true, false)),
  run_in_background: opt(one(true, false)),
  background_behavior: opt(one("continue", "wait_for_exit", "observe_only")),
  action: opt(one("cancel")),
});
const tool = {
  id,
  toolName: name,
  uiVisibility: opt(one("hidden")),
  presentation: one(
    "question",
    "commandExecution",
    "fileChange",
    "fileRead",
    "webSearch",
    "search",
    "toolCall",
    "todoList",
    "subAgent",
    "mcpToolCall",
  ),
};
const question: Test = (value) =>
  shape({ status: one("asked"), requestId: id })(value) ||
  shape({ status: one("answered"), answer: one("Answer") })(value) ||
  shape({ status: one("timed_out", "skipped", "cancelled") })(value);
const resultFields = shape({
  ...tool,
  withheld: opt(yes),
  sensitive: opt(yes),
  result: opt(one("Result")),
  isError: opt(yes),
  error: opt(one("Error")),
  question: opt(question),
});
const result: Test = (value) =>
  record(value) &&
  resultFields(value) &&
  (!(value.sensitive || value.uiVisibility === "hidden") || value.withheld === true) &&
  (!value.withheld || !("result" in value || "error" in value || "question" in value));
const callFields = shape({ ...tool, args });
const call: Test = (value) =>
  record(value) && callFields(value) && (value.uiVisibility !== "hidden" || shape({})(value.args));

const block: Test = (value) =>
  shape({ type: one("text"), text })(value) ||
  shape({ type: one("tool_use"), id, name, input: shape({}) })(value);
const meta = {
  runId: opt(id),
  clientMessageId: opt(client),
  itemSource: opt(
    shape({
      channel: one("native", "externalRuntime", "roomAgent", "fileTracker"),
      itemId: opt(id),
    }),
  ),
};
const scoped = { agentId: opt(id) };
const user = {
  sessionId: opt(id),
  text: one("Input"),
  asyncAnswer: opt(shape({ requestId: id, answer: one("Answer") })),
};
const fields: Record<string, Record<string, Test>> = {
  session_started: {
    sessionId: id,
    promptTokens: zero,
    trigger: opt(one("user", "host_message", "background_wake")),
    backgroundWorkIds: opt(array(id, 16)),
  },
  session_user_message: { ...user, withinRun: opt(yes), authority: opt(one("user")) },
  steer_injected: { ...user, id: opt(id) },
  stream_request_start: { ...scoped, turnNumber: zero, messageId: opt(id) },
  text_delta: { ...scoped, text: one("x") },
  thinking_delta: { ...scoped, text: one("Thought") },
  assistant_message: {
    ...scoped,
    messageId: opt(id),
    message: shape({
      role: one("assistant"),
      content: (value) => text(value) || array(block, 16)(value),
    }),
  },
  tool_use_start: { ...scoped, toolCall: call },
  tool_use_args_delta: { ...scoped, toolCallId: id, args },
  tool_result: { ...scoped, result },
  tombstone: { ...scoped, messageId: id },
  context_compact: {
    ...scoped,
    strategy: one("micro", "summary", "window", "snip", "emergency", "compacted", "range", "notes"),
    before: zero,
    after: zero,
  },
  error: { ...scoped, error: one("Error") },
  agent_start: {
    agentId: id,
    description: one("Task"),
    toolCallId: opt(id),
    parentAgentId: opt(id),
  },
  agent_backgrounded: { agentId: id, description: one("Task") },
  agent_end: {
    agentId: id,
    description: one("Task"),
    text: opt(one("Result")),
    error: opt(one("Error")),
  },
  background_agent_completed: {
    agentId: id,
    description: one("Task"),
    enqueuedAt: zero,
    status: one("completed", "failed", "cancelled"),
    workKind: opt(one("agent", "cc", "shell", "video")),
    originClientMessageId: opt(client),
    ccSessionId: opt(id),
    changedFiles: opt(array(file, 4)),
    finalText: opt(one("Result")),
    error: opt(one("Error")),
  },
  turn_diff: {
    ...scoped,
    turnId: id,
    cwd: one("sample"),
    complete: one(true, false),
    toolCallIds: array(id, 32),
    trackedPaths: array(file, 4),
    omissions: array(() => false, 0),
    files: array(
      shape({
        path: file,
        status: one("added", "modified", "deleted"),
        diff: one("Example diff"),
        added: zero,
        removed: zero,
      }),
      4,
    ),
  },
  turn_complete: {
    ...scoped,
    text: opt(text),
    reason: one(
      "completed",
      "stop_hook_prevented",
      "hook_stopped",
      "prompt_too_long",
      "model_error",
      "replay_incomplete",
      "unverified_write",
      "batch_incomplete",
      "aborted_streaming",
      "aborted_tools",
      "max_turns",
      "goal_budget_exhausted",
      "image_error",
    ),
    completionKind: opt(one("background_wait", "goal_control_stop", "limit_stop")),
  },
};
const event: Test = (value) =>
  record(value) &&
  typeof value.type === "string" &&
  Object.hasOwn(fields, value.type) &&
  shape({ type: one(value.type), ...meta, ...fields[value.type] })(value);
const sample = shape({
  source: one("recorded"),
  runtime: one("native", "codex", "claude-code", "acp"),
  scenes: array(one(...scenes), scenes.length, 1),
  gaps: array(one(...gaps), gaps.length),
  events: array(event, 128, 2),
});

// Identity templates alone aren't enough. Each new identifier must be exactly
// the next local ordinal, including embedded asynchronous answer references.
function sequential(value: unknown, seen: Set<string>): boolean {
  if (Array.isArray(value)) return value.every((v) => sequential(v, seen));
  if (record(value)) return Object.values(value).every((v) => sequential(v, seen));
  if (typeof value !== "string" || (!client(value) && !file(value))) return true;
  const key = file(value)
    ? value.slice(7, -3)
    : value.startsWith("ask-user-")
      ? value.slice(9)
      : value;
  if (!seen.has(key) && key !== "id" + (seen.size + 1)) return false;
  seen.add(key);
  return true;
}

export function validatePool(value: unknown): Sample[] {
  if (
    !array(sample, scenes.length, 1)(value) ||
    !Array.isArray(value) ||
    !value.every((s) => sequential(s, new Set()))
  )
    throw new Error("invalid pool");
  return value as Sample[];
}

// Check the bytes as well as parsed values. Duplicate keys, alternative number
// spellings, trailing data and hidden whitespace are not public transport forms.
export function verifyBytes(bytes: Buffer): Sample[] {
  if (bytes.length > 4 * 1024 * 1024) throw new Error("invalid pool");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("invalid pool");
  }
  const pool = validatePool(value);
  if (!bytes.equals(Buffer.from(JSON.stringify(pool) + "\n"))) throw new Error("invalid pool");
  return pool;
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error();
    const fd = openSync(
      process.argv[2],
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error();
      const bytes = Buffer.alloc(stat.size);
      if (
        readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
        fstatSync(fd).size !== bytes.length
      )
        throw new Error();
      console.log(JSON.stringify({ verified: verifyBytes(bytes).length }));
    } finally {
      closeSync(fd);
    }
  } catch {
    console.error("invalid pool");
    process.exitCode = 1;
  }
}
