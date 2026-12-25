/** What CodeShell changes in a computer request before the driver gets it, so
 * that a batch can be seen step by step and cursor moves cannot fail it. */
import { batchSteps } from "./input-gate-policy.js";

type JsonRecord = Record<string, unknown>;

/** Between two actions of a batch whose caller set no pause of its own: time
 * to follow each of them. */
const STEP_PAUSE_MS = 300;
/** All pauses of one batch together. The driver ends a batch after 60 s, and a
 * stop reaches only what was not sent yet, so a long batch pauses less. */
const BATCH_PAUSE_MS = 3_000;
const NO_POINTER =
  "were performed by CodeShell's on-screen character only: the app received no pointer movement, so nothing was hovered or pressed";

const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;

function batchOf(request: unknown) {
  const message = record(request);
  const params = record(message?.params);
  const args = record(params?.arguments);
  if (!message || message.method !== "tools/call" || params?.name !== "run_steps") return;
  if (!args || !Array.isArray(args.steps)) return;
  const steps: unknown[] = args.steps;
  const withArguments = (next: JsonRecord): JsonRecord => ({
    ...message,
    params: { ...params, arguments: next },
  });
  return { args, steps, withArguments };
}

/** The pause to ask for, by the driver's own list of tools. It refuses a batch
 * with an argument it does not know, so an undeclared one is 0. Undefined: this
 * part of the list does not have the tool. */
export function declaredStepPause(toolList: unknown): number | undefined {
  const tools = record(record(toolList)?.result)?.tools;
  const tool = Array.isArray(tools)
    ? tools.map(record).find((item) => item?.name === "run_steps")
    : undefined;
  if (!tool) return;
  const delay = record(record(record(tool.inputSchema)?.properties)?.delay_ms);
  if (!delay) return 0;
  return typeof delay.maximum === "number" ? Math.min(STEP_PAUSE_MS, delay.maximum) : STEP_PAUSE_MS;
}

/** The request with a pause between its actions. Undefined: nothing to add. */
export function pacedBatch(request: unknown, pauseMs: number): JsonRecord | undefined {
  const batch = pauseMs > 0 ? batchOf(request) : undefined;
  if (!batch || batch.args.delay_ms !== undefined) return;
  const count = batchSteps(batch.args)?.length ?? 0;
  if (count < 2) return;
  const delay_ms = Math.min(pauseMs, Math.floor(BATCH_PAUSE_MS / (count - 1)));
  return batch.withArguments({ ...batch.args, delay_ms });
}

/** A move of the agent's own cursor. A desktop target is the user's pointer. */
export function isCursorMove(name: string, args: JsonRecord): boolean {
  return (
    name === "move_cursor" &&
    args.scope !== "desktop" &&
    (args.target === undefined || record(args.target)?.kind === "window")
  );
}

/** The batch without its cursor moves, and which steps those were (counted from
 * zero). The driver runs without a cursor overlay: a move would fail there and
 * stop the batch. It skips a read between two actions, so one takes the move's
 * place and every later step keeps its number; a last move is simply left out,
 * because a read there would be taken as the batch's observation.
 * `request` is undefined when no other step is left. */
export function withoutCursorSteps(
  request: unknown,
): { request?: JsonRecord; moves: number[] } | undefined {
  const batch = batchOf(request);
  if (!batch) return;
  const moves: number[] = [];
  const steps: unknown[] = batch.steps.map((raw, index) => {
    const call = batchSteps({ steps: [raw] })?.[0];
    if (!call || !isCursorMove(call.name, call.args)) return raw;
    moves.push(index);
    const { wait_for, expect, timeout_ms } = raw as JsonRecord;
    if (wait_for === undefined && expect === undefined) return { get_window_state: {} };
    return {
      ...(wait_for !== undefined ? { wait_for } : {}),
      ...(expect !== undefined ? { expect } : {}),
      ...(timeout_ms !== undefined ? { timeout_ms } : {}),
    };
  });
  if (!moves.length) return;
  while (steps.length && record(steps.at(-1))?.get_window_state && moves.includes(steps.length - 1))
    steps.pop();
  const left = steps.length > 0;
  return { moves, ...(left ? { request: batch.withArguments({ ...batch.args, steps }) } : {}) };
}

/** The driver's answer, plus what became of the cursor moves in the batch. */
export function withCursorNote(
  response: unknown,
  moves: readonly number[],
): JsonRecord | undefined {
  const message = record(response);
  const result = record(message?.result);
  if (!message || !result || !Array.isArray(result.content)) return;
  const numbers = moves.map((index) => index + 1).join(", ");
  const text = `CodeShell: the move_cursor steps (steps ${numbers} of your batch) ${NO_POINTER}. The other steps kept their numbers.`;
  return {
    ...message,
    result: { ...result, content: [...result.content, { type: "text", text }] },
  };
}

/** The whole answer to a call that only moves the agent's cursor. */
export function cursorAnswer(id: string | number): JsonRecord {
  const text = `The cursor moves ${NO_POINTER}. Read the window with get_window_state to see it.`;
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } };
}
