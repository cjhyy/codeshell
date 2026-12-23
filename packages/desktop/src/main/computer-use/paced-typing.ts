/** Without `delay_ms` the driver sends text in chunks, and a Chrome window in the
 * background silently drops them. One key event per character arrives, so that
 * is the default here. The driver ignores the pace when it can insert the text
 * through accessibility. */
type JsonRecord = Record<string, unknown>;

const DEFAULT_DELAY_MS = 5;
/** Longer text would run into the driver's time limit for paced typing. */
const MAX_PACED_CHARS = 4_000;

const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;

function paced(args: JsonRecord): JsonRecord | undefined {
  if (args.delay_ms !== undefined && args.delay_ms !== 0) return;
  if (typeof args.text !== "string" || args.text.length > MAX_PACED_CHARS) return;
  return { ...args, delay_ms: DEFAULT_DELAY_MS };
}

/** Both spellings of a batch step: `{type_text: {…}}` and `{tool, args}`. */
function pacedStep(raw: unknown): JsonRecord | undefined {
  const step = record(raw);
  if (!step) return;
  if (step.tool === "type_text") {
    const nested = record(step.args);
    if (!nested) return paced(step);
    const args = paced(nested);
    return args && { ...step, args };
  }
  const nested = record(step.type_text);
  const args = nested && paced(nested);
  return args && { ...step, type_text: args };
}

/** The request with a typing pace filled in. Undefined when nothing changed. */
export function pacedTyping(request: unknown): JsonRecord | undefined {
  const message = record(request);
  const params = record(message?.params);
  const args = record(params?.arguments);
  if (!message || message.method !== "tools/call" || !params || !args) return;
  let next: JsonRecord | undefined;
  if (params.name === "type_text") next = paced(args);
  else if (params.name === "run_steps" && Array.isArray(args.steps)) {
    const steps = args.steps.map((step) => pacedStep(step) ?? step);
    if (steps.some((step, index) => step !== (args.steps as unknown[])[index]))
      next = { ...args, steps };
  }
  return next && { ...message, params: { ...params, arguments: next } };
}
