/** One question from a Claude Code AskUserQuestion tool_use input. */
export interface AskQuestionView {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * Read the questions out of an AskUserQuestion input (`{ questions: [...] }`).
 * Malformed entries are skipped; an input without a readable question yields
 * an empty list so the caller can fall back to the generic tool row.
 */
export function readAskQuestions(args: Record<string, unknown> | undefined): AskQuestionView[] {
  const questions = Array.isArray(args?.questions) ? args.questions : [];
  const out: AskQuestionView[] = [];
  for (const entry of questions) {
    if (!entry || typeof entry !== "object") continue;
    const q = entry as Record<string, unknown>;
    const question = text(q.question);
    if (!question) continue;
    const options = (Array.isArray(q.options) ? q.options : []).flatMap((option) => {
      const label =
        typeof option === "string" ? text(option) : text((option as { label?: unknown })?.label);
      if (!label) return [];
      const description =
        option && typeof option === "object"
          ? text((option as { description?: unknown }).description)
          : undefined;
      return [description ? { label, description } : { label }];
    });
    const header = text(q.header);
    out.push({
      question,
      ...(header ? { header } : {}),
      multiSelect: q.multiSelect === true,
      options,
    });
  }
  return out;
}
