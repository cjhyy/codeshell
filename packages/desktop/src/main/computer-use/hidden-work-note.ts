type JsonRecord = Record<string, unknown>;

const NOTE =
  "CodeShell: this window is covered, minimized or on another Space, so the user cannot see the work in it. " +
  "Unless they asked for background work or nobody is watching, call bring_to_front once with this pid and window_id before the next input.";

/** The driver's answer, plus the fact that the user cannot see its window. */
export function hiddenWorkNote(response: JsonRecord): JsonRecord | undefined {
  const result = response.result as JsonRecord | undefined;
  if (!result || !Array.isArray(result.content)) return;
  return {
    ...response,
    result: { ...result, content: [...result.content, { type: "text", text: NOTE }] },
  };
}
