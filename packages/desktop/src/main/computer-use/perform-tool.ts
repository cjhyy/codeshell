/** A tool of CodeShell's own beside the driver's: the user asked the on-screen
 * character to do something. It reaches no application. */
import {
  isMimiPerformance,
  MIMI_PERFORMANCES,
  type MimiPerformance,
} from "../../shared/mimi-companion.js";

export const PERFORM_TOOL = "perform";
export const MAX_ACTS = 8;

export const performTool = {
  name: PERFORM_TOOL,
  description:
    "Have CodeShell's on-screen character (the user may call it the pet, Mimi, iKun or by another name) put on a show: " +
    "play ball, dance, run about, wave. Use it when the user asks the character itself to do something, and compose " +
    "`acts` from what they asked for, in order; an act may repeat. A game of basketball, for example, is several of " +
    "dribble, run and shoot, ending with cheer. Each act lasts about three seconds. No application receives any input. " +
    "Never open a document or write text to act a show out.",
  inputSchema: {
    type: "object",
    properties: {
      acts: {
        type: "array",
        items: { type: "string", enum: [...MIMI_PERFORMANCES] },
        minItems: 1,
        maxItems: MAX_ACTS,
        description: "What the character does, one after another.",
      },
    },
    required: ["acts"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
} as const;

/** A program of known acts, or undefined. */
export function requestedActs(args: Record<string, unknown>): MimiPerformance[] | undefined {
  const { acts } = args;
  if (!Array.isArray(acts) || !acts.length || acts.length > MAX_ACTS) return;
  return acts.every(isMimiPerformance) ? acts : undefined;
}

export function performAnswer(
  id: string | number,
  acts: readonly MimiPerformance[] | undefined,
  onStage: boolean,
): Record<string, unknown> {
  const text = !acts
    ? `Nothing was shown. acts must be a list of 1 to ${MAX_ACTS} of: ${MIMI_PERFORMANCES.join(", ")}.`
    : onStage
      ? `The character has begun: ${acts.join(", ")}. The show goes on by itself; there is nothing to wait for or to verify.`
      : "Nothing was shown: the character is not on screen in its moving form. The user can switch it on in CodeShell's Mimi settings.";
  return {
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }], ...(acts ? {} : { isError: true }) },
  };
}
