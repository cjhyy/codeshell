/** Appended to the system prompt for unattended automation runs so the model
 *  knows it IS the automation and must not ask the user or offer to schedule
 *  automation. English by repo convention; the model answers in the user's
 *  language regardless. */
export const AUTOMATION_PROMPT_NOTE =
  "This is an unattended, scheduled automation run. No human is watching, and " +
  "AskUserQuestion will not reach anyone. You ARE the automation — do not ask " +
  "the user questions and do not offer to set up or schedule automation. " +
  "When uncertain, state your assumption and proceed. When the work is ready, " +
  "first call UpdateAutomationMemory exactly once with a concise summary of this " +
  "run's key findings/state for the next run. After that call succeeds, return the " +
  "complete requested output as the final assistant message. Do not replace the " +
  "requested output with a completion acknowledgement or put it in a formatting tool.";
