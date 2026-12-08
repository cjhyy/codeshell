/**
 * Built-in question tools — ask the user during execution, either waiting
 * for an answer or allowing the user to answer later.
 *
 * Two modes:
 *   - Plain text (no `options`): user types a free-text answer.
 *   - Multiple choice (`options` provided): user picks from a list. An
 *     implicit "Other..." entry is appended by the UI for free text.
 *
 * The actual prompt-the-user implementation is provided per-Engine via
 * ToolContext.askUser / askUserAsync. Unsupported hosts leave the relevant
 * handler undefined; asynchronous questions never fall back to blocking.
 */

import type { AskUserQuestionOutcome, ToolDefinition } from "../../types.js";
import type { ToolContext, AskUserOptions } from "../context.js";
import type { ToolSuccess } from "./index.js";

// Re-export AskUserFn from its canonical home in tool-system/context.ts so
// existing imports of `AskUserFn` from this module keep working. Type-only.
export type { AskUserFn, AskUserAsyncFn, AskUserOptions, AskUserChoice } from "../context.js";

/**
 * A blocking model question continues without an answer after this long
 * unless the user chooses to keep waiting (Codex-style auto-resolve).
 */
export const ASK_USER_AUTO_RESOLVE_MS = 2 * 60 * 1000;

const questionPresentationDescription =
  "Pass `options` to present a multiple-choice list (recommended when the answer is one of a small known set — much better UX than free text). " +
  "Each option needs a short `label` (the choice the user sees) and a `description` (what it means). " +
  "List the recommended option first and set `recommended: true` on it (the UI shows a recommendation badge, so do not add a marker to the label). " +
  "If the user does not answer in time, a blocking question picks the recommended option automatically, or is skipped when none is recommended — so only recommend a choice that is safe to take by default. " +
  "Set `multiSelect: true` when more than one choice can apply. " +
  "ALWAYS write the `question`, every option `label`, every option `description`, and the `header` in the SAME LANGUAGE the user has been writing in. If the user wrote to you in Chinese, write all of these fields in Chinese; if Japanese, in Japanese; etc. The framework's UI chrome (separator hints, the implicit 'Other...' entry) is fixed — only your fields need to match the user's language. ";

export const askUserToolDef: ToolDefinition = {
  name: "AskUserQuestion",
  description:
    "Ask the user a question and wait for their response. " +
    "Use this when you need clarification, confirmation, or additional input from the user. " +
    "If the user does not respond within about two minutes (and does not choose to keep it open), the recommended option is chosen for them, or the question is skipped when none is recommended. " +
    questionPresentationDescription +
    "In headless mode this tool will return an error.",
  inputSchema: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "The question to ask the user — in the user's language",
      },
      header: {
        type: "string",
        description:
          "Optional short label (≤12 chars) shown as a chip above the question (e.g. 'Language', 'Approach', '语言', '方案'). Use the user's language.",
      },
      options: {
        type: "array",
        description:
          "Optional 2-4 multiple-choice options. Omit for free-text input. An implicit 'Other...' entry is appended automatically by the framework.",
        items: {
          type: "object",
          properties: {
            label: {
              type: "string",
              description: "Short display text (1-5 words) — in the user's language",
            },
            description: {
              type: "string",
              description:
                "What this option means or implies — shown next to the label, in the user's language",
            },
            recommended: {
              type: "boolean",
              description:
                "Set on the recommended option (at most one unless multiSelect). Chosen automatically if the user does not answer in time.",
            },
          },
          required: ["label", "description"],
        },
      },
      multiSelect: {
        type: "boolean",
        description:
          "If true, the user can select multiple options. Defaults to false (single choice).",
      },
    },
    required: ["question"],
  },
};

export const askUserAsyncToolDef: ToolDefinition = {
  name: "AskUserQuestionAsync",
  description:
    "Display a question the user can answer later, and return immediately after it is displayed. " +
    "Use this for optional clarification or preferences while you continue useful work that does not depend on the answer. " +
    "The result is a delivery receipt, not an answer. A later answer arrives as a new user message in this session. " +
    "Do not repeat a pending question or treat an unanswered question, elapsed time, or dismissal as agreement or permission. " +
    "For a required answer or permission decision, use AskUserQuestion and wait before doing the dependent work. " +
    questionPresentationDescription +
    "If the host does not support asynchronous questions, this tool returns an error.",
  inputSchema: askUserToolDef.inputSchema,
};

/**
 * Tool execution. Forwards to ToolContext.askUser and resolves to the
 * model-facing text.
 */
export async function askUserTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  return modelText(await askUserToolRecorded(args, ctx));
}

/** Registry executor: the model text plus how the question ended, for clients. */
export async function askUserToolRecorded(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string | ToolSuccess> {
  const question = args.question as string;
  if (!question) return "Error: question is required";

  if (!ctx?.askUser) {
    return "Error: AskUserQuestion is not available in headless mode. Make a reasonable assumption and proceed.";
  }

  let outcome: AskUserQuestionOutcome | undefined;
  const opts: AskUserOptions = {
    ...parseOptions(args),
    autoResolveMs: ASK_USER_AUTO_RESOLVE_MS,
    ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
    onOutcome: (value) => {
      outcome = value;
    },
  };

  try {
    const answer = await ctx.askUser(question, opts);
    const result = answer || "(user provided empty response)";
    // Clients redraw the answered card from this record, not from the text.
    return outcome ? { ok: true, result, question: outcome } : result;
  } catch (err) {
    return `Error asking user: ${(err as Error).message}`;
  }
}

/** Return the host's delivery receipt without waiting for a later answer. */
export async function askUserAsyncTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  return modelText(await askUserAsyncToolRecorded(args, ctx));
}

/** Registry executor: the receipt plus the request id clients pair the answer with. */
export async function askUserAsyncToolRecorded(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string | ToolSuccess> {
  const question = args.question;
  if (typeof question !== "string" || !question.trim()) return "Error: question is required";

  if (!ctx?.askUserAsync) {
    return "Error: AskUserQuestionAsync is not available in this host. No question was displayed. Continue independent work, or use AskUserQuestion if you need to wait for an answer.";
  }

  let outcome: AskUserQuestionOutcome | undefined;
  const opts = parseOptions(args);
  try {
    const receipt = await ctx.askUserAsync(question, {
      ...opts,
      ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
      onOutcome: (value) => {
        outcome = value;
      },
    });
    const result =
      receipt || "Question displayed. The user may answer later; no answer has been received.";
    // Clients pair the later answer message with this call by its request id.
    return outcome ? { ok: true, result, question: outcome } : result;
  } catch (err) {
    return `Error displaying question: ${(err as Error).message}`;
  }
}

function modelText(out: string | ToolSuccess): string {
  return typeof out === "string" ? out : (out.result ?? "");
}

function parseOptions(args: Record<string, unknown>): AskUserOptions | undefined {
  const rawOptions = args.options;
  const header = typeof args.header === "string" ? args.header : undefined;
  const multiSelect = args.multiSelect === true;

  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    if (header === undefined && !multiSelect) return undefined;
    return { header, multiSelect, options: undefined };
  }

  const options = rawOptions
    .filter((o): o is { label: string; description: string; recommended?: unknown } => {
      return (
        typeof o === "object" &&
        o !== null &&
        typeof (o as { label?: unknown }).label === "string" &&
        typeof (o as { description?: unknown }).description === "string"
      );
    })
    .map((o) => ({
      label: o.label,
      description: o.description,
      ...(o.recommended === true ? { recommended: true } : {}),
    }));

  if (options.length === 0) return { header, multiSelect, options: undefined };
  return { header, multiSelect, options };
}
