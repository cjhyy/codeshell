import type {
  ToolContext,
  ToolDefinition,
  ToolVisibilityContext,
} from "@cjhyy/code-shell-core/extension";
import { hasOnlyDeclaredToolArguments } from "./tool-arguments.js";

export interface PetReceiptChoice {
  key: string;
  action: "report" | "continue" | "separate";
  objective?: string;
}

export function receiptKey(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length <= 512 &&
    /^[^\s\x00-\x1f]+:\d+:(completed|failed)$/u.test(value)
    ? value
    : undefined;
}

export const taskReceiptChoiceDef: ToolDefinition = {
  name: "DecideTaskReceipt",
  description:
    "Decide how to settle the single terminal task receipt attached to this user turn. Choose separate if the user changed topic and needs an independent reply. Use report when done or a user decision is needed. Use continue only for one necessary step of the same objective in its original session. Then give one combined answer to the user's message and the receipt. This tool records a choice; it does not launch or send.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["key", "action"],
    properties: {
      key: {
        type: "string",
        description: "Exact claimedTaskReceipt key from the current runtime context.",
      },
      action: { type: "string", enum: ["report", "continue", "separate"] },
      objective: {
        type: "string",
        description: "One concrete next step, required only for continue.",
      },
    },
  },
};

// A long-lived Mimi Session freezes its tool definitions. Only the current run's
// claimed key can create a decision, even if an old key remains in the transcript.
export const taskReceiptChoiceAvailable = (ctx: ToolVisibilityContext): boolean =>
  ctx.behaviorProfile === "pet";

export async function taskReceiptChoiceTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const key = receiptKey(args.key);
  const { action } = args;
  if (
    !hasOnlyDeclaredToolArguments(args, ["key", "action", "objective"]) ||
    !key ||
    (action !== "report" && action !== "continue" && action !== "separate")
  )
    return "Error: invalid receipt decision.";
  const objective = typeof args.objective === "string" ? args.objective.trim() : undefined;
  if (action === "continue" ? !objective || objective.length > 8000 : args.objective !== undefined)
    return "Error: only continue requires a bounded next step.";
  const services = ctx?.runScopedServices as
    | { chooseTaskReceipt?: (choice: PetReceiptChoice) => boolean }
    | undefined;
  return services?.chooseTaskReceipt?.({ key, action, ...(objective && { objective }) })
    ? "Receipt choice recorded. Complete the combined reply."
    : "Error: this turn does not own that receipt or continuation is unavailable.";
}
