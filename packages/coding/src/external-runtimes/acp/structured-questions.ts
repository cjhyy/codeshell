import { AcpRpcError, acpRecord, type RpcId } from "./stdio.js";

interface QuestionPresentation {
  question: string;
  maxAnswerLength?: number;
  options?: Array<{ label: string; description: string }>;
  multiSelect?: true;
  optionsOnly?: true;
}

type QuestionDecision =
  | { status: "answered"; answer: string }
  | { status: "timed_out" | "cancelled" | "skipped" };

export type StructuredQuestionHandler = (
  request: QuestionPresentation & {
    businessSessionId: string;
    requestId: RpcId;
    toolCallId: string;
    signal: AbortSignal;
  },
) => Promise<QuestionDecision>;

export const cancelElicitation = Object.freeze({ action: "cancel" });
const cancelled = { status: "cancelled" } as const;
const MAX_ANSWER = 8_000;
const MAX_CHOICES = 16;

function enumLabels(field: Record<string, unknown>, multiSelect: boolean): string[] {
  const values = field.enum;
  if (
    !Array.isArray(values) ||
    !values.length ||
    values.length > MAX_CHOICES ||
    !values.every(
      (label) =>
        typeof label === "string" &&
        label.length > 0 &&
        label.length <= 120 &&
        label === label.trim() &&
        !/[\p{Cc}\p{Cf}]/u.test(label) &&
        (!multiSelect || !label.includes(",")),
    ) ||
    new Set(values).size !== values.length
  ) {
    throw new AcpRpcError(-32602, "Unsupported ACP form choices");
  }
  return values;
}

function onlyKeys(record: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(record).every((key) => keys.includes(key));
}

/** Project a single, bounded form field onto the Host's blocking question UI. */
export function parseAcpQuestion(params: Record<string, unknown>) {
  const { message, mode } = params;
  const schema = acpRecord(params.requestedSchema);
  const properties = acpRecord(schema?.properties);
  const [name, extra] = Object.keys(properties ?? {});
  const field = acpRecord(properties?.[name]);
  if (
    (mode !== undefined && mode !== "form") ||
    params.task !== undefined ||
    typeof message !== "string" ||
    !message.trim() ||
    message.includes("\0") ||
    message.length > 2_000 ||
    schema?.type !== "object" ||
    !onlyKeys(schema, ["type", "properties", "required"]) ||
    !name ||
    name.length > 128 ||
    extra !== undefined ||
    (schema.required !== undefined &&
      (!Array.isArray(schema.required) ||
        schema.required.length > 1 ||
        schema.required.some((key) => key !== name))) ||
    !field
  ) {
    throw new AcpRpcError(-32602, "Unsupported ACP question form");
  }

  const multiSelect = field.type === "array";
  const items = multiSelect ? acpRecord(field.items) : field;
  if (
    items?.type !== "string" ||
    !onlyKeys(items, ["type", "enum"]) ||
    (multiSelect && (!onlyKeys(field, ["type", "items"]) || items.enum === undefined))
  ) {
    throw new AcpRpcError(-32602, "Unsupported ACP question field");
  }
  const labels = items.enum === undefined ? undefined : enumLabels(items, multiSelect);
  const presentation: QuestionPresentation = {
    question: message,
    maxAnswerLength: MAX_ANSWER,
    ...(labels
      ? { options: labels.map((label) => ({ label, description: "" })), optionsOnly: true }
      : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
  };
  function content(answer: string): Record<string, string | string[]> | undefined {
    if (!answer.trim() || answer.length > MAX_ANSWER) return undefined;
    const values = multiSelect ? answer.split(", ") : [answer];
    if (
      labels &&
      (new Set(values).size !== values.length || values.some((v) => !labels.includes(v)))
    )
      return undefined;
    return { [name]: multiSelect ? values : answer };
  }
  return { presentation, content };
}

export async function askStructuredQuestion(
  ask: StructuredQuestionHandler,
  request: Parameters<StructuredQuestionHandler>[0],
): Promise<QuestionDecision> {
  const { signal } = request;
  if (signal.aborted) return cancelled;
  let abort!: () => void;
  const withdrawn = new Promise<typeof cancelled>((resolve) => (abort = () => resolve(cancelled)));
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([ask(request), withdrawn]);
  } catch {
    return cancelled;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
